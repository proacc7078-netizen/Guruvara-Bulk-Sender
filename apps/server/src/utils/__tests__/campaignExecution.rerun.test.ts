/**
 * Phase 6A.1 — Rerun IST deadline and recipient selection tests.
 *
 * Isolated disposable SQLite database in the OS temp directory. No original
 * database, no migrations, no seeds, no live provider, no WhatsApp/Meta/AWS
 * calls.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/utils/__tests__/campaignExecution.rerun.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import {
  getExecutionDeadline,
  getISTDeadlineForDate,
  isExecutionDeadlinePassed,
} from '../../utils/istDeadline.util';
import { createRerunFailedExecution } from '../../utils/campaignExecution.util';

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `campaign-rerun-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

const IST = '+05:30';
const at = (iso: string): Date => new Date(iso);
const DAY_1_START = at('2026-12-18T10:00:00+05:30');
const DAY_1_DEADLINE = getISTDeadlineForDate(DAY_1_START);
const DAY_2_START = at('2026-12-19T00:00:00+05:30'); // after DAY_1 deadline
const NOW_BEFORE_DEADLINE = at('2026-12-18T12:00:00Z'); // 17:30 IST day 1
const NOW_AFTER_DEADLINE = DAY_2_START;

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
      name: `Rerun Test Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155502${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `rerun-test-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Rerun Message ${sequence}`, body: 'Test message body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Rerun Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function makeSchedule(campaignId: string, scheduledAt: Date) {
  return prisma.campaignSchedule.create({
    data: { campaignId, scheduledAt, timezone: 'Asia/Kolkata', status: 'SCHEDULED' },
  });
}

async function createExecutionWithRecipients(opts: {
  campaignId: string;
  scheduleId: string | null;
  scheduledAt: Date;
  startedAt: Date | null;
  status: string;
  recipients: { recipientId: string; whatsappNumber: string; name: string; status: string }[];
}) {
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: opts.campaignId,
      scheduleId: opts.scheduleId,
      status: opts.status,
      scheduledAt: opts.scheduledAt,
      startedAt: opts.startedAt,
      messageBody: 'Rerun test body',
    },
  });
  for (const r of opts.recipients) {
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: r.recipientId,
        whatsappNumber: r.whatsappNumber,
        name: r.name,
        status: r.status,
      },
    });
  }
  return execution;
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
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      rmSync(`${databasePath}${suffix}`, { force: true });
    } catch {
      /* temp file may linger briefly on Windows */
    }
  }
});

describe('createRerunFailedExecution — IST deadline', () => {
  it('immediate execution started today: rerun anchors deadline to today', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipient = await makeRecipient();

    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: null,
      scheduledAt: DAY_1_START,
      startedAt: DAY_1_START,
      status: 'COMPLETED',
      recipients: [{ recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'FAILED' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: NOW_BEFORE_DEADLINE });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.execution.startedAt?.getTime()).toBe(DAY_1_START.getTime());
    expect(result.execution.scheduleId).toBeNull();
    const deadline = getExecutionDeadline(result.execution);
    expect(deadline).not.toBeNull();
    expect(deadline!.getTime()).toBe(DAY_1_DEADLINE.getTime());
    expect(isExecutionDeadlinePassed(result.execution, NOW_BEFORE_DEADLINE)).toBe(false);
  });

  it('immediate execution started yesterday: rerun rejected (deadline passed)', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const recipient = await makeRecipient();

    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: null,
      scheduledAt: DAY_1_START,
      startedAt: DAY_1_START,
      status: 'COMPLETED',
      recipients: [{ recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'FAILED' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: NOW_AFTER_DEADLINE });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.error.code).toBe('EXECUTION_DEADLINE_PASSED');
    // No new execution should exist
    const count = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
    expect(count).toBe(1);
  });

  it('scheduled execution started today: rerun anchors deadline to scheduled day', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, DAY_1_START);
    const recipient = await makeRecipient();

    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: DAY_1_START,
      startedAt: DAY_1_START,
      status: 'COMPLETED',
      recipients: [{ recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'FAILED' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: NOW_BEFORE_DEADLINE });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.execution.scheduleId).toBe(schedule.id);
    expect(result.execution.startedAt?.getTime()).toBe(DAY_1_START.getTime());
    const deadline = getExecutionDeadline(result.execution);
    expect(deadline).not.toBeNull();
    expect(deadline!.getTime()).toBe(DAY_1_DEADLINE.getTime());
  });

  it('scheduled execution whose deadline has passed: rerun rejected', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, DAY_1_START);
    const recipient = await makeRecipient();

    // startedAt is null: the deadline anchor is scheduledAt (DAY_1), already passed
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: DAY_1_START,
      startedAt: null,
      status: 'COMPLETED',
      recipients: [{ recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'FAILED' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: NOW_AFTER_DEADLINE });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.error.code).toBe('EXECUTION_DEADLINE_PASSED');
    const count = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
    expect(count).toBe(1);
  });

  it('rerun requested after the source deadline: rejected even when startedAt was set today', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, DAY_1_START);
    const recipient = await makeRecipient();

    // Source started today (DAY_1), but rerun is requested after the deadline (DAY_2)
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: DAY_1_START,
      startedAt: DAY_1_START,
      status: 'COMPLETED',
      recipients: [{ recipientId: recipient.id, whatsappNumber: recipient.whatsappNumber, name: recipient.name, status: 'FAILED' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: NOW_AFTER_DEADLINE });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.error.code).toBe('EXECUTION_DEADLINE_PASSED');
    const count = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
    expect(count).toBe(1);
  });
});

