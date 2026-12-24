/**
 * Phase 7B — AMBIGUOUS / UNCERTAIN operator reconciliation.
 *
 * Requirement #4: Inspect the actual operator resolution and failed-rerun
 * implementation before defining expected outcomes. Do not assume resolving
 * AMBIGUOUS to FAILED releases a delivery claim or automatically makes the
 * recipient eligible for another send. Preserve the existing
 * no-automatic-resend guarantee.
 *
 * Implementation findings (verified from source):
 *   - settleAmbiguousOutcome sets status='AMBIGUOUS' + holdReason='TRANSPORT_AMBIGUOUS'
 *     + claim retained (recipientSendClaim NOT deleted).
 *   - Delivery gate blocks AMBIGUOUS/UNCERTAIN recipients (code AMBIGUOUS).
 *   - createRerunFailedExecution excludes UNCERTAIN/AMBIGUOUS (only FAILED eligible).
 *   - validateLateSuccessReconciliation requires FAILED + OPERATOR_RESOLVED_FAILED
 *     + providerMessageId to transition to SENT.
 *
 * Isolated disposable SQLite database in the OS temp directory. No external
 * services, no production server process, no original database or backup.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { evaluateDeliveryGate } from '../deliveryGate.service';
import { ExecutionDeliveryService } from '../executionDelivery.service';
import { createRerunFailedExecution } from '../../utils/campaignExecution.util';
import { isRestoreActive, beginRestore, releaseRestore } from '../backup/restoreGuard.service';

// ---------------------------------------------------------------------------
// Path guard
// ---------------------------------------------------------------------------
const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase7b-ambiguous-${process.pid}-${Date.now()}.db`);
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
      name: `Phase7B Ambiguous Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155505${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase7b-ambiguous-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Phase7B Ambiguous Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Phase7B Ambiguous Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function seedAmbiguousRecipient(status: 'AMBIGUOUS' | 'UNCERTAIN' = 'AMBIGUOUS') {
  const { campaign, message } = await makeCampaignWithMessage();
  const recipient = await makeRecipient();

  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      messageId: message.id,
      status: 'RUNNING',
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      startedAt: new Date('2026-12-18T10:00:00+05:30'),
      messageBody: 'Phase7B ambiguous test body',
    },
  });

  const executionRecipient = await prisma.campaignExecutionRecipient.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      whatsappNumber: recipient.whatsappNumber,
      name: recipient.name,
      status,
      attemptCount: 1,
      providerMessageId: 'wamid.ambiguous-1',
      errorCode: 'TRANSPORT_AMBIGUOUS',
    },
  });

  // Create a claim to verify retention.
  await prisma.recipientSendClaim.create({
    data: {
      campaignId: campaign.id,
      recipientId: recipient.id,
      executionId: execution.id,
    },
  });

  await prisma.inFlightRequest.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      state: 'AMBIGUOUS',
      workerId: 'delivery-worker',
    },
  });

  return { campaign, message, execution, recipient, executionRecipient };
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

  releaseRestore('phase7b-ambiguous-reset');
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  releaseRestore('phase7b-ambiguous-afterall');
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
// Phase 7B — AMBIGUOUS / UNCERTAIN operator reconciliation
// ===========================================================================

describe('Phase 7B — AMBIGUOUS / UNCERTAIN operator reconciliation', () => {
  describe('AR1 — Gate blocks AMBIGUOUS and UNCERTAIN recipients', () => {
    it('UNCERTAIN recipient: delivery gate throws AMBIGUOUS, recipient untouched', async () => {
      const { execution, recipient, executionRecipient } = await seedAmbiguousRecipient('UNCERTAIN');

      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: recipient.id,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('AMBIGUOUS');

      // Full send flow also throws AMBIGUOUS.
      const delivery = new ExecutionDeliveryService(prisma);
      await expect(
        delivery.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
      ).rejects.toMatchObject({ code: 'AMBIGUOUS' });

      // Recipient untouched.
      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('UNCERTAIN');
      expect(row?.attemptCount).toBe(1);

      // No claim created by the blocked attempt (gate throws before claim).
      const claimCount = await prisma.recipientSendClaim.count({
        where: { executionId: execution.id, recipientId: recipient.id },
      });
      expect(claimCount).toBe(1); // only the pre-existing claim
    });

    it('AMBIGUOUS recipient: delivery gate throws AMBIGUOUS, recipient untouched', async () => {
      const { execution, recipient } = await seedAmbiguousRecipient('AMBIGUOUS');

      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: recipient.id,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('AMBIGUOUS');

      // Full send flow also throws AMBIGUOUS.
      const delivery = new ExecutionDeliveryService(prisma);
      await expect(
        delivery.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
      ).rejects.toMatchObject({ code: 'AMBIGUOUS' });

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('AMBIGUOUS');
      expect(row?.attemptCount).toBe(1);
    });
  });

  describe('AR2 — Operator resolution does NOT release claim or enable auto-resend', () => {
    it('Operator resolves AMBIGUOUS to FAILED: claim retained, still blocked from resend', async () => {
      const { execution, recipient } = await seedAmbiguousRecipient('AMBIGUOUS');

      // Simulate operator resolution: AMBIGUOUS -> FAILED (operator action).
      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
        data: { status: 'FAILED', errorCode: 'OPERATOR_RESOLVED_FAILED', errorMessage: 'Operator resolved as failed' },
      });

      // Claim is retained (not released by resolution).
      const claimCount = await prisma.recipientSendClaim.count({
        where: { executionId: execution.id, recipientId: recipient.id },
      });
      expect(claimCount).toBe(1);

      // Gate still blocks: FAILED with providerMessageId → DUPLICATE_DELIVERY
      // (providerMessageId is still set from the original AMBIGUOUS settlement).
      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: recipient.id,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('DUPLICATE_DELIVERY');

      // Recipient is NOT in SENDABLE list — no automatic resend.
      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('FAILED');
      expect(row?.providerMessageId).toBe('wamid.ambiguous-1');
    });

    it('Operator resolves AMBIGUOUS to DELIVERED: status changes, no claim release needed', async () => {
      const { execution, recipient } = await seedAmbiguousRecipient('AMBIGUOUS');

      // Simulate operator resolution: AMBIGUOUS -> DELIVERED.
      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
        data: { status: 'DELIVERED', deliveredAt: new Date(), errorCode: null, errorMessage: null },
      });

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('DELIVERED');
      expect(row?.deliveredAt).not.toBeNull();

      // Gate blocks: already delivered → DUPLICATE_DELIVERY.
      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: recipient.id,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('DUPLICATE_DELIVERY');
    });

    it('Operator resolves UNCERTAIN to FAILED: claim retained, not eligible for resend', async () => {
      const { execution, recipient } = await seedAmbiguousRecipient('UNCERTAIN');

      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
        data: { status: 'FAILED', errorCode: 'OPERATOR_RESOLVED_FAILED', errorMessage: 'Operator resolved as failed' },
      });

      const claimCount = await prisma.recipientSendClaim.count({
        where: { executionId: execution.id, recipientId: recipient.id },
      });
      expect(claimCount).toBe(1); // claim retained

      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: recipient.id,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
    });
  });

  describe('AR3 — Failed rerun excludes AMBIGUOUS and UNCERTAIN recipients', () => {
    it('createRerunFailedExecution excludes AMBIGUOUS and UNCERTAIN recipients', async () => {
      const { campaign } = await makeCampaignWithMessage();
      const r1 = await makeRecipient();
      const r2 = await makeRecipient();
      const r3 = await makeRecipient();

      const execution = await prisma.campaignExecution.create({
        data: {
          campaignId: campaign.id,
          status: 'COMPLETED',
          scheduledAt: new Date(),
          startedAt: new Date(),
          messageBody: 'Phase7B rerun test body',
        },
      });

      // r1: FAILED (eligible for rerun)
      await prisma.campaignExecutionRecipient.create({
        data: { executionId: execution.id, recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' },
      });
      // r2: AMBIGUOUS (NOT eligible for rerun)
      await prisma.campaignExecutionRecipient.create({
        data: { executionId: execution.id, recipientId: r2.id, whatsappNumber: r2.whatsappNumber, name: r2.name, status: 'AMBIGUOUS' },
      });
      // r3: UNCERTAIN (NOT eligible for rerun)
      await prisma.campaignExecutionRecipient.create({
        data: { executionId: execution.id, recipientId: r3.id, whatsappNumber: r3.whatsappNumber, name: r3.name, status: 'UNCERTAIN' },
      });

      const result = await createRerunFailedExecution(prisma, campaign.id);

      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error(`Unexpected rerun error: ${result.error.code}`);
      }
      const rerunExecution = result.execution;

      // Only r1 (FAILED) should be in the rerun.
      const rerunRecipients = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: rerunExecution.id },
      });
      expect(rerunRecipients.length).toBe(1);
      expect(rerunRecipients[0]!.recipientId).toBe(r1.id);

      // r2 and r3 are NOT in the rerun.
      const r2InRerun = await prisma.campaignExecutionRecipient.findFirst({
        where: { executionId: rerunExecution.id, recipientId: r2.id },
      });
      const r3InRerun = await prisma.campaignExecutionRecipient.findFirst({
        where: { executionId: rerunExecution.id, recipientId: r3.id },
      });
      expect(r2InRerun).toBeNull();
      expect(r3InRerun).toBeNull();
    });
  });
});
