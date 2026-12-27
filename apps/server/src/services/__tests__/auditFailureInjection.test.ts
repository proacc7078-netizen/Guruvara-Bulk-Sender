/**
 * Phase 4.1 P0 — Audit-write failure injection.
 *
 * Tests only; no production code is changed. Failure is injected at the
 * SQLite level with a temporary trigger on the AuditLog table (test DB
 * only), because every reconciliation path writes its audit row inside
 * the same transaction as the state transition — patching a Prisma
 * delegate would not reach transaction-scoped clients.
 *
 * Invariants under test (from the Phase 4 audit):
 * - An audit failure must roll back the whole reconciliation transaction.
 * - The send claim must be retained and no retry may ever produce a
 *   second provider call for the same recipient.
 * - After the fault clears, the same reconciliation must succeed.
 *
 * Isolated temp SQLite, fake adapter via registry seam, WHATSAPP_PROVIDER=none.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { passwordFingerprint } from '../../config/session.config';
import type { SendResult } from '../whatsapp/types';

type DeliveryModule = typeof import('../executionDelivery.service');
type WorkerModule = typeof import('../executionQueueWorker');
type SafetyModule = typeof import('../../controllers/safety.controller');
type WebhookModule = typeof import('../whatsapp/whatsappWebhook.service');
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;
type DbModule = typeof import('../../config/db');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `auditFailureInjection-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let delivery: InstanceType<DeliveryModule['ExecutionDeliveryService']>;
let worker: InstanceType<WorkerModule['ExecutionQueueWorker']>;
let safety: SafetyModule;
let webhook: WebhookModule;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let singletonPrisma: DbModule['prisma'];

let sequence = 0;
let providerCalls = 0;
let sendImpl: () => Promise<SendResult> = async () => ({ success: true, providerMessageId: 'wamid.audit-fail' });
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

async function enableAuditFailure(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `CREATE TRIGGER phase41_audit_fail BEFORE INSERT ON "AuditLog" BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END`
  );
}

async function disableAuditFailure(): Promise<void> {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS phase41_audit_fail`);
}

async function resetDatabase(): Promise<void> {
  await disableAuditFailure();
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
  await prisma.user.deleteMany({});
}

async function seedRecipient(opts?: {
  status?: string;
  providerMessageId?: string | null;
  errorCode?: string | null;
  attemptCount?: number;
}): Promise<{ campaignId: string; executionId: string; recipientId: string }> {
  sequence += 1;
  const campaign = await prisma.campaign.create({ data: { name: `auditFail test ${sequence}` } });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'auditFail test body',
    },
  });
  const recipient = await prisma.recipient.create({
    data: {
      name: `Audit Fail Recipient ${sequence}`,
      whatsappNumber: `155508${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `auditFail-test-${process.pid}-${sequence}`,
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
      errorCode: opts?.errorCode ?? null,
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
      workerId: 'auditFail-test',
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

async function seedAdmin(): Promise<string> {
  const user = await prisma.user.create({
    data: { email: `auditfail-admin-${process.pid}-${Date.now()}@test.local`, password: 'unused', role: 'ADMIN' },
  });
  return user.id;
}

function mockRes(): any {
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
  return res;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitFor timed out');
}

describe('Phase 4.1 audit failure injection', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.WHATSAPP_PROVIDER = 'none';
    vi.resetModules();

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
    safety = await import('../../controllers/safety.controller');
    webhook = await import('../whatsapp/whatsappWebhook.service');

    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    singletonPrisma = dbModule.prisma;
    delivery = new deliveryModule.ExecutionDeliveryService(prisma);
    worker = new workerModule.ExecutionQueueWorker({ prisma });
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    providerCalls = 0;
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.audit-fail' });
    registry.getAdapter = () => fakeAdapter;
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    if (prisma) {
      try {
        await disableAuditFailure();
      } catch {
        /* test DB is deleted below regardless */
      }
      await prisma.$disconnect();
    }
    if (singletonPrisma) await singletonPrisma.$disconnect();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${databasePath}${suffix}`, { force: true });
    }
  });

  it('webhook reconciliation: audit failure rolls back status + contradictory-evidence audit; retry after fault clears succeeds; no duplicate provider call', async () => {
    // A FAILED webhook against a SENT row with stored sentAt evidence takes
    // the contradictory-evidence path: recipient update AND audit row are
    // written in the same transaction (the clean DELIVERED path writes no
    // audit row and cannot exercise this invariant).
    const seeded = await seedRecipient({
      status: 'SENT',
      providerMessageId: 'wamid.wh-audit',
      attemptCount: 1,
    });
    await prisma.campaignExecutionRecipient.update({
      where: { executionId_recipientId: { executionId: seeded.executionId, recipientId: seeded.recipientId } },
      data: { sentAt: new Date(Date.now() - 60_000) },
    });
    await seedClaimAndInFlight(seeded, 'COMPLETED');

    await enableAuditFailure();
    try {
      await expect(
        webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
          providerMessageId: 'wamid.wh-audit',
          status: 'FAILED',
          errorCode: '131047',
          errorMessage: 'undelivered',
        })
      ).rejects.toThrow();
    } finally {
      await disableAuditFailure();
    }

    // Full rollback: no webhook error persisted, status/in-flight untouched.
    let row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(row?.webhookErrorCode).toBeNull();
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);
    expect(await prisma.auditLog.count()).toBe(0);

    // Retry with the fault cleared: update + audit commit atomically.
    const retried = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.wh-audit',
      status: 'FAILED',
      errorCode: '131047',
      errorMessage: 'undelivered',
    });
    expect(retried.updated).toBe(true);
    expect(retried.newStatus).toBe('SENT');
    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(row?.webhookErrorCode).toBe('131047');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'WEBHOOK_CONTRADICTORY_EVIDENCE' } });
    expect(audit).toBeTruthy();

    // No resend path may call the provider again for this recipient.
    const resend = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(resend.success).toBe(false);
    expect(providerCalls).toBe(0);
    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
  });

  it('operator resolution: audit failure rolls back the resolution (500, row untouched); retry succeeds; no duplicate provider call', async () => {
    const seeded = await seedRecipient({
      status: 'UNCERTAIN',
      providerMessageId: 'wamid.op-audit',
      errorCode: 'STALE_IN_FLIGHT',
      attemptCount: 1,
    });
    await seedClaimAndInFlight(seeded, 'AMBIGUOUS');
    const adminId = await seedAdmin();
    const makeReq = () => ({
      params: { executionId: seeded.executionId, recipientId: seeded.recipientId },
      body: { decision: 'FAILED', note: 'operator verified non-delivery' },
      session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') },
      ip: '127.0.0.1',
    });

    await enableAuditFailure();
    const res1 = mockRes();
    try {
      await safety.resolveAmbiguous(makeReq() as any, res1);
    } finally {
      await disableAuditFailure();
    }
    expect(res1.statusCode).toBe(500);

    let row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('UNCERTAIN');
    expect(row?.errorCode).toBe('STALE_IN_FLIGHT');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);

    const res2 = mockRes();
    await safety.resolveAmbiguous(makeReq() as any, res2);
    expect(res2.statusCode).toBe(200);

    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('FAILED');
    expect(row?.errorCode).toBe('OPERATOR_RESOLVED_FAILED');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);

    const resend = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(resend.success).toBe(false);
    expect(providerCalls).toBe(0);
  });

  it('late-success reconciliation: audit failure rolls back to operator-FAILED quarantine (claim retained, no duplicate call)', async () => {
    const seeded = await seedRecipient();
    let resolveProvider!: (r: SendResult) => void;
    const providerPromise = new Promise<SendResult>((resolve) => {
      resolveProvider = resolve;
    });
    sendImpl = () => providerPromise;

    const sendPromise = delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    await waitFor(async () => (await recipientRow(seeded.executionId, seeded.recipientId))?.status === 'SENDING');

    // Crash recovery quarantines the row, then the operator resolves FAILED.
    await prisma.campaignExecution.update({ where: { id: seeded.executionId }, data: { status: 'CANCELLED' } });
    await worker.recoverStaleInFlight();
    const adminId = await seedAdmin();
    const res = mockRes();
    await safety.resolveAmbiguous(
      {
        params: { executionId: seeded.executionId, recipientId: seeded.recipientId },
        body: { decision: 'FAILED', note: 'verified not delivered in provider console' },
        session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') },
        ip: '127.0.0.1',
      } as any,
      res
    );
    expect(res.statusCode).toBe(200);

    // The suspended provider promise now succeeds, but the audit write
    // inside the late-success transaction fails.
    await enableAuditFailure();
    resolveProvider({ success: true, providerMessageId: 'wamid.late-audit-fail' });
    let sendError: unknown;
    let sendResult: any;
    try {
      sendResult = await sendPromise;
    } catch (error) {
      sendError = error;
    } finally {
      await disableAuditFailure();
    }

    // Safety invariants regardless of how the caller observed the outcome:
    // Tx2 rolled back, quarantine intact, claim retained, exactly one call.
    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('FAILED');
    expect(row?.errorCode).toBe('OPERATOR_RESOLVED_FAILED');
    // The provider message ID is preserved (without overwriting the
    // operator-resolved status) so the acceptance evidence remains
    // available for later webhook/operator reconciliation.
    expect(row?.providerMessageId).toBe('wamid.late-audit-fail');
    expect(row?.errorMessage).toContain('verified not delivered');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);
    expect(providerCalls).toBe(1);

    // No retry may produce a second provider call.
    const retry = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(retry.success).toBe(false);
    expect(providerCalls).toBe(1);

    // Ideal caller contract: an audit failure after a successful provider
    // call must surface as a handled failure outcome, not an exception
    // escaping sendExecutionRecipient.
    expect(sendError).toBeUndefined();
    expect(sendResult?.success).toBe(false);
  });
});
