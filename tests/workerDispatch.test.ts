import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { ExecutionQueueWorker } from '../apps/server/src/services/executionQueueWorker';
import { whatsappProviderRegistry } from '../apps/server/src/services/whatsapp';
import { createSuccessfulMock } from '../apps/server/src/services/whatsapp/mockWhatsAppAdapter';
import { createExecutionSnapshot } from '../apps/server/src/utils/campaignExecution.util';
import { execSync } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const REPO_ROOT = path.join(__dirname, '..');
const TEST_DB_PATH = path.join(os.tmpdir(), `worker-dispatch-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
const TEST_DB_URL = `file:${TEST_DB_PATH}`;

describe('Worker startup-dispatch integration', () => {
  let prisma: PrismaClient;
  let worker: ExecutionQueueWorker;

  beforeEach(async () => {
    process.env.DATABASE_URL = TEST_DB_URL;
    process.env.WHATSAPP_PROVIDER = 'none';
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    execSync('npx prisma db push --schema=prisma/schema.prisma --skip-generate', {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: TEST_DB_URL },
      stdio: 'pipe',
    });
    const mock = createSuccessfulMock();
    whatsappProviderRegistry.getAdapter = () => mock as any;
    worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 100000 });
  });

  afterEach(async () => {
    await worker.stop();
    await prisma.$disconnect();
    try { fs.unlinkSync(TEST_DB_PATH); } catch {}
  });

  it('discovers and starts a PENDING execution', async () => {
    const campaign = await prisma.campaign.create({ data: { name: 'c', status: 'READY' } });
    const message = await prisma.message.create({ data: { name: 'm', body: 'hi', status: 'ACTIVE' } });
    await prisma.campaign.update({ where: { id: campaign.id }, data: { messageId: message.id } });
    const recipient = await prisma.recipient.create({ data: { name: 'r', whatsappNumber: '9999999999', normalizedPhone: '9999999999', source: 'manual', consentStatus: 'GRANTED' } });
    await prisma.campaignRecipient.create({ data: { campaignId: campaign.id, recipientId: recipient.id } });
    await prisma.campaignSchedule.create({
      data: { campaignId: campaign.id, scheduledAt: new Date(Date.now() - 60_000), timezone: 'Asia/Kolkata', status: 'SCHEDULED' },
    });

    const snapshot = await createExecutionSnapshot(prisma, campaign.id, { now: new Date() });
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    expect(snapshot.execution.status).toBe('PENDING');
    expect(snapshot.execution.startedAt).toBeNull();

    await worker.processCycle();
    const updated = await prisma.campaignExecution.findUnique({ where: { id: snapshot.execution.id } });
    expect(updated?.status).toBe('COMPLETED');
    expect(updated?.startedAt).not.toBeNull();
    const recip = await prisma.campaignExecutionRecipient.findFirst({ where: { executionId: snapshot.execution.id } });
    expect(recip?.status).toBe('SENT');
    expect(recip?.providerMessageId).toBeTruthy();
  });
});
