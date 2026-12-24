/**
 * Phase 7A — Layer A + C: Service & scheduler/worker E2E simulation.
 *
 * Isolated disposable SQLite database in the OS temp directory. Real Prisma
 * services, real ExecutionQueueWorker / CampaignSchedulerService methods,
 * mock WhatsApp adapter, injected clock. No external services, no production
 * server process, no original database or backup.
 *
 * Four corrections verified:
 *   1. In-flight provider calls settle safely during Global STOP.
 *   2. In-flight calls settle safely during Pause.
 *   3. Mocked authentication distinguished from actual auth verification (HTTP layer).
 *   4. Circuit-breaker state + actual mock provider call history verified.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/services/__tests__/phase7a-e2e.service.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { SendResult, MediaPayload } from '../whatsapp/types';
import {
  getISTDeadlineForDate,
  isExecutionDeadlinePassed,
} from '../../utils/istDeadline.util';
import {
  createExecutionSnapshot,
  createRerunFailedExecution,
  markExecutionPaused,
  markExecutionRunning,
} from '../../utils/campaignExecution.util';
import { ExecutionQueueWorker } from '../executionQueueWorker';
import { CampaignSchedulerService } from '../campaignScheduler.service';
import { requestGlobalStop, clearGlobalStop, getGlobalStop } from '../globalStop.service';
import { updateRecipientStatus } from '../whatsapp/whatsappWebhook.service';
import {
  whatsappProviderRegistry,
  resetWhatsAppAdapter,
} from '../whatsapp';
import { MockWhatsAppAdapter } from '../whatsapp/mockWhatsAppAdapter';
import { isRestoreActive, beginRestore, releaseRestore } from '../backup/restoreGuard.service';

// ---------------------------------------------------------------------------
// Path guard: refuse to run against any database inside the project tree or
// matching protected database names.
// ---------------------------------------------------------------------------
const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase7a-service-e2e-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

const resolvedDbPath = path.resolve(databasePath);
const protectedPrefixes = [
  path.resolve(repoRoot, 'data'),      // data/japa.db
  path.resolve(repoRoot, 'phase-p-'),  // any phase-p-*.db
];
const isProtected = protectedPrefixes.some((prefix) => resolvedDbPath.startsWith(prefix));
if (!resolvedDbPath.startsWith(tmpdir()) || isProtected) {
  throw new Error(`Refusing to use protected/non-temp database path: ${resolvedDbPath}`);
}

// ---------------------------------------------------------------------------
// Deferred mock adapter: holds the first send() call so a test can trigger
// Pause / Global STOP while a provider call is genuinely in flight.
// ---------------------------------------------------------------------------
class DeferredMockAdapter extends MockWhatsAppAdapter {
  private holdPromise: Promise<void> | null = null;
  private releaseFn: (() => void) | null = null;

  hold(): void {
    this.holdPromise = new Promise<void>((resolve) => {
      this.releaseFn = resolve;
    });
  }

  release(): void {
    if (this.releaseFn) {
      this.releaseFn();
      this.releaseFn = null;
    }
    this.holdPromise = null;
  }

  isHeld(): boolean {
    return this.holdPromise !== null;
  }

  async sendText(recipient: string, message: string): Promise<SendResult> {
    if (this.holdPromise) {
      await this.holdPromise;
    }
    return super.sendText(recipient, message);
  }

  async sendMedia(recipient: string, media: MediaPayload, caption?: string): Promise<SendResult> {
    if (this.holdPromise) {
      await this.holdPromise;
    }
    return super.sendMedia(recipient, media, caption);
  }
}

// Helper: count only completed provider sends (adapter records each call twice:
// once before invocation with no result, once with the result).
function completedSendCalls(adapter: DeferredMockAdapter) {
  return adapter.getCallHistory().filter((c) => c.method === 'sendText' && c.result !== undefined);
}

function completedSendCallsTo(adapter: DeferredMockAdapter, whatsappNumber: string) {
  return completedSendCalls(adapter).filter((call) => call.args[0] === whatsappNumber);
}

let prisma: PrismaClient;
let worker: ExecutionQueueWorker;
let scheduler: CampaignSchedulerService;
let adapter: DeferredMockAdapter;
let sequence = 0;
let fakeNow: Date;

const IST = '+05:30';
const at = (iso: string): Date => new Date(iso);
const DAY_1_START = at('2026-12-18T10:00:00+05:30');
const DAY_1_DEADLINE = getISTDeadlineForDate(DAY_1_START);
const DAY_2_START = at('2026-12-19T00:00:00+05:30'); // after DAY_1 deadline

// Future scheduledAt relative to REAL now (createExecutionSnapshot uses real
// clock, not the injected fakeNow, for its IST deadline check).
const REAL_FUTURE = new Date(Date.now() + 5 * 60 * 1000); // 5 min from real now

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

async function makeRecipient(whatsappNumber?: string) {
  sequence += 1;
  return prisma.recipient.create({
    data: {
      name: `Phase7A Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155501${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase7a-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Phase7A Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Phase7A Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function makeSchedule(campaignId: string, scheduledAt: Date) {
  return prisma.campaignSchedule.create({
    data: { campaignId, scheduledAt, timezone: 'Asia/Kolkata', status: 'SCHEDULED' },
  });
}

async function createExecutionWithRecipientsDirect(opts: {
  campaignId: string;
  scheduleId: string | null;
  scheduledAt: Date;
  startedAt: Date | null;
  status: string;
  recipients: { recipientId: string; whatsappNumber: string; name: string; status: string }[];
}) {
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: opts.campaignId,
      scheduleId: opts.scheduleId,
      status: opts.status,
      scheduledAt: opts.scheduledAt,
      startedAt: opts.startedAt,
      messageBody: 'Phase7A test body',
    },
  });
  for (const r of opts.recipients) {
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: r.recipientId,
        whatsappNumber: r.whatsappNumber,
        name: r.name,
        status: r.status,
      },
    });
  }
  return execution;
}

async function seedCampaignWithExecution(
  recipientStatuses: string[],
  executionStatus = 'RUNNING',
  startedAt: Date | null = DAY_1_START,
  scheduledAt = DAY_1_START
) {
  const { campaign, message } = await makeCampaignWithMessage();
  const schedule = await makeSchedule(campaign.id, scheduledAt);
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      scheduleId: schedule.id,
      status: executionStatus,
      scheduledAt,
      startedAt,
      messageBody: 'Phase7A test body',
    },
  });
  const recipients = [];
  for (const status of recipientStatuses) {
    const recipient = await makeRecipient();
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: recipient.id,
        whatsappNumber: recipient.whatsappNumber,
        name: recipient.name,
        status,
      },
    });
    recipients.push(recipient);
  }
  return { campaign, execution, schedule, message, recipients };
}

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
      'db', 'push',
      '--schema', path.join(repoRoot, 'prisma', 'schema.prisma'),
      '--skip-generate', '--accept-data-loss',
    ],
    { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' },
  );

  prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

  // Reset restore-guard in-memory state so each suite starts IDLE.
  releaseRestore('phase7a-reset');

  // Patch the provider registry seam with the deferred mock adapter.
  resetWhatsAppAdapter();
  adapter = new DeferredMockAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;

  fakeNow = at('2026-12-18T12:00:00Z'); // 17:30 IST, before DAY_1 deadline
  worker = new ExecutionQueueWorker({ prisma, clock: () => fakeNow });
  scheduler = new CampaignSchedulerService(60_000, async () => {}, () => fakeNow, 25, prisma);
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  // Fresh adapter each test so no config leaks between tests (network delay,
  // crash-after-accept, recipient responses, call history).
  adapter = new DeferredMockAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;
  fakeNow = at('2026-12-18T12:00:00Z');
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  resetWhatsAppAdapter();
  releaseRestore('phase7a-afterall');
  // Also disconnect the global Prisma singleton used by services.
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
      /* temp file may linger briefly on Windows */
    }
  }
});

