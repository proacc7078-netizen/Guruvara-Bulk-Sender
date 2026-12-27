/**
 * Phase 3 outcome-settlement tests.
 *
 * Covers Tx2 settlements (success / definitive / uncertain / auth abort),
 * stale-recovery CAS, the deferred-promise race (crash recovery ->
 * operator FAILED -> late provider success must reconcile to SENT with
 * exactly one provider call), UNCERTAIN operator resolution, webhook
 * reconciliation with contradictory-evidence audit, and the manual-send
 * safeguards. Isolated temp SQLite + fake adapter; WHATSAPP_PROVIDER=none.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { SendResult } from '../whatsapp/types';
import { passwordFingerprint } from '../../config/session.config';

type DeliveryModule = typeof import('../executionDelivery.service');
type WorkerModule = typeof import('../executionQueueWorker');
type SafetyModule = typeof import('../../controllers/safety.controller');
type WebhookModule = typeof import('../whatsapp/whatsappWebhook.service');
type CampaignExecModule = typeof import('../../controllers/campaignExecution.controller');
type AuthModule = typeof import('../../middleware/auth.middleware');
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;
type DbModule = typeof import('../../config/db');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `executionDeliverySettlement-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let delivery: InstanceType<DeliveryModule['ExecutionDeliveryService']>;
let worker: InstanceType<WorkerModule['ExecutionQueueWorker']>;
let safety: SafetyModule;
let webhook: WebhookModule;
let campaignExecController: CampaignExecModule;
let authMiddleware: AuthModule;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let singletonPrisma: DbModule['prisma'];

let sequence = 0;
let providerCalls = 0;
let sendImpl: () => Promise<SendResult> = async () => ({ success: true, providerMessageId: 'wamid.phase3' });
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
  await prisma.user.deleteMany({});
}

async function seedRecipient(opts?: {
  status?: string;
  providerMessageId?: string | null;
  attemptCount?: number;
  errorCode?: string | null;
  executionStatus?: string;
  updatedAt?: Date;
}): Promise<{ campaignId: string; executionId: string; recipientId: string; whatsappNumber: string }> {
  sequence += 1;
  const campaign = await prisma.campaign.create({ data: { name: `phase3 test ${sequence}` } });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: opts?.executionStatus ?? 'RUNNING',
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'phase3 test body',
    },
  });
  const recipient = await prisma.recipient.create({
    data: {
      name: `Phase3 Recipient ${sequence}`,
      whatsappNumber: `155504${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase3-test-${process.pid}-${sequence}`,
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
      ...(opts?.updatedAt ? { updatedAt: opts.updatedAt } : {}),
    },
  });
  return { campaignId: campaign.id, executionId: execution.id, recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber };
}

async function recipientRow(executionId: string, recipientId: string) {
  return prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId, recipientId } },
  });
}

async function latestInFlight(executionId: string, recipientId: string) {
  return prisma.inFlightRequest.findFirst({
    where: { executionId, recipientId },
    orderBy: { startedAt: 'desc' },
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
      workerId: 'phase3-test',
      state,
      startedAt: new Date(Date.now() - 60_000),
    },
  });
}

async function seedAdmin(): Promise<string> {
  const user = await prisma.user.create({
    data: { email: `phase3-admin-${process.pid}-${Date.now()}@test.local`, password: 'unused', role: 'ADMIN' },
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
    clearCookie() {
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

describe('Phase 3 settlement / recovery / reconciliation', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.WHATSAPP_PROVIDER = 'none';

    // Drop any module loaded before DATABASE_URL was configured so the Prisma
    // singleton (config/db) binds to this disposable temp database.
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
    campaignExecController = await import('../../controllers/campaignExecution.controller');
    authMiddleware = await import('../../middleware/auth.middleware');

    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    singletonPrisma = dbModule.prisma;
    delivery = new deliveryModule.ExecutionDeliveryService(prisma);
    worker = new workerModule.ExecutionQueueWorker({ prisma });
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    providerCalls = 0;
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.phase3' });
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

  it('success settles in-flight COMPLETED and retains the claim', async () => {
    const seeded = await seedRecipient();
    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);

    expect(result.success).toBe(true);
    expect(providerCalls).toBe(1);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(row?.providerMessageId).toBe('wamid.phase3');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count()).toBe(1);
  });

  it('401 without providerMessageId aborts to FAILED (terminal), releases claim, latches auth; resend after clear succeeds once', async () => {
    const seeded = await seedRecipient();
    sendImpl = async () => ({
      success: false,
      errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
      errorMessage: 'unauthorized',
      metaError: { httpStatus: 401 },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('PROVIDER_AUTH_FAILED');

    let row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('FAILED');
    expect(row?.attemptCount).toBe(1);
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('FAILED');
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    const latch = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(latch?.providerAuthFailed).toBe(true);

    // Latch still set: gate blocks with no provider call.
    const blocked = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(blocked.errorCode).toBe('PROVIDER_AUTH_FAILED');
    expect(providerCalls).toBe(1);

    await prisma.providerState.update({ where: { id: 'singleton' }, data: { providerAuthFailed: false } });
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.after-auth' });
    const resent = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(resent.success).toBe(true);
    expect(providerCalls).toBe(2);
    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(await prisma.recipientSendClaim.count()).toBe(1);
  });

  it('401 with providerMessageId settles UNCERTAIN/AMBIGUOUS, retains claim and latches auth', async () => {
    const seeded = await seedRecipient();
    sendImpl = async () => ({
      success: false,
      errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
      errorMessage: 'unauthorized after accept',
      providerMessageId: 'wamid.auth-late',
      metaError: { httpStatus: 401 },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(result.success).toBe(false);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('UNCERTAIN');
    expect(row?.providerMessageId).toBe('wamid.auth-late');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count()).toBe(1);
    const latch = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(latch?.providerAuthFailed).toBe(true);
  });

  it('5xx settles AMBIGUOUS with hold and claim retained; resend is blocked with no provider call', async () => {
    const seeded = await seedRecipient();
    sendImpl = async () => ({
      success: false,
      errorCode: 'WHATSAPP_SEND_FAILED',
      errorMessage: 'provider 503',
      metaError: { httpStatus: 503 },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(result.success).toBe(false);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('AMBIGUOUS');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count()).toBe(1);
    const execution = await prisma.campaignExecution.findUnique({ where: { id: seeded.executionId } });
    expect(execution?.holdReason).toBe('TRANSPORT_AMBIGUOUS');

    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.should-not-send' });
    const second = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(second.success).toBe(false);
    expect(providerCalls).toBe(1);
  });

  it('unknown 4xx is definitive FAILED, releases claim; FAILED resend then succeeds', async () => {
    const seeded = await seedRecipient();
    sendImpl = async () => ({
      success: false,
      errorCode: 'WHATSAPP_INVALID_RECIPIENT',
      errorMessage: 'invalid number',
      metaError: { httpStatus: 400 },
    });

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(result.success).toBe(false);

    let row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('FAILED');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('FAILED');
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    const execution = await prisma.campaignExecution.findUnique({ where: { id: seeded.executionId } });
    expect(execution?.holdReason).toBe('UNKNOWN_ERROR');

    // The UNKNOWN_ERROR hold blocks any resend until an operator clears it.
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.resent' });
    const heldResend = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(heldResend.success).toBe(false);
    expect(providerCalls).toBe(1);

    await prisma.campaignExecution.update({ where: { id: seeded.executionId }, data: { holdReason: null, holdAt: null } });
    const resent = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(resent.success).toBe(true);
    expect(providerCalls).toBe(2);
    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(await prisma.recipientSendClaim.count()).toBe(1);
  });

  it('thrown post-invocation error settles UNCERTAIN (no auto-retry, no throw)', async () => {
    const seeded = await seedRecipient();
    sendImpl = async () => {
      throw new Error('socket reset after write');
    };

    const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('TRANSPORT_AMBIGUOUS');

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('UNCERTAIN');
    expect(row?.errorCode).toBe('WHATSAPP_PROVIDER_UNAVAILABLE');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count()).toBe(1);
  });

  it('final pre-invocation STOP recheck aborts the claimed send: PENDING restored, attempt reversed, claim released, zero provider calls', async () => {
    const seeded = await seedRecipient();
    const delegate: any = prisma.globalStop;
    const original = delegate.findUnique;
    delegate.findUnique = async () => ({ active: true });
    try {
      const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('GLOBAL_STOP');
      expect(result.stopBatch).toBe(true);
    } finally {
      delegate.findUnique = original;
    }

    expect(providerCalls).toBe(0);
    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('PENDING');
    expect(row?.attemptCount).toBe(0);
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('FAILED');
    expect(await prisma.recipientSendClaim.count()).toBe(0);
  });

  it('deferred-promise race: stale recovery -> operator FAILED -> late success reconciles to SENT with exactly one provider call', async () => {
    const seeded = await seedRecipient();
    let resolveProvider!: (r: SendResult) => void;
    const providerPromise = new Promise<SendResult>((resolve) => {
      resolveProvider = resolve;
    });
    sendImpl = () => providerPromise;

    const sendPromise = delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    await waitFor(async () => (await recipientRow(seeded.executionId, seeded.recipientId))?.status === 'SENDING');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('IN_FLIGHT');
    expect(await prisma.recipientSendClaim.count()).toBe(1);

    // Simulate crash: parent cancelled, worker stale recovery quarantines the row.
    await prisma.campaignExecution.update({ where: { id: seeded.executionId }, data: { status: 'CANCELLED' } });
    const recovered = await worker.recoverStaleInFlight();
    expect(recovered).toBeGreaterThanOrEqual(1);
    let row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('UNCERTAIN');
    expect(row?.errorCode).toBe('STALE_IN_FLIGHT');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');

    // Operator resolves FAILED: must NOT release claim or settle in-flight FAILED.
    const adminId = await seedAdmin();
    const req: any = {
      params: { executionId: seeded.executionId, recipientId: seeded.recipientId },
      body: { decision: 'FAILED', note: 'verified not delivered in provider console' },
      session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused'), destroy(cb: () => void) { cb(); } },
      ip: '127.0.0.1',
    };
    const res = mockRes();
    await safety.resolveAmbiguous(req, res);
    expect(res.statusCode).toBe(200);
    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('FAILED');
    expect(row?.errorCode).toBe('OPERATOR_RESOLVED_FAILED');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count()).toBe(1);

    // The suspended provider promise now resolves successfully (late success).
    resolveProvider({ success: true, providerMessageId: 'wamid.late-1' });
    const result = await sendPromise;
    expect(result.success).toBe(true);
    expect(providerCalls).toBe(1);

    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('SENT');
    expect(row?.providerMessageId).toBe('wamid.late-1');
    expect(row?.errorCode).toBeNull();
    expect(row?.errorMessage).toContain('verified not delivered');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count()).toBe(1);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'LATE_SUCCESS_RECONCILED' } });
    expect(audit).toBeTruthy();
  });

  it('operator DELIVERED resolution settles COMPLETED, retains claim; second resolution is 409', async () => {
    const seeded = await seedRecipient({ status: 'UNCERTAIN', providerMessageId: 'wamid.seed', attemptCount: 1 });
    await seedClaimAndInFlight(seeded, 'AMBIGUOUS');
    const adminId = await seedAdmin();

    const req: any = {
      params: { executionId: seeded.executionId, recipientId: seeded.recipientId },
      body: { decision: 'DELIVERED', note: 'confirmed in provider console' },
      session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused'), destroy(cb: () => void) { cb(); } },
      ip: '127.0.0.1',
    };
    const res = mockRes();
    await safety.resolveAmbiguous(req, res);
    expect(res.statusCode).toBe(200);

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('DELIVERED');
    expect(row?.deliveredAt).toBeTruthy();
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count()).toBe(1);

    const res2 = mockRes();
    await safety.resolveAmbiguous(req, res2);
    expect(res2.statusCode).toBe(409);
  });

  it('stale recovery: stale SENDING -> UNCERTAIN/AMBIGUOUS once; live SENDING untouched; legacy cancelled row without in-flight recovered', async () => {
    const stale = await seedRecipient({
      status: 'SENDING',
      attemptCount: 1,
      updatedAt: new Date(Date.now() - 11 * 60_000),
    });
    await seedClaimAndInFlight(stale, 'IN_FLIGHT');

    const live = await seedRecipient({ status: 'SENDING', attemptCount: 1 });
    await seedClaimAndInFlight(live, 'IN_FLIGHT');

    const legacy = await seedRecipient({ status: 'SENDING', attemptCount: 1, executionStatus: 'CANCELLED' });

    const recovered = await worker.recoverStaleInFlight();
    expect(recovered).toBe(2);

    const staleRow = await recipientRow(stale.executionId, stale.recipientId);
    expect(staleRow?.status).toBe('UNCERTAIN');
    expect(staleRow?.errorCode).toBe('STALE_IN_FLIGHT');
    expect((await latestInFlight(stale.executionId, stale.recipientId))?.state).toBe('AMBIGUOUS');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: stale.recipientId } })).toBe(1);

    const liveRow = await recipientRow(live.executionId, live.recipientId);
    expect(liveRow?.status).toBe('SENDING');
    expect((await latestInFlight(live.executionId, live.recipientId))?.state).toBe('IN_FLIGHT');

    const legacyRow = await recipientRow(legacy.executionId, legacy.recipientId);
    expect(legacyRow?.status).toBe('UNCERTAIN');

    // Idempotent: a second recovery pass changes nothing.
    expect(await worker.recoverStaleInFlight()).toBe(0);
  });

  it('webhook FAILED from UNCERTAIN settles FAILED, retains claim; later DELIVERED is audit-preserved contradiction, status stands', async () => {
    const seeded = await seedRecipient({ status: 'UNCERTAIN', providerMessageId: 'wamid.wh1', attemptCount: 1 });
    await seedClaimAndInFlight(seeded, 'AMBIGUOUS');

    const failed = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.wh1',
      status: 'FAILED',
      errorCode: '131047',
      errorMessage: 'undelivered',
    });
    expect(failed.updated).toBe(true);
    expect(failed.newStatus).toBe('FAILED');

    let row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('FAILED');
    expect(row?.webhookErrorCode).toBe('131047');
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('FAILED');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);

    const delivered = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.wh1',
      status: 'DELIVERED',
    });
    expect(delivered.updated).toBe(false);
    row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('FAILED');
    const audit = await prisma.auditLog.findFirst({ where: { action: 'WEBHOOK_CONTRADICTORY_EVIDENCE' } });
    expect(audit).toBeTruthy();
    expect(audit?.metadata).toContain('wamid.wh1');
  });

  it('webhook DELIVERED from UNCERTAIN settles COMPLETED and retains claim', async () => {
    const seeded = await seedRecipient({ status: 'UNCERTAIN', providerMessageId: 'wamid.wh2', attemptCount: 1 });
    await seedClaimAndInFlight(seeded, 'AMBIGUOUS');

    const result = await webhook.updateRecipientStatus(seeded.executionId, seeded.recipientId, {
      providerMessageId: 'wamid.wh2',
      status: 'DELIVERED',
    });
    expect(result.updated).toBe(true);
    expect(result.newStatus).toBe('DELIVERED');

    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('DELIVERED');
    expect(row?.deliveredAt).toBeTruthy();
    expect((await latestInFlight(seeded.executionId, seeded.recipientId))?.state).toBe('COMPLETED');
    expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(1);
  });

  it('manual send controller rejects UNCERTAIN recipient with 409 and zero provider calls', async () => {
    const seeded = await seedRecipient({ status: 'UNCERTAIN', attemptCount: 1 });
    const req: any = {
      params: { id: seeded.campaignId, executionRecipientId: `${seeded.executionId}:${seeded.recipientId}` },
      body: {},
      session: { userId: 'unused' },
      ip: '127.0.0.1',
    };
    const res = mockRes();
    await campaignExecController.sendExecutionRecipient(req, res);
    expect(res.statusCode).toBe(409);
    expect(providerCalls).toBe(0);
  });

  it('requireRole(ADMIN, PRO) allows PRO and denies other roles', async () => {
    const pro = await prisma.user.create({
      data: { email: `phase3-pro-${process.pid}-${Date.now()}@test.local`, password: 'unused', role: 'PRO' },
    });
    const viewer = await prisma.user.create({
      data: { email: `phase3-viewer-${process.pid}-${Date.now()}@test.local`, password: 'unused', role: 'VIEWER' },
    });
    const guard = authMiddleware.requireRole('ADMIN' as any, 'PRO' as any);

    let nextCalled = false;
    await guard({ session: { userId: pro.id, passwordFingerprint: passwordFingerprint('unused'), destroy(cb: () => void) { cb(); } } } as any, mockRes(), (() => {
      nextCalled = true;
    }) as any);
    expect(nextCalled).toBe(true);

    const deniedRes = mockRes();
    let deniedNext = false;
    await guard({ session: { userId: viewer.id, passwordFingerprint: passwordFingerprint('unused'), destroy(cb: () => void) { cb(); } } } as any, deniedRes, (() => {
      deniedNext = true;
    }) as any);
    expect(deniedNext).toBe(false);
    expect(deniedRes.statusCode).toBe(403);
  });
});
