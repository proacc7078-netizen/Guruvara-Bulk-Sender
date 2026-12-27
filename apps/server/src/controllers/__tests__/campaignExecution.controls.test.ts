/**
 * Campaign execution controller tests — pause / resume / rerun-failed handlers.
 *
 * Tests the three new operational handlers directly against a disposable
 * temporary SQLite database. Follows the established test fixture pattern
 * from executionQueueWorker.test.ts.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/controllers/__tests__/campaignExecution.controls.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

// Force the global Prisma singleton (config/db.ts) to point at the temp DB
// before importing the controller, since the controller imports that singleton.
const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `campaign-exec-control-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

process.env.DATABASE_URL = databaseUrl;
process.env.WHATSAPP_PROVIDER = 'none';

// Isolate rerun from the real activity-triggered backup: the handler must not
// depend on backup infrastructure being configured in this unit fixture.
vi.mock('../../services/backup/backup.activity', () => ({
  activityBackup: {
    beforeExecution: async () => ({ ok: true }),
    beforeDestructive: async () => ({ ok: true }),
    schedule: () => {},
  },
}));

// Declared at module scope, assigned in beforeAll after the env is configured.
// This ensures the global Prisma singleton (config/db.ts) resolves to the
// disposable test database when the controller is imported.
let pauseExecution: any;
let resumeExecution: any;
let rerunFailedExecution: any;

const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

// Phase 8B — mock the WhatsApp adapter so resume is gated by a successful
// session-health verification (the controller now refuses to resume when the
// provider session is unhealthy). WHATSAPP_PROVIDER=none would otherwise
// resolve to the safe unconfigured adapter and always fail verification.
type Registry = typeof import('../../services/whatsapp').whatsappProviderRegistry;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
const fakeAdapter: any = {
  verifyConnection: async () => ({ verified: true, reason: 'VERIFIED', message: 'ok' }),
  getStatus: async () => 'CONNECTED',
  getConfigSummary: () => ({ provider: 'fake' }),
};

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

function mockReq(campaignId: string) {
  return {
    params: { id: campaignId },
    // Test clock fixed before the Dec 18 IST deadline so deadline checks do not
    // spuriously block rerun tests that use same-day scheduledAt values.
    istDeadlineNow: new Date('2026-12-18T12:00:00Z'),
  } as any;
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

let sequence = 0;

async function createRecipient(status: string, whatsappNumber?: string) {
  sequence += 1;
  return prisma.recipient.create({
    data: {
      name: `Control Test Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155502${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `control-test-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function createCampaignWithExecution(
  recipientStatuses: string[],
  campaignStatus = 'READY',
  executionStatus = 'RUNNING',
  startedAt?: Date | null
) {
  const message = await prisma.message.create({
    data: { name: `Control Message ${sequence + 1}`, body: 'Test message body', status: 'READY' },
  });

  const campaign = await prisma.campaign.create({
    data: {
      name: `Control Campaign ${sequence + 1}`,
      status: campaignStatus,
      messageId: message.id,
    },
  });

  const schedule = await prisma.campaignSchedule.create({
    data: {
      campaignId: campaign.id,
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      timezone: 'Asia/Kolkata',
      status: 'SCHEDULED',
    },
  });

  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      scheduleId: schedule.id,
      status: executionStatus,
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      startedAt,
      messageBody: 'Control test body',
      messageId: message.id,
    },
  });

  for (const status of recipientStatuses) {
    const recipient = await createRecipient(status);
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId: recipient.id,
        whatsappNumber: recipient.whatsappNumber,
        name: recipient.name,
        status,
      },
    });
  }

  return { campaign, execution, schedule, message };
}

beforeAll(async () => {
  if (!databasePath.startsWith(tmpdir())) {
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

  // Dynamically import the controller after the env is configured, so the
  // global Prisma singleton (config/db.ts) resolves to the disposable test
  // database when the controller module loads.
  const controllerModule = await import('../campaignExecution.controller');
  pauseExecution = controllerModule.pauseExecution;
  resumeExecution = controllerModule.resumeExecution;
  rerunFailedExecution = controllerModule.rerunFailedExecution;

  const whatsappModule = await import('../../services/whatsapp');
  registry = whatsappModule.whatsappProviderRegistry;
  originalGetAdapter = registry.getAdapter;
  registry.getAdapter = () => fakeAdapter;
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  registry.getAdapter = () => fakeAdapter;
});

afterAll(async () => {
  if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
  if (prisma) {
    await prisma.$disconnect();
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      rmSync(`${databasePath}${suffix}`, { force: true });
    } catch {
      /* temp file may linger briefly on Windows */
    }
  }
});