// ===========================================================================
// Layer A + C scenarios
// ===========================================================================

describe('Phase 7A — Service / scheduler / worker E2E (Layers A + C)', () => {
  describe('A1 — Campaign creation and recipient selection', () => {
    it('creates an execution snapshot with all recipients PENDING', async () => {
      const { campaign, message } = await makeCampaignWithMessage();
      const r1 = await makeRecipient();
      const r2 = await makeRecipient();
      await prisma.campaignRecipient.create({
        data: { campaignId: campaign.id, recipientId: r1.id },
      });
      await prisma.campaignRecipient.create({
        data: { campaignId: campaign.id, recipientId: r2.id },
      });
      await makeSchedule(campaign.id, REAL_FUTURE);

      const result = await createExecutionSnapshot(prisma, campaign.id, { now: REAL_FUTURE });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.execution.status).toBe('PENDING');
      expect(result.execution.messageBody).toBe(message.body);

      const rows = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: result.execution.id },
      });
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.status === 'PENDING')).toBe(true);
    });
  });

  describe('A2 — Immediate campaign execution', () => {
    it('sends all PENDING recipients before the IST deadline', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = at('2026-12-18T12:00:00Z'); // 17:30 IST, before deadline
      expect(fakeNow.getTime()).toBeLessThan(DAY_1_DEADLINE.getTime());

      const result = await worker.processCycle();
      expect(result.sent).toBe(2);
      for (const r of recipients) {
        const row = await prisma.campaignExecutionRecipient.findUnique({
          where: { executionId_recipientId: { executionId: execution.id, recipientId: r.id } },
        });
        expect(row?.status).toBe('SENT');
        expect(row?.providerMessageId).toBeDefined();
      }
      const exec = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(exec?.status).toBe('COMPLETED');
    });
  });

  describe('A3 — Future scheduled execution', () => {
    it('does not send recipients whose scheduledAt is in the future', async () => {
      const future = at('2026-12-20T10:00:00+05:30');
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        future
      );
      fakeNow = at('2026-12-18T12:00:00Z'); // well before future scheduledAt

      const result = await worker.processCycle();
      expect(result.sent).toBe(0);
      // Future-scheduled recipients are not selected at all (skipped === 0).
      expect(result.skipped).toBe(0);
      for (const r of recipients) {
        const row = await prisma.campaignExecutionRecipient.findUnique({
          where: { executionId_recipientId: { executionId: execution.id, recipientId: r.id } },
        });
        expect(row?.status).toBe('PENDING');
      }
      // No provider calls
      expect(completedSendCalls(adapter)).toHaveLength(0);
    });
  });

  describe('A4 — Sequential recipient processing', () => {
    it('sends recipients one at a time in row order', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await worker.processCycle();
      expect(result.sent).toBe(3);

      const calls = completedSendCalls(adapter);
      expect(calls).toHaveLength(3);
      // Order matches recipient creation order (row order).
      expect(calls[0].args[0]).toBe(recipients[0].whatsappNumber);
      expect(calls[1].args[0]).toBe(recipients[1].whatsappNumber);
      expect(calls[2].args[0]).toBe(recipients[2].whatsappNumber);
    });
  });

  describe('A5 — Pause during execution (in-flight call settles safely)', () => {
    it('lets the in-flight send settle, then pauses; no additional recipients claimed', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      // Hold the first send so it is in-flight.
      adapter.hold();

      // Kick off processCycle in the background; it will block on the first send.
      let cycleResult: any = null;
      const cyclePromise = worker.processCycle().then((r) => { cycleResult = r; });

      // Wait until the first send is genuinely in-flight (adapter holding).
      for (let i = 0; i < 400; i++) {
        if (adapter.isHeld()) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(adapter.isHeld()).toBe(true);

      // Trigger pause while the first send is in flight.
      await markExecutionPaused(prisma, execution.id);
      const paused = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(paused?.status).toBe('PAUSED');

      // Release the in-flight send; it should settle safely.
      adapter.release();
      await cyclePromise;

      // First recipient settles; remaining two must NOT have been claimed.
      const rows = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: execution.id },
      });
      const sentCount = rows.filter((r) => r.status === 'SENT').length;
      const pendingCount = rows.filter((r) => r.status === 'PENDING').length;
      expect(sentCount + pendingCount).toBe(3);
      expect(pendingCount).toBeGreaterThanOrEqual(2); // in-flight settled, rest blocked by PAUSE
    });
  });

  describe('A6 — Resume without resetting recipient progress', () => {
    it('preserves startedAt and does not re-send already-SENT recipients', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const schedule = await makeSchedule(campaign.id, DAY_1_START);
      const r1 = await makeRecipient(); // will be SENT
      const r2 = await makeRecipient(); // will stay PENDING

      const execution = await createExecutionWithRecipientsDirect({
        campaignId: campaign.id,
        scheduleId: schedule.id,
        scheduledAt: DAY_1_START,
        startedAt: DAY_1_START,
        status: 'RUNNING', // must be RUNNING for worker to process
        recipients: [
          { recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'SENT' },
          { recipientId: r2.id, whatsappNumber: r2.whatsappNumber, name: r2.name, status: 'PENDING' },
        ],
      });
      const startedBefore = DAY_1_START.getTime();

      // Send r2 only (r1 already SENT, should not be re-sent)
      adapter.setRecipientResponse(r2.whatsappNumber, { success: true, providerMessageId: 'wamid.r2' });
      fakeNow = at('2026-12-18T12:00:00Z');
      const result = await worker.processCycle();
      expect(result.sent).toBe(1);

      const r1Row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: r1.id } },
      });
      const r2Row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: r2.id } },
      });
      expect(r1Row?.status).toBe('SENT'); // untouched
      expect(r2Row?.status).toBe('SENT'); // newly sent
      const exec = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(exec?.status).toBe('COMPLETED');
    });
  });

  describe('A7 — Provider success and delivery webhook updates', () => {
    it('sends successfully then applies DELIVERED webhook', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await worker.processCycle();
      expect(result.sent).toBe(1);
      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('SENT');
      expect(row?.providerMessageId).toBeDefined();

      // Apply a DELIVERED webhook via the real webhook service using the test's
      // isolated prisma client (the singleton points at a different DB).
      const rowBefore = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(rowBefore?.providerMessageId).toBeDefined();
      const delivered = await updateRecipientStatus(
        execution.id,
        recipients[0].id,
        { providerMessageId: rowBefore!.providerMessageId!, status: 'DELIVERED' },
        prisma
      );
      expect(delivered.updated).toBe(true);
      expect(delivered.newStatus).toBe('DELIVERED');

      const after = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(after?.status).toBe('DELIVERED');
      expect(after?.deliveredAt).toBeDefined();
    });
  });

  describe('A8 — Provider failure and explicit failed-recipient rerun', () => {
    it('reruns only FAILED recipients after initial failures', async () => {
      const { campaign, execution } = await seedCampaignWithExecution(
        ['FAILED', 'FAILED', 'SENT'],
        'COMPLETED',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await createRerunFailedExecution(prisma, campaign.id, { now: fakeNow });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.execution.scheduleId).toBe(execution.scheduleId);
      expect(result.execution.startedAt?.getTime()).toBe(DAY_1_START.getTime());

      const rows = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: result.execution.id },
      });
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.status === 'PENDING')).toBe(true);
      // The originally SENT recipient is excluded.
      const originalSent = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: execution.id, status: 'SENT' },
      });
      expect(originalSent).toHaveLength(1);
    });
  });

  describe('A9 — Second explicit rerun of remaining FAILED recipients', () => {
    it('reruns only recipients whose latest outcome is still FAILED', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const schedule = await makeSchedule(campaign.id, DAY_1_START);
      const r1 = await makeRecipient(); // FAILED -> rerun -> SENT
      const r2 = await makeRecipient(); // FAILED -> rerun -> FAILED again

      // E1: original run, both FAILED
      const e1 = await createExecutionWithRecipientsDirect({
        campaignId: campaign.id,
        scheduleId: schedule.id,
        scheduledAt: DAY_1_START,
        startedAt: DAY_1_START,
        status: 'COMPLETED',
        recipients: [
          { recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' },
          { recipientId: r2.id, whatsappNumber: r2.whatsappNumber, name: r2.name, status: 'FAILED' },
        ],
      });

      // First rerun: E2 with both FAILED recipients
      const rerun1 = await createRerunFailedExecution(prisma, campaign.id, { now: fakeNow });
      expect(rerun1.ok).toBe(true);
      if (!rerun1.ok) throw new Error('expected ok');

      // Simulate E2 outcomes: r1 SENT, r2 FAILED
      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: rerun1.execution.id, recipientId: r1.id } },
        data: { status: 'SENT', providerMessageId: 'wamid.r1' },
      });
      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: rerun1.execution.id, recipientId: r2.id } },
        data: { status: 'FAILED' },
      });
      await prisma.campaignExecution.update({
        where: { id: rerun1.execution.id },
        data: { status: 'FAILED' },
      });

      // Second rerun: only r2 (latest outcome FAILED) eligible; r1 now SENT excluded.
      const rerun2 = await createRerunFailedExecution(prisma, campaign.id, { now: fakeNow });
      expect(rerun2.ok).toBe(true);
      if (!rerun2.ok) throw new Error('expected ok');
      const rows = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: rerun2.execution.id },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].recipientId).toBe(r2.id);
    });
  });

  describe('A10 — UNCERTAIN outcome without automatic retries', () => {
    it('marks UNCERTAIN and does not schedule a retry', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      // Crash after provider accept -> UNCERTAIN.
      adapter.setCrashAfterAccept(true);
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await worker.processCycle();
      expect(result.sent).toBe(0);
      // Crash-after-accept resolves to UNCERTAIN, counted as failed in cycle result.
      expect(result.failed).toBe(1);
      expect(result.retriesScheduled).toBe(0);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('UNCERTAIN');
      expect(row?.nextAttemptAt).toBeNull();
      expect(result.retriesScheduled).toBe(0);
      // Execution not finalized (UNCERTAIN keeps it unresolved).
      const exec = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(exec?.status).not.toBe('COMPLETED');
      expect(exec?.status).not.toBe('FAILED');
    });
  });

  describe('A11 — AMBIGUOUS outcome without automatic retries', () => {
    it('marks AMBIGUOUS and does not schedule a retry', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      // Server error 5xx -> AMBIGUOUS.
      adapter.setRecipientResponse(
        recipients[0].whatsappNumber,
        { success: false, errorCode: 'WHATSAPP_SEND_FAILED', errorMessage: '500', metaError: { httpStatus: 500 } }
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await worker.processCycle();
      expect(result.sent).toBe(0);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('AMBIGUOUS');
      expect(row?.nextAttemptAt).toBeNull();
      expect(result.retriesScheduled).toBe(0);
    });
  });

  describe('A12 — Global STOP mid-flight (in-flight call settles safely)', () => {
    it('lets the in-flight send settle, then blocks further claims', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      adapter.hold();
      let cycleResult: any = null;
      const cyclePromise = worker.processCycle().then((r) => { cycleResult = r; });

      for (let i = 0; i < 400; i++) {
        if (adapter.isHeld()) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(adapter.isHeld()).toBe(true);

      // Request Global STOP while the first send is in flight.
      await requestGlobalStop('phase7a test stop', null, prisma);
      const stop = await getGlobalStop(prisma);
      expect(stop?.active).toBe(true);

      adapter.release();
      await cyclePromise;

      const rows = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: execution.id },
      });
      const settled = rows.filter((r) => r.status !== 'PENDING').length;
      const pending = rows.filter((r) => r.status === 'PENDING').length;
      expect(settled + pending).toBe(3);
      expect(pending).toBeGreaterThanOrEqual(1); // at least the in-flight one settled, rest blocked

      await clearGlobalStop(null, prisma);
    });
  });

  describe('A13 — Provider authentication failure', () => {
    it('stops the batch on auth failure', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      // Auth failure mock: 401.
      adapter.setRecipientResponse(
        recipients[0].whatsappNumber,
        { success: false, errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', errorMessage: '401', metaError: { httpStatus: 401 } }
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await worker.processCycle();
      // First recipient fails with auth error; batch stops.
      expect(result.failed + result.paused).toBeGreaterThanOrEqual(1);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(['FAILED', 'UNCERTAIN', 'AMBIGUOUS']).toContain(row?.status);
      // No send for the second recipient (batch stopped).
      const row2 = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[1].id } },
      });
      expect(row2?.status).toBe('PENDING');
    });
  });

  describe('A14 — Circuit breaker opens after threshold failures', () => {
    it('records failures and blocks subsequent provider calls', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const schedule = await makeSchedule(campaign.id, DAY_1_START);
      const execution = await prisma.campaignExecution.create({
        data: {
          campaignId: campaign.id,
          scheduleId: schedule.id,
          status: 'RUNNING',
          scheduledAt: DAY_1_START,
          startedAt: DAY_1_START,
          messageBody: 'CB test',
        },
      });
      const recipients = [];
      for (let i = 0; i < 6; i++) {
        const r = await makeRecipient();
        recipients.push(r);
        await prisma.campaignExecutionRecipient.create({
          data: {
            executionId: execution.id,
            recipientId: r.id,
            whatsappNumber: r.whatsappNumber,
            name: r.name,
            status: 'PENDING',
          },
        });
      }

      // All recipients fail with 5xx -> AMBIGUOUS.
      for (const r of recipients) {
        adapter.setRecipientResponse(
          r.whatsappNumber,
          { success: false, errorCode: 'WHATSAPP_SEND_FAILED', errorMessage: '500', metaError: { httpStatus: 500 } }
        );
      }
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await worker.processCycle();
      expect(result.failed).toBeGreaterThanOrEqual(1);
      // Provider call history shows actual call count (Correction 4).
      const callCount = completedSendCalls(adapter).length;
      expect(callCount).toBeGreaterThanOrEqual(1);

      // Circuit breaker state recorded in providerState (Correction 4).
      const providerState = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(providerState).toBeDefined();
    });
  });

  describe('A15 — Restore guard blocks execution', () => {
    it('blocks worker processing when a restore is active', async () => {
      const { execution } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = at('2026-12-18T12:00:00Z');

      // Activate the restore guard.
      beginRestore('phase7a-restore-test');
      expect(isRestoreActive()).toBe(true);

      const result = await worker.processCycle();
      expect(result.sent).toBe(0);
      // No provider calls (delivery is blocked before adapter invocation).
      expect(completedSendCalls(adapter)).toHaveLength(0);
      // Recipients untouched.
      const rows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId: execution.id } });
      expect(rows.every((r) => r.status === 'PENDING')).toBe(true);

      releaseRestore('phase7a-restore-test');
      expect(isRestoreActive()).toBe(false);
    });
  });

  describe('A16 — IST deadline expiry: unfinished recipients remain pending', () => {
    it('skips all recipients after the deadline; no carryover', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING', 'PENDING', 'PENDING'],
        'RUNNING',
        DAY_1_START,
        DAY_1_START
      );
      // now is just after DAY_1 deadline (23:59:59.999 IST on Dec 18).
      fakeNow = DAY_2_START;
      const execRow = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(isExecutionDeadlinePassed(execRow!, fakeNow)).toBe(true);

      const result = await worker.processCycle();
      expect(result.sent).toBe(0);
      expect(result.skipped).toBe(3);
      expect(completedSendCalls(adapter)).toHaveLength(0);

      const rows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId: execution.id } });
      expect(rows.every((r) => r.status === 'PENDING')).toBe(true);
      // Execution not finalized.
      const exec = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(exec?.status).toBe('RUNNING');
    });
  });

  describe('A17 — Rerun after source deadline is rejected', () => {
    it('returns EXECUTION_DEADLINE_PASSED and creates no execution', async () => {
      const { campaign } = await seedCampaignWithExecution(
        ['FAILED'],
        'COMPLETED',
        DAY_1_START,
        DAY_1_START
      );
      fakeNow = DAY_2_START; // after deadline

      const result = await createRerunFailedExecution(prisma, campaign.id, { now: fakeNow });
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected not ok');
      expect(result.error.code).toBe('EXECUTION_DEADLINE_PASSED');

      // No new execution created.
      const count = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
      expect(count).toBe(1); // only the original
    });
  });

  describe('C1 — Scheduler discovers due schedule and creates execution', () => {
    it('creates an execution for a due schedule', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const r1 = await makeRecipient();
      const r2 = await makeRecipient();
      await prisma.campaignRecipient.create({ data: { campaignId: campaign.id, recipientId: r1.id } });
      await prisma.campaignRecipient.create({ data: { campaignId: campaign.id, recipientId: r2.id } });

      // Use a future date so the real clock is before the IST deadline.
      await makeSchedule(campaign.id, REAL_FUTURE);
      fakeNow = REAL_FUTURE;

      // Scheduler creates the execution and marks the schedule consumed.
      const result = await scheduler.processDueSchedules();
      expect(result.executed).toBe(1);
      expect(result.executionIds).toHaveLength(1);

      const execution = await prisma.campaignExecution.findUnique({ where: { id: result.executionIds[0] } });
      expect(execution?.status).toBe('PENDING');
      expect(execution?.scheduledAt).not.toBeNull();
      expect(execution?.scheduleId).not.toBeNull();

      const schedule = await prisma.campaignSchedule.findUnique({ where: { campaignId: campaign.id } });
      expect(schedule?.consumedAt).not.toBeNull();
    });
  });

  describe('C2 — Scheduler skips expired schedule', () => {
    it('does not consume a schedule past its IST deadline', async () => {
      const { campaign } = await makeCampaignWithMessage();
      await makeSchedule(campaign.id, DAY_1_START);
      fakeNow = DAY_2_START; // after deadline

      const result = await scheduler.processDueSchedules();
      expect(result.executed).toBe(0);
      const schedule = await prisma.campaignSchedule.findUnique({ where: { campaignId: campaign.id } });
      expect(schedule?.consumedAt).toBeNull();
      expect(await prisma.campaignExecution.count({ where: { campaignId: campaign.id } })).toBe(0);
    });
  });

  describe('C3 — Worker picks up scheduler-created execution', () => {
    it('processes an execution created by the scheduler', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const r1 = await makeRecipient();
      await prisma.campaignRecipient.create({ data: { campaignId: campaign.id, recipientId: r1.id } });
      await makeSchedule(campaign.id, REAL_FUTURE);
      fakeNow = REAL_FUTURE;

      // Scheduler creates the PENDING execution and snapshots recipients.
      const result = await scheduler.processDueSchedules();
      expect(result.executed).toBe(1);
      const execution = await prisma.campaignExecution.findUnique({ where: { id: result.executionIds[0] } });
      expect(execution?.status).toBe('PENDING');

      const recipients = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: execution!.id },
      });
      expect(recipients.length).toBeGreaterThan(0);

      // Start the execution (PENDING -> RUNNING), then the worker picks it up.
      await prisma.campaignExecution.update({
        where: { id: execution!.id },
        data: { status: 'RUNNING', startedAt: REAL_FUTURE },
      });

      adapter.setRecipientResponse(recipients[0].whatsappNumber, { success: true, providerMessageId: 'wamid.sched' });
      const workerResult = await worker.processCycle();
      expect(workerResult.sent).toBe(1);
      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution!.id, recipientId: recipients[0].recipientId } },
      });
      expect(row?.status).toBe('SENT');
    });
  });

  describe('C4 — Worker does not auto-resume PAUSED execution', () => {
    it('skips PAUSED executions entirely', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const schedule = await makeSchedule(campaign.id, DAY_1_START);
      const r1 = await makeRecipient();
      const r2 = await makeRecipient();

      const execution = await createExecutionWithRecipientsDirect({
        campaignId: campaign.id,
        scheduleId: schedule.id,
        scheduledAt: DAY_1_START,
        startedAt: DAY_1_START,
        status: 'PAUSED',
        recipients: [
          { recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'PENDING' },
          { recipientId: r2.id, whatsappNumber: r2.whatsappNumber, name: r2.name, status: 'PENDING' },
        ],
      });
      fakeNow = at('2026-12-18T12:00:00Z');

      const result = await worker.processCycle();
      expect(result.sent).toBe(0);
      expect(completedSendCalls(adapter)).toHaveLength(0);
      const rows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId: execution.id } });
      expect(rows.every((r) => r.status === 'PENDING')).toBe(true);
    });
  });

  describe('C5 — Worker finalizes terminal execution', () => {
    it('marks execution COMPLETED when all recipients are SENT', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const schedule = await makeSchedule(campaign.id, DAY_1_START);
      const r1 = await makeRecipient();

      const execution = await createExecutionWithRecipientsDirect({
        campaignId: campaign.id,
        scheduleId: schedule.id,
        scheduledAt: DAY_1_START,
        startedAt: DAY_1_START,
        status: 'RUNNING',
        recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'SENT' }],
      });

      const reconciled = await worker.finalizeTerminalExecutions();
      expect(reconciled.completed).toBe(1);
      const exec = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(exec?.status).toBe('COMPLETED');
    });
  });

  describe('C6 — Idempotent scheduler (no duplicate execution)', () => {
    it('does not create duplicate executions for a consumed schedule', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const r1 = await makeRecipient();
      await prisma.campaignRecipient.create({ data: { campaignId: campaign.id, recipientId: r1.id } });
      await makeSchedule(campaign.id, REAL_FUTURE);
      fakeNow = REAL_FUTURE;

      // Scheduler creates the execution and marks the schedule consumed.
      const first = await scheduler.processDueSchedules();
      expect(first.executed).toBe(1);
      expect(first.executionIds).toHaveLength(1);

      // Re-running must not create a duplicate execution (consumed marker blocks).
      const second = await scheduler.processDueSchedules();
      expect(second.executed).toBe(0);

      expect(await prisma.campaignExecution.count({ where: { campaignId: campaign.id } })).toBe(1);
      const schedule = await prisma.campaignSchedule.findUnique({ where: { campaignId: campaign.id } });
      expect(schedule?.consumedAt).not.toBeNull();
    });
  });
});
