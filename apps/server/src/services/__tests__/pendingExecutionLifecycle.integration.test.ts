/**
 * PENDING execution lifecycle integration test.
 *
 * Proves the real scheduler -> createExecutionSnapshot -> worker handoff can
 * move a freshly created PENDING execution to RUNNING and dispatch through the
 * actual queue worker/provider path on a disposable SQLite database.
 *
 * The database is an explicit PrismaClient in os.tmpdir(); config/db is mocked
 * so every controller/service in this module graph receives that same client.
 * The provider is the real MockWhatsAppAdapter via the provider registry, with
 * WHATSAPP_PROVIDER=none set as a fail-safe. No protected database is opened.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

const setup = vi.hoisted(() => {
  const tempRoot = process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp';
  const normalizedTempRoot = tempRoot.replace(/\\/g, '/');
  const databasePath = `${normalizedTempRoot}/pending-lifecycle-${process.pid}-${Date.now()}.db`;
  const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.WHATSAPP_PROVIDER = 'none';
  return { databasePath, databaseUrl };
});

vi.mock('../../config/db', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: process.env.DATABASE_URL! } },
  });
  return { prisma };
});

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = setup.databasePath;
const databaseUrl = setup.databaseUrl;

import { prisma } from '../../config/db';
import { ExecutionQueueWorker } from '../executionQueueWorker';
import { CampaignSchedulerService } from '../campaignScheduler.service';
import { createExecutionSnapshot } from '../../utils/campaignExecution.util';
import { MockWhatsAppAdapter } from '../whatsapp/mockWhatsAppAdapter';
import { whatsappProviderRegistry, resetWhatsAppAdapter } from '../whatsapp';

type RecordingAdapter = MockWhatsAppAdapter & { sendStatuses: string[] };

class RecordingMockAdapter extends MockWhatsAppAdapter {
  sendStatuses: string[] = [];

  async sendText(recipient: string, message: string) {
    const execution = await prisma.campaignExecution.findFirst({
      where: { recipients: { some: { recipient: { whatsappNumber: recipient } } } },
      select: { status: true },
    });
    this.sendStatuses.push(execution?.status ?? 'UNKNOWN');
    return super.sendText(recipient, message);
  }

  async sendMedia(recipient: string, media: any, caption?: string) {
    const execution = await prisma.campaignExecution.findFirst({
      where: { recipients: { some: { recipient: { whatsappNumber: recipient } } } },
      select: { status: true },
    });
    this.sendStatuses.push(execution?.status ?? 'UNKNOWN');
    return super.sendMedia(recipient, media, caption);
  }
}

let prismaClient: PrismaClient;
let worker: ExecutionQueueWorker;
let scheduler: CampaignSchedulerService;
let adapter: RecordingMockAdapter;
let sequence = 0;
let fakeNow: Date;

async function resetDatabase(): Promise<void> {
  await prismaClient.recipientSendClaim.deleteMany({});
  await prismaClient.inFlightRequest.deleteMany({});
  await prismaClient.recipientSuppression.deleteMany({});
  await prismaClient.globalStop.deleteMany({});
  await prismaClient.campaignRecipient.deleteMany({});
  await prismaClient.campaignSchedule.deleteMany({});
  await prismaClient.recipientTag.deleteMany({});
  await prismaClient.campaignExecutionRecipient.deleteMany({});
  await prismaClient.campaignExecution.deleteMany({});
  await prismaClient.campaign.deleteMany({});
  await prismaClient.recipient.deleteMany({});
  await prismaClient.providerState.deleteMany({});
  await prismaClient.auditLog.deleteMany({});
}

async function makeRecipient(): Promise<{ id: string; whatsappNumber: string }> {
  sequence += 1;
  const recipient = await prismaClient.recipient.create({
    data: {
      name: `Pending Lifecycle Recipient ${sequence}`,
      whatsappNumber: `155510${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `pending-lifecycle-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
  return { id: recipient.id, whatsappNumber: recipient.whatsappNumber };
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prismaClient.message.create({
    data: { name: `Pending Lifecycle Message ${sequence}`, body: 'Pending lifecycle test body', status: 'READY' },
  });
  const campaign = await prismaClient.campaign.create({
    data: { name: `Pending Lifecycle Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function addAudience(campaignId: string, recipientIds: string[]): Promise<void> {
  for (const recipientId of recipientIds) {
    await prismaClient.campaignRecipient.create({ data: { campaignId, recipientId } });
  }
}

async function makeSchedule(campaignId: string, scheduledAt: Date): Promise<string> {
  const schedule = await prismaClient.campaignSchedule.create({
    data: { campaignId, scheduledAt, timezone: 'Asia/Kolkata', status: 'SCHEDULED' },
  });
  return schedule.id;
}

async function createPendingExecution(campaignId: string, now: Date) {
  const result = await createExecutionSnapshot(prismaClient, campaignId, { now });
  if (!result.ok) throw new Error(`createExecutionSnapshot failed: ${result.error.code}`);
  if ('alreadyExisted' in result) {
    expect(result.alreadyExisted).toBe(false);
  }
  return result.execution;
}

async function executionRow(executionId: string) {
  return prismaClient.campaignExecution.findUnique({ where: { id: executionId } });
}

async function recipientRows(executionId: string) {
  return prismaClient.campaignExecutionRecipient.findMany({ where: { executionId } });
}

function completedSends() {
  return adapter
    .getCallHistory()
    .filter((call) => (call.method === 'sendText' || call.method === 'sendMedia') && call.result !== undefined);
}

function completedSendsTo(whatsappNumber: string) {
  return completedSends().filter((call) => call.args[0] === whatsappNumber);
}

beforeAll(async () => {
  const tempRoot = path.resolve(tmpdir()).replace(/\\/g, '/');
  if (!databasePath.startsWith(tempRoot + '/')) {
    throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
  }

  execFileSync(
    process.execPath,
    [
      path.join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js'),
      'db',
      'push',
      '--schema',
      path.join(repoRoot, 'prisma', 'schema.prisma'),
      '--skip-generate',
      '--accept-data-loss',
    ],
    { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' },
  );

  prismaClient = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  resetWhatsAppAdapter();
  adapter = new RecordingMockAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;

  fakeNow = new Date(Date.now() + 5 * 60_000);
  worker = new ExecutionQueueWorker({ prisma: prismaClient, clock: () => fakeNow });
  scheduler = new CampaignSchedulerService(60_000, async () => {}, () => fakeNow, 25, prismaClient);
}, 120_000);

beforeEach(async () => {
  fakeNow = new Date(Date.now() + 5 * 60_000);
  await resetDatabase();
  resetWhatsAppAdapter();
  adapter = new RecordingMockAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => adapter;
});

afterAll(async () => {
  resetWhatsAppAdapter();
  if (prismaClient) await prismaClient.$disconnect();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      rmSync(`${databasePath}${suffix}`, { force: true });
    } catch {
      /* temp file may linger briefly on Windows */
    }
  }
});

