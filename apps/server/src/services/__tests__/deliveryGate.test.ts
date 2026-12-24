/**
 * Phase 1 delivery-gate tests.
 *
 * Covers transaction-scoped client support in evaluateDeliveryGate /
 * checkProviderEligibility and the providerAuthFailed latch check.
 * All persistence uses a disposable SQLite file in the OS temp directory
 * (created with `prisma db push --skip-generate`); WHATSAPP_PROVIDER=none
 * is set as a fail-safe. The module singleton Prisma client is pointed at
 * the same temporary database by setting DATABASE_URL before import.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

type GateModule = typeof import('../deliveryGate.service');
type CooldownModule = typeof import('../cooldown.service');
type DbModule = typeof import('../../config/db');

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `deliveryGate-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let evaluateDeliveryGate: GateModule['evaluateDeliveryGate'];
let checkProviderEligibility: CooldownModule['checkProviderEligibility'];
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

async function seedScenario(opts?: {
  consentStatus?: string | null;
  recipientStatus?: string;
  providerMessageId?: string | null;
}): Promise<{ executionId: string; recipientId: string; campaignId: string }> {
  sequence += 1;
  const campaign = await prisma.campaign.create({
    data: { name: `deliveryGate test ${sequence}` },
  });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'deliveryGate test body',
    },
  });
  const recipient = await prisma.recipient.create({
    data: {
      name: `Delivery Gate Recipient ${sequence}`,
      whatsappNumber: `155502${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `deliveryGate-test-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: opts?.consentStatus ?? 'GRANTED',
    },
  });
  await prisma.campaignExecutionRecipient.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      whatsappNumber: recipient.whatsappNumber,
      name: recipient.name,
      status: opts?.recipientStatus ?? 'PENDING',
      providerMessageId: opts?.providerMessageId ?? null,
    },
  });
  return { executionId: execution.id, recipientId: recipient.id, campaignId: campaign.id };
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

describe('deliveryGate (Phase 1)', () => {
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

    const gateModule: GateModule = await import('../deliveryGate.service');
    const cooldownModule: CooldownModule = await import('../cooldown.service');
    const dbModule: DbModule = await import('../../config/db');
    evaluateDeliveryGate = gateModule.evaluateDeliveryGate;
    checkProviderEligibility = cooldownModule.checkProviderEligibility;
    singletonPrisma = dbModule.prisma;
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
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

  it('allows a granted, unsuppressed recipient with no stop and no auth latch', async () => {
    const seeded = await seedScenario();
    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(true);
  });

  it('reads through a transaction-scoped client (STOP set inside the tx blocks)', async () => {
    const seeded = await seedScenario();
    const decision = await prisma.$transaction(async (tx) => {
      await tx.globalStop.upsert({
        where: { id: 'singleton' },
        update: { active: true, state: 'STOPPED' },
        create: { id: 'singleton', active: true, state: 'STOPPED' },
      });
      return evaluateDeliveryGate({
        executionId: seeded.executionId,
        recipientId: seeded.recipientId,
        client: tx,
      });
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('GLOBAL_STOP');
  });

  it('blocks on global STOP', async () => {
    const seeded = await seedScenario();
    await setGlobalStop(true);
    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('GLOBAL_STOP');
  });

  it('blocks when consent is not granted', async () => {
    const seeded = await seedScenario({ consentStatus: 'PENDING' });
    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('CONSENT_REQUIRED');
  });

  it('blocks a suppressed recipient', async () => {
    const seeded = await seedScenario();
    await prisma.recipientSuppression.create({
      data: { recipientId: seeded.recipientId, reason: 'OPT_OUT' },
    });
    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('SUPPRESSED');
  });

  it('blocks when providerMessageId is already present', async () => {
    const seeded = await seedScenario({ providerMessageId: 'already-accepted-1' });
    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('DUPLICATE_DELIVERY');
  });

  it('blocks a prior-execution duplicate in the same campaign', async () => {
    const seeded = await seedScenario();
    const priorExecution = await prisma.campaignExecution.create({
      data: {
        campaignId: seeded.campaignId,
        status: 'COMPLETED',
        scheduledAt: new Date(Date.now() - 5000),
        messageBody: 'prior deliveryGate test body',
      },
    });
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: priorExecution.id,
        recipientId: seeded.recipientId,
        whatsappNumber: '1555020000',
        name: 'Delivery Gate Recipient',
        status: 'SENT',
      },
    });
    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('DUPLICATE_DELIVERY');
  });

  it('blocks an UNCERTAIN recipient', async () => {
    const seeded = await seedScenario({ recipientStatus: 'UNCERTAIN' });
    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('AMBIGUOUS');
  });

  it('providerAuthFailed latch makes provider ineligible and blocks the gate', async () => {
    const seeded = await seedScenario();
    await setProviderAuthFailed(true);

    const eligibility = await checkProviderEligibility(prisma);
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toBe('provider-auth-failed');

    const decision = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('PROVIDER_AUTH_FAILED');
    expect(decision.reason).toContain('provider-auth-failed');

    await setProviderAuthFailed(false);
    const cleared = await checkProviderEligibility(prisma);
    expect(cleared.eligible).toBe(true);

    const allowedAgain = await evaluateDeliveryGate({
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      client: prisma,
    });
    expect(allowedAgain.allowed).toBe(true);
  });
});
