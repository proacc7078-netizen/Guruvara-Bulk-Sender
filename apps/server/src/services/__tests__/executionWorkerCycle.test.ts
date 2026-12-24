/**
 * Phase 4.1 P0 — ExecutionQueueWorker cycle behaviour.
 *
 * Tests only; no production code is changed. Expected behaviour is pinned
 * to the Phase 4 audit design intent, so a failure reproduced here is a
 * confirmed defect rather than a test bug:
 * - Under global STOP the worker must make NO provider calls at all
 *   (message sends AND session-health verification).
 * - STOP landing between recipients must stop the batch after the
 *   in-flight recipient settles.
 * - An unhealthy session must pause the execution before any send.
 * - 409 must be a definitive retry (PENDING + cooldown), never a
 *   recipient failure, and must recover automatically after cooldown.
 * - Sending is strictly sequential; future-scheduled executions never send.
 *
 * Isolated temp SQLite (prisma db push), fake adapter via the registry
 * seam, WHATSAPP_PROVIDER=none fail-safe.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { SendResult } from '../whatsapp/types';

type WorkerModule = typeof import('../executionQueueWorker');
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `executionWorkerCycle-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let worker: InstanceType<WorkerModule['ExecutionQueueWorker']>;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];

let sequence = 0;
let sendCalls: string[] = [];
let verifyCalls = 0;
let activeSends = 0;
let maxActiveSends = 0;
let sendImpl: (to: string) => Promise<SendResult> = async () => ({ success: true, providerMessageId: 'wamid.cycle' });
let verifyImpl: () => Promise<any> = async () => ({ verified: true, reason: 'VERIFIED', message: 'ok' });

const fakeAdapter: any = {
  sendText: async (to: string) => {
    sendCalls.push(to);
    activeSends += 1;
    maxActiveSends = Math.max(maxActiveSends, activeSends);
    try {
      return await sendImpl(to);
    } finally {
      activeSends -= 1;
    }
  },
  sendMedia: async (to: string) => {
    sendCalls.push(to);
    activeSends += 1;
    maxActiveSends = Math.max(maxActiveSends, activeSends);
    try {
      return await sendImpl(to);
    } finally {
      activeSends -= 1;
    }
  },
  verifyConnection: async () => {
    verifyCalls += 1;
    return verifyImpl();
  },
  getStatus: async () => 'CONNECTED',
  getConfigSummary: () => ({ provider: 'fake' }),
};

async function resetDatabase(): Promise<void> {
  await prisma.recipientSendClaim.deleteMany({});
  await prisma.inFlightRequest.deleteMany({});
  await prisma.recipientSuppression.deleteMany({});
  await prisma.globalStop.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaignSchedule.deleteMany({});
  await prisma.recipientTag.deleteMany({});
  await prisma.campaignExecutionRecipient.deleteMany({});
  await prisma.campaignExecution.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.recipient.deleteMany({});
  await prisma.providerState.deleteMany({});
  await prisma.auditLog.deleteMany({});
}

async function seedExecution(opts: { count: number; scheduledAt?: Date }): Promise<{
  executionId: string;
  recipients: Array<{ recipientId: string; whatsappNumber: string }>;
}> {
  sequence += 1;
  const campaign = await prisma.campaign.create({ data: { name: `workerCycle test ${sequence}` } });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: opts.scheduledAt ?? new Date(Date.now() - 1000),
      messageBody: 'workerCycle test body',
    },
  });
  const recipients: Array<{ recipientId: string; whatsappNumber: string }> = [];
  for (let i = 0; i < opts.count; i++) {
    sequence += 1;
    const recipient = await prisma.recipient.create({
      data: {
        name: `Worker Cycle Recipient ${sequence}`,
        whatsappNumber: `155506${String(sequence).padStart(4, '0')}`,
        normalizedPhone: `workerCycle-test-${process.pid}-${sequence}`,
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
        status: 'PENDING',
      },
    });
    recipients.push({ recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber });
  }
  return { executionId: execution.id, recipients };
}

async function recipientRows(executionId: string) {
  return prisma.campaignExecutionRecipient.findMany({ where: { executionId } });
}

async function setGlobalStop(active: boolean): Promise<void> {
  await prisma.globalStop.upsert({
    where: { id: 'singleton' },
    update: { active, state: active ? 'STOPPED' : 'CLEARED' },
    create: { id: 'singleton', active, state: active ? 'STOPPED' : 'CLEARED' },
  });
}

describe('Phase 4.1 worker cycle', () => {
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
      { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' }
    );

    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    const workerModule: WorkerModule = await import('../executionQueueWorker');
    const whatsappModule = await import('../whatsapp');
    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    worker = new workerModule.ExecutionQueueWorker({ prisma });
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    sendCalls = [];
    verifyCalls = 0;
    activeSends = 0;
    maxActiveSends = 0;
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.cycle' });
    verifyImpl = async () => ({ verified: true, reason: 'VERIFIED', message: 'ok' });
    registry.getAdapter = () => fakeAdapter;
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    if (prisma) await prisma.$disconnect();
    // The worker imports the webhook service, which loads the singleton
    // prisma client against the same test DB; disconnect it too or the
    // temp file stays locked on Windows.
    try {
      const dbModule = await import('../../config/db');
      await dbModule.prisma.$disconnect();
    } catch {
      /* singleton may not have been loaded */
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${databasePath}${suffix}`, { force: true });
      } catch {
        /* temp file may linger briefly under Windows locks; harmless */
      }
    }
  });

  it('under global STOP: zero message sends, recipients untouched, and zero session-health provider calls', async () => {
    const seeded = await seedExecution({ count: 2 });
    await setGlobalStop(true);

    await worker.processCycle();

    expect(sendCalls).toHaveLength(0);
    const rows = await recipientRows(seeded.executionId);
    expect(rows.every((r) => r.status === 'PENDING' && r.attemptCount === 0)).toBe(true);
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    // Ideal: no provider call of any kind begins once STOP is observed.
    expect(verifyCalls).toBe(0);
  });

  it('STOP activated between recipients stops the batch after the in-flight recipient settles SENT', async () => {
    const seeded = await seedExecution({ count: 3 });
    let first = true;
    sendImpl = async () => {
      if (first) {
        first = false;
        await setGlobalStop(true);
      }
      return { success: true, providerMessageId: 'wamid.cycle' };
    };

    await worker.processCycle();

    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]).toBe(seeded.recipients[0].whatsappNumber);
    const rows = await recipientRows(seeded.executionId);
    const sent = rows.filter((r) => r.status === 'SENT');
    const pending = rows.filter((r) => r.status === 'PENDING');
    expect(sent).toHaveLength(1);
    expect(pending).toHaveLength(2);
    expect(pending.every((r) => r.attemptCount === 0)).toBe(true);
    const execution = await prisma.campaignExecution.findUnique({ where: { id: seeded.executionId } });
    expect(execution?.status).toBe('RUNNING');
  });

  it('unhealthy provider session before a batch pauses the execution and sends nothing', async () => {
    const seeded = await seedExecution({ count: 2 });
    verifyImpl = async () => ({ verified: false, reason: 'API_ERROR', message: 'session down', httpStatus: 503 });

    await worker.processCycle();

    expect(verifyCalls).toBe(1);
    expect(sendCalls).toHaveLength(0);
    const execution = await prisma.campaignExecution.findUnique({ where: { id: seeded.executionId } });
    expect(execution?.status).toBe('PAUSED');
    const rows = await recipientRows(seeded.executionId);
    expect(rows.every((r) => r.status === 'PENDING' && r.attemptCount === 0)).toBe(true);

    // A later cycle must not send either while PAUSED.
    await worker.processCycle();
    expect(sendCalls).toHaveLength(0);
  });

  it('409 is a definitive retry with cooldown (never a recipient failure) and recovers after cooldown expiry', async () => {
    const seeded = await seedExecution({ count: 1 });
    sendImpl = async () => ({
      success: false,
      errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
      errorMessage: 'session not ready',
      metaError: { httpStatus: 409 },
    });

    await worker.processCycle();

    expect(sendCalls).toHaveLength(1);
    let rows = await recipientRows(seeded.executionId);
    expect(rows[0].status).toBe('PENDING');
    expect(rows[0].attemptCount).toBe(1);
    expect(rows[0].nextAttemptAt).toBeTruthy();
    expect(await prisma.recipientSendClaim.count()).toBe(0);
    const inFlights = await prisma.inFlightRequest.findMany({ where: { executionId: seeded.executionId } });
    expect(inFlights[0].state).toBe('FAILED');
    const providerState = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(providerState?.cooldownReason).toBe('409');
    const execution = await prisma.campaignExecution.findUnique({ where: { id: seeded.executionId } });
    expect(execution?.status).toBe('RUNNING');

    // Immediate next cycle is held by the active cooldown: no new provider call.
    await worker.processCycle();
    expect(sendCalls).toHaveLength(1);

    // Simulate cooldown + retry time passing.
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { cooldownExpiresAt: new Date(Date.now() - 1000) },
    });
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: seeded.executionId },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.after-409' });

    await worker.processCycle();

    expect(sendCalls).toHaveLength(2);
    rows = await recipientRows(seeded.executionId);
    expect(rows[0].status).toBe('SENT');
    expect(rows[0].providerMessageId).toBe('wamid.after-409');
  });

  it('sending is strictly sequential: never more than one provider call in flight', async () => {
    const seeded = await seedExecution({ count: 3 });
    sendImpl = async (to) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { success: true, providerMessageId: `wamid.seq-${to}` };
    };

    await worker.processCycle();

    expect(sendCalls).toHaveLength(3);
    expect(new Set(sendCalls).size).toBe(3);
    expect(maxActiveSends).toBe(1);
    const rows = await recipientRows(seeded.executionId);
    expect(rows.every((r) => r.status === 'SENT')).toBe(true);
  });

  it('future-scheduled execution sends nothing and consumes no attempts', async () => {
    const seeded = await seedExecution({
      count: 2,
      scheduledAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    await worker.processCycle();

    expect(sendCalls).toHaveLength(0);
    expect(verifyCalls).toBe(0);
    const rows = await recipientRows(seeded.executionId);
    expect(rows.every((r) => r.status === 'PENDING' && r.attemptCount === 0)).toBe(true);
    const execution = await prisma.campaignExecution.findUnique({ where: { id: seeded.executionId } });
    expect(execution?.status).toBe('RUNNING');
  });
});
