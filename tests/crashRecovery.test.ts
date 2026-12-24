/**
 * Crash Recovery Tests (adapted for recovery-final delivery architecture)
 *
 * Tests restart recovery and UNCERTAIN/AMBIGUOUS preservation against the
 * recovery-final executionDelivery/executionQueueWorker implementation, which
 * uses transactional claims, in-flight registration, and a central delivery
 * gate. Duplicate/blocked sends return a blocked outcome (success:false) rather
 * than throwing, except AMBIGUOUS/UNCERTAIN which throw to roll back.
 *
 * All databases are isolated disposable temp SQLite files.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  MockWhatsAppAdapter,
  createSuccessfulMock,
  createCrashAfterAcceptMock,
} from '../apps/server/src/services/whatsapp/mockWhatsAppAdapter';
import { ExecutionDeliveryService } from '../apps/server/src/services/executionDelivery.service';
import { ExecutionQueueWorker } from '../apps/server/src/services/executionQueueWorker';
import { whatsappProviderRegistry } from '../apps/server/src/services/whatsapp';
import { isSendable, isInFlight } from '../apps/server/src/utils/recipientStateMachine';
import { execSync } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

// Isolated disposable test database (never production/protected).
const REPO_ROOT = path.join(__dirname, '..');
const TEST_DB_PATH = path.join(
  os.tmpdir(),
  `test-crash-recovery-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
);
const TEST_DB_URL = `file:${TEST_DB_PATH}`;

describe('Crash Recovery Tests (recovery-final)', () => {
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

  describe('Restart Recovery - UNCERTAIN State', () => {
    it('should preserve UNCERTAIN recipients after restart (worker does not pick them up)', async () => {
      const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
      const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
      const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'RUNNING', scheduledAt: new Date(), startedAt: new Date(), messageBody: 'Test' } });
      const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });
      await testPrisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: recipient.whatsappNumber,
          name: recipient.name,
          status: 'UNCERTAIN',
          attemptCount: 1,
          errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
          errorMessage: 'Moved to UNCERTAIN from stale RUNNING after restart (outcome unknown)',
          nextAttemptAt: null,
        },
      });

      const worker = new ExecutionQueueWorker({ prisma: testPrisma });
      const result = await worker.processCycle();

      expect(result.processed).toBe(0);
      expect(result.sent).toBe(0);

      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('UNCERTAIN');
    });

    it('should not re-send UNCERTAIN recipient on manual send attempt (throws/rolls back, no send)', async () => {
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
          status: 'UNCERTAIN',
          attemptCount: 1,
          errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
          errorMessage: 'Simulated crash during send',
          nextAttemptAt: null,
        },
      });

      const deliveryService = new ExecutionDeliveryService(testPrisma);

      // AMBIGUOUS/UNCERTAIN must throw and roll back (no silent re-send).
      await expect(deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`))
        .rejects.toThrow(/ambiguous|reconciliation/i);
      expect(mockAdapter.getCallHistory().length).toBe(0);
    });
  });

  describe('Manual Send - PENDING recipient', () => {
    it('should treat PENDING as sendable and not in-flight', () => {
      expect(isSendable('PENDING')).toBe(true);
      expect(isInFlight('PENDING')).toBe(false);
      expect(isInFlight('SENDING')).toBe(true);
      expect(isInFlight('RUNNING')).toBe(true);
    });

    it('should allow manual send of PENDING recipient and mark it SENT', async () => {
      const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
      const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
      const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'PENDING', scheduledAt: new Date(), messageBody: 'Test' } });
      const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });
      await testPrisma.campaignExecutionRecipient.create({ data: { executionId: execution.id, recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'PENDING' } });

      const deliveryService = new ExecutionDeliveryService(testPrisma);
      const result = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(true);
      expect(result.providerMessageId).toBeDefined();

      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('SENT');

      // A second manual send must be blocked (no duplicate provider call).
      mockAdapter.clearCallHistory();
      const second = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);
      expect(second.success).toBe(false);
      expect(second.errorCode).toBe('DUPLICATE_DELIVERY');
      expect(mockAdapter.getCallHistory().length).toBe(0);
    });
  });

  describe('Stale RUNNING Recovery', () => {
    it('should move stale RUNNING to UNCERTAIN (not PENDING)', async () => {
      const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
      const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
      const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'RUNNING', scheduledAt: new Date(), startedAt: new Date(), messageBody: 'Test' } });
      const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });

      const staleDate = new Date(Date.now() - 15 * 60 * 1000);
      await testPrisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: recipient.whatsappNumber,
          name: recipient.name,
          status: 'RUNNING',
          attemptCount: 1,
          updatedAt: staleDate,
        },
      });

      const worker = new ExecutionQueueWorker({ prisma: testPrisma });
      const recovered = await worker.recoverStaleInFlight();

      expect(recovered).toBe(1);

      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('UNCERTAIN');
      expect(updated?.nextAttemptAt).toBeNull();
      expect(updated?.errorMessage).toContain('UNCERTAIN');
    });

    it('should move cancelled execution RUNNING to UNCERTAIN immediately', async () => {
      const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
      const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
      const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'CANCELLED', scheduledAt: new Date(), messageBody: 'Test' } });
      const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });

      await testPrisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: recipient.whatsappNumber,
          name: recipient.name,
          status: 'RUNNING',
          attemptCount: 1,
        },
      });

      const worker = new ExecutionQueueWorker({ prisma: testPrisma });
      const recovered = await worker.recoverStaleInFlight();

      expect(recovered).toBe(1);

      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('UNCERTAIN');
      expect(updated?.errorMessage).toContain('cancelled execution');
    });
  });

  describe('Crash After Provider Accept', () => {
    it('should move recipient to UNCERTAIN when crash occurs after provider accept', async () => {
      mockAdapter = createCrashAfterAcceptMock();
      whatsappProviderRegistry.getAdapter = () => mockAdapter;

      const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
      const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
      const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'PENDING', scheduledAt: new Date(), messageBody: 'Test' } });
      const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });
      await testPrisma.campaignExecutionRecipient.create({ data: { executionId: execution.id, recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'PENDING' } });

      const deliveryService = new ExecutionDeliveryService(testPrisma);
      const result = await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      expect(result.success).toBe(false);
      // recovery-final transport-uncertain settlement returns TRANSPORT_AMBIGUOUS.
      expect(result.errorCode).toBe('TRANSPORT_AMBIGUOUS');

      const updated = await testPrisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: recipient.id } },
      });
      expect(updated?.status).toBe('UNCERTAIN');
      expect(updated?.errorMessage).toContain('Simulated crash after provider accepted message');
    });

    it('should not re-send UNCERTAIN recipient on subsequent worker cycle', async () => {
      mockAdapter = createCrashAfterAcceptMock();
      whatsappProviderRegistry.getAdapter = () => mockAdapter;

      const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
      const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
      const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'PENDING', scheduledAt: new Date(), messageBody: 'Test' } });
      const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });
      await testPrisma.campaignExecutionRecipient.create({ data: { executionId: execution.id, recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'PENDING' } });

      const deliveryService = new ExecutionDeliveryService(testPrisma);
      await deliveryService.sendExecutionRecipient(`${execution.id}:${recipient.id}`);

      mockAdapter.clearCallHistory();

      const worker = new ExecutionQueueWorker({ prisma: testPrisma });
      const result = await worker.processCycle();

      expect(result.processed).toBe(0);
      expect(mockAdapter.getCallHistory().length).toBe(0);
    });
  });

  describe('Session Protection on Crash', () => {
    it('should pause campaign on session error during send', async () => {
      // The adapter must report an UNVERIFIED connection so the worker's
      // CampaignProtectionService pauses the campaign. (Default mock verifies
      // successfully, which would not pause.)
      const authFailureMock = new MockWhatsAppAdapter({
        defaultResponse: {
          success: false,
          errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE',
          errorMessage: 'OpenWA rejected the configured API key (unauthorized).',
          metaError: { httpStatus: 401 },
        },
        verifyConnectionResult: {
          verified: false,
          reason: 'AUTH_FAILED',
          message: 'OpenWA rejected the configured API key (unauthorized).',
          httpStatus: 401,
        },
      });
      whatsappProviderRegistry.getAdapter = () => authFailureMock;

      const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
      const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
      const execution = await testPrisma.campaignExecution.create({ data: { campaignId: campaign.id, scheduleId: schedule.id, status: 'RUNNING', scheduledAt: new Date(), startedAt: new Date(), messageBody: 'Test' } });
      const recipient = await testPrisma.recipient.create({ data: { name: 'Test', whatsappNumber: '+15551234567', normalizedPhone: '15551234567', status: 'ACTIVE', source: 'MANUAL', consentStatus: 'GRANTED' } });
      await testPrisma.campaignExecutionRecipient.create({ data: { executionId: execution.id, recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'PENDING' } });

      const worker = new ExecutionQueueWorker({ prisma: testPrisma });
      const result = await worker.processCycle();

      expect(result.paused).toBeGreaterThan(0);

      const updatedExecution = await testPrisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updatedExecution?.status).toBe('PAUSED');
    });
  });
});
