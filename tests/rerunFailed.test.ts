/**
 * Rerun Failed Tests (adapted for recovery-final)
 *
 * Tests the safe "Rerun Failed" functionality. Recovery-final's
 * createRerunFailedExecution includes only genuinely FAILED recipients
 * (UNCERTAIN and EXPIRED are excluded; they require reconciliation /
 * admin approval respectively). New recipients are created as PENDING in a
 * new execution with a snapshot of the campaign's current message/media.
 *
 * Uses an isolated disposable temp SQLite database.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createRerunFailedExecution } from '../apps/server/src/utils/campaignExecution.util';
import { execSync } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const REPO_ROOT = path.join(__dirname, '..');
const TEST_DB_PATH = path.join(
  os.tmpdir(),
  `test-rerun-failed-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
);
const TEST_DB_URL = `file:${TEST_DB_PATH}`;

describe('Rerun Failed Tests (recovery-final)', () => {
  let testPrisma: PrismaClient;

  beforeEach(async () => {
    testPrisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    execSync('npx prisma db push --schema=prisma/schema.prisma --skip-generate', {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: TEST_DB_URL },
      stdio: 'pipe',
    });
  });

  afterEach(async () => {
    await testPrisma.$disconnect();
    try {
      fs.unlinkSync(TEST_DB_PATH);
      fs.unlinkSync(TEST_DB_PATH + '-shm');
      fs.unlinkSync(TEST_DB_PATH + '-wal');
    } catch { /* ignore */ }
  });

  async function makeCampaignWithExecution(executionStatus: string, recipientSpecs: Array<{ phone: string; status: string; errorCode?: string; errorMessage?: string }>) {
    const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
    const message = await testPrisma.message.create({ data: { name: 'Test Message', body: 'Test body' } });
    await testPrisma.campaign.update({ where: { id: campaign.id }, data: { messageId: message.id } });
    const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
    const execution = await testPrisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        scheduleId: schedule.id,
        status: executionStatus,
        scheduledAt: new Date(),
        startedAt: new Date(),
        completedAt: executionStatus === 'COMPLETED' || executionStatus === 'FAILED' ? new Date() : undefined,
        failedAt: executionStatus === 'FAILED' ? new Date() : undefined,
        messageBody: 'Test',
      },
    });

    for (const spec of recipientSpecs) {
      const recipient = await testPrisma.recipient.create({
        data: {
          name: 'R',
          whatsappNumber: spec.phone,
          normalizedPhone: spec.phone.replace(/\D/g, ''),
          status: 'ACTIVE',
          source: 'MANUAL',
        },
      });
      await testPrisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: spec.phone,
          name: 'R',
          status: spec.status,
          ...(spec.errorCode ? { errorCode: spec.errorCode } : {}),
          ...(spec.errorMessage ? { errorMessage: spec.errorMessage } : {}),
        },
      });
    }
    return { campaign, execution };
  }

  it('should create rerun execution with only FAILED recipients (UNCERTAIN excluded)', async () => {
    const { campaign, execution } = await makeCampaignWithExecution('COMPLETED', [
      { phone: '+15551111111', status: 'SENT' },
      { phone: '+15552222222', status: 'DELIVERED' },
      { phone: '+15553333333', status: 'READ' },
      { phone: '+15554444444', status: 'FAILED', errorCode: 'WHATSAPP_CONFIGURATION_INVALID', errorMessage: 'Invalid number' },
      { phone: '+15555555555', status: 'UNCERTAIN', errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE', errorMessage: 'Crash during send' },
    ]);

    const result = await createRerunFailedExecution(testPrisma, campaign.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // "Rerun Failed" includes only genuinely FAILED recipients; UNCERTAIN is excluded.
    const newRecipients = await testPrisma.campaignExecutionRecipient.findMany({
      where: { executionId: result.execution.id },
    });
    expect(newRecipients.length).toBe(1);
    expect(newRecipients.map((r) => r.status).sort()).toEqual(['PENDING']);

    // Original recipients unchanged.
    const originalRecipients = await testPrisma.campaignExecutionRecipient.findMany({
      where: { executionId: execution.id },
    });
    expect(originalRecipients.length).toBe(5);
  });

  it('should return error when no eligible recipients', async () => {
    const { campaign } = await makeCampaignWithExecution('COMPLETED', [
      { phone: '+15551111111', status: 'SENT' },
      { phone: '+15552222222', status: 'DELIVERED' },
    ]);

    const result = await createRerunFailedExecution(testPrisma, campaign.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NO_ELIGIBLE_RECIPIENTS');
  });

  it('should exclude EXPIRED recipients and include only FAILED', async () => {
    const { campaign } = await makeCampaignWithExecution('FAILED', [
      { phone: '+15551111111', status: 'EXPIRED', errorCode: 'HARD_STOP', errorMessage: 'Hard stop deadline passed' },
      { phone: '+15552222222', status: 'FAILED', errorCode: 'WHATSAPP_CONFIGURATION_INVALID', errorMessage: 'Invalid number' },
    ]);

    const result = await createRerunFailedExecution(testPrisma, campaign.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // EXPIRED requires separate admin approval, so only the FAILED recipient is included.
    const newRecipients = await testPrisma.campaignExecutionRecipient.findMany({
      where: { executionId: result.execution.id },
    });
    expect(newRecipients.length).toBe(1);
    expect(newRecipients.map((r) => r.status).sort()).toEqual(['PENDING']);
  });

  it('should exclude PENDING and SENDING recipients', async () => {
    const { campaign } = await makeCampaignWithExecution('RUNNING', [
      { phone: '+15551111111', status: 'PENDING' },
      { phone: '+15552222222', status: 'SENDING' },
      { phone: '+15553333333', status: 'FAILED', errorCode: 'WHATSAPP_CONFIGURATION_INVALID' },
      { phone: '+15554444444', status: 'UNCERTAIN', errorCode: 'WHATSAPP_PROVIDER_UNAVAILABLE' },
    ]);

    const result = await createRerunFailedExecution(testPrisma, campaign.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Only FAILED is eligible; PENDING, SENDING, and UNCERTAIN are excluded.
    const newRecipients = await testPrisma.campaignExecutionRecipient.findMany({
      where: { executionId: result.execution.id },
    });
    expect(newRecipients.length).toBe(1);
    expect(newRecipients.map((r) => r.status).sort()).toEqual(['PENDING']);
  });

  it('should preserve snapshot data (message, media) in new execution', async () => {
    const campaign = await testPrisma.campaign.create({ data: { name: 'Test', status: 'READY' } });
    const message = await testPrisma.message.create({
      data: {
        name: 'Original Message',
        body: 'Original message body',
        language: 'en',
        media: { create: { filename: 'media-123.jpg', mimeType: 'image/jpeg', size: 123, storagePath: '/uploads/media-123.jpg' } },
      },
    });
    await testPrisma.campaign.update({ where: { id: campaign.id }, data: { messageId: message.id } });
    const schedule = await testPrisma.campaignSchedule.create({ data: { campaignId: campaign.id, scheduledAt: new Date(), timezone: 'UTC', status: 'SCHEDULED' } });
    await testPrisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        scheduleId: schedule.id,
        status: 'COMPLETED',
        scheduledAt: new Date(),
        startedAt: new Date(),
        completedAt: new Date(),
        messageBody: 'Original message body',
        messageName: 'Original Message',
        messageLanguage: 'en',
        mediaId: 'media-123',
        mediaPath: '/uploads/media-123.jpg',
      },
    });
    const recipient = await testPrisma.recipient.create({ data: { name: 'R1', whatsappNumber: '+15551111111', normalizedPhone: '15551111111', status: 'ACTIVE', source: 'MANUAL' } });
    await testPrisma.campaignExecutionRecipient.create({ data: { executionId: (await testPrisma.campaignExecution.findFirstOrThrow({ where: { campaignId: campaign.id } })).id, recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'FAILED', errorCode: 'WHATSAPP_CONFIGURATION_INVALID' } });

    const result = await createRerunFailedExecution(testPrisma, campaign.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const newExecution = result.execution;
    expect(newExecution.messageBody).toBe('Original message body');
    expect(newExecution.messageName).toBe('Original Message');
    expect(newExecution.messageLanguage).toBe('en');
    expect(newExecution.mediaId).toBeDefined();
    expect(newExecution.mediaPath).toBe('/uploads/media-123.jpg');
  });
});
