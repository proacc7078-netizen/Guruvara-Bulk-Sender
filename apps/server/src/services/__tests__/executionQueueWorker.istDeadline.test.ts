/**
 * Phase 5 same-day IST execution deadline tests.
 *
 * Isolated disposable SQLite database in the OS temp directory. No original
 * database, no migrations, no seeds, no live provider.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/services/__tests__/executionQueueWorker.istDeadline.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import {
  getISTDeadlineForDate,
  isExecutionDeadlinePassed,
} from '../../utils/istDeadline.util';
import {
  markExecutionPaused,
  markExecutionRunning,
} from '../../utils/campaignExecution.util';

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `ist-deadline-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let worker: any;
let scheduler: any;
let adapter: any;
let MockWhatsAppAdapterCtor: any;
let registry: any;
let originalGetAdapter: any;
let sequence = 0;
let fakeNow: Date;
let createExecution: any;
let rerunExecution: any;
let activityBackup: any;

const IST = '+05:30';
const at = (iso: string): Date => new Date(iso);
const IST_DAY_1_START = at('2026-12-18T10:00:00+05:30');
const IST_DAY_1_DEADLINE = getISTDeadlineForDate(IST_DAY_1_START);
const IST_DAY_2_START = at('2026-12-19T10:00:00+05:30');
const IST_DAY_2_DEADLINE = getISTDeadlineForDate(IST_DAY_2_START);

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

async function makeRecipient(label: string) {
  sequence += 1;
  return prisma.recipient.create({
    data: {
      name: `IST ${label} ${sequence}`,
      whatsappNumber: `15550${String(sequence).padStart(5, '0')}`,
      normalizedPhone: `ist-test-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithAudience(count = 2) {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `IST message ${sequence}`, body: 'IST test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `IST campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  const recipients = [];
  for (let i = 0; i < count; i++) {
    const recipient = await makeRecipient(`c${sequence}-${i}`);
    recipients.push(recipient);
    await prisma.campaignRecipient.create({
      data: { campaignId: campaign.id, recipientId: recipient.id },
    });
  }
  return { campaign, recipients };
}

async function makeSchedule(campaignId: string, scheduledAt: Date, status = 'SCHEDULED') {
  return prisma.campaignSchedule.create({
    data: { campaignId, scheduledAt, timezone: 'Asia/Kolkata', status },
  });
}

async function makeRunningExecution(opts: {
  startedAt: Date | null;
  scheduledAt: Date;
  scheduleId?: string | null;
  recipientStatuses?: string[];
}) {
  sequence += 1;
  const campaign = await prisma.campaign.create({
    data: { name: `IST execution ${sequence}`, status: 'READY' },
  });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      scheduleId: opts.scheduleId ?? null,
      status: 'RUNNING',
      scheduledAt: opts.scheduledAt,
      startedAt: opts.startedAt,
      messageBody: 'IST test body',
    },
  });
  const statuses = opts.recipientStatuses ?? ['PENDING', 'PENDING'];
  const recipients = [];
  for (const status of statuses) {
    const recipient = await makeRecipient(`exec-${sequence}`);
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
  return { execution, recipients };
}

function completedSends() {
  return adapter
    .getCallHistory()
    .filter((call: any) => (call.method === 'sendText' || call.method === 'sendMedia') && call.result !== undefined);
}

function sendsTo(whatsappNumber: string) {
  return completedSends().filter((call: any) => call.args[0] === whatsappNumber);
}

function recipientRows(executionId: string) {
  return prisma.campaignExecutionRecipient.findMany({ where: { executionId } });
}

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: null as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: any) {
      this.body = body;
      return this;
    },
  };
  return res;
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
      'db',
      'push',
      '--schema',
      path.join(repoRoot, 'prisma', 'schema.prisma'),
      '--skip-generate',
      '--accept-data-loss',
    ],
    { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' },
  );

  prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

  const workerModule = await import('../executionQueueWorker');
  const schedulerModule = await import('../campaignScheduler.service');
  const mockModule = await import('../whatsapp/mockWhatsAppAdapter');
  const whatsappModule = await import('../whatsapp');
  const controllerModule = await import('../../controllers/campaignExecution.controller');
  const backupModule = await import('../../services/backup/backup.activity');

  MockWhatsAppAdapterCtor = mockModule.MockWhatsAppAdapter;
  registry = whatsappModule.whatsappProviderRegistry;
  originalGetAdapter = registry.getAdapter;

  fakeNow = at('2026-12-18T12:00:00Z');
  worker = new workerModule.ExecutionQueueWorker({ prisma, clock: () => fakeNow });
  scheduler = new schedulerModule.CampaignSchedulerService(60_000, async () => {}, () => fakeNow, 25);
  createExecution = controllerModule.createExecution;
  rerunExecution = controllerModule.rerunExecution;
  activityBackup = backupModule.activityBackup;
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  adapter = new MockWhatsAppAdapterCtor();
  registry.getAdapter = () => adapter;
  (activityBackup as any).beforeExecution = async () => ({ ok: true });
});

afterAll(async () => {
  if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
  if (prisma) await prisma.$disconnect();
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

describe('Phase 5 same-day IST execution deadline', () => {
  it('claims and sends new recipients before the IST deadline', async () => {
    await resetDatabase();
    const { execution, recipients } = await makeRunningExecution({
      startedAt: IST_DAY_1_START,
      scheduledAt: IST_DAY_1_START,
    });
    fakeNow = at('2026-12-18T12:00:00Z'); // 17:30 IST, before the deadline
    expect(fakeNow.getTime()).toBeLessThan(IST_DAY_1_DEADLINE.getTime());

    const result = await worker.processCycle();

    expect(result.sent).toBe(2);
    expect(sendsTo(recipients[0].whatsappNumber)).toHaveLength(1);
    expect(sendsTo(recipients[1].whatsappNumber)).toHaveLength(1);
    const rows = await recipientRows(execution.id);
    expect(rows.map((row: any) => row.status).sort()).toEqual(['SENT', 'SENT']);
    expect((await prisma.campaignExecution.findUnique({ where: { id: execution.id } }))?.status).toBe('COMPLETED');
  });

  it('does not claim new recipients exactly at the IST deadline', async () => {
    await resetDatabase();
    const { execution } = await makeRunningExecution({
      startedAt: IST_DAY_1_START,
      scheduledAt: IST_DAY_1_START,
    });
    fakeNow = IST_DAY_1_DEADLINE; // exactly 23:59:59.999 IST
    expect(isExecutionDeadlinePassed({
      startedAt: IST_DAY_1_START,
      scheduledAt: IST_DAY_1_START,
      scheduleId: null,
    }, fakeNow)).toBe(true);

    const result = await worker.processCycle();

    expect(result.sent).toBe(0);
    expect(result.skipped).toBe(2);
    expect(completedSends()).toHaveLength(0);
    const rows = await recipientRows(execution.id);
    expect(rows.map((row: any) => row.status).sort()).toEqual(['PENDING', 'PENDING']);
  });

  it('does not send old execution recipients after midnight IST', async () => {
    await resetDatabase();
    const { execution } = await makeRunningExecution({
      startedAt: IST_DAY_1_START,
      scheduledAt: IST_DAY_1_START,
    });
    fakeNow = at('2026-12-19T00:00:00+05:30'); // next IST day, just after the deadline
    expect(fakeNow.getTime()).toBeGreaterThan(IST_DAY_1_DEADLINE.getTime());

    const result = await worker.processCycle();

    expect(result.sent).toBe(0);
    expect(completedSends()).toHaveLength(0);
    const rows = await recipientRows(execution.id);
    expect(rows.map((row: any) => row.status).sort()).toEqual(['PENDING', 'PENDING']);
  });

  it('lets an in-flight provider call that crosses midnight settle normally', async () => {
    await resetDatabase();
    const { execution, recipients } = await makeRunningExecution({
      startedAt: IST_DAY_1_START,
      scheduledAt: IST_DAY_1_START,
      recipientStatuses: ['PENDING'],
    });
    fakeNow = at('2026-12-18T12:00:00Z'); // before the deadline when the call starts

    const originalSendText = adapter.sendText.bind(adapter);
    adapter.sendText = async (whatsappNumber: string, message: string) => {
      // Time passes while the provider call is in flight, past the deadline.
      fakeNow = at('2026-12-19T00:00:00+05:30');
      return originalSendText(whatsappNumber, message);
    };

    const result = await worker.processCycle();

    expect(result.sent).toBe(1);
    expect(sendsTo(recipients[0].whatsappNumber)).toHaveLength(1);
    const row = (await recipientRows(execution.id))[0];
    expect(row.status).toBe('SENT');
    expect((await prisma.campaignExecution.findUnique({ where: { id: execution.id } }))?.status).toBe('COMPLETED');
  });

  it('leaves remaining recipients PENDING after the deadline without carryover', async () => {
    await resetDatabase();
    const { execution } = await makeRunningExecution({
      startedAt: IST_DAY_1_START,
      scheduledAt: IST_DAY_1_START,
      recipientStatuses: ['SENT', 'PENDING', 'PENDING', 'PENDING'],
    });
    fakeNow = at('2026-12-19T00:00:00+05:30');

    const result = await worker.processCycle();

    expect(result.sent).toBe(0);
    expect(completedSends()).toHaveLength(0);
    const rows = await recipientRows(execution.id);
    expect(rows.map((row: any) => row.status).sort()).toEqual(['PENDING', 'PENDING', 'PENDING', 'SENT']);
    expect((await prisma.campaignExecution.findUnique({ where: { id: execution.id } }))?.status).toBe('RUNNING');

    // A later cycle on the next day still must not carry them over.
    fakeNow = at('2026-12-20T00:00:00+05:30');
    const secondResult = await worker.processCycle();
    expect(secondResult.sent).toBe(0);
    expect((await recipientRows(execution.id)).map((row: any) => row.status).sort()).toEqual([
      'PENDING',
      'PENDING',
      'PENDING',
      'SENT',
    ]);
  });

  it('preserves the original deadline across pause and resume', async () => {
    await resetDatabase();
    const { execution } = await makeRunningExecution({
      startedAt: IST_DAY_1_START,
      scheduledAt: IST_DAY_1_START,
    });
    const before = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
    expect(before?.startedAt?.getTime()).toBe(IST_DAY_1_START.getTime());

    await markExecutionPaused(prisma, execution.id);
    await markExecutionRunning(prisma, execution.id);

    const after = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
    expect(after?.status).toBe('RUNNING');
    expect(after?.startedAt?.getTime()).toBe(IST_DAY_1_START.getTime()); // not reset to resume time

    fakeNow = at('2026-12-19T00:00:00+05:30');
    const result = await worker.processCycle();
    expect(result.sent).toBe(0);
    expect((await recipientRows(execution.id)).map((row: any) => row.status).sort()).toEqual(['PENDING', 'PENDING']);
  });

  it('does not automatically consume an expired scheduled campaign', async () => {
    await resetDatabase();
    const { campaign } = await makeCampaignWithAudience(2);
    const schedule = await makeSchedule(campaign.id, IST_DAY_1_START);
    fakeNow = at('2026-12-19T00:00:00+05:30');

    const result = await scheduler.processDueSchedules();

    expect(result.executed).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.scanned).toBe(0);
    const after = await prisma.campaignSchedule.findUnique({ where: { id: schedule.id } });
    expect(after?.status).toBe('SCHEDULED');
    expect(after?.consumedAt).toBeNull();
    expect(await prisma.campaignExecution.count({ where: { campaignId: campaign.id } })).toBe(0);
  });

  it('blocks Run Now and Run Again from bypassing an expired schedule', async () => {
    await resetDatabase();
    const { campaign } = await makeCampaignWithAudience(2);
    await makeSchedule(campaign.id, IST_DAY_1_START);
    fakeNow = at('2026-12-19T00:00:00+05:30');

    const runNowRes = mockRes();
    await createExecution({ params: { id: campaign.id }, body: {}, istDeadlineNow: fakeNow }, runNowRes);
    expect(runNowRes.statusCode).toBe(409);
    expect(runNowRes.body.error.code).toBe('SCHEDULE_DEADLINE_PASSED');
    expect(await prisma.campaignExecution.count({ where: { campaignId: campaign.id } })).toBe(0);

    const runAgainRes = mockRes();
    await rerunExecution({ params: { id: campaign.id }, body: {}, istDeadlineNow: fakeNow }, runAgainRes);
    expect(runAgainRes.statusCode).toBe(409);
    expect(runAgainRes.body.error.code).toBe('SCHEDULE_DEADLINE_PASSED');
    expect(await prisma.campaignExecution.count({ where: { campaignId: campaign.id } })).toBe(0);
  });

  it('allows a legitimate new execution created on a new date to run', async () => {
    await resetDatabase();
    const { campaign } = await makeCampaignWithAudience(2);
    await makeSchedule(campaign.id, IST_DAY_1_START);
    fakeNow = at('2026-12-19T00:00:00+05:30'); // old schedule is expired

    // Operator explicitly reschedules to a new future date (the schedule
    // update endpoint requires a future instant), then runs the campaign again.
    await prisma.campaignSchedule.update({
      where: { campaignId: campaign.id },
      data: { scheduledAt: IST_DAY_2_START, status: 'SCHEDULED', consumedAt: null },
    });

    const res = mockRes();
    await rerunExecution({ params: { id: campaign.id }, body: {}, istDeadlineNow: fakeNow }, res);
    expect(res.statusCode).toBe(201);
    const created = res.body.data.execution;
    expect(new Date(created.scheduledAt).getTime()).toBe(IST_DAY_2_START.getTime());
    expect(created.status).toBe('PENDING');

    // The worker consumes RUNNING executions; start the new execution on its
    // new date, then run before that date's deadline.
    await prisma.campaignExecution.update({
      where: { id: created.id },
      data: { status: 'RUNNING', startedAt: at('2026-12-19T09:00:00+05:30') },
    });
    fakeNow = at('2026-12-19T12:00:00Z'); // 17:30 IST on the new execution date
    expect(fakeNow.getTime()).toBeLessThan(IST_DAY_2_DEADLINE.getTime());

    const result = await worker.processCycle();
    expect(result.sent).toBe(2);
    const rows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId: created.id } });
    expect(rows.map((row: any) => row.status).sort()).toEqual(['SENT', 'SENT']);
  });
});