/**
 * Phase 2 atomic-claim tests for ExecutionDeliveryService.
 *
 * Verifies the claim transaction (gate evaluation with the transaction-
 * scoped client, duplicate claim, in-flight registration, conditional
 * PENDING -> SENDING) runs before/outside the provider call, and that
 * every blocked path makes zero provider calls. All persistence uses a
 * disposable SQLite file in the OS temp directory; the adapter is the
 * real MockWhatsAppAdapter patched into the registry, and
 * WHATSAPP_PROVIDER=none is set as a fail-safe.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

type DeliveryModule = typeof import('../executionDelivery.service');
type MockAdapterInstance = InstanceType<typeof import('../whatsapp/mockWhatsAppAdapter').MockWhatsAppAdapter>;
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;
type DbModule = typeof import('../../config/db');

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `executionDeliveryClaim-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let delivery: InstanceType<DeliveryModule['ExecutionDeliveryService']>;
let adapter: MockAdapterInstance;
let MockWhatsAppAdapterCtor: typeof import('../whatsapp/mockWhatsAppAdapter').MockWhatsAppAdapter;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let singletonPrisma: DbModule['prisma'];
let sequence = 0;

async function resetDatabase(): Promise<void> {
  await prisma.recipientSendClaim.deleteMany({});
  await prisma.inFlightRequest.deleteMany({});
  await prisma.recipientSuppression.deleteMany({});
  await prisma.globalStop.deleteMany({});
  await prisma.campaignExecutionRecipient.deleteMany({});
  await prisma.campaignExecution.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.recipient.deleteMany({});
  await prisma.providerState.deleteMany({});
  await prisma.auditLog.deleteMany({});
}

async function seedRecipient(opts?: {
  consentStatus?: string | null;
  status?: string;
  providerMessageId?: string | null;
  attemptCount?: number;
  allowRepeat?: boolean;
}): Promise<{ campaignId: string; executionId: string; recipientId: string; whatsappNumber: string }> {
  sequence += 1;
  const campaign = await prisma.campaign.create({
    data: { name: `executionDeliveryClaim test ${sequence}` },
  });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      allowRepeat: opts?.allowRepeat ?? false,
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'executionDeliveryClaim test body',
    },
  });
  const recipient = await prisma.recipient.create({
    data: {
      name: `Claim Test Recipient ${sequence}`,
      whatsappNumber: `155503${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `executionDeliveryClaim-test-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: opts?.consentStatus === undefined ? 'GRANTED' : opts.consentStatus,
    },
  });
  await prisma.campaignExecutionRecipient.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      whatsappNumber: recipient.whatsappNumber,
      name: recipient.name,
      status: opts?.status ?? 'PENDING',
      providerMessageId: opts?.providerMessageId ?? null,
      attemptCount: opts?.attemptCount ?? 0,
    },
  });
  return {
    campaignId: campaign.id,
    executionId: execution.id,
    recipientId: recipient.id,
    whatsappNumber: recipient.whatsappNumber,
  };
}

async function recipientRow(executionId: string, recipientId: string) {
  return prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId, recipientId } },
  });
}

function completedCalls(): number {
  return adapter
    .getCallHistory()
    .filter(
      (call) =>
        (call.method === 'sendText' || call.method === 'sendMedia') &&
        call.result !== undefined,
    ).length;
}

async function setGlobalStop(active: boolean): Promise<void> {
  await prisma.globalStop.upsert({
    where: { id: 'singleton' },
    update: { active, state: active ? 'STOPPED' : 'INACTIVE' },
    create: { id: 'singleton', active, state: active ? 'STOPPED' : 'INACTIVE' },
  });
}

async function setProviderAuthFailed(value: boolean): Promise<void> {
  await prisma.providerState.upsert({
    where: { id: 'singleton' },
    update: { providerAuthFailed: value },
    create: { id: 'singleton', provider: 'openwa', breakerState: 'closed', breakerConsecutiveFailures: 0, providerAuthFailed: value },
  });
}

describe('ExecutionDeliveryService atomic claim (Phase 2)', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.WHATSAPP_PROVIDER = 'none';

    execFileSync(
      process.execPath,
      [
        path.join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js'),
        'db',
        'push',
        '--schema',
        path.join(repoRoot, 'prisma', 'schema.prisma'),
        '--skip-generate',
        '--accept-data-loss',
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: 'inherit',
      },
    );

    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

    const deliveryModule: DeliveryModule = await import('../executionDelivery.service');
    const mockModule = await import('../whatsapp/mockWhatsAppAdapter');
    const whatsappModule = await import('../whatsapp');
    const dbModule: DbModule = await import('../../config/db');

    MockWhatsAppAdapterCtor = mockModule.MockWhatsAppAdapter;
    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    singletonPrisma = dbModule.prisma;
    delivery = new deliveryModule.ExecutionDeliveryService(prisma);
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    adapter = new MockWhatsAppAdapterCtor();
    registry.getAdapter = () => adapter;
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) {
      registry.getAdapter = originalGetAdapter;
    }
    if (singletonPrisma) {
      await singletonPrisma.$disconnect();
    }
    if (prisma) {
      await prisma.$disconnect();
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${databasePath}${suffix}`, { force: true });
    }
  });

  it('successful send: claim + in-flight registration inside tx, provider called once', async () => {
    const seeded = await seedRecipient();
    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(true);
    expect(completedCalls()).toBe(1);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(row?.attemptCount).toBe(1);
    expect(row?.providerMessageId).toBeTruthy();

    const claims = await prisma.recipientSendClaim.findMany({});
    expect(claims).toHaveLength(1);
    expect(claims[0].campaignId).toBe(seeded.campaignId);
    expect(claims[0].recipientId).toBe(seeded.recipientId);
    expect(claims[0].executionId).toBe(seeded.executionId);

    const inFlights = await prisma.inFlightRequest.findMany({});
    expect(inFlights).toHaveLength(1);
    expect(inFlights[0].state).toBe('COMPLETED');
    expect(inFlights[0].executionId).toBe(seeded.executionId);
    expect(inFlights[0].recipientId).toBe(seeded.recipientId);
  });

  it('global STOP blocks before any provider call and leaves PENDING untouched', async () => {
    const seeded = await seedRecipient();
    await setGlobalStop(true);

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('GLOBAL_STOP');
    expect(result.stopBatch).toBe(true);
    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('PENDING');
    expect(row?.attemptCount).toBe(0);
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(0);
  });

  it('consent required becomes EXPIRED without consuming an attempt or calling provider', async () => {
    const seeded = await seedRecipient({ consentStatus: 'PENDING' });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('CONSENT_REQUIRED');
    expect(result.stopBatch).toBe(false);
    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('EXPIRED');
    expect(row?.errorCode).toBe('CONSENT_REQUIRED');
    expect(row?.attemptCount).toBe(0);
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(0);
  });

  it('suppressed recipient becomes EXPIRED without consuming an attempt or calling provider', async () => {
    const seeded = await seedRecipient();
    await prisma.recipientSuppression.create({
      data: { recipientId: seeded.recipientId, reason: 'OPT_OUT' },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('SUPPRESSED');
    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('EXPIRED');
    expect(row?.errorCode).toBe('SUPPRESSED');
    expect(row?.attemptCount).toBe(0);
  });

  it('prior-execution duplicate becomes EXPIRED without a provider call', async () => {
    const seeded = await seedRecipient();
    const priorExecution = await prisma.campaignExecution.create({
      data: {
        campaignId: seeded.campaignId,
        status: 'COMPLETED',
        scheduledAt: new Date(Date.now() - 5000),
        messageBody: 'prior executionDeliveryClaim test body',
      },
    });
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: priorExecution.id,
        recipientId: seeded.recipientId,
        whatsappNumber: seeded.whatsappNumber,
        name: 'Claim Test Recipient',
        status: 'SENT',
      },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('DUPLICATE_DELIVERY');
    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('EXPIRED');
    expect(row?.errorCode).toBe('DUPLICATE_DELIVERY');
    expect(row?.attemptCount).toBe(0);
  });

  it('allowRepeat execution may re-send to a prior recipient and creates no claim', async () => {
    const seeded = await seedRecipient({ allowRepeat: true });
    const priorExecution = await prisma.campaignExecution.create({
      data: {
        campaignId: seeded.campaignId,
        status: 'COMPLETED',
        scheduledAt: new Date(Date.now() - 5000),
        messageBody: 'prior executionDeliveryClaim test body',
      },
    });
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: priorExecution.id,
        recipientId: seeded.recipientId,
        whatsappNumber: seeded.whatsappNumber,
        name: 'Claim Test Recipient',
        status: 'SENT',
      },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(true);
    expect(completedCalls()).toBe(1);
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(1);
  });

  it('existing providerMessageId becomes UNCERTAIN, never EXPIRED, with no provider call', async () => {
    const seeded = await seedRecipient({ providerMessageId: 'already-accepted-1' });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('DUPLICATE_DELIVERY');
    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('UNCERTAIN');
    expect(row?.attemptCount).toBe(0);
    expect(row?.providerMessageId).toBe('already-accepted-1');
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(0);
  });

  it('UNCERTAIN recipient is blocked by the AMBIGUOUS gate, untouched, no provider call', async () => {
    const seeded = await seedRecipient({ status: 'UNCERTAIN', attemptCount: 1 });

    await expect(delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`)).rejects.toMatchObject({ code: 'AMBIGUOUS' });

    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('UNCERTAIN');
    expect(row?.attemptCount).toBe(1);
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(0);
  });

  it('EXPIRED recipient claim conflict rolls back claim and in-flight rows', async () => {
    const seeded = await seedRecipient({ status: 'EXPIRED', attemptCount: 0 });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('DUPLICATE_DELIVERY');
    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('EXPIRED');
    expect(row?.attemptCount).toBe(0);
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(0);
  });

  it('providerAuthFailed latch: distinct code, PENDING untouched, no attempt consumed; clearing resumes send exactly once', async () => {
    const seeded = await seedRecipient();
    await setProviderAuthFailed(true);

    const blocked = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(blocked.success).toBe(false);
    expect(blocked.errorCode).toBe('PROVIDER_AUTH_FAILED');
    expect(blocked.stopBatch).toBe(true);
    expect(completedCalls()).toBe(0);

    let row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('PENDING');
    expect(row?.attemptCount).toBe(0);
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(0);

    await setProviderAuthFailed(false);
    const sent = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(sent.success).toBe(true);
    expect(completedCalls()).toBe(1);

    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(row?.attemptCount).toBe(1);
  });

  it('concurrent duplicate sends result in exactly one provider call', async () => {
    const seeded = await seedRecipient();
    const originalSendText = adapter.sendText.bind(adapter);
    adapter.sendText = async (recipientNumber: string, message: string) => {
      await new Promise((resolve) => setTimeout(resolve, 75));
      return originalSendText(recipientNumber, message);
    };

    const executionRecipientId = `${seeded.executionId}:${seeded.recipientId}`;
    const results = await Promise.all([
      delivery.sendExecutionRecipient(executionRecipientId),
      delivery.sendExecutionRecipient(executionRecipientId),
    ]);

    expect(completedCalls()).toBe(1);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(results.filter((r) => !r.success)).toHaveLength(1);
    expect(results.find((r) => !r.success)?.errorCode).toBe('DUPLICATE_DELIVERY');

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(row?.attemptCount).toBe(1);
    expect(await prisma.recipientSendClaim.count()).toBe(1);
    expect(await prisma.inFlightRequest.count()).toBe(1);
  });

  it('existing claim from another in-flight execution blocks with P2002 handling, row left PENDING', async () => {
    const seeded = await seedRecipient();
    const otherExecution = await prisma.campaignExecution.create({
      data: {
        campaignId: seeded.campaignId,
        status: 'RUNNING',
        scheduledAt: new Date(Date.now() - 5000),
        messageBody: 'competing executionDeliveryClaim test body',
      },
    });
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: otherExecution.id,
        recipientId: seeded.recipientId,
        whatsappNumber: seeded.whatsappNumber,
        name: 'Claim Test Recipient',
        status: 'SENDING',
      },
    });
    await prisma.recipientSendClaim.create({
      data: {
        campaignId: seeded.campaignId,
        recipientId: seeded.recipientId,
        executionId: otherExecution.id,
      },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('DUPLICATE_DELIVERY');
    expect(completedCalls()).toBe(0);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('PENDING');
    expect(row?.attemptCount).toBe(0);
    expect(await prisma.inFlightRequest.count()).toBe(0);
  });

  it('STOP activated mid-cycle prevents subsequent sends', async () => {
    const first = await seedRecipient();
    const second = await seedRecipient();

    const firstResult = await delivery.sendExecutionRecipient(`${first.executionId}:${first.recipientId}`);
    expect(firstResult.success).toBe(true);
    expect(completedCalls()).toBe(1);

    await setGlobalStop(true);
    const secondResult = await delivery.sendExecutionRecipient(`${second.executionId}:${second.recipientId}`);

    expect(secondResult.success).toBe(false);
    expect(secondResult.errorCode).toBe('GLOBAL_STOP');
    expect(secondResult.stopBatch).toBe(true);
    expect(completedCalls()).toBe(1);

    const row = await recipientRow(second.executionId, second.recipientId);
    expect(row?.status).toBe('PENDING');
    expect(row?.attemptCount).toBe(0);
  });
});