describe('PENDING execution lifecycle integration', () => {
  it('creates a fresh execution through createExecutionSnapshot in PENDING with PENDING recipients', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipients = [await makeRecipient(), await makeRecipient()];
    await addAudience(campaign.id, recipients.map((recipient) => recipient.id));
    const scheduledAt = new Date(Date.now() - 60_000);
    await makeSchedule(campaign.id, scheduledAt);

    const execution = await createPendingExecution(campaign.id, new Date());

    expect(execution.status).toBe('PENDING');
    expect(execution.startedAt).toBeNull();

    const rows = await recipientRows(execution.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'PENDING')).toBe(true);
  });

  it('transitions a fresh PENDING execution to RUNNING and dispatches every recipient through the worker', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipients = [await makeRecipient(), await makeRecipient()];
    await addAudience(campaign.id, recipients.map((recipient) => recipient.id));
    const scheduledAt = new Date(Date.now() - 60_000);
    await makeSchedule(campaign.id, scheduledAt);

    const execution = await createPendingExecution(campaign.id, new Date());
    expect(execution.status).toBe('PENDING');

    const result = await worker.processCycle();

    expect(result.processed).toBe(2);
    expect(result.sent).toBe(2);
    expect(result.failed).toBe(0);

    const updated = await executionRow(execution.id);
    expect(updated?.status).toBe('COMPLETED');
    expect(updated?.startedAt).not.toBeNull();

    const rows = await recipientRows(execution.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'SENT')).toBe(true);
    expect(rows.every((row) => Boolean(row.providerMessageId))).toBe(true);

    // The provider was invoked while the parent was RUNNING, proving the
    // PENDING -> RUNNING transition happened before dispatch, not after.
    expect(adapter.sendStatuses.length).toBe(2);
    expect(adapter.sendStatuses.every((status) => status === 'RUNNING')).toBe(true);

    for (const recipient of recipients) {
      expect(completedSendsTo(recipient.whatsappNumber)).toHaveLength(1);
    }
  });

  it('uses the real scheduler -> snapshot -> handoff -> worker path and observes PENDING before dispatch', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipients = [await makeRecipient(), await makeRecipient()];
    await addAudience(campaign.id, recipients.map((recipient) => recipient.id));
    const scheduledAt = new Date(Date.now() - 60_000);
    await makeSchedule(campaign.id, scheduledAt);

    let handedOffId: string | null = null;
    const observingScheduler = new CampaignSchedulerService(
      60_000,
      async (executionIds) => {
        expect(executionIds).toHaveLength(1);
        handedOffId = executionIds[0]!;
        const pending = await executionRow(handedOffId);
        expect(pending?.status).toBe('PENDING');
        const rows = await recipientRows(handedOffId);
        expect(rows.every((row) => row.status === 'PENDING')).toBe(true);
        await worker.processCycle();
      },
      () => fakeNow,
      25,
      prismaClient,
    );

    const result = await observingScheduler.processDueSchedules();

    expect(result.executed).toBe(1);
    expect(result.executionIds).toEqual([handedOffId]);
    expect(handedOffId).not.toBeNull();

    const updated = await executionRow(handedOffId!);
    expect(updated?.status).toBe('COMPLETED');
    expect((await recipientRows(handedOffId!)).every((row) => row.status === 'SENT')).toBe(true);
    expect(adapter.sendStatuses.every((status) => status === 'RUNNING')).toBe(true);
  });

  it('does not dispatch a PENDING execution whose scheduledAt is still in the future', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipients = [await makeRecipient(), await makeRecipient()];
    await addAudience(campaign.id, recipients.map((recipient) => recipient.id));
    const scheduledAt = new Date(Date.now() + 6 * 60 * 60 * 1000);
    await makeSchedule(campaign.id, scheduledAt);

    const execution = await createPendingExecution(campaign.id, new Date());
    expect(execution.status).toBe('PENDING');

    const result = await worker.processCycle();

    expect(result.processed).toBe(0);
    expect(result.sent).toBe(0);
    expect(await executionRow(execution.id)).toMatchObject({ status: 'PENDING' });
    expect((await recipientRows(execution.id)).every((row) => row.status === 'PENDING')).toBe(true);
    expect(completedSends()).toHaveLength(0);
  });

  it('is idempotent: a second cycle sends nothing and does not duplicate provider calls', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipients = [await makeRecipient(), await makeRecipient()];
    await addAudience(campaign.id, recipients.map((recipient) => recipient.id));
    const scheduledAt = new Date(Date.now() - 60_000);
    await makeSchedule(campaign.id, scheduledAt);

    const execution = await createPendingExecution(campaign.id, new Date());
    const first = await worker.processCycle();
    expect(first.sent).toBe(2);
    expect((await executionRow(execution.id))?.status).toBe('COMPLETED');

    const second = await worker.processCycle();
    expect(second.processed).toBe(0);
    expect(second.sent).toBe(0);
    expect(completedSends()).toHaveLength(2);
    for (const recipient of recipients) {
      expect(completedSendsTo(recipient.whatsappNumber)).toHaveLength(1);
    }
  });

  it('handles concurrent worker cycles without duplicate dispatch', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipients = [await makeRecipient(), await makeRecipient(), await makeRecipient()];
    await addAudience(campaign.id, recipients.map((recipient) => recipient.id));
    const scheduledAt = new Date(Date.now() - 60_000);
    await makeSchedule(campaign.id, scheduledAt);

    const execution = await createPendingExecution(campaign.id, new Date());

    const results = await Promise.all([worker.processCycle(), worker.processCycle()]);
    const totalSent = results.reduce((sum, result) => sum + result.sent, 0);

    expect(totalSent).toBe(3);
    expect((await executionRow(execution.id))?.status).toBe('COMPLETED');
    expect((await recipientRows(execution.id)).every((row) => row.status === 'SENT')).toBe(true);
    expect(completedSends()).toHaveLength(3);
    for (const recipient of recipients) {
      expect(completedSendsTo(recipient.whatsappNumber)).toHaveLength(1);
    }
  });

  it('routes a definitive recipient failure to a FAILED execution while the other recipient is SENT', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipients = [await makeRecipient(), await makeRecipient()];
    await addAudience(campaign.id, recipients.map((recipient) => recipient.id));
    const scheduledAt = new Date(Date.now() - 60_000);
    await makeSchedule(campaign.id, scheduledAt);

    adapter.setRecipientResponse(recipients[1].whatsappNumber, {
      success: false,
      errorCode: 'WHATSAPP_CONFIGURATION_INVALID',
      errorMessage: 'Invalid recipient number',
      metaError: { httpStatus: 400 },
    });

    const execution = await createPendingExecution(campaign.id, new Date());
    const result = await worker.processCycle();

    expect(result.failed).toBe(1);

    const updated = await executionRow(execution.id);
    expect(updated?.status).toBe('FAILED');

    const rows = await recipientRows(execution.id);
    const byRecipient = new Map(rows.map((row) => [row.recipientId, row]));
    expect(byRecipient.get(recipients[0].id)?.status).toBe('SENT');
    expect(byRecipient.get(recipients[1].id)?.status).toBe('FAILED');
    expect(byRecipient.get(recipients[1].id)?.errorCode).toBe('WHATSAPP_CONFIGURATION_INVALID');
  });
});