describe('Campaign execution operational controls', () => {
  describe('pauseExecution', () => {
    it('pauses a RUNNING execution with 200', async () => {
      const { execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'RUNNING');

      const res = mockRes();
      await pauseExecution(mockReq(execution.campaignId), res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.execution.status).toBe('PAUSED');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('PAUSED');
    });

    it('returns 409 when pausing a PENDING execution', async () => {
      const { campaign } = await createCampaignWithExecution(['PENDING'], 'READY', 'PENDING');

      const res = mockRes();
      await pauseExecution(mockReq(campaign.id), res);

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('PAUSE_ERROR');
    });

    it('returns 404 for an unknown campaign', async () => {
      const res = mockRes();
      await pauseExecution(mockReq('00000000-0000-0000-0000-000000000000'), res);

      expect(res.statusCode).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });

    it('returns 400 for an invalid campaign ID', async () => {
      const res = mockRes();
      await pauseExecution({ params: { id: '' } } as any, res);

      expect(res.statusCode).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('resumeExecution', () => {
    it('resumes a PAUSED execution with 200', async () => {
      const { execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = mockRes();
      await resumeExecution(mockReq(execution.campaignId), res);

      expect(res.statusCode).toBe(200);
      expect(res.body.data.execution.status).toBe('RUNNING');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('RUNNING');
    });

    it('returns 409 when resuming a COMPLETED execution', async () => {
      const { campaign } = await createCampaignWithExecution(['PENDING'], 'READY', 'COMPLETED');

      const res = mockRes();
      await resumeExecution(mockReq(campaign.id), res);

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('RESUME_ERROR');
    });

    it('preserves startedAt across pause/resume', async () => {
      const startedAt = new Date('2026-12-18T09:00:00+05:30');
      const { execution } = await createCampaignWithExecution(
        ['PENDING'],
        'READY',
        'RUNNING',
        startedAt
      );

      // Pause
      const pauseRes = mockRes();
      await pauseExecution(mockReq(execution.campaignId), pauseRes);
      expect(pauseRes.statusCode).toBe(200);

      // Resume
      const resumeRes = mockRes();
      await resumeExecution(mockReq(execution.campaignId), resumeRes);
      expect(resumeRes.statusCode).toBe(200);

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('RUNNING');
      expect(updated?.startedAt?.getTime()).toBe(startedAt.getTime());
    });

    it('returns 404 for an unknown campaign', async () => {
      const res = mockRes();
      await resumeExecution(mockReq('00000000-0000-0000-0000-000000000000'), res);

      expect(res.statusCode).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('rerunFailedExecution', () => {
    it('creates a new execution with only FAILED recipients (201)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(
        ['FAILED', 'SENT', 'FAILED', 'PENDING'],
        'READY',
        'COMPLETED'
      );

      const res = mockRes();
      await rerunFailedExecution(mockReq(campaign.id), res);

      expect(res.statusCode).toBe(201);
      expect(res.body.data.execution.status).toBe('PENDING');
      expect(res.body.data.execution.id).not.toBe(execution.id);

      const newExecution = await prisma.campaignExecution.findUnique({
        where: { id: res.body.data.execution.id },
        include: { recipients: true },
      });
      expect(newExecution?.recipients.length).toBe(2);
      expect(newExecution?.recipients.every((r) => r.status === 'PENDING')).toBe(true);
    });

    it('returns 400 when there are no FAILED recipients', async () => {
      const { campaign } = await createCampaignWithExecution(
        ['SENT', 'PENDING', 'UNCERTAIN'],
        'READY',
        'COMPLETED'
      );

      const res = mockRes();
      await rerunFailedExecution(mockReq(campaign.id), res);

      expect(res.statusCode).toBe(400);
      expect(res.body.error.code).toBe('NO_ELIGIBLE_RECIPIENTS');

      // No new execution should exist for this campaign besides the original
      const executions = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
      expect(executions).toBe(1);
    });

    it('excludes UNCERTAIN recipients from rerun', async () => {
      const { campaign } = await createCampaignWithExecution(
        ['FAILED', 'UNCERTAIN', 'FAILED'],
        'READY',
        'COMPLETED'
      );

      const res = mockRes();
      await rerunFailedExecution(mockReq(campaign.id), res);

      expect(res.statusCode).toBe(201);

      const newExecution = await prisma.campaignExecution.findUnique({
        where: { id: res.body.data.execution.id },
        include: { recipients: true },
      });
      expect(newExecution?.recipients.length).toBe(2);
      expect(newExecution?.recipients.every((r) => r.status === 'PENDING')).toBe(true);
      expect(
        newExecution?.recipients.some((r) => r.status === 'UNCERTAIN')
      ).toBe(false);
    });

    it('returns 404 for an unknown campaign', async () => {
      const res = mockRes();
      await rerunFailedExecution(mockReq('00000000-0000-0000-0000-000000000000'), res);

      expect(res.statusCode).toBe(404);
      expect(res.body.error.code).toBe('CAMPAIGN_NOT_FOUND');
    });
  });
});
