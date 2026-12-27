/**
 * Phase 5 Dashboard Data Integrity tests.
 *
 * Isolated disposable SQLite database in the OS temp directory. No original
 * database, no migrations, no seeds, no live provider.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/services/__tests__/dashboard.dataIntegrity.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `dashboard-integrity-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let getDashboardSummary: any;
let sequence = 0;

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
      name: `DI ${label} ${sequence}`,
      whatsappNumber: `15551${String(sequence).padStart(5, '0')}`,
      normalizedPhone: `di-test-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeExecutionWithRecipients(statuses: string[], startedAt?: Date | null) {
  const campaign = await prisma.campaign.create({
    data: { name: 'DI campaign', status: 'READY' },
  });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: startedAt ?? new Date('2026-12-18T10:00:00+05:30'),
      startedAt,
      messageBody: 'DI test body',
    },
  });
  for (const status of statuses) {
    const recipient = await makeRecipient(status);
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: recipient.id,
        whatsappNumber: recipient.whatsappNumber,
        name: recipient.name,
        status,
        sentAt: status === 'SENT' || status === 'DELIVERED' || status === 'READ' ? new Date() : null,
      },
    });
  }
  return { campaign, execution };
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
  const controllerModule = await import('../../controllers/dashboard.controller');
  getDashboardSummary = controllerModule.getDashboardSummary;
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  vi.useRealTimers();
});

afterAll(async () => {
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

describe('Phase 5 dashboard data integrity', () => {
  it('counts AMBIGUOUS recipients separately in execution progress', async () => {
    const { execution } = await makeExecutionWithRecipients(['SENT', 'AMBIGUOUS', 'PENDING']);

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    expect(progress.ambiguousRecipients).toBe(1);
    expect(progress.pendingRecipients).toBe(1);
    expect(progress.providerAcceptedSends).toBe(1);
    expect(progress.totalRecipients).toBe(3);
  });

  it('counts AMBIGUOUS as a separate delivery funnel bucket', async () => {
    await makeExecutionWithRecipients(['AMBIGUOUS', 'AMBIGUOUS', 'SENT']);

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    expect(res.body.data.deliveryFunnel.ambiguous).toBe(2);
    expect(res.body.data.deliveryFunnel.providerAccepted).toBe(1);
    expect(res.body.data.deliveryFunnel.failed).toBe(0);
  });

  it('classifies SENDING as in-flight and does not treat RUNNING as a recipient status', async () => {
    const { execution } = await makeExecutionWithRecipients(['SENDING', 'SENDING', 'SENT']);

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    expect(progress.currentlyProcessing).toBe(2);
    expect(progress.providerAcceptedSends).toBe(1);
  });

  it('does not present FAILED, UNCERTAIN or AMBIGUOUS as completed progress', async () => {
    const { execution } = await makeExecutionWithRecipients([
      'SENT',
      'DELIVERED',
      'READ',
      'FAILED',
      'UNCERTAIN',
      'AMBIGUOUS',
    ]);

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    // Only SENT + DELIVERED + READ count as completed progress: 3 / 6 = 50%
    expect(progress.progressPercent).toBe(50);
    expect(progress.failedRecipients).toBe(1);
    expect(progress.uncertainRecipients).toBe(1);
    expect(progress.ambiguousRecipients).toBe(1);
  });

  it('keeps execution-scoped counting across reruns', async () => {
    const campaign = await prisma.campaign.create({
      data: { name: 'DI rerun campaign', status: 'READY' },
    });

    const sharedRecipient = await makeRecipient('shared');
    const execution1 = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'RUNNING',
        scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
        messageBody: 'run 1',
      },
    });
    const execution2 = await prisma.campaignExecution.create({
      data: {
        campaignId: campaign.id,
        status: 'RUNNING',
        scheduledAt: new Date('2026-12-18T11:00:00+05:30'),
        messageBody: 'run 2',
      },
    });
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution1.id,
        recipientId: sharedRecipient.id,
        whatsappNumber: sharedRecipient.whatsappNumber,
        name: sharedRecipient.name,
        status: 'SENT',
        sentAt: new Date(),
      },
    });
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution2.id,
        recipientId: sharedRecipient.id,
        whatsappNumber: sharedRecipient.whatsappNumber,
        name: sharedRecipient.name,
        status: 'PENDING',
      },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const p1 = res.body.data.executionProgress.find((p: any) => p.executionId === execution1.id);
    const p2 = res.body.data.executionProgress.find((p: any) => p.executionId === execution2.id);
    expect(p1.providerAcceptedSends).toBe(1);
    expect(p1.totalRecipients).toBe(1);
    expect(p2.pendingRecipients).toBe(1);
    expect(p2.totalRecipients).toBe(1);
    expect(p1.totalRecipients + p2.totalRecipients).toBe(2);
  });

  it('computes completion estimate for pending only, with SENDING and AMBIGUOUS unresolved', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z')); // 17:30 IST

    const { execution } = await makeExecutionWithRecipients(
      ['SENT', 'SENT', 'PENDING', 'PENDING', 'SENDING', 'AMBIGUOUS'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    const now = new Date();
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: execution.id, status: 'SENT' },
      data: { sentAt: now },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    // 2 sent in 30 min => 2/30 per minute. Remaining work = 2 pending + 1
    // SENDING (in-flight) = 3 => 3 / (2/30) = 45 minutes.
    expect(progress.completionEstimate.minutesRemaining).toBe(45);
    expect(progress.completionEstimate.text).toContain('45 min remaining');
    expect(progress.currentlyProcessing).toBe(1);
    expect(progress.ambiguousRecipients).toBe(1);

    vi.useRealTimers();
  });

  it('uses Asia/Kolkata calendar day for today delivery statistics at IST midnight boundary', async () => {
    vi.useFakeTimers();
    // System time 2026-12-19T00:30:00Z = 2026-12-19T06:00:00 IST (IST day 19)
    vi.setSystemTime(new Date('2026-12-19T00:30:00Z'));

    const day19Sent = new Date('2026-12-19T05:00:00+05:30'); // IST day 19, today
    const day18Sent = new Date('2026-12-18T23:00:00+05:30'); // IST day 18, yesterday

    const { execution } = await makeExecutionWithRecipients(['SENT', 'SENT']);
    const sentRows = await prisma.campaignExecutionRecipient.findMany({
      where: { executionId: execution.id, status: 'SENT' },
    });
    expect(sentRows.length).toBe(2);

    await prisma.campaignExecutionRecipient.update({
      where: { executionId_recipientId: { executionId: execution.id, recipientId: sentRows[0].recipientId } },
      data: { sentAt: day19Sent },
    });
    await prisma.campaignExecutionRecipient.update({
      where: { executionId_recipientId: { executionId: execution.id, recipientId: sentRows[1].recipientId } },
      data: { sentAt: day18Sent },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    // Only the IST-day-19 send counts as today; the IST-day-18 send does not.
    expect(res.body.data.todayCounts.sentToday).toBe(1);

    vi.useRealTimers();
  });

  it('counts RUNNING as in-flight remaining work (not Complete)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

    const { execution } = await makeExecutionWithRecipients(
      ['SENT', 'PENDING', 'RUNNING'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    const now = new Date();
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: execution.id, status: 'SENT' },
      data: { sentAt: now },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    // 1 sent in 30 min => 1/30 per minute. Remaining = 1 PENDING + 1 RUNNING = 2
    // => 2 / (1/30) = 60 minutes. RUNNING is in-flight, so not Complete.
    expect(progress.completionEstimate.minutesRemaining).toBe(60);
    expect(progress.completionEstimate.text).toContain('60 min remaining');
    expect(progress.currentlyProcessing).toBe(1);
    expect(progress.completionEstimate.text).not.toBe('Complete');

    vi.useRealTimers();
  });

  it('reports AMBIGUOUS-only outstanding recipients as unresolved, not Complete', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

    const { execution } = await makeExecutionWithRecipients(
      ['SENT', 'AMBIGUOUS', 'AMBIGUOUS'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    const now = new Date();
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: execution.id, status: 'SENT' },
      data: { sentAt: now },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    expect(progress.completionEstimate.text).toBe('Unresolved — operator attention required');
    expect(progress.completionEstimate.minutesRemaining).toBeNull();
    expect(progress.completionEstimate.estimatedAt).toBeNull();
    expect(progress.ambiguousRecipients).toBe(2);
    expect(progress.completionEstimate.text).not.toBe('Complete');

    vi.useRealTimers();
  });

  it('reports UNCERTAIN recipients as unresolved, not Complete', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

    const { execution } = await makeExecutionWithRecipients(
      ['SENT', 'UNCERTAIN'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    const now = new Date();
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: execution.id, status: 'SENT' },
      data: { sentAt: now },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    expect(progress.completionEstimate.text).toBe('Unresolved — operator attention required');
    expect(progress.completionEstimate.minutesRemaining).toBeNull();
    expect(progress.uncertainRecipients).toBe(1);
    expect(progress.completionEstimate.text).not.toBe('Complete');

    vi.useRealTimers();
  });

  it('reports Completed with failures when only terminal failures remain', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

    const { execution } = await makeExecutionWithRecipients(
      ['SENT', 'FAILED', 'EXPIRED'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    const now = new Date();
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: execution.id, status: 'SENT' },
      data: { sentAt: now },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    expect(progress.completionEstimate.text).toBe('Completed with failures');
    expect(progress.completionEstimate.minutesRemaining).toBe(0);
    expect(progress.failedRecipients).toBe(1);
    expect(progress.expiredRecipients).toBe(1);
    expect(progress.completionEstimate.text).not.toBe('Complete');

    vi.useRealTimers();
  });

  it('reports Complete when all recipients are delivered', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

    const { execution } = await makeExecutionWithRecipients(
      ['SENT', 'DELIVERED', 'READ'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    const now = new Date();
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: execution.id, status: 'SENT' },
      data: { sentAt: now },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    expect(progress.completionEstimate.text).toBe('Complete');
    expect(progress.completionEstimate.minutesRemaining).toBe(0);
    expect(progress.progressPercent).toBe(100);

    vi.useRealTimers();
  });

  it('reports unavailable estimate when there is zero recent throughput', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

    const { execution } = await makeExecutionWithRecipients(
      ['PENDING', 'PENDING'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    expect(progress.completionEstimate.text).toBe(
      'Estimate unavailable — no provider-accepted sends in window',
    );
    expect(progress.completionEstimate.minutesRemaining).toBeNull();
    expect(progress.completionEstimate.estimatedAt).toBeNull();
    expect(progress.pendingRecipients).toBe(2);

    vi.useRealTimers();
  });

  it('scales estimate proportionally with recipient count', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));

    // 10 pending, 10 sent in window => 10/30 per minute => 10 / (10/30) = 30 min
    const statuses10 = Array(10).fill('PENDING').concat(Array(10).fill('SENT'));
    const { execution: exec10 } = await makeExecutionWithRecipients(
      statuses10,
      new Date('2026-12-18T10:00:00+05:30'),
    );
    const now = new Date();
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: exec10.id, status: 'SENT' },
      data: { sentAt: now },
    });

    // 5 pending, 10 sent in window => 10/30 per minute => 5 / (10/30) = 15 min
    const statuses5 = Array(5).fill('PENDING').concat(Array(10).fill('SENT'));
    const { execution: exec5 } = await makeExecutionWithRecipients(
      statuses5,
      new Date('2026-12-18T10:00:00+05:30'),
    );
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: exec5.id, status: 'SENT' },
      data: { sentAt: now },
    });

    const res10 = mockRes();
    await getDashboardSummary({} as any, res10);
    const p10 = res10.body.data.executionProgress.find(
      (p: any) => p.executionId === exec10.id,
    );
    expect(p10.completionEstimate.minutesRemaining).toBe(30);

    const res5 = mockRes();
    await getDashboardSummary({} as any, res5);
    const p5 = res5.body.data.executionProgress.find(
      (p: any) => p.executionId === exec5.id,
    );
    expect(p5.completionEstimate.minutesRemaining).toBe(15);

    vi.useRealTimers();
  });

  it('ignores future and missing sentAt timestamps for throughput', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-18T12:00:00Z');
    vi.setSystemTime(now);

    const { execution } = await makeExecutionWithRecipients(
      ['SENT', 'SENT', 'PENDING'],
      new Date('2026-12-18T10:00:00+05:30'),
    );

    // One sentAt in the future, one missing (null): neither counts as recent throughput.
    const futureSentAt = new Date(now.getTime() + 60 * 60 * 1000);
    await prisma.campaignExecutionRecipient.updateMany({
      where: { executionId: execution.id, status: 'SENT' },
      data: { sentAt: futureSentAt },
    });
    await prisma.campaignExecutionRecipient.update({
      where: {
        executionId_recipientId: {
          executionId: execution.id,
          recipientId: (await prisma.campaignExecutionRecipient.findFirst({
            where: { executionId: execution.id, status: 'SENT' },
          }))!.recipientId,
        },
      },
      data: { sentAt: null },
    });

    const res = mockRes();
    await getDashboardSummary({} as any, res);
    expect(res.statusCode).toBe(200);

    const progress = res.body.data.executionProgress.find(
      (p: any) => p.executionId === execution.id,
    );
    // No valid recent sends => rate 0 => estimate unavailable.
    expect(progress.completionEstimate.text).toBe(
      'Estimate unavailable — no provider-accepted sends in window',
    );
    expect(progress.completionEstimate.minutesRemaining).toBeNull();

    vi.useRealTimers();
  });
});
