/**
 * Phase 7B — Worker crash simulation: abandoned in-flight recovery.
 *
 * Requirement #2: Do not treat an ordinary thrown mock error as proof of a
 * real worker crash. Simulate an abandoned in-flight operation, instantiate
 * / restart the worker independently, and verify stale recovery, claim
 * retention and no duplicate provider call.
 *
 * Isolated disposable SQLite database in the OS temp directory. Real Prisma
 * services, real ExecutionQueueWorker methods, mock WhatsApp adapter. No
 * external services, no production server process, no original database or
 * backup.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { SendResult } from '../whatsapp/types';
import { ExecutionQueueWorker } from '../executionQueueWorker';
import { requestGlobalStop, clearGlobalStop } from '../globalStop.service';
import {
  whatsappProviderRegistry,
  resetWhatsAppAdapter,
} from '../whatsapp';
import { MockWhatsAppAdapter } from '../whatsapp/mockWhatsAppAdapter';
import { isRestoreActive, beginRestore, releaseRestore } from '../backup/restoreGuard.service';

// ---------------------------------------------------------------------------
// Path guard
// ---------------------------------------------------------------------------
const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase7b-worker-crash-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

const resolvedDbPath = path.resolve(databasePath);
const protectedPrefixes = [
  path.resolve(repoRoot, 'data'),
  path.resolve(repoRoot, 'phase-p-'),
];
const isProtected = protectedPrefixes.some((prefix) => resolvedDbPath.startsWith(prefix));
if (!resolvedDbPath.startsWith(tmpdir()) || isProtected) {
  throw new Error(`Refusing to use protected/non-temporary database path: ${resolvedDbPath}`);
}

// ---------------------------------------------------------------------------
// Test DB lifecycle
// ---------------------------------------------------------------------------
let prisma: PrismaClient;
let adapter: MockWhatsAppAdapter;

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
      name: `Phase7B Crash Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155503${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase7b-crash-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Phase7B Crash Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Phase7B Crash Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function seedAbandonedInFlight() {
  // Simulate a crashed worker: recipient is SENDING (in-flight), an
  // in-flight request exists, and a send claim is held. No live worker owns
  // this anymore — the original process died.
  const { campaign, message } = await makeCampaignWithMessage();
  const recipient = await makeRecipient();

  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      messageId: message.id,
      status: 'RUNNING',
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      startedAt: new Date('2026-12-18T10:00:00+05:30'),
      messageBody: 'Phase7B crash test body',
    },
  });

  const executionRecipient = await prisma.campaignExecutionRecipient.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      whatsappNumber: recipient.whatsappNumber,
      name: recipient.name,
      status: 'SENDING', // in-flight, abandoned
      attemptCount: 1,
      updatedAt: new Date('2026-12-18T10:00:00+05:30'), // stale relative to 12:00 clock
    },
  });

  const inFlight = await prisma.inFlightRequest.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      state: 'IN_FLIGHT',
      workerId: 'dead-worker',
    },
  });

  const claim = await prisma.recipientSendClaim.create({
    data: {
      campaignId: campaign.id,
      recipientId: recipient.id,
      executionId: execution.id,
    },
  });

  return { campaign, message, execution, recipient, executionRecipient, inFlight, claim };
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

  releaseRestore('phase7b-crash-reset');
  resetWhatsAppAdapter();
  adapter = new MockWhatsAppAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  adapter = new MockWhatsAppAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  resetWhatsAppAdapter();
  releaseRestore('phase7b-crash-afterall');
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
// Phase 7B — Worker crash simulation
// ===========================================================================

describe('Phase 7B — Worker crash simulation', () => {
  describe('WC1 — Abandoned in-flight recovery with independent worker restart', () => {
    it('Stale recovery: SENDING + IN_FLIGHT -> UNCERTAIN + STALE_IN_FLIGHT, in-flight -> AMBIGUOUS', async () => {
      const { execution, recipient, executionRecipient, inFlight, claim } = await seedAbandonedInFlight();

      // Create a NEW worker instance (independent restart after crash).
      const restartedWorker = new ExecutionQueueWorker({
        prisma,
        clock: () => new Date('2026-12-18T12:00:00+05:30'), // well after staleness threshold
      });

      const recovered = await restartedWorker.recoverStaleInFlight();
      expect(recovered).toBe(1);

      // Recipient moved to UNCERTAIN with STALE_IN_FLIGHT error code.
      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('UNCERTAIN');
      expect(row?.errorCode).toBe('STALE_IN_FLIGHT');
      expect(row?.nextAttemptAt).toBeNull();

      // In-flight request settled to AMBIGUOUS (not released/deleted).
      const updatedInFlight = await prisma.inFlightRequest.findUnique({
        where: { id: inFlight.id },
      });
      expect(updatedInFlight?.state).toBe('AMBIGUOUS');

      // Claim retained: recipientSendClaim still exists (prevents redelivery).
      const claimCount = await prisma.recipientSendClaim.count({
        where: { executionId: execution.id, recipientId: recipient.id },
      });
      expect(claimCount).toBe(1);

      // No provider call was made during recovery (mock adapter unused).
      expect(adapter.getCallHistory().filter((c) => c.method === 'sendText')).toHaveLength(0);
    });

    it('No duplicate provider call after stale recovery — recipient not eligible for resend', async () => {
      const { execution, recipient } = await seedAbandonedInFlight();

      const restartedWorker = new ExecutionQueueWorker({
        prisma,
        clock: () => new Date('2026-12-18T12:00:00+05:30'),
      });

      await restartedWorker.recoverStaleInFlight();

      // After recovery, the recipient is UNCERTAIN — not sendable. A new
      // worker cycle must not send to it.
      const cycleResult = await restartedWorker.processCycle();
      expect(cycleResult.sent).toBe(0);
      expect(cycleResult.processed).toBe(0);

      // Verify recipient is still UNCERTAIN (no auto-resend).
      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('UNCERTAIN');

      // No provider calls at all.
      expect(adapter.getCallHistory().filter((c) => c.method === 'sendText')).toHaveLength(0);
    });

    it('Stale recovery does not overwrite a live in-flight send', async () => {
      const { campaign, message } = await makeCampaignWithMessage();
      const recipient = await makeRecipient();

      const execution = await prisma.campaignExecution.create({
        data: {
          campaignId: campaign.id,
          messageId: message.id,
          status: 'RUNNING',
          scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
          startedAt: new Date('2026-12-18T10:00:00+05:30'),
          messageBody: 'Phase7B crash test body',
        },
      });

      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: recipient.whatsappNumber,
          name: recipient.name,
          status: 'SENDING',
          attemptCount: 1,
          updatedAt: new Date(), // freshly touched — not stale
        },
      });

      await prisma.inFlightRequest.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          state: 'IN_FLIGHT',
          workerId: 'live-worker',
        },
      });

      const restartedWorker = new ExecutionQueueWorker({
        prisma,
        clock: () => new Date('2026-12-18T10:01:00+05:30'), // only 1 minute later — not stale
      });

      const recovered = await restartedWorker.recoverStaleInFlight();
      expect(recovered).toBe(0); // not stale, no recovery

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('SENDING'); // untouched
    });
  });
});
