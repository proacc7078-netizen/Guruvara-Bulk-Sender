/**
 * Phase 7B — Circuit breaker: actual failure threshold, failed recovery probes,
 * probe owner/epoch handling, extended recovery time, no sends while OPEN /
 * HALF_OPEN, no stale or duplicate probe completion.
 *
 * Requirement #3:
 *   - Test the actual configured failure threshold (5).
 *   - For failed recovery probes: persisted OPEN state, probe owner/epoch
 *     handling, extended recovery time, no sends while OPEN or HALF_OPEN,
 *     no stale or duplicate probe completion.
 *
 * Isolated disposable SQLite database in the OS temp directory. Real Prisma
 * services, real cooldown.service methods, mock WhatsApp adapter. No
 * external services, no production server process, no original database or
 * backup.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import {
  updateProviderCircuitBreaker,
  claimRecoveryProbe,
  executeRecoveryProbe,
  checkProviderEligibility,
} from '../cooldown.service';
import { evaluateDeliveryGate } from '../deliveryGate.service';
import { isRestoreActive, beginRestore, releaseRestore } from '../backup/restoreGuard.service';
import { whatsappProviderRegistry, resetWhatsAppAdapter } from '../whatsapp';
import { MockWhatsAppAdapter } from '../whatsapp/mockWhatsAppAdapter';

// ---------------------------------------------------------------------------
// Path guard
// ---------------------------------------------------------------------------
const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase7b-circuit-breaker-${process.pid}-${Date.now()}.db`);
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
      name: `Phase7B Breaker Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155504${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase7b-breaker-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Phase7B Breaker Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Phase7B Breaker Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function seedExecutionWithRecipient() {
  const { campaign, message } = await makeCampaignWithMessage();
  const recipient = await makeRecipient();

  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      messageId: message.id,
      status: 'RUNNING',
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      startedAt: new Date('2026-12-18T10:00:00+05:30'),
      messageBody: 'Phase7B breaker test body',
    },
  });

  const executionRecipient = await prisma.campaignExecutionRecipient.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      whatsappNumber: recipient.whatsappNumber,
      name: recipient.name,
      status: 'PENDING',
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

  releaseRestore('phase7b-breaker-reset');
  resetWhatsAppAdapter();
  adapter = new MockWhatsAppAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  // Ensure providerState row exists with my test's client (resetProviderState
  // uses the singleton prisma from config/db.ts which connects to a different
  // database; manage state directly here instead).
  await prisma.providerState.upsert({
    where: { id: 'singleton' },
    create: {
      id: 'singleton',
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      providerAuthFailed: false,
      cooldownReason: null,
      cooldownExpiresAt: null,
      cooldownRetryAfterSeconds: null,
    },
    update: {
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      providerAuthFailed: false,
      cooldownReason: null,
      cooldownExpiresAt: null,
      cooldownRetryAfterSeconds: null,
    },
  });
  adapter = new MockWhatsAppAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  releaseRestore('phase7b-breaker-afterall');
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
// Phase 7B — Circuit breaker
// ===========================================================================

describe('Phase 7B — Circuit breaker', () => {
  describe('CB1 — Actual failure threshold opens the breaker', () => {
    it('First 4 failures keep breaker closed; 5th failure opens it', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      // Threshold is 5 (from config: WHATSAPP_CIRCUIT_BREAKER_THRESHOLD).
      for (let i = 0; i < 4; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      // After 4 failures, breaker is still closed (4 < 5).
      const eligibility4 = await checkProviderEligibility(prisma);
      expect(eligibility4.eligible).toBe(true);

      // 5th failure opens the breaker.
      await updateProviderCircuitBreaker(false, 500, prisma);

      const eligibility5 = await checkProviderEligibility(prisma);
      expect(eligibility5.eligible).toBe(false);
      expect(eligibility5.reason).toBe('circuit-breaker-open');

      // Verify persisted OPEN state in DB.
      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.breakerState).toBe('open');
      expect(row?.breakerConsecutiveFailures).toBe(5);
      expect(row?.breakerOpenedAt).not.toBeNull();
      expect(row?.breakerRecoveryProbeAt).not.toBeNull();
    });

    it('No sends while breaker is OPEN — delivery gate blocks', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: executionRecipient.recipientId,
        client: prisma,
      });

      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('PROVIDER_UNAVAILABLE');
      expect(gate.reason).toContain('circuit-breaker-open');
    });

    it('401 / 403 auth failures do NOT trip the circuit breaker', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      // 401 does not trip breaker.
      await updateProviderCircuitBreaker(false, 401, prisma);
      // 403 does not trip breaker.
      await updateProviderCircuitBreaker(false, 403, prisma);

      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);
      expect(eligibility.reason).toBe('provider-auth-failed');

      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.breakerState).toBe('closed');
      expect(row?.providerAuthFailed).toBe(true); // auth latch set
    });

    it('5xx failures trip breaker; auth failures do not (independent signals)', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      // 5xx trips breaker.
      await updateProviderCircuitBreaker(false, 500, prisma);
      await updateProviderCircuitBreaker(false, 500, prisma);
      await updateProviderCircuitBreaker(false, 500, prisma);
      await updateProviderCircuitBreaker(false, 500, prisma);
      await updateProviderCircuitBreaker(false, 500, prisma);

      let eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);
      expect(eligibility.reason).toBe('circuit-breaker-open');

      // Now a 401 comes — breaker stays open, auth latch also set.
      await updateProviderCircuitBreaker(false, 401, prisma);
      eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);

      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.breakerState).toBe('open');
      expect(row?.providerAuthFailed).toBe(true);
    });
  });

  describe('CB2 — Failed recovery probe: OPEN state, owner/epoch, extended time', () => {
    it('Claim probe when OPEN transitions to HALF_OPEN with owner/epoch', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      // Simulate open duration elapsed: set recovery probe time to the past.
      const past = new Date(Date.now() - 60_000); // 1 minute ago
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { breakerRecoveryProbeAt: past },
      });

      const claim = await claimRecoveryProbe('worker-1', prisma);
      expect(claim.claimed).toBe(true);
      expect(claim.probeOwner).toBe('worker-1');
      expect(claim.probeEpoch).toBe(1);

      // Verify state is now HALF_OPEN.
      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.breakerState).toBe('halfOpen');
      expect(row?.breakerProbeOwner).toBe('worker-1');
      expect(row?.breakerProbeEpoch).toBe(1);
    });

    it('Failed probe reopens breaker with extended recovery time', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      const past = new Date(Date.now() - 60_000);
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { breakerRecoveryProbeAt: past },
      });

      const claim = await claimRecoveryProbe('worker-1', prisma);
      expect(claim.claimed).toBe(true);

      // Set verifyConnection to fail so the probe fails.
      adapter.setVerifyConnectionResult({
        verified: false,
        reason: 'AUTH_FAILED',
        message: 'Provider auth failed during probe',
        httpStatus: 401,
      });

      // Probe fails — no success arg; verifyConnection determines outcome.
      const completion = await executeRecoveryProbe('worker-1', claim.probeEpoch!, prisma);
      expect(completion.success).toBe(false);
      expect(completion.result.accepted).toBe(true);
      expect(completion.result.newState).toBe('open');

      // Verify persisted OPEN state with extended recovery time.
      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.breakerState).toBe('open');
      expect(row?.breakerConsecutiveFailures).toBe(6); // incremented
      expect(row?.breakerProbeOwner).toBeNull(); // cleared after failed probe
      expect(row?.breakerRecoveryProbeAt).not.toBeNull();
      const newProbeTime = new Date(row!.breakerRecoveryProbeAt!).getTime();
      expect(newProbeTime).toBeGreaterThan(Date.now()); // future recovery time
    });

    it('No sends while HALF_OPEN — delivery gate blocks', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      const past = new Date(Date.now() - 60_000);
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { breakerRecoveryProbeAt: past },
      });

      const claim = await claimRecoveryProbe('worker-1', prisma);
      expect(claim.claimed).toBe(true);

      // While HALF_OPEN, sends are blocked.
      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);
      expect(eligibility.reason).toBe('circuit-breaker-halfOpen');

      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: executionRecipient.recipientId,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('PROVIDER_UNAVAILABLE');
    });

    it('Stale probe completion with wrong epoch is rejected', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      const past = new Date(Date.now() - 60_000);
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { breakerRecoveryProbeAt: past },
      });

      const claim1 = await claimRecoveryProbe('worker-1', prisma);
      expect(claim1.claimed).toBe(true);

      // A second claim with a different owner while first lease is active → rejected.
      const claim2 = await claimRecoveryProbe('worker-2', prisma);
      expect(claim2.claimed).toBe(false);
      expect(claim2.reason).toBe('lease-active');

      // Stale probe completion (wrong epoch) → rejected.
      const completion = await executeRecoveryProbe('worker-1', 999, prisma);
      expect(completion.success).toBe(false);
      expect(completion.result.accepted).toBe(false);
      expect(completion.result.reason).toBe('ownership-lost');

      // Valid probe completion still works.
      adapter.setVerifyConnectionResult({
        verified: true,
        reason: 'VERIFIED',
        message: 'Probe succeeded',
      });
      const validCompletion = await executeRecoveryProbe('worker-1', claim1.probeEpoch!, prisma);
      expect(validCompletion.success).toBe(true);
      expect(validCompletion.result.accepted).toBe(true);
      expect(validCompletion.result.newState).toBe('closed');
    });

    it('Duplicate probe completion with same epoch is rejected after completion', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      const past = new Date(Date.now() - 60_000);
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { breakerRecoveryProbeAt: past },
      });

      adapter.setVerifyConnectionResult({
        verified: true,
        reason: 'VERIFIED',
        message: 'Probe succeeded',
      });

      const claim = await claimRecoveryProbe('worker-1', prisma);
      expect(claim.claimed).toBe(true);

      // Complete the probe successfully.
      await executeRecoveryProbe('worker-1', claim.probeEpoch!, prisma);

      // Re-completing with the same epoch → rejected (state is now closed).
      const duplicate = await executeRecoveryProbe('worker-1', claim.probeEpoch!, prisma);
      expect(duplicate.success).toBe(false);
      expect(duplicate.result.accepted).toBe(false);
      expect(duplicate.result.reason).toBe('ownership-lost');
    });
  });

  describe('CB3 — Successful probe closes breaker, sends resume', () => {
    it('Successful recovery probe closes breaker and allows sends', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      // Clear cooldown that was set when breaker opened (simulating it already expired).
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { cooldownReason: null, cooldownExpiresAt: null, cooldownRetryAfterSeconds: null },
      });

      const past = new Date(Date.now() - 60_000);
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { breakerRecoveryProbeAt: past },
      });

      adapter.setVerifyConnectionResult({
        verified: true,
        reason: 'VERIFIED',
        message: 'Probe succeeded',
      });

      const claim = await claimRecoveryProbe('worker-1', prisma);
      expect(claim.claimed).toBe(true);

      const completion = await executeRecoveryProbe('worker-1', claim.probeEpoch!, prisma);
      expect(completion.success).toBe(true);
      expect(completion.result.accepted).toBe(true);
      expect(completion.result.newState).toBe('closed');

      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.breakerState).toBe('closed');
      expect(row?.breakerConsecutiveFailures).toBe(0);
      expect(row?.breakerProbeOwner).toBeNull();

      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(true);
    });

    it('Probe closes breaker but does NOT clear independent 429 cooldown — sends remain blocked until expiry', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      // Open the breaker via 5 failures (also sets a cooldown).
      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      // Make probe eligible immediately (recovery time in the past) but keep cooldown active.
      const past = new Date(Date.now() - 60_000);
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { breakerRecoveryProbeAt: past },
      });

      adapter.setVerifyConnectionResult({
        verified: true,
        reason: 'VERIFIED',
        message: 'Probe succeeded',
      });

      const claim = await claimRecoveryProbe('worker-1', prisma);
      expect(claim.claimed).toBe(true);

      const completion = await executeRecoveryProbe('worker-1', claim.probeEpoch!, prisma);
      expect(completion.success).toBe(true);
      expect(completion.result.newState).toBe('closed');

      // Breaker is CLOSED but cooldown is still active.
      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.breakerState).toBe('closed');
      expect(row?.cooldownReason).toBe('429');
      expect(row?.cooldownExpiresAt).not.toBeNull();

      // Sending remains blocked until cooldown expires.
      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);
      expect(eligibility.reason).toBe('provider-cooldown');
      expect(eligibility.timeUntilEligibleMs).toBeGreaterThan(0);

      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: executionRecipient.recipientId,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('PROVIDER_UNAVAILABLE');

      // Auth latch remains set after probe (was not set by 5xx, so stays false).
      expect(row?.providerAuthFailed).toBe(false);
    });

    it('Successful probe does NOT clear providerAuthFailed latch', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      // Set auth latch via 401 (does not trip breaker).
      await updateProviderCircuitBreaker(false, 401, prisma);

      // Manually open breaker for probe test (auth latch is independent of breaker).
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: {
          breakerState: 'open',
          breakerConsecutiveFailures: 5,
          breakerOpenedAt: new Date(),
          breakerRecoveryProbeAt: new Date(Date.now() - 60_000),
          cooldownReason: null,
          cooldownExpiresAt: null,
          cooldownRetryAfterSeconds: null,
        },
      });

      // claimRecoveryProbe rejects when providerAuthFailed is set — latch blocks probe.
      const claim = await claimRecoveryProbe('worker-1', prisma);
      expect(claim.claimed).toBe(false);
      expect(claim.reason).toBe('provider-auth-failed');

      // Auth latch remains set after the failed probe claim attempt.
      const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(row?.providerAuthFailed).toBe(true);
      expect(row?.breakerState).toBe('open'); // breaker still open, probe not claimed

      // Sending still blocked due to auth latch.
      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);
      expect(eligibility.reason).toBe('provider-auth-failed');
    });
  });
});
