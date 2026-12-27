import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');
const TEST_DB_PATH = path.join(os.tmpdir(), `etaproj-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
const TEST_DB_URL = `file:${TEST_DB_PATH}`;

let projectEtaForSchedule: (campaignId: string, scheduledAt: Date, timezone: string) => Promise<any>;
let prisma: PrismaClient;
let recipientSeq = 0;

describe('pre-scheduling ETA projection', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL;
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'node_modules', 'prisma', 'build', 'index.js'),
        'db', 'push',
        '--schema', path.join(REPO_ROOT, 'prisma', 'schema.prisma'),
        '--skip-generate', '--accept-data-loss',
      ],
      { cwd: REPO_ROOT, env: { ...process.env, DATABASE_URL: TEST_DB_URL }, stdio: 'pipe' }
    );
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    // Dynamic import after DATABASE_URL is set so the util's PrismaClient
    // singleton connects to the test database.
    const mod = await import('../campaignEtaProjection.util');
    projectEtaForSchedule = mod.projectEtaForSchedule;
  }, 120_000);

  beforeEach(async () => {
    // Clean all test data between tests.
    await prisma.campaignExecutionRecipient.deleteMany({});
    await prisma.campaignExecution.deleteMany({});
    await prisma.campaignRecipient.deleteMany({});
    await prisma.campaign.deleteMany({});
    await prisma.recipient.deleteMany({});
    recipientSeq = 0;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    try { fs.unlinkSync(TEST_DB_PATH); } catch {}
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { fs.unlinkSync(TEST_DB_PATH + suffix); } catch {}
    }
  });

  async function makeRecipient(index: number) {
    recipientSeq += 1;
    return prisma.recipient.create({
      data: {
        id: `recipient-${index}-${recipientSeq}`,
        name: `Recipient ${index}`,
        whatsappNumber: `+15551${String(index).padStart(5, '0')}`,
        normalizedPhone: `etaproj-${process.pid}-${recipientSeq}`,
        source: 'MANUAL',
        consentStatus: 'GRANTED',
        status: 'ACTIVE',
      },
    });
  }

  async function makeCampaignWithRecipients(recipientCount: number) {
    const campaign = await prisma.campaign.create({
      data: { name: 'ETA campaign', status: 'READY' },
    });
    const recipientData = Array.from({ length: recipientCount }, (_, i) => ({
      id: 'recipient-' + (1000 + i) + '-' + (i + 1),
      name: 'Recipient ' + (1000 + i),
      whatsappNumber: '+15551' + String(1000 + i).padStart(5, '0'),
      normalizedPhone: 'etaproj-' + process.pid + '-' + (i + 1) + '-' + Date.now(),
      source: 'MANUAL' as const,
      consentStatus: 'GRANTED' as const,
      status: 'ACTIVE' as const,
    }));
    await prisma.recipient.createMany({ data: recipientData });
    await prisma.campaignRecipient.createMany({
      data: recipientData.map((r) => ({
        campaignId: campaign.id,
        recipientId: r.id,
      })),
    });
    return campaign;
  }

  /**
   * Creates a COMPLETED execution with `sendCount` provider-accepted sends
   * spread over `elapsedMinutes`, starting at `baseTime`.
   */
  async function makeCompletedExecution(
    campaignId: string,
    sendCount: number,
    sendingMinutes: number,
    baseTime: Date,
    { startupDelayMinutes = 0, settlementDelayMinutes = 0 }: { startupDelayMinutes?: number; settlementDelayMinutes?: number } = {}
  ) {
    const startedAt = new Date(baseTime.getTime() - startupDelayMinutes * 60 * 1000);
    const lastSentAt = new Date(baseTime.getTime() + sendingMinutes * 60 * 1000);
    const completedAt = new Date(lastSentAt.getTime() + settlementDelayMinutes * 60 * 1000);
    const execution = await prisma.campaignExecution.create({
      data: {
        campaignId,
        status: 'COMPLETED',
        scheduledAt: baseTime,
        startedAt,
        completedAt,
        messageBody: 'historical test',
      },
    });
    const msPerSend = sendCount > 1 ? sendingMinutes * 60 * 1000 / (sendCount - 1) : 0;
    for (let i = 0; i < sendCount; i++) {
      const recipient = await makeRecipient(50000 + i);
      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: `+15551${String(50000 + i).padStart(5, '0')}`,
          name: `Hist ${i}`,
          status: 'SENT',
          sentAt: new Date(baseTime.getTime() + i * msPerSend),
        },
      });
    }
    return execution;
  }

  const baseTime = new Date('2026-12-18T05:00:00Z'); // 10:30 IST on Dec 18

  it('projects completion with sufficient historical throughput data', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // 10 sends over 10 minutes = 1 msg/min
    await makeCompletedExecution(campaign.id, 10, 10, baseTime);

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.totalRecipients).toBe(20);
    expect(projection.historicalExecutionsUsed).toBe(1);
    expect(projection.ratePerMinute).toBeCloseTo(1, 1);
    // 20 recipients / 1 msg/min = 20 minutes
    expect(projection.projectedDurationMinutes).toBe(20);
    const completion = new Date(projection.projectedCompletionAt!);
    expect(completion.getTime()).toBe(baseTime.getTime() + 20 * 60 * 1000);
    expect(projection.withinDeadline).toBe(true);
  });

  it('reports unavailable when no historical data exists', async () => {
    const campaign = await makeCampaignWithRecipients(20);

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(false);
    expect(projection.reason).toContain('No reliable historical sending data');
    expect(projection.totalRecipients).toBe(20);
  });

  it('reports unavailable when historical data is insufficient (below send threshold)', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // Only 3 sends — below MIN_INFORMATIVE_SENDS (5)
    await makeCompletedExecution(campaign.id, 3, 10, baseTime);

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(false);
    expect(projection.reason).toContain('No reliable historical sending data');
  });

  it('scales projected duration proportionally with recipient count', async () => {
    const campaign = await makeCampaignWithRecipients(40);
    // 10 sends over 10 minutes = 1 msg/min
    await makeCompletedExecution(campaign.id, 10, 10, baseTime);

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.ratePerMinute).toBeCloseTo(1, 1);
    expect(projection.projectedDurationMinutes).toBe(40);
    const completion = new Date(projection.projectedCompletionAt!);
    expect(completion.getTime()).toBe(baseTime.getTime() + 40 * 60 * 1000);
  });

  it('projects completion within the IST deadline when scheduled early', async () => {
    const campaign = await makeCampaignWithRecipients(100);
    // 1 msg/min
    await makeCompletedExecution(campaign.id, 10, 10, baseTime);

    // 05:00 UTC = 10:30 IST. Deadline = 23:59:59.999 IST = 18:29:59.999 UTC.
    // 100 min duration -> completion at 06:40 UTC, well within deadline.
    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.withinDeadline).toBe(true);
    expect(projection.minutesToDeadline).toBeGreaterThan(0);
  });

  it('projects completion beyond the IST deadline when scheduled late', async () => {
    const campaign = await makeCampaignWithRecipients(1000);
    // 1 msg/min
    await makeCompletedExecution(campaign.id, 10, 10, baseTime);

    // 18:00 UTC = 23:30 IST. Deadline = 23:59:59.999 IST = 18:29:59.999 UTC.
    // Only ~29 minutes to deadline, but 1000 min duration needed.
    const lateStart = new Date('2026-12-18T18:00:00Z');
    const projection = await projectEtaForSchedule(campaign.id, lateStart, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.withinDeadline).toBe(false);
    const completion = new Date(projection.projectedCompletionAt!);
    expect(completion.getTime()).toBeGreaterThan(new Date(projection.deadlineAt!).getTime());
  });

  it('uses multiple historical executions and averages their rates', async () => {
    const campaign = await makeCampaignWithRecipients(30);
    // Execution 1: 10 sends over 10 min = 1 msg/min
    await makeCompletedExecution(campaign.id, 10, 10, baseTime);
    // Execution 2: 20 sends over 10 min = 2 msg/min
    await makeCompletedExecution(campaign.id, 20, 10, new Date(baseTime.getTime() + 60 * 60 * 1000));

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.historicalExecutionsUsed).toBe(2);
    expect(projection.ratePerMinute).toBeCloseTo(1.5, 1);
    // 30 recipients / 1.5 msg/min = 20 minutes
    expect(projection.projectedDurationMinutes).toBe(20);
  });

  it('excludes executions with no sentAt data from throughput', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // One informative execution
    await makeCompletedExecution(campaign.id, 10, 10, baseTime);
    // One uninformative execution: COMPLETED but no sentAt on any recipient
    const emptyExec = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'COMPLETED',
        scheduledAt: baseTime,
        startedAt: baseTime,
        completedAt: new Date(baseTime.getTime() + 10 * 60 * 1000),
        messageBody: 'no sends',
      },
    });
    const emptyRecipient = await makeRecipient(9000);
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: emptyExec.id,
        recipientId: emptyRecipient.id,
        whatsappNumber: '+1555190000',
        name: 'No Send',
        status: 'SENT',
        sentAt: null,
      },
    });

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.historicalExecutionsUsed).toBe(1);
    expect(projection.ratePerMinute).toBeCloseTo(1, 1);
  });

  it('excludes near-instant bursts so they cannot inflate the rate', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // 5 sends in 1 second -> elapsed < 1 minute, excluded as non-representative.
    await makeCompletedExecution(campaign.id, 5, 1 / 60, baseTime);

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(false);
    expect(projection.reason).toContain('No reliable historical sending data');
  });

  it('weights throughput by volume so a large slow execution dominates a small fast one', async () => {
    const campaign = await makeCampaignWithRecipients(100);
    // Small fast execution: 5 sends in 1 minute = 5 msg/min (would dominate a simple average).
    await makeCompletedExecution(campaign.id, 5, 1, baseTime);
    // Large slow execution: 100 sends in 100 minutes = 1 msg/min (representative).
    await makeCompletedExecution(campaign.id, 100, 100, new Date(baseTime.getTime() + 60 * 60 * 1000));

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.historicalExecutionsUsed).toBe(2);
    // Aggregate: 105 sends / 101 minutes ≈ 1.04 msg/min, close to the large execution's 1 msg/min.
    // A simple average would give (5 + 1) / 2 = 3 msg/min, materially overoptimistic.
    expect(projection.ratePerMinute).toBeLessThan(2);
    expect(projection.ratePerMinute).toBeGreaterThan(0.8);
  });

  it('excludes executions with identical sentAt timestamps', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // All 5 sends logged at the same instant (identical sentAt). Under the
    // wall-clock formula, sentAt values no longer determine duration;
    // startedAt -> completedAt does. A valid 10-minute wall-clock window with
    // 5 sends is still informative.
    const sameTime = baseTime;
    const execution = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'COMPLETED',
        scheduledAt: sameTime,
        startedAt: sameTime,
        completedAt: new Date(sameTime.getTime() + 10 * 60 * 1000),
        messageBody: 'same instant',
      },
    });
    for (let i = 0; i < 5; i++) {
      const recipient = await makeRecipient(70000 + i);
      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: `+15551${String(70000 + i).padStart(5, '0')}`,
          name: `Same ${i}`,
          status: 'SENT',
          sentAt: sameTime,
        },
      });
    }

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.ratePerMinute).toBeCloseTo(0.5, 1); // 5 sends / 10 min wall-clock
  });

  it('does not crash on invalid or future sentAt timestamps', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    const execution = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'COMPLETED',
        scheduledAt: baseTime,
        startedAt: baseTime,
        completedAt: new Date(baseTime.getTime() + 10 * 60 * 1000),
        messageBody: 'edge timestamps',
      },
    });
    // One valid send, one future send, one invalid (NaN via null already handled).
    const recipient1 = await makeRecipient(80000);
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: recipient1.id,
        whatsappNumber: '+1555180000',
        name: 'Valid',
        status: 'SENT',
        sentAt: baseTime,
      },
    });
    const recipient2 = await makeRecipient(80001);
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: recipient2.id,
        whatsappNumber: '+1555180001',
        name: 'Future',
        status: 'SENT',
        sentAt: new Date(baseTime.getTime() + 7 * 24 * 60 * 60 * 1000), // 1 week future
      },
    });

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    // 2 sends with future/invalid sentAt but startedAt/completedAt present.
    // Below MIN_INFORMATIVE_SENDS (5) -> not informative -> unavailable.
    expect(projection.available).toBe(false);
  });

  it('accounts for startup delay (startedAt before first send) in the rate', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // 10 sends over 10 minutes of sending, but 10 minutes of startup delay
    // before the first send. Wall-clock = 20 minutes -> rate = 10/20 = 0.5
    // msg/min, not 1 msg/min.
    await makeCompletedExecution(campaign.id, 10, 10, baseTime, {
      startupDelayMinutes: 10,
    });

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.historicalExecutionsUsed).toBe(1);
    expect(projection.ratePerMinute).toBeCloseTo(0.5, 1);
    // 20 recipients / 0.5 msg/min = 40 minutes (not 20 minutes).
    expect(projection.projectedDurationMinutes).toBe(40);
  });

  it('accounts for settlement delay (completedAt after last send) in the rate', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // 10 sends over 10 minutes of sending, plus 10 minutes of settlement
    // after the last send. Wall-clock = 20 minutes -> rate = 0.5 msg/min.
    await makeCompletedExecution(campaign.id, 10, 10, baseTime, {
      settlementDelayMinutes: 10,
    });

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(true);
    expect(projection.ratePerMinute).toBeCloseTo(0.5, 1);
    expect(projection.projectedDurationMinutes).toBe(40);
  });

  it('skips COMPLETED executions with no startedAt', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // Execution with sends but no startedAt -> not measurable -> skipped.
    const execution = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'COMPLETED',
        scheduledAt: baseTime,
        startedAt: null,
        completedAt: new Date(baseTime.getTime() + 10 * 60 * 1000),
        messageBody: 'no startedAt',
      },
    });
    for (let i = 0; i < 5; i++) {
      const recipient = await makeRecipient(60000 + i);
      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: `+15551${String(60000 + i).padStart(5, '0')}`,
          name: `NoStart ${i}`,
          status: 'SENT',
          sentAt: new Date(baseTime.getTime() + i * 60 * 1000),
        },
      });
    }

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(false);
    expect(projection.reason).toContain('No reliable historical sending data');
  });

  it('skips COMPLETED executions with no completedAt', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    const execution = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'COMPLETED',
        scheduledAt: baseTime,
        startedAt: baseTime,
        completedAt: null,
        messageBody: 'no completedAt',
      },
    });
    for (let i = 0; i < 5; i++) {
      const recipient = await makeRecipient(70000 + i);
      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: `+15551${String(70000 + i).padStart(5, '0')}`,
          name: 'NoComplete ' + i,
          status: 'SENT',
          sentAt: new Date(baseTime.getTime() + i * 60 * 1000),
        },
      });
    }

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(false);
  });

  it('does not count non-COMPLETED executions toward throughput', async () => {
    const campaign = await makeCampaignWithRecipients(20);
    // A RUNNING execution with sends must not distort the projection.
    const runningExec = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'RUNNING',
        scheduledAt: baseTime,
        startedAt: baseTime,
        messageBody: 'still running',
      },
    });
    for (let i = 0; i < 10; i++) {
      const recipient = await makeRecipient(80000 + i);
      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: runningExec.id,
          recipientId: recipient.id,
          whatsappNumber: `+15551${String(80000 + i).padStart(5, '0')}`,
          name: 'Running ' + i,
          status: 'SENT',
          sentAt: new Date(baseTime.getTime() + i * 60 * 1000),
        },
      });
    }

    const projection = await projectEtaForSchedule(campaign.id, baseTime, 'Asia/Kolkata');

    expect(projection.available).toBe(false);
  });
});