describe('createRerunFailedExecution — recipient selection', () => {
  // Use a future-ish scheduledAt so the deadline check never blocks these tests.
  const SAFE_NOW = NOW_BEFORE_DEADLINE;
  const SAFE_SCHEDULED_AT = DAY_1_START;

  it('FAILED followed by SENT — exclude', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, SAFE_SCHEDULED_AT);
    const r1 = await makeRecipient();

    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' }],
    });
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'SENT' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: SAFE_NOW });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.error.code).toBe('NO_ELIGIBLE_RECIPIENTS');
  });

  it('FAILED followed by DELIVERED — exclude', async () => {
    const { campaign, message } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, SAFE_SCHEDULED_AT);
    const r1 = await makeRecipient();

    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' }],
    });
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'DELIVERED' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: SAFE_NOW });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.error.code).toBe('NO_ELIGIBLE_RECIPIENTS');
  });

  it('FAILED followed by another FAILED — eligible', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, SAFE_SCHEDULED_AT);
    const r1 = await makeRecipient();

    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' }],
    });
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: SAFE_NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    const newExecution = await prisma.campaignExecution.findUnique({
      where: { id: result.execution.id },
      include: { recipients: true },
    });
    expect(newExecution!.recipients).toHaveLength(1);
    expect(newExecution!.recipients[0].recipientId).toBe(r1.id);
    // startedAt anchored to source
    expect(result.execution.startedAt?.getTime()).toBe(SAFE_SCHEDULED_AT.getTime());
  });

  it('FAILED followed by UNCERTAIN — exclude', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, SAFE_SCHEDULED_AT);
    const r1 = await makeRecipient();

    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' }],
    });
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'UNCERTAIN' }],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: SAFE_NOW });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected not ok');
    expect(result.error.code).toBe('NO_ELIGIBLE_RECIPIENTS');
  });

  it('Multiple recipients with mixed latest outcomes', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, SAFE_SCHEDULED_AT);

    const r1 = await makeRecipient(); // FAILED -> SENT: exclude
    const r2 = await makeRecipient(); // FAILED -> FAILED: eligible
    const r3 = await makeRecipient(); // FAILED -> PENDING: exclude
    const r4 = await makeRecipient(); // FAILED only (one execution): eligible

    // exec1 (older): all four FAILED
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [r1, r2, r3, r4].map((r) => ({
        recipientId: r.id, whatsappNumber: r.whatsappNumber, name: r.name, status: 'FAILED',
      })),
    });
    // exec2 (newer / latest): r1=SENT, r2=FAILED, r3=PENDING, r4 absent
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [
        { recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'SENT' },
        { recipientId: r2.id, whatsappNumber: r2.whatsappNumber, name: r2.name, status: 'FAILED' },
        { recipientId: r3.id, whatsappNumber: r3.whatsappNumber, name: r3.name, status: 'PENDING' },
      ],
    });

    const result = await createRerunFailedExecution(prisma, campaign.id, { now: SAFE_NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    const newExecution = await prisma.campaignExecution.findUnique({
      where: { id: result.execution.id },
      include: { recipients: true },
    });
    expect(newExecution!.recipients).toHaveLength(2);
    const ids = newExecution!.recipients.map((r) => r.recipientId).sort();
    expect(ids).toEqual([r2.id, r4.id]);
    // startedAt anchored to source
    expect(result.execution.startedAt?.getTime()).toBe(SAFE_SCHEDULED_AT.getTime());
  });

  it('Repeated rerun requests do not create duplicate executions', async () => {
    const { campaign } = await makeCampaignWithMessage();
    const schedule = await makeSchedule(campaign.id, SAFE_SCHEDULED_AT);
    const r1 = await makeRecipient();

    // Execution 1: original run, r1 FAILED
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' }],
    });

    // First rerun: creates execution 2 (PENDING, r1=PENDING)
    const first = await createRerunFailedExecution(prisma, campaign.id, { now: SAFE_NOW });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');
    expect((first as { alreadyExisted: boolean }).alreadyExisted).toBe(false);
    const firstExecutionId = first.execution.id;
    const countAfterFirst = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
    expect(countAfterFirst).toBe(2);

    // Re-fail r1 in execution 3 so the latest outcome is FAILED again
    await createExecutionWithRecipients({
      campaignId: campaign.id,
      scheduleId: schedule.id,
      scheduledAt: SAFE_SCHEDULED_AT,
      startedAt: SAFE_SCHEDULED_AT,
      status: 'COMPLETED',
      recipients: [{ recipientId: r1.id, whatsappNumber: r1.whatsappNumber, name: r1.name, status: 'FAILED' }],
    });

    // Second rerun: r1 is FAILED (latest = execution 3), eligible = [r1].
    // Duplicate protection finds execution 2 (PENDING, same recipient set) and
    // returns it instead of creating execution 4.
    const second = await createRerunFailedExecution(prisma, campaign.id, { now: SAFE_NOW });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('expected ok');
    expect((second as { alreadyExisted: boolean }).alreadyExisted).toBe(true);
    expect(second.execution.id).toBe(firstExecutionId);
    const countAfterSecond = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
    expect(countAfterSecond).toBe(3);
  });
});
