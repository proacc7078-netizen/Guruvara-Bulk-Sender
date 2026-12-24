/**
 * Phase 7B — Provider scenarios: 403 distinct from 401, 429 cooldown with
 * controlled clock, duplicate webhook idempotency, out-of-order READ/DELIVERED,
 * authentication failure independent of circuit-breaker state.
 *
 * Requirement #6:
 *   - Explicit tests for 403 vs 401, 429 cooldown expiry (controlled clock),
 *     duplicate webhook idempotency, out-of-order READ/DELIVERED,
 *     authentication failure independent of breaker state.
 *
 * Isolated disposable SQLite database in the OS temp directory. Real Prisma
 * services, real ExecutionDeliveryService / webhook / cooldown methods,
 * mock WhatsApp adapter. No external services, no production server process,
 * no original database or backup.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { SendResult } from '../whatsapp/types';
import { ExecutionDeliveryService } from '../executionDelivery.service';
import {
  processWebhookEvents,
  updateRecipientStatus,
} from '../whatsapp/whatsappWebhook.service';
import {
  updateProviderCircuitBreaker,
  checkProviderEligibility,
  setProviderCooldown,
} from '../cooldown.service';
import { evaluateDeliveryGate } from '../deliveryGate.service';
import {
  whatsappProviderRegistry,
  resetWhatsAppAdapter,
} from '../whatsapp';
import { isRestoreActive, beginRestore, releaseRestore } from '../backup/restoreGuard.service';

// ---------------------------------------------------------------------------
// Path guard
// ---------------------------------------------------------------------------
const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase7b-provider-${process.pid}-${Date.now()}.db`);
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
let adapterCalls: Array<{ method: string; args: unknown[]; result?: unknown; error?: unknown }> = [];

class RecordingMockAdapter {
  private responses: Map<string, SendResult> = new Map();
  private defaultResponse: SendResult | null = null;

  setDefault(response: SendResult) {
    this.defaultResponse = response;
  }

  setResponse(number: string, response: SendResult) {
    this.responses.set(number, response);
  }

  async sendText(recipient: string, message: string): Promise<SendResult> {
    const result = this.responses.get(recipient) ?? this.defaultResponse ?? { success: true, providerMessageId: 'wamid.default' };
    adapterCalls.push({ method: 'sendText', args: [recipient, message], result });
    return result;
  }

  getCalls() {
    return adapterCalls;
  }

  clearCalls() {
    adapterCalls = [];
  }
}

let recordingAdapter: RecordingMockAdapter;

// ---------------------------------------------------------------------------
// Test DB lifecycle
// ---------------------------------------------------------------------------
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
      name: `Phase7B Provider Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155507${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase7b-provider-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Phase7B Provider Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Phase7B Provider Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function seedRunningExecutionWithRecipient() {
  const { campaign, message } = await makeCampaignWithMessage();
  const recipient = await makeRecipient();

  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      messageId: message.id,
      status: 'RUNNING',
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      startedAt: new Date('2026-12-18T10:00:00+05:30'),
      messageBody: 'Phase7B provider test body',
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

  releaseRestore('phase7b-provider-reset');
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  // Manage providerState directly with my test's client (resetProviderState
  // uses the singleton prisma from config/db.ts which connects to a different
  // database).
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
  recordingAdapter = new RecordingMockAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => recordingAdapter;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  releaseRestore('phase7b-provider-afterall');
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
// Phase 7B — Provider scenarios
// ===========================================================================

describe('Phase 7B — Provider scenarios', () => {
  describe('PS1 — 401 and 403 both produce PROVIDER_AUTH_FAILED (distinct scenarios)', () => {
    it('401 without providerMessageId -> terminal FAILED, PROVIDER_AUTH_FAILED latch', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      recordingAdapter.setDefault({
        success: false,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Unauthorized',
        metaError: { httpStatus: 401 },
      });

      const delivery = new ExecutionDeliveryService(prisma);
      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('PROVIDER_AUTH_FAILED');
      expect(result.retryScheduled).toBe(false);
      expect(result.stopBatch).toBe(true);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('FAILED');
      expect(row?.errorCode).toBe('PROVIDER_AUTH_FAILED');
      expect(row?.attemptCount).toBe(1);

      const state = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(state?.providerAuthFailed).toBe(true);
    });

    it('403 without providerMessageId -> terminal FAILED, PROVIDER_AUTH_FAILED latch (distinct from 401)', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      recordingAdapter.setDefault({
        success: false,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Forbidden',
        metaError: { httpStatus: 403 },
      });

      const delivery = new ExecutionDeliveryService(prisma);
      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('PROVIDER_AUTH_FAILED');
      expect(result.retryScheduled).toBe(false);
      expect(result.stopBatch).toBe(true);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('FAILED');
      expect(row?.errorCode).toBe('PROVIDER_AUTH_FAILED');
      expect(row?.attemptCount).toBe(1);

      const state = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(state?.providerAuthFailed).toBe(true);
    });

    it('401 with providerMessageId -> UNCERTAIN, claim retained, latch set', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      recordingAdapter.setDefault({
        success: false,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Unauthorized',
        providerMessageId: 'wamid.auth-1',
        metaError: { httpStatus: 401 },
      });

      const delivery = new ExecutionDeliveryService(prisma);
      const result = await delivery.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('PROVIDER_AUTH_FAILED');

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('UNCERTAIN');
      expect(row?.providerMessageId).toBe('wamid.auth-1');

      const claimCount = await prisma.recipientSendClaim.count({
        where: { executionId: execution.id, recipientId: recipient.id },
      });
      expect(claimCount).toBe(1); // claim retained
    });
  });

  describe('PS2 — 429 cooldown expiry with controlled clock', () => {
    it('429 sets cooldown, blocks sends until expiry, then recovers', async () => {
      const { execution, executionRecipient } = await seedRunningExecutionWithRecipient();

      // Apply a short cooldown via the service method.
      await setProviderCooldown('429', 429, 2, prisma);

      // While in cooldown, sends are blocked.
      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);
      expect(eligibility.reason).toBe('provider-cooldown');
      expect(eligibility.timeUntilEligibleMs).toBeGreaterThan(0);

      // Delivery gate also blocks.
      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: executionRecipient.recipientId,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('PROVIDER_UNAVAILABLE');

      // Simulate clock advancing past cooldown expiry.
      const past = new Date(Date.now() - 1000);
      await prisma.providerState.update({
        where: { id: 'singleton' },
        data: { cooldownExpiresAt: past },
      });

      // After expiry, sends are allowed again.
      const eligibilityAfter = await checkProviderEligibility(prisma);
      expect(eligibilityAfter.eligible).toBe(true);
    });
  });

  describe('PS3 — Duplicate webhook idempotency', () => {
    it('Duplicate DELIVERED webhook is idempotent, no status regression', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      // First DELIVERED webhook.
      const result1 = await processWebhookEvents([{
        providerMessageId: 'wamid.dup-1',
        status: 'DELIVERED',
        recipientPhone: recipient.whatsappNumber,
        timestamp: new Date('2026-12-18T11:00:00+05:30'),
      }], prisma);

      expect(result1[0].success).toBe(true);

      // Row should now have providerMessageId (set during settlement or webhook).
      const rowAfterFirst = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      // Note: processWebhookEvents finds recipient by providerMessageId, which won't
      // exist yet — event will be stored as unmatched. Then after settlement,
      // reconcileUnmatchedWebhookEvents applies it. For this test, set the
      // providerMessageId directly on the recipient row to simulate settlement.
      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
        data: { providerMessageId: 'wamid.dup-1', status: 'DELIVERED', deliveredAt: new Date() },
      });

      // Second identical DELIVERED webhook — idempotent.
      const result2 = await processWebhookEvents([{
        providerMessageId: 'wamid.dup-1',
        status: 'DELIVERED',
        recipientPhone: recipient.whatsappNumber,
        timestamp: new Date('2026-12-18T11:30:00+05:30'),
      }], prisma);

      expect(result2[0].success).toBe(true);

      // Status unchanged — no regression.
      const rowAfterSecond = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(rowAfterSecond?.status).toBe('DELIVERED');
      expect(rowAfterSecond?.deliveredAt).not.toBeNull();
    });
  });

  describe('PS4 — Out-of-order READ and DELIVERED events', () => {
    it('READ without preceding DELIVERED -> READ (strongest evidence wins)', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      // Set providerMessageId so webhook can match.
      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
        data: { providerMessageId: 'wamid.out-of-order-1', status: 'SENT', sentAt: new Date('2026-12-18T11:00:00+05:30') },
      });

      // READ arrives before DELIVERED.
      const result = await processWebhookEvents([{
        providerMessageId: 'wamid.out-of-order-1',
        status: 'READ',
        recipientPhone: recipient.whatsappNumber,
        timestamp: new Date('2026-12-18T11:30:00+05:30'),
      }], prisma);

      expect(result[0].success).toBe(true);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('READ');
      expect(row?.readAt).not.toBeNull();
    });

    it('DELIVERED after READ does not overwrite readAt or regress status', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      await prisma.campaignExecutionRecipient.update({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
        data: {
          providerMessageId: 'wamid.out-of-order-2',
          status: 'READ',
          readAt: new Date('2026-12-18T11:30:00+05:30'),
        },
      });

      // DELIVERED arrives after READ — must not overwrite readAt.
      const result = await processWebhookEvents([{
        providerMessageId: 'wamid.out-of-order-2',
        status: 'DELIVERED',
        recipientPhone: recipient.whatsappNumber,
        timestamp: new Date('2026-12-18T11:45:00+05:30'),
      }], prisma);

      expect(result[0].success).toBe(true);

      const row = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(row?.status).toBe('READ'); // READ wins over DELIVERED
      expect(row?.readAt).toEqual(new Date('2026-12-18T11:30:00+05:30'));
    });
  });

  describe('PS5 — Authentication failure independent of circuit-breaker state', () => {
    it('401 sets auth latch but does NOT trip circuit breaker', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      // 401 sets auth latch via service method (auth failures never trip the breaker).
      await updateProviderCircuitBreaker(false, 401, prisma);

      const state = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(state?.providerAuthFailed).toBe(true);
      expect(state?.breakerState).toBe('closed'); // breaker NOT tripped by auth failure

      // checkProviderEligibility returns NOT eligible due to auth latch.
      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(false);
      expect(eligibility.reason).toBe('provider-auth-failed');
    });

    it('5xx trips circuit breaker but does NOT set auth latch', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      // One 5xx failure trips breaker incrementally via service method.
      await updateProviderCircuitBreaker(false, 500, prisma);

      const state = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(state?.providerAuthFailed).toBe(false); // auth latch NOT set
      expect(state?.breakerConsecutiveFailures).toBe(1);

      // 1 failure < threshold 5, so still eligible.
      const eligibility = await checkProviderEligibility(prisma);
      expect(eligibility.eligible).toBe(true);
    });

    it('Breaker opens after 5 failures but auth latch remains independent', async () => {
      const { execution, recipient } = await seedRunningExecutionWithRecipient();

      // Five consecutive 5xx failures via service method to open the breaker.
      for (let i = 0; i < 5; i++) {
        await updateProviderCircuitBreaker(false, 500, prisma);
      }

      const state = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(state?.breakerState).toBe('open');
      expect(state?.providerAuthFailed).toBe(false); // auth latch independent

      // Sends blocked while breaker open.
      const gate = await evaluateDeliveryGate({
        executionId: execution.id,
        recipientId: recipient.id,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('PROVIDER_UNAVAILABLE');
    });
  });
});
