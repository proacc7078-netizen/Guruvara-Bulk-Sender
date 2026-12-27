/**
 * Phase 4.3 — Global STOP lifecycle (D4).
 *
 * STOPPING must transition to STOPPED exactly when the last IN_FLIGHT
 * operation settles — through every settlement path (delivery success /
 * definitive / uncertain / abort, stale recovery, operator resolution,
 * webhook reconciliation, late success) — and never while another
 * operation remains in flight. STOPPED must never deactivate STOP
 * (active stays true until an ADMIN clears it).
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
type GlobalStopModule = typeof import('../globalStop.service');
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;
type DbModule = typeof import('../../config/db');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `globalStopLifecycle-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let delivery: InstanceType<DeliveryModule['ExecutionDeliveryService']>;
let WorkerCtor: WorkerModule['ExecutionQueueWorker'];
let worker: InstanceType<WorkerModule['ExecutionQueueWorker']>;
let safety: SafetyModule;
let webhook: WebhookModule;
let globalStop: GlobalStopModule;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let singletonPrisma: DbModule['prisma'];

let sequence = 0;
let providerCalls = 0;
let sendImpl: (to: string) => Promise<SendResult> = async () => ({ success: true, providerMessageId: 'wamid.stop' });
const fakeAdapter: any = {
  sendText: async (to: string) => {
    providerCalls += 1;
    return sendImpl(to);
  },
  sendMedia: async (to: string) => {
    providerCalls += 1;
    return sendImpl(to);
  },
  getStatus: async () => 'CONNECTED',
  verifyConnection: async () => ({ verified: true, reason: 'VERIFIED', message: 'ok' }),
  getConfigSummary: () => ({ provider: 'fake' }),
};

function deferredSend() {
  let resolve!: (r: SendResult) => void;
  const promise = new Promise<SendResult>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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
  updatedAt?: Date;
}): Promise<{ campaignId: string; executionId: string; recipientId: string; whatsappNumber: string }> {
  sequence += 1;
  const campaign = await prisma.campaign.create({ data: { name: `stopLifecycle test ${sequence}` } });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'stopLifecycle test body',
    },
  });
  const recipient = await prisma.recipient.create({
    data: {
      name: `Stop Lifecycle Recipient ${sequence}`,
      whatsappNumber: `155509${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `stopLifecycle-test-${process.pid}-${sequence}`,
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
      attemptCount: opts?.attemptCount ?? 0,
      ...(opts?.updatedAt ? { updatedAt: opts.updatedAt } : {}),
    },
  });
  return { campaignId: campaign.id, executionId: execution.id, recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber };
}

async function seedClaimAndInFlight(seeded: { campaignId: string; executionId: string; recipientId: string }, state: string) {
  await prisma.recipientSendClaim.create({
    data: { campaignId: seeded.campaignId, recipientId: seeded.recipientId, executionId: seeded.executionId },
  });
  await prisma.inFlightRequest.create({
    data: {
      executionId: seeded.executionId,
      recipientId: seeded.recipientId,
      workerId: 'stopLifecycle-test',
      state,
      startedAt: new Date(Date.now() - 60_000),
    },
  });
}

async function setStopRow(state: string) {
  await prisma.globalStop.upsert({
    where: { id: 'singleton' },
    update: { active: true, state },
    create: { id: 'singleton', active: true, state },
  });
}

async function stopRow() {
  return prisma.globalStop.findUnique({ where: { id: 'singleton' } });
}

async function recipientRow(executionId: string, recipientId: string) {
  return prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId, recipientId } },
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

describe('Phase 4.3 global STOP lifecycle', () => {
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
    globalStop = await import('../globalStop.service');

    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    singletonPrisma = dbModule.prisma;
    delivery = new deliveryModule.ExecutionDeliveryService(prisma);
    WorkerCtor = workerModule.ExecutionQueueWorker;
    worker = new WorkerCtor({ prisma });
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    providerCalls = 0;
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.stop' });
    registry.getAdapter = () => fakeAdapter;
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    if (singletonPrisma) await singletonPrisma.$disconnect();
    if (prisma) await prisma.$disconnect();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${databasePath}${suffix}`, { force: true });
      } catch {
        /* temp file may linger briefly under Windows locks; harmless */
      }
    }
  });

  it('STOP requested with zero in-flight operations goes straight to STOPPED (and stays active)', async () => {
    await globalStop.requestGlobalStop('phase4.3 test');
    const row = await stopRow();
    expect(row?.state).toBe('STOPPED');
    expect(row?.active).toBe(true);

    // Re-requesting is idempotent and never regresses.
    await globalStop.requestGlobalStop('phase4.3 test again');
    expect((await stopRow())?.state).toBe('STOPPED');
    expect((await stopRow())?.active).toBe(true);
  });

  it('STOP requested with one in-flight operation stays STOPPING', async () => {
    const seeded = await seedRecipient({ status: 'SENDING', attemptCount: 1 });
    await seedClaimAndInFlight(seeded, 'IN_FLIGHT');

    await globalStop.requestGlobalStop('phase4.3 test');
    const row = await stopRow();
    expect(row?.state).toBe('STOPPING');
    expect(row?.active).toBe(true);
  });

  it('last in-flight operation completing transitions STOPPING -> STOPPED (live deferred send)', async () => {
    const seeded = await seedRecipient();
    const deferred = deferredSend();
    sendImpl = () => deferred.promise;

    const sendPromise = delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    await waitFor(async () => (await recipientRow(seeded.executionId, seeded.recipientId))?.status === 'SENDING');

    await globalStop.requestGlobalStop('phase4.3 test');
    expect((await stopRow())?.state).toBe('STOPPING');

    deferred.resolve({ success: true, providerMessageId: 'wamid.stop-live' });
    const result = await sendPromise;
    expect(result.success).toBe(true);

    const row = await stopRow();
    expect(row?.state).toBe('STOPPED');
    expect(row?.active).toBe(true);
  });

  it('multiple in-flight operations remain STOPPING until the last one settles', async () => {
    const a = await seedRecipient();
    const b = await seedRecipient();
    const deferreds = new Map<string, ReturnType<typeof deferredSend>>();
    deferreds.set(a.whatsappNumber, deferredSend());
    deferreds.set(b.whatsappNumber, deferredSend());
    sendImpl = (to) => deferreds.get(to)!.promise;

    const sendA = delivery.sendExecutionRecipient(`${a.executionId}:${a.recipientId}`);
    const sendB = delivery.sendExecutionRecipient(`${b.executionId}:${b.recipientId}`);
    await waitFor(async () =>
      [a, b].every(async (s) => (await recipientRow(s.executionId, s.recipientId))?.status === 'SENDING')
    );
    await waitFor(async () => (await prisma.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } })) === 2);

    await globalStop.requestGlobalStop('phase4.3 test');
    expect((await stopRow())?.state).toBe('STOPPING');

    deferreds.get(a.whatsappNumber)!.resolve({ success: true, providerMessageId: 'wamid.stop-a' });
    expect((await sendA).success).toBe(true);
    // B is still in flight: must remain STOPPING.
    expect((await stopRow())?.state).toBe('STOPPING');

    deferreds.get(b.whatsappNumber)!.resolve({ success: true, providerMessageId: 'wamid.stop-b' });
    expect((await sendB).success).toBe(true);
    expect((await stopRow())?.state).toBe('STOPPED');
    expect(providerCalls).toBe(2);
  });

  it('one operation becoming AMBIGUOUS (5xx) does not stop STOPPING while another remains active', async () => {
    const a = await seedRecipient();
    const b = await seedRecipient();
    const deferreds = new Map<string, ReturnType<typeof deferredSend>>();
    deferreds.set(a.whatsappNumber, deferredSend());
    deferreds.set(b.whatsappNumber, deferredSend());
    sendImpl = (to) => deferreds.get(to)!.promise;

    const sendA = delivery.sendExecutionRecipient(`${a.executionId}:${a.recipientId}`);
    const sendB = delivery.sendExecutionRecipient(`${b.executionId}:${b.recipientId}`);
    await waitFor(async () => (await prisma.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } })) === 2);

    await globalStop.requestGlobalStop('phase4.3 test');
    expect((await stopRow())?.state).toBe('STOPPING');

    deferreds.get(a.whatsappNumber)!.resolve({
      success: false,
      errorCode: 'WHATSAPP_SEND_FAILED',
      errorMessage: 'provider 503',
      metaError: { httpStatus: 503 },
    });
    const resultA = await sendA;
    expect(resultA.success).toBe(false);
    expect((await recipientRow(a.executionId, a.recipientId))?.status).toBe('AMBIGUOUS');
    // A settled AMBIGUOUS, B still IN_FLIGHT.
    expect((await stopRow())?.state).toBe('STOPPING');

    deferreds.get(b.whatsappNumber)!.resolve({ success: true, providerMessageId: 'wamid.stop-b2' });
    expect((await sendB).success).toBe(true);
    expect((await stopRow())?.state).toBe('STOPPED');
  });

  it('concurrent settlement attempts settle exactly once and transition STOPPED exactly once', async () => {
    const seeded = await seedRecipient({ status: 'SENDING', attemptCount: 1 });
    await seedClaimAndInFlight(seeded, 'IN_FLIGHT');
    await setStopRow('STOPPING');

    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        prisma.$transaction((tx) => globalStop.settleInFlightInTx(tx, seeded.executionId, seeded.recipientId, 'COMPLETED'))
      )
    );
    expect(attempts.reduce((sum, c) => sum + c, 0)).toBe(1);

    const row = await stopRow();
    expect(row?.state).toBe('STOPPED');
    expect(row?.active).toBe(true);
    const inFlights = await prisma.inFlightRequest.findMany({ where: { executionId: seeded.executionId } });
    expect(inFlights).toHaveLength(1);
    expect(inFlights[0].state).toBe('COMPLETED');
  });

  it('repeated settlement calls are idempotent and never deactivate STOP', async () => {
    const seeded = await seedRecipient({ status: 'SENDING', attemptCount: 1 });
    await seedClaimAndInFlight(seeded, 'IN_FLIGHT');
    await setStopRow('STOPPING');

    await prisma.$transaction((tx) => globalStop.settleInFlightInTx(tx, seeded.executionId, seeded.recipientId, 'FAILED'));
    expect((await stopRow())?.state).toBe('STOPPED');

    for (let i = 0; i < 3; i++) {
      const state = await globalStop.settleGlobalStopIfComplete();
      expect(state).toBe('STOPPED');
      await prisma.$transaction((tx) =>
        globalStop.settleInFlightInTx(tx, seeded.executionId, seeded.recipientId, 'FAILED')
      );
      const row = await stopRow();
      expect(row?.state).toBe('STOPPED');
      expect(row?.active).toBe(true);
    }
  });

  it('stale recovery settles STOPPED; restart sweep settles a STOPPING row left with zero in-flight', async () => {
    const stale = await seedRecipient({
      status: 'SENDING',
      attemptCount: 1,
      updatedAt: new Date(Date.now() - 11 * 60_000),
    });
    await seedClaimAndInFlight(stale, 'IN_FLIGHT');
    await setStopRow('STOPPING');

    const recovered = await worker.recoverStaleInFlight();
    expect(recovered).toBe(1);
    expect((await recipientRow(stale.executionId, stale.recipientId))?.status).toBe('UNCERTAIN');
    expect((await stopRow())?.state).toBe('STOPPED');

    // Simulate a restart finding STOPPING with no IN_FLIGHT rows at all
    // (e.g. settled by older code): the worker cycle backstop reconciles.
    await setStopRow('STOPPING');
    const restartedWorker = new WorkerCtor({ prisma });
    await restartedWorker.processCycle();
    const row = await stopRow();
    expect(row?.state).toBe('STOPPED');
    expect(row?.active).toBe(true);
  });

  it('webhook reconciliation of one recipient does not mark STOPPED while another remains in flight', async () => {
    const a = await seedRecipient({ status: 'UNCERTAIN', providerMessageId: 'wamid.stop-wh-a', attemptCount: 1 });
    await seedClaimAndInFlight(a, 'AMBIGUOUS');
    const b = await seedRecipient({
      status: 'SENDING',
      attemptCount: 1,
      updatedAt: new Date(Date.now() - 11 * 60_000),
    });
    await seedClaimAndInFlight(b, 'IN_FLIGHT');
    await setStopRow('STOPPING');

    const updated = await webhook.updateRecipientStatus(a.executionId, a.recipientId, {
      providerMessageId: 'wamid.stop-wh-a',
      status: 'DELIVERED',
    });
    expect(updated.updated).toBe(true);
    expect((await recipientRow(a.executionId, a.recipientId))?.status).toBe('DELIVERED');
    // B is still IN_FLIGHT: STOPPING must hold.
    expect((await stopRow())?.state).toBe('STOPPING');

    await worker.recoverStaleInFlight();
    expect((await recipientRow(b.executionId, b.recipientId))?.status).toBe('UNCERTAIN');
    expect((await stopRow())?.state).toBe('STOPPED');
  });

  it('late success after recovery + operator FAILED leaves STOPPED intact and active', async () => {
    const seeded = await seedRecipient();
    const deferred = deferredSend();
    sendImpl = () => deferred.promise;

    const sendPromise = delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
    await waitFor(async () => (await recipientRow(seeded.executionId, seeded.recipientId))?.status === 'SENDING');

    await globalStop.requestGlobalStop('phase4.3 test');
    expect((await stopRow())?.state).toBe('STOPPING');

    await prisma.campaignExecution.update({ where: { id: seeded.executionId }, data: { status: 'CANCELLED' } });
    await worker.recoverStaleInFlight();
    // AMBIGUOUS settlement with zero remaining IN_FLIGHT -> STOPPED.
    expect((await stopRow())?.state).toBe('STOPPED');

    const admin = await prisma.user.create({
      data: { email: `stop-admin-${process.pid}-${Date.now()}@test.local`, password: 'unused', role: 'ADMIN' },
    });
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
    await safety.resolveAmbiguous(
      {
        params: { executionId: seeded.executionId, recipientId: seeded.recipientId },
        body: { decision: 'FAILED', note: 'verified not delivered in provider console' },
        session: { userId: admin.id, passwordFingerprint: passwordFingerprint('unused') },
        ip: '127.0.0.1',
      } as any,
      res
    );
    expect(res.statusCode).toBe(200);
    expect((await stopRow())?.state).toBe('STOPPED');
    expect((await stopRow())?.active).toBe(true);

    deferred.resolve({ success: true, providerMessageId: 'wamid.stop-late' });
    const result = await sendPromise;
    expect(result.success).toBe(true);
    expect(providerCalls).toBe(1);
    expect((await recipientRow(seeded.executionId, seeded.recipientId))?.status).toBe('SENT');

    const row = await stopRow();
    expect(row?.state).toBe('STOPPED');
    expect(row?.active).toBe(true);
  });
});
