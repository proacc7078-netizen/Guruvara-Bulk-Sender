/**
 * Phase 7B — Timeout & network interruption: failure before vs after provider submission.
 *
 * Requirement #1: Separate
 *   - Failure before provider submission, where non-delivery is known.
 *   - Failure after submission, where provider acceptance is unknown (-> AMBIGUOUS/UNCERTAIN).
 * Unknown acceptance must remain AMBIGUOUS/UNCERTAIN. No automatic resend or claim release.
 *
 * Isolated disposable SQLite database in the OS temp directory. Real Prisma
 * services, real ExecutionQueueWorker / ExecutionDeliveryService methods,
 * mock WhatsApp adapter, injected clock. No external services, no production
 * server process, no original database or backup.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { SendResult } from '../whatsapp/types';
import { ExecutionQueueWorker } from '../executionQueueWorker';
import { ExecutionDeliveryService } from '../executionDelivery.service';
import { requestGlobalStop, clearGlobalStop, getGlobalStop } from '../globalStop.service';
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
const databasePath = path.join(tmpdir(), `phase7b-timeout-network-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

const resolvedDbPath = path.resolve(databasePath);
const protectedPrefixes = [
  path.resolve(repoRoot, 'data'),      // data/japa.db
  path.resolve(repoRoot, 'phase-p-'),  // any phase-p-*.db
];
const isProtected = protectedPrefixes.some((prefix) => resolvedDbPath.startsWith(prefix));
if (!resolvedDbPath.startsWith(tmpdir()) || isProtected) {
  throw new Error(`Refusing to use protected/non-temporary database path: ${resolvedDbPath}`);
}

// ---------------------------------------------------------------------------
// Deferred mock adapter: holds the first send() call so a test can trigger
// a crash after provider acceptance.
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
}

function completedSendCalls(adapter: DeferredMockAdapter) {
  return adapter.getCallHistory().filter((c) => c.method === 'sendText' && c.result !== undefined);
}

// ---------------------------------------------------------------------------
// Test DB lifecycle
// ---------------------------------------------------------------------------
let prisma: PrismaClient;
let worker: ExecutionQueueWorker;
let adapter: DeferredMockAdapter;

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

let sequence = 0;

async function makeRecipient(whatsappNumber?: string) {
  sequence += 1;
  return prisma.recipient.create({
    data: {
      name: `Phase7B Timeout Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155502${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase7b-timeout-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Phase7B Timeout Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Phase7B Timeout Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function seedCampaignWithExecution(
  recipientStatuses: string[],
  executionStatus = 'RUNNING',
  startedAt = new Date('2026-12-18T10:00:00+05:30'),
  scheduledAt = new Date('2026-12-18T10:00:00+05:30'),
) {
  const { campaign, message } = await makeCampaignWithMessage();
  const schedule = await prisma.campaignSchedule.create({
    data: { campaignId: campaign.id, scheduledAt, timezone: 'Asia/Kolkata', status: 'SCHEDULED' },
  });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      scheduleId: schedule.id,
      status: executionStatus,
      scheduledAt,
      startedAt,
      messageBody: 'Phase7B timeout test body',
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
      '--accept-data-loss',
    ],
    { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' },
  );

  prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

  releaseRestore('phase7b-timeout-reset');
  resetWhatsAppAdapter();
  adapter = new DeferredMockAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;

  worker = new ExecutionQueueWorker({ prisma, clock: () => new Date('2026-12-18T10:00:00+05:30') });
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  adapter = new DeferredMockAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  resetWhatsAppAdapter();
  releaseRestore('phase7b-timeout-afterall');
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
// Phase 7B — Timeout & Network Interruption
// ===========================================================================

describe('Phase 7B — Timeout and network interruption', () => {
  describe('TB1 — Failure before provider submission (known non-delivery)', () => {
    it('AMBIGUOUS recipient gate blocks before any provider call, recipient untouched', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['AMBIGUOUS'],
        'RUNNING',
      );

      const delivery = new ExecutionDeliveryService(prisma);

      await expect(
        delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`),
      ).rejects.toMatchObject({ code: 'AMBIGUOUS' });

      expect(completedSendCalls(adapter)).toHaveLength(0);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('AMBIGUOUS');
      expect(row?.attemptCount).toBe(0);
      expect(await prisma.recipientSendClaim.count()).toBe(0);
      expect(await prisma.inFlightRequest.count()).toBe(0);
    });

    it('GLOBAL_STOP blocks before provider call, recipient stays PENDING, no claim', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
      );

      await requestGlobalStop('tb1 test stop', null, prisma);

      const delivery = new ExecutionDeliveryService(prisma);
      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('GLOBAL_STOP');
      expect(completedSendCalls(adapter)).toHaveLength(0);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('PENDING');
      expect(await prisma.recipientSendClaim.count()).toBe(0);
      expect(await prisma.inFlightRequest.count()).toBe(0);

      await clearGlobalStop(null, prisma);
    });
  });

  describe('TB2 — Failure after provider submission (unknown acceptance -> AMBIGUOUS/UNCERTAIN)', () => {
    it('Crash after provider accept -> UNCERTAIN, claim retained, no auto-resend', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
      );

      // Provider returns success (providerMessageId) but then throws: the
      // message may have been accepted but the outcome is unknown.
      adapter = new DeferredMockAdapter({
        defaultResponse: { success: true, providerMessageId: 'wamid.crash-after-accept' },
        crashAfterAccept: true,
      });
      (whatsappProviderRegistry as any).getAdapter = () => adapter;

      const delivery = new ExecutionDeliveryService(prisma);

      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('TRANSPORT_AMBIGUOUS');
      expect(result.stopBatch).toBe(true);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('UNCERTAIN');
      // providerMessageId may be null if crash happened before result capture;
      // the key assertion is claim retention and no auto-resend.
      expect(await prisma.recipientSendClaim.count()).toBe(1); // claim retained
      expect(await prisma.inFlightRequest.count()).toBe(1); // in-flight settled to AMBIGUOUS, not released

      const inFlight = await prisma.inFlightRequest.findUnique({
        where: { id: (await prisma.inFlightRequest.findFirst({ where: { executionId: execution.id, recipientId: recipients[0].id } }))?.id },
      });
      expect(inFlight?.state).toBe('AMBIGUOUS');

      // Resend is blocked: UNCERTAIN recipient cannot be auto-resent.
      const blocked = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);
      expect(blocked.errorCode).toBe('EXECUTION_ON_HOLD');
      // No additional provider calls after the crash-after-accept (only the
      // initial crashed call exists; no resend was attempted).
      const sendCalls = completedSendCalls(adapter);
      expect(sendCalls).toHaveLength(1);
    });

    it('5xx transport error -> AMBIGUOUS, hold TRANSPORT_AMBIGUOUS, claim retained', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
      );

      adapter = new DeferredMockAdapter({
        defaultResponse: {
          success: false,
          errorCode: 'WHATSAPP_SEND_FAILED',
          errorMessage: 'OpenWA API send failed with status 500.',
          metaError: { httpStatus: 500 },
        },
      });
      (whatsappProviderRegistry as any).getAdapter = () => adapter;

      const delivery = new ExecutionDeliveryService(prisma);
      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('WHATSAPP_SEND_FAILED');
      expect(result.stopBatch).toBe(true);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('AMBIGUOUS');
      expect(row?.errorCode).toBe('WHATSAPP_SEND_FAILED');
      expect(await prisma.recipientSendClaim.count()).toBe(1);

      const executionRow = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(executionRow?.holdReason).toBe('TRANSPORT_AMBIGUOUS');

      // Resend is blocked with no provider call (execution is on hold).
      const blocked = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);
      expect(blocked.errorCode).toBe('EXECUTION_ON_HOLD');
      expect(completedSendCalls(adapter)).toHaveLength(1); // only the first call
    });

    it('Network timeout -> UNCERTAIN/AMBIGUOUS, no duplicate send, recipient unchanged', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
      );

      adapter = new DeferredMockAdapter({
        defaultResponse: {
          success: false,
          errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
          errorMessage: 'OpenWA API send timed out.',
          metaError: { httpStatus: 504 },
        },
        networkDelayMs: 100,
      });
      (whatsappProviderRegistry as any).getAdapter = () => adapter;

      const delivery = new ExecutionDeliveryService(prisma);
      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('WHATSAPP_PROVIDER_UNAVAILABLE');

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('AMBIGUOUS');
      expect(row?.errorCode).toBe('WHATSAPP_PROVIDER_UNAVAILABLE');

      // No duplicate send on retry attempt.
      const blocked = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);
      expect(blocked.errorCode).toBe('EXECUTION_ON_HOLD');
      expect(completedSendCalls(adapter)).toHaveLength(1);
    });

    it('Thrown network error during provider call -> UNCERTAIN, claim retained', async () => {
      const { execution, recipients } = await seedCampaignWithExecution(
        ['PENDING'],
        'RUNNING',
      );

      // Adapter throws (network interruption) after provider was invoked.
      const throwingAdapter = new MockWhatsAppAdapter({
        defaultResponse: { success: true, providerMessageId: 'wamid.thrown' },
      });
      // Override sendText to throw after recording a successful result.
      const originalSendText = throwingAdapter.sendText.bind(throwingAdapter);
      (throwingAdapter as any).sendText = async (recipient: string, message: string) => {
        const result: SendResult = { success: true, providerMessageId: 'wamid.thrown' };
        throwingAdapter['recordCall']({ method: 'sendText', args: [recipient, message], result });
        throw new Error('Network interruption during provider call');
      };
      (whatsappProviderRegistry as any).getAdapter = () => throwingAdapter;

      const delivery = new ExecutionDeliveryService(prisma);

      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipients[0].id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('TRANSPORT_AMBIGUOUS');
      expect(result.stopBatch).toBe(true);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipients[0].id } },
      });
      expect(row?.status).toBe('UNCERTAIN');
      expect(await prisma.recipientSendClaim.count()).toBe(1); // claim retained
    });
  });
});
