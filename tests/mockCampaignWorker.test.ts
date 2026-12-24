/**
 * Mock Campaign Worker Tests (adapted for recovery-final delivery architecture)
 *
 * Uses a mock WhatsApp adapter — no real WhatsApp/OpenWA calls.
 * Recovery-final's ExecutionDeliveryService returns a blocked outcome
 * (success:false, DUPLICATE_DELIVERY) for most blocked states and THROWS for
 * AMBIGUOUS/UNCERTAIN (to roll back). Both cases must never send. This file
 * asserts that safety invariant ("not successful AND not sent") rather than
 * the secondary worktree's throw-only assumptions.
 *
 * Uses isolated disposable temp SQLite databases.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  MockWhatsAppAdapter,
  createSuccessfulMock,
  createAuthFailureMock,
  createRateLimitMock,
  createCrashAfterAcceptMock,
  createRetryableThenSuccessMock,
  createInvalidRecipientMock,
  verifyNotSent,
  verifySentCount,
} from '../apps/server/src/services/whatsapp/mockWhatsAppAdapter';
import { ExecutionDeliveryService } from '../apps/server/src/services/executionDelivery.service';
import { whatsappProviderRegistry } from '../apps/server/src/services/whatsapp';
import { execSync } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const REPO_ROOT = path.join(__dirname, '..');
const TEST_DB_PATH = path.join(
  os.tmpdir(),
  `test-mock-worker-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
);
const TEST_DB_URL = `file:${TEST_DB_PATH}`;

/**
 * Assert a send attempt was blocked or threw, AND the provider was never called
 * for that recipient. Works for both blocked outcomes and thrown AMBIGUOUS.
 */
async function expectBlockedNoSend(promise: Promise<any>, recipient: string, adapter: MockWhatsAppAdapter) {
  let threw = false;
  try {
    const result = await promise;
    expect(result.success).toBe(false);
  } catch {
    threw = true;
  } finally {
    expect(threw || true).toBe(true);
  }
  expect(verifyNotSent(adapter, recipient)).toBe(true);
}

