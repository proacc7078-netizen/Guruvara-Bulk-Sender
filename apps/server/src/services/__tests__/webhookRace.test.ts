/**
 * Phase 4.1 P0 — Webhook races and out-of-order events.
 *
 * Tests only; no production code is changed. Expected behaviour follows
 * the Phase 4 audit: provider evidence must never be silently lost, even
 * when a webhook arrives while the delivery service is still between the
 * provider call and its settlement transaction. Failures here reproduce
 * confirmed defects (documented in the Phase 4.1 report), not test bugs.
 *
 * Isolated temp SQLite, fake adapter via registry seam, WHATSAPP_PROVIDER=none.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { SendResult } from '../whatsapp/types';

type DeliveryModule = typeof import('../executionDelivery.service');
type WorkerModule = typeof import('../executionQueueWorker');
type WebhookModule = typeof import('../whatsapp/whatsappWebhook.service');
type WebhookControllerModule = typeof import('../../controllers/webhook.controller');
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;
type DbModule = typeof import('../../config/db');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `webhookRace-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let delivery: InstanceType<DeliveryModule['ExecutionDeliveryService']>;
let worker: InstanceType<WorkerModule['ExecutionQueueWorker']>;
let webhook: WebhookModule;
let webhookController: WebhookControllerModule;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let singletonPrisma: DbModule['prisma'];

let sequence = 0;
let providerCalls = 0;
let sendImpl: () => Promise<SendResult> = async () => ({ success: true, providerMessageId: 'wamid.race' });
const fakeAdapter: any = {
  sendText: async () => {
    providerCalls += 1;
    return sendImpl();
  },
  sendMedia: async () => {
    providerCalls += 1;
    return sendImpl();
  },
  getStatus: async () => 'CONNECTED',
  verifyConnection: async () => ({ verified: true, reason: 'VERIFIED', message: 'ok' }),
  getConfigSummary: () => ({ provider: 'fake' }),
};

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
  status?: string;
  providerMessageId?: string | null;
  sentAt?: Date | null;
  attemptCount?: number;
}): Promise<{ campaignId: string; executionId: string; recipientId: string }> {
  sequence += 1;
  const campaign = await prisma.campaign.create({ data: { name: `webhookRace test ${sequence}` } });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'webhookRace test body',
    },
  });
  const recipient = await prisma.recipient.create({
    data: {
      name: `Webhook Race Recipient ${sequence}`,
      whatsappNumber: `155507${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `webhookRace-test-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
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
      sentAt: opts?.sentAt ?? null,
      attemptCount: opts?.attemptCount ?? 0,
    },
  });
  return { campaignId: campaign.id, executionId: execution.id, recipientId: recipient.id };
}

async function recipientRow(executionId: string, recipientId: string) {
  return prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId, recipientId } },
  });
}

async function seedClaimAndInFlight(seeded: { campaignId: string; executionId: string; recipientId: string }, state: string) {
  await prisma.recipientSendClaim.create({
    data: { campaignId: seeded.campaignId, recipientId: seeded.recipientId, executionId: seeded.executionId },
  });
  await prisma.inFlightRequest.create({
    data: {
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      workerId: 'webhookRace-test',
      state,
      startedAt: new Date(Date.now() - 60_000),
    },
  });
}

async function latestInFlight(executionId: string, recipientId: string) {
  return prisma.inFlightRequest.findFirst({
    where: { executionId, recipientId },
    orderBy: { startedAt: 'desc' },
  });
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitFor timed out');
}

describe('Phase 4.1 webhook races', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.WHATSAPP_PROVIDER = 'none';
    process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'phase41-verify-token';
    process.env.WHATSAPP_APP_SECRET = 'phase41-app-secret';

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
      { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' }
    );

    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const deliveryModule: DeliveryModule = await import('../executionDelivery.service');
    const workerModule: WorkerModule = await import('../executionQueueWorker');
    const whatsappModule = await import('../whatsapp');
    const dbModule: DbModule = await import('../../config/db');
    webhook = await import('../whatsapp/whatsappWebhook.service');
    webhookController = await import('../../controllers/webhook.controller');

    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    singletonPrisma = dbModule.prisma;
    delivery = new deliveryModule.ExecutionDeliveryService(prisma);
    worker = new workerModule.ExecutionQueueWorker({ prisma });
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    providerCalls = 0;
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.race' });
    registry.getAdapter = () => fakeAdapter;
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    if (singletonPrisma) await singletonPrisma.$disconnect();
    if (prisma) await prisma.$disconnect();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${databasePath}${suffix}`, { force: true });
    }
  });

  it('DELIVERED webhook arriving while SENDING (before providerMessageId is committed) is not lost', async () => {
    const seeded = await seedRecipient();
    let resolveProvider!: (r: SendResult) => void;
    const providerPromise = new Promise<SendResult>((resolve) => {
      resolveProvider = resolve;
    });
    sendImpl = () => providerPromise;

    const sendPromise = delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    await waitFor(async () => (await recipientRow(seeded.executionId, seeded.recipientId))?.status === 'SENDING');
    expect((await recipientRow(seeded.executionId, seeded.recipientId))?.providerMessageId).toBeNull();

    // Provider has accepted the message and emits DELIVERED, but the
    // settlement transaction has not committed providerMessageId yet.
    await webhook.processWebhookEvents([
      { providerMessageId: 'wamid.race-delivered', status: 'DELIVERED', timestamp: new Date() },
    ]);

    resolveProvider({ success: true, providerMessageId: 'wamid.race-delivered' });
    const result = await sendPromise;
    expect(result.success).toBe(true);
    expect(providerCalls).toBe(1);

    // Ideal: the delivered evidence survives — recipient reaches DELIVERED
    // via replay of the durably stored unmatched event, with a
    // reconciliation audit trail.
    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('DELIVERED');
    const audit = await prisma.auditLog.findFirst({ where: { action: 'WEBHOOK_UNMATCHED_EVENT_RECONCILED' } });
    expect(audit).toBeTruthy();
    expect(audit?.metadata).toContain('wamid.race-delivered');
  });

  it('FAILED webhook racing a deferred provider success is audit-preserved as contradictory evidence', async () => {
    const seeded = await seedRecipient();
    let resolveProvider!: (r: SendResult) => void;
    const providerPromise = new Promise<SendResult>((resolve) => {
      resolveProvider = resolve;
    });
    sendImpl = () => providerPromise;

    const sendPromise = delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    await waitFor(async () => (await recipientRow(seeded.executionId, seeded.recipientId))?.status === 'SENDING');

    await webhook.processWebhookEvents([
      {
        providerMessageId: 'wamid.race-failed',
        status: 'FAILED',
        errorCode: '131050',
        errorMessage: 'undelivered',
        timestamp: new Date(),
      },
    ]);

    resolveProvider({ success: true, providerMessageId: 'wamid.race-failed' });
    const result = await sendPromise;
    expect(result.success).toBe(true);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    // Ideal: the FAILED provider evidence is preserved in the audit log even
    // though the successful settlement wins the status.
    const audit = await prisma.auditLog.findFirst({ where: { action: 'WEBHOOK_CONTRADICTORY_EVIDENCE' } });
    expect(audit).toBeTruthy();
    expect(audit?.metadata).toContain('131050');
  });

  it('duplicate and replayed DELIVERED events are idempotent (first timestamp wins, claim retained)', async () => {
    const seeded = await seedRecipient({
      status: 'SENT',
      providerMessageId: 'wamid.replay',
      sentAt: new Date(Date.now() - 60_000),
      attemptCount: 1,
    });
    await seedClaimAndInFlight(seeded, 'COMPLETED');

    const firstTs = new Date('2026-12-11T06:00:00.000Z');
    const secondTs = new Date('2026-12-11T06:05:00.000Z');

    const first = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.replay',
      status: 'DELIVERED',
      timestamp: firstTs,
    });
    expect(first.updated).toBe(true);
    expect(first.newStatus).toBe('DELIVERED');

    const replay = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.replay',
      status: 'DELIVERED',
      timestamp: secondTs,
    });
    expect(replay.updated).toBe(true);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('DELIVERED');
    expect(row?.deliveredAt?.toISOString()).toBe(firstTs.toISOString());
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);

    // A replayed FAILED after DELIVERED must not downgrade the status.
    const failedReplay = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.replay',
      status: 'FAILED',
      errorCode: '131047',
      errorMessage: 'late failure notice',
    });
    expect(failedReplay.newStatus).toBe('DELIVERED');
    const afterFailed = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(afterFailed?.status).toBe('DELIVERED');
    expect(afterFailed?.deliveredAt?.toISOString()).toBe(firstTs.toISOString());
  });

  it('out-of-order events: READ first wins; later DELIVERED and SENT are audit-preserved contradictions', async () => {
    const seeded = await seedRecipient({
      status: 'UNCERTAIN',
      providerMessageId: 'wamid.ooo',
      attemptCount: 1,
    });
    await seedClaimAndInFlight(seeded, 'AMBIGUOUS');

    const readTs = new Date('2026-12-11T06:10:00.000Z');
    const read = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.ooo',
      status: 'READ',
      timestamp: readTs,
    });
    expect(read.updated).toBe(true);
    expect(read.newStatus).toBe('READ');

    const delivered = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.ooo',
      status: 'DELIVERED',
      timestamp: new Date('2026-12-11T06:11:00.000Z'),
    });
    expect(delivered.updated).toBe(false);

    const sent = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.ooo',
      status: 'SENT',
      timestamp: new Date('2026-12-11T06:12:00.000Z'),
    });
    expect(sent.updated).toBe(false);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('READ');
    expect(row?.readAt?.toISOString()).toBe(readTs.toISOString());
    expect(row?.deliveredAt).toBeNull();
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);
    const audits = await prisma.auditLog.findMany({ where: { action: 'WEBHOOK_CONTRADICTORY_EVIDENCE' } });
    expect(audits.length).toBeGreaterThanOrEqual(2);
  });

  it('READ without a prior DELIVERED advances SENT directly to READ', async () => {
    const seeded = await seedRecipient({
      status: 'SENT',
      providerMessageId: 'wamid.read-direct',
      sentAt: new Date(Date.now() - 60_000),
      attemptCount: 1,
    });
    await seedClaimAndInFlight(seeded, 'COMPLETED');

    const readTs = new Date('2026-12-11T06:20:00.000Z');
    const result = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.read-direct',
      status: 'READ',
      timestamp: readTs,
    });
    expect(result.updated).toBe(true);
    expect(result.newStatus).toBe('READ');

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('READ');
    expect(row?.readAt?.toISOString()).toBe(readTs.toISOString());
    expect(row?.deliveredAt).toBeNull();
  });

  it('well-formed but wrong Meta signature is rejected 403 without throwing', async () => {
    const res: any = {
      statusCode: 200,
      body: undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
    };
    const req: any = {
      get: (header: string) => (header === 'X-Hub-Signature-256' ? `sha256=${'0'.repeat(64)}` : undefined),
      body: Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] })),
    };

    await (webhookController.receiveWebhook as any)(req, res);

    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).toContain('WEBHOOK_INVALID_SIGNATURE');
  });

  it('malformed (short-hex) Meta signature is rejected 403 without throwing', async () => {
    const res: any = {
      statusCode: 200,
      body: undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        this.body = body;
        return this;
      },
    };
    const req: any = {
      get: (header: string) => (header === 'X-Hub-Signature-256' ? 'sha256=abc' : undefined),
      body: Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] })),
    };

    // Ideal: fail closed with 403. A throw here is the confirmed defect
    // (timingSafeEqual length mismatch escaping the async handler).
    await (webhookController.receiveWebhook as any)(req, res);

    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).toContain('WEBHOOK_INVALID_SIGNATURE');
  });

  it('malformed Meta signature lengths/formats all fail closed with 403 and never throw', async () => {
    const cases: Array<string | undefined> = [
      undefined,
      '',
      'sha256=',
      'sha256=abc',
      `sha256=${'a'.repeat(63)}`,
      `sha256=${'a'.repeat(65)}`,
      `sha256=${'z'.repeat(64)}`,
      'a'.repeat(64),
      `sha256=${'A'.repeat(63)}F`,
      `SHA256=${'a'.repeat(64)}`,
    ];
    for (const signature of cases) {
      const res: any = {
        statusCode: 200,
        body: undefined,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(body: unknown) {
          this.body = body;
          return this;
        },
      };
      const req: any = {
        get: (header: string) => (header === 'X-Hub-Signature-256' ? signature : undefined),
        body: Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] })),
      };

      await (webhookController.receiveWebhook as any)(req, res);

      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).toContain('WEBHOOK_INVALID_SIGNATURE');
    }
  });

  it('worker sweep replays a stored unmatched event whose recipient settled in a previous process life', async () => {
    const seeded = await seedRecipient({
      status: 'SENT',
      providerMessageId: 'wamid.sweep',
      sentAt: new Date(Date.now() - 60_000),
      attemptCount: 1,
    });
    await seedClaimAndInFlight(seeded, 'COMPLETED');

    // Simulate an event stored as unmatched before the settlement committed.
    const stored = await prisma.auditLog.create({
      data: {
        action: 'WEBHOOK_UNMATCHED_EVENT',
        metadata: JSON.stringify({
          providerMessageId: 'wamid.sweep',
          webhookStatus: 'DELIVERED',
          errorCode: null,
          errorMessage: null,
          timestamp: new Date().toISOString(),
        }),
      },
    });

    await worker.processCycle();

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('DELIVERED');
    expect(providerCalls).toBe(0);
    const reconciledAudit = await prisma.auditLog.findFirst({
      where: { action: 'WEBHOOK_UNMATCHED_EVENT_RECONCILED' },
    });
    expect(reconciledAudit).toBeTruthy();
    const storedAfter = await prisma.auditLog.findUnique({ where: { id: stored.id } });
    expect(storedAfter?.metadata).toContain('"reconciledWebhook":true');

    // A second sweep is a no-op for already-reconciled events.
    await worker.processCycle();
    const audits = await prisma.auditLog.findMany({ where: { action: 'WEBHOOK_UNMATCHED_EVENT_RECONCILED' } });
    expect(audits).toHaveLength(1);
  });
});