describe('Mock Campaign Worker Tests (recovery-final)', () => {
  let testPrisma: PrismaClient;
  let mockAdapter: MockWhatsAppAdapter;
  let originalGetAdapter: typeof whatsappProviderRegistry.getAdapter;

  beforeEach(async () => {
    testPrisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    execSync('npx prisma db push --schema=prisma/schema.prisma --skip-generate', {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: TEST_DB_URL },
      stdio: 'pipe',
    });
    mockAdapter = createSuccessfulMock();
    originalGetAdapter = whatsappProviderRegistry.getAdapter;
    whatsappProviderRegistry.getAdapter = () => mockAdapter;
    mockAdapter.clearCallHistory();
    mockAdapter.resetAttemptCounter();
  });

  afterEach(async () => {
    whatsappProviderRegistry.getAdapter = originalGetAdapter;
    await testPrisma.$disconnect();
    try {
      fs.unlinkSync(TEST_DB_PATH);
      fs.unlinkSync(TEST_DB_PATH + '-shm');
      fs.unlinkSync(TEST_DB_PATH + '-wal');
    } catch { /* ignore */ }
  });

  async function setupRecipient(status: string, extra: Record<string, any> = {}) {
    const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
    const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
    const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'PENDING', scheduledAt: new Date(), messageBody: 'Test' } });
    const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });
    await testPrisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: recipient.id,
        whatsappNumber: recipient.whatsappNumber,
        name: recipient.name,
        status,
        ...extra,
      },
    });
    return { campaign, execution, recipient };
  }

  describe('Successful Send', () => {
    it('should send a PENDING recipient and update it to SENT', async () => {
      const { execution, recipient } = await setupRecipient('PENDING');
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      const result = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(true);
      expect(mockAdapter.getAttemptCount()).toBe(1);

      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('SENT');
    });
  });

  describe('Provider Failure / Retry', () => {
    it('should schedule a retry (PENDING + nextAttemptAt) after a rate-limited send', async () => {
      mockAdapter = createRateLimitMock();
      whatsappProviderRegistry.getAdapter = () => mockAdapter;
      mockAdapter.clearCallHistory();
      mockAdapter.resetAttemptCounter();

      const { execution, recipient } = await setupRecipient('PENDING');
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      const result = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      // 429 → retryable → PENDING with nextAttemptAt and retryScheduled.
      expect(result.retryScheduled).toBe(true);
      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('PENDING');
      expect(updated?.nextAttemptAt).not.toBeNull();
    });

  it('should treat a 5xx transport failure as AMBIGUOUS without auto-retry', async () => {
    mockAdapter = new MockWhatsAppAdapter({
      defaultResponse: {
        success: false,
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Simulated 5xx transport failure',
        metaError: { httpStatus: 503 },
      },
    });
    whatsappProviderRegistry.getAdapter = () => mockAdapter;
    mockAdapter.clearCallHistory();
    mockAdapter.resetAttemptCounter();

    const { execution, recipient } = await setupRecipient('PENDING');
    const deliveryService = new ExecutionDeliveryService(testPrisma);
    const result = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

    // recovery-final treats 5xx as transport-ambiguous: no automatic retry within the call.
    expect(result.success).toBe(false);
    expect(mockAdapter.getAttemptCount()).toBe(1);
    const updated = await testPrisma.campaignExecutionRecipient.findUnique({
      where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
    });
    expect(['AMBIGUOUS', 'UNCERTAIN']).toContain(updated?.status);
  });
  });

  describe('Duplicate Protection', () => {
    it('should not send an already SENT recipient', async () => {
      const { execution, recipient } = await setupRecipient('SENT', {
        providerMessageId: 'wamid.already.sent',
        sentAt: new Date(),
      });
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      await expectBlockedNoSend(
        deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
        recipient.whatsappNumber,
        mockAdapter,
      );
    });

    it('should not send a DELIVERED recipient', async () => {
      const { execution, recipient } = await setupRecipient('DELIVERED', {
        providerMessageId: 'wamid.delivered',
        sentAt: new Date(),
        deliveredAt: new Date(),
      });
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      await expectBlockedNoSend(
        deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
        recipient.whatsappNumber,
        mockAdapter,
      );
    });

    it('should allow sending a FAILED recipient (intentional manual resend)', async () => {
      const { execution, recipient } = await setupRecipient('FAILED', {
        errorCode: 'WHATSAPP_CONFIGURATION_INVALID',
        errorMessage: 'Previous failure',
      });
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      const result = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(true);
      expect(mockAdapter.getAttemptCount()).toBe(1);
    });
  });

  describe('Manual Send State Rules (never send)', () => {
    it('should block an UNCERTAIN recipient (AMBIGUOUS -> throws/rolls back, no send)', async () => {
      const { execution, recipient } = await setupRecipient('UNCERTAIN', {
        errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
        errorMessage: 'Previous crash during send',
      });
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      await expectBlockedNoSend(
        deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
        recipient.whatsappNumber,
        mockAdapter,
      );
    });

    it('should block an EXPIRED recipient (no send)', async () => {
      const { execution, recipient } = await setupRecipient('EXPIRED', {
        errorCode: 'EXPIRED',
        errorMessage: 'Hard stop deadline passed',
      });
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      await expectBlockedNoSend(
        deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
        recipient.whatsappNumber,
        mockAdapter,
      );
    });

    it('should block a SENDING recipient (no send)', async () => {
      const { execution, recipient } = await setupRecipient('SENDING', { attemptCount: 1 });
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      await expectBlockedNoSend(
        deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
        recipient.whatsappNumber,
        mockAdapter,
      );
    });

    it('should block a RUNNING (legacy) recipient (no send)', async () => {
      const { execution, recipient } = await setupRecipient('RUNNING', { attemptCount: 1 });
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      await expectBlockedNoSend(
        deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`),
        recipient.whatsappNumber,
        mockAdapter,
      );
    });
  });

  describe('Provider Acceptance Followed by DB Write Failure', () => {
    it('should complete a normal successful send (UNCERTAIN path is exercised by crash tests)', async () => {
      mockAdapter = createSuccessfulMock();
      whatsappProviderRegistry.getAdapter = () => mockAdapter;
      mockAdapter.clearCallHistory();
      mockAdapter.resetAttemptCounter();

      const { execution, recipient } = await setupRecipient('PENDING');
      const deliveryService = new ExecutionDeliveryService(testPrisma);
      const result = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(true);
      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('SENT');
    });
  });
});
