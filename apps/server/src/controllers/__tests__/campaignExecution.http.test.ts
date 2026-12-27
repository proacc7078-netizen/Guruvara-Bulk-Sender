/**
 * Campaign execution controller — HTTP-level integration tests.
 *
 * Tests pause / resume / rerun-failed routes through an Express test server,
 * covering ADMIN/PRO permissions, unauthenticated access, invalid state
 * transitions, and rerun-failed duplicate protection.
 *
 * Uses a disposable temp SQLite database following the established fixture
 * pattern. No production database access, no live provider.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/controllers/__tests__/campaignExecution.http.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type { PrismaClient } from '@prisma/client';

// Force the global Prisma singleton (config/db.ts) to point at the temp DB
// before importing the controller/routes, since they import that singleton.
// vi.hoisted runs before imports; the mock supplies an explicit temp client so
// no test can accidentally resolve to the protected databases.
const setup = vi.hoisted(() => {
  const tempRoot = (process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp').replace(/\\/g, '/');
  const databasePath = `${tempRoot}/campaign-exec-http-test-${process.pid}-${Date.now()}.db`;
  const databaseUrl = `file:${databasePath}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.WHATSAPP_PROVIDER = 'none';
  process.env.BACKUP_ENCRYPTION_MASTER_KEY = 'test-backup-encryption-key-0123456789abcdef';
  return { databasePath, databaseUrl };
});

vi.mock('../../config/db', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: setup.databaseUrl } },
  });
  return { prisma };
});

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = setup.databasePath;
const databaseUrl = setup.databaseUrl;

// Mock auth middleware before importing routes, so route registration uses the
// mock. The mock reads x-test-* headers to simulate auth/role scenarios.
vi.mock('../../middleware/auth.middleware', () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (req.headers['x-test-auth'] === 'deny') {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    }
    req.session = req.session || {};
    req.session.userId = (req.headers['x-test-user-id'] as string) || 'test-user';
    return next();
  },
  requireRole: (...allowedRoles: any[]) => (req: any, res: any, next: any) => {
    const userRole = req.headers['x-test-user-role'] as any;
    if (!allowedRoles.includes(userRole)) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'You do not have permission to perform this action' },
      });
    }
    return next();
  },
  denyUnlessAdmin: async (req: any, res: any) => true,
}));

vi.mock('../../services/backup/backup.activity', () => ({
  activityBackup: {
    beforeExecution: vi.fn(async () => ({ ok: true, backupId: 'test-backup' })),
    schedule: vi.fn(),
  },
}));

import campaignsRoutes from '../../routes/campaigns.routes';
import { prisma } from '../../config/db';
import { whatsappProviderRegistry } from '../../services/whatsapp';
import { beginRestore, releaseRestore, isRestoreActive } from '../../services/backup/restoreGuard.service';
import { requestGlobalStop, clearGlobalStop } from '../../services/globalStop.service';

// Phase 8B — mutable provider verification behavior for the HTTP server.
type VerifyBehavior = 'verified' | 'unhealthy';
let verifyBehavior: VerifyBehavior = 'verified';
const fakeAdapter: any = {
  verifyConnection: async () => {
    if (verifyBehavior === 'unhealthy') {
      return { verified: false, reason: 'AUTH_FAILED', message: 'unauthorized', httpStatus: 401 };
    }
    return { verified: true, reason: 'VERIFIED', message: 'ok' };
  },
  getStatus: async () => 'CONNECTED',
  getConfigSummary: () => ({ provider: 'fake' }),
};
const originalGetAdapter = whatsappProviderRegistry.getAdapter;

let server: ReturnType<typeof createServer>;
let baseUrl: string;

function mockReqHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-test-auth': 'allow',
    'x-test-user-id': 'test-user',
    'x-test-user-role': 'ADMIN',
    ...overrides,
  };
}

function httpRequest(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body: any = null,
): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url, `http://localhost:${(server.address() as any).port}`);
    const opts: any = {
      method,
      hostname: 'localhost',
      port: (server.address() as any).port,
      path: parsed.pathname,
      headers: { ...mockReqHeaders(), ...headers },
    };
    if (body) opts.headers['content-length'] = Buffer.byteLength(JSON.stringify(body)).toString();

    const req = (require('node:http') as typeof import('node:http')).request(opts, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode ?? 0, body: data ? JSON.parse(data) : null });
        } catch {
          resolve({ statusCode: res.statusCode ?? 0, body: data });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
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
  await prisma.media.deleteMany({});
  await prisma.message.deleteMany({});
  await prisma.recipient.deleteMany({});
  await prisma.providerState.deleteMany({});
  await prisma.auditLog.deleteMany({});
  await prisma.tag.deleteMany({});
  await prisma.loginAttempt.deleteMany({});
}

const protectedDatabases = [
  path.resolve(repoRoot, 'prisma/data/japa.db'),
  path.resolve(repoRoot, 'prisma/data/japa-before-phase1-20261210-221225.db'),
] as const;

const protectedHashes = new Map<string, string>();

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function verifyProtectedDatabases(): void {
  for (const database of protectedDatabases) {
    protectedHashes.set(database, sha256File(database).toLowerCase());
  }
}

function assertProtectedDatabasesUnchanged(): void {
  for (const database of protectedDatabases) {
    if (sha256File(database).toLowerCase() !== protectedHashes.get(database)) {
      throw new Error(`Protected database changed during the test: ${database}`);
    }
  }
}

async function assertActualDatasource(client: PrismaClient, expectedPath: string): Promise<void> {
  const rows = await client.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`;
  const main = rows.find((row) => row.name === 'main');
  if (!main?.file) throw new Error('Unable to determine the actual Prisma datasource path from PRAGMA database_list');
  const actualPath = path.resolve(main.file);
  const expectedResolvedPath = path.resolve(expectedPath);
  if (actualPath.toLowerCase() !== expectedResolvedPath.toLowerCase()) {
    throw new Error(`Refusing to run: Prisma datasource is ${actualPath}, expected ${expectedResolvedPath}`);
  }
  for (const row of rows) {
    if (row.file && protectedDatabases.some((protectedPath) => row.file.toLowerCase().includes(protectedPath.toLowerCase()))) {
      throw new Error(`Refusing to run: datasource references protected database ${row.file}`);
    }
  }
}

let sequence = 0;

async function createRecipient(status: string, whatsappNumber?: string) {
  sequence += 1;
  return prisma.recipient.create({
    data: {
      name: `HTTP Test Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155503${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `http-test-${process.pid}-${sequence}`,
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
    data: { name: `HTTP Message ${sequence + 1}`, body: 'HTTP test body', status: 'READY' },
  });

  const campaign = await prisma.campaign.create({
    data: {
      name: `HTTP Campaign ${sequence + 1}`,
      status: campaignStatus,
      messageId: message.id,
    },
  });

  const schedule = await prisma.campaignSchedule.create({
    data: {
      campaignId: campaign.id,
      scheduledAt: new Date('2026-12-30T10:00:00+05:30'),
      timezone: 'Asia/Kolkata',
      status: 'SCHEDULED',
    },
  });

  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      scheduleId: schedule.id,
      status: executionStatus,
      scheduledAt: new Date('2026-12-30T10:00:00+05:30'),
      startedAt,
      messageBody: 'HTTP test body',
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
  const tempRoot = path.resolve(tmpdir()).replace(/\\/g, '/');
  if (!databasePath.startsWith(tempRoot + '/')) {
    throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
  }
  verifyProtectedDatabases();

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

  await assertActualDatasource(prisma, databasePath);

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/campaigns', campaignsRoutes);
  server = createServer(app);

  // Phase 8B — gate resume on a healthy provider session.
  whatsappProviderRegistry.getAdapter = () => fakeAdapter;

  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseUrl = `http://localhost:${(server.address() as any).port}`;
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  assertProtectedDatabasesUnchanged();
  verifyBehavior = 'verified';
  await clearGlobalStop();
  // Seed the test user that the mocked auth middleware sets as session userId.
  // The campaignSafety controller performs DB-based auth (requireAdminOrPro /
  // denyUnlessAdmin), so this user must exist for pause/resume to authorize.
  await prisma.user.delete({ where: { email: 'test-user@test.local' } }).catch(() => {});
  await prisma.user.create({
    data: { id: 'test-user', email: 'test-user@test.local', password: 'unused', role: 'ADMIN' },
  });
  if (isRestoreActive()) {
    // release any leaked restore guard between tests
  }
});

afterEach(async () => {
  assertProtectedDatabasesUnchanged();
});

afterAll(async () => {
  whatsappProviderRegistry.getAdapter = originalGetAdapter;
  assertProtectedDatabasesUnchanged();
  if (server) {
    server.close();
  }
  try {
    await prisma.$disconnect();
  } catch {
    /* ignore */
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      rmSync(`${databasePath}${suffix}`, { force: true });
    } catch {
      /* temp file may linger briefly on Windows */
    }
  }
});

describe('Campaign execution operational controls — HTTP', () => {
  describe('POST /:id/execution/:executionId/pause', () => {
    it('pauses a RUNNING execution (ADMIN)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'RUNNING');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/pause`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.data.status).toBe('PAUSED');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('PAUSED');
    });

    it('pauses a RUNNING execution (PRO)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'RUNNING');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/pause`,
        { 'x-test-user-role': 'PRO' },
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.data.status).toBe('PAUSED');
    });

    it('returns 403 for unauthorized role', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'RUNNING');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/pause`,
        { 'x-test-user-role': 'EDITOR' },
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('returns 401 when unauthenticated', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'RUNNING');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/pause`,
        { 'x-test-auth': 'deny' },
      );

      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('returns 409 when pausing a PENDING execution', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PENDING');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/pause`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('PAUSE_ERROR');
    });

    it('returns 404 for unknown campaign', async () => {
      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/00000000-0000-0000-0000-000000000000/execution/00000000-0000-0000-0000-000000000000/pause`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /:id/execution/:executionId/resume', () => {
    it('resumes a PAUSED execution (ADMIN)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.data.status).toBe('RUNNING');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('RUNNING');
    });

    it('returns 403 for PRO on resume (ADMIN-only recovery)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
        { 'x-test-user-role': 'PRO' },
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('returns 403 for EDITOR on resume', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
        { 'x-test-user-role': 'EDITOR' },
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('returns 401 when unauthenticated on resume', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
        { 'x-test-auth': 'deny' },
      );

      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('refuses resume with unhealthy provider session (409 SESSION_UNHEALTHY, stays PAUSED)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');
      verifyBehavior = 'unhealthy';

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('SESSION_UNHEALTHY');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('PAUSED');
    });

    it('refuses resume while global STOP is active (409 GLOBAL_STOP_ACTIVE)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');
      await requestGlobalStop('phase8b-test');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('GLOBAL_STOP_ACTIVE');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('PAUSED');
      await clearGlobalStop();
    });

    it('refuses resume while a database restore is active (503 RESTORE_IN_PROGRESS)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');
      const restoreId = `phase8b-restore-${Date.now()}`;
      beginRestore(restoreId);

      try {
        const res = await httpRequest(
          'POST',
          `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
          { 'x-test-user-role': 'ADMIN' },
        );

        // Controller-level restore guard (defense in depth) blocks the resume.
        expect(res.statusCode).toBe(503);
        expect(res.body.error.code).toBe('RESTORE_IN_PROGRESS');

        const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
        expect(updated?.status).toBe('PAUSED');
      } finally {
        await releaseRestore(restoreId);
      }
    });

    it('returns 409 when resuming a COMPLETED execution', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'COMPLETED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('NOT_PAUSED');
    });

    it('preserves startedAt across pause/resume', async () => {
      const startedAt = new Date('2026-12-18T09:00:00+05:30');
      const { campaign, execution } = await createCampaignWithExecution(
        ['PENDING'],
        'READY',
        'RUNNING',
        startedAt
      );

      await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/pause`, {
        'x-test-user-role': 'ADMIN',
      });

      const res = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/resume`, {
        'x-test-user-role': 'ADMIN',
      });

      expect(res.statusCode).toBe(200);

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('RUNNING');
      expect(updated?.startedAt?.getTime()).toBe(startedAt.getTime());
    });

    it('returns 404 for unknown campaign', async () => {
      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/00000000-0000-0000-0000-000000000000/execution/00000000-0000-0000-0000-000000000000/resume`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /:id/execution/:executionId/stop', () => {
    it('stops a PAUSED execution (ADMIN, requires confirm)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/stop`,
        { 'x-test-user-role': 'ADMIN' },
        { confirm: true },
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.data.status).toBe('STOPPED');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('STOPPED');
    });

    it('returns 403 for PRO on stop (ADMIN-only safety)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/stop`,
        { 'x-test-user-role': 'PRO' },
        { confirm: true },
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('returns 403 for EDITOR on stop', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/stop`,
        { 'x-test-user-role': 'EDITOR' },
        { confirm: true },
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('returns 401 when unauthenticated on stop', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/stop`,
        { 'x-test-auth': 'deny' },
        { confirm: true },
      );

      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('returns 400 when confirm is not true (ADMIN)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${execution.id}/stop`,
        { 'x-test-user-role': 'ADMIN' },
        { confirm: false },
      );

      expect(res.statusCode).toBe(400);
      expect(res.body.error.code).toBe('CONFIRMATION_REQUIRED');
    });

    it('returns 404 when the execution belongs to a different campaign', async () => {
      const { campaign, execution } = await createCampaignWithExecution(['PENDING'], 'READY', 'PAUSED');
      // Use a fresh campaign id so loadOwnedExecution cannot find the execution.
      const otherCampaign = await prisma.campaign.create({
        data: { name: `Other Campaign ${Date.now()}`, status: 'READY' },
      });

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${otherCampaign.id}/execution/${execution.id}/stop`,
        { 'x-test-user-role': 'ADMIN' },
        { confirm: true },
      );

      expect(res.statusCode).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /:id/execution/rerun-failed', () => {
    it('creates a new execution with only FAILED recipients (ADMIN)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(
        ['FAILED', 'SENT', 'FAILED', 'PENDING'],
        'READY',
        'COMPLETED'
      );

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(201);
      expect(res.body.data.execution.status).toBe('PENDING');
      expect(res.body.data.execution.id).not.toBe(execution.id);

      const newExecution = await prisma.campaignExecution.findUnique({
        where: { id: res.body.data.execution.id },
        include: { recipients: true },
      });
      expect(newExecution?.recipients.length).toBe(2);
      expect(newExecution?.recipients.every((r: { status: string }) => r.status === 'PENDING')).toBe(true);
    });

    it('creates a new execution with only FAILED recipients (PRO)', async () => {
      const { campaign, execution } = await createCampaignWithExecution(
        ['FAILED', 'SENT'],
        'READY',
        'COMPLETED'
      );

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'PRO' },
      );

      expect(res.statusCode).toBe(201);
      expect(res.body.data.execution.id).not.toBe(execution.id);
    });

    it('returns 403 for unauthorized role', async () => {
      const { campaign } = await createCampaignWithExecution(['FAILED'], 'READY', 'COMPLETED');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'EDITOR' },
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('returns 400 when there are no FAILED recipients', async () => {
      const { campaign } = await createCampaignWithExecution(
        ['SENT', 'PENDING', 'UNCERTAIN'],
        'READY',
        'COMPLETED'
      );

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(400);
      expect(res.body.error.code).toBe('NO_ELIGIBLE_RECIPIENTS');

      const executions = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
      expect(executions).toBe(1);
    });

    it('excludes UNCERTAIN recipients from rerun', async () => {
      const { campaign } = await createCampaignWithExecution(
        ['FAILED', 'UNCERTAIN', 'FAILED'],
        'READY',
        'COMPLETED'
      );

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(201);

      const newExecution = await prisma.campaignExecution.findUnique({
        where: { id: res.body.data.execution.id },
        include: { recipients: true },
      });
      expect(newExecution?.recipients.length).toBe(2);
      expect(newExecution?.recipients.every((r: { status: string }) => r.status === 'PENDING')).toBe(true);
      expect(newExecution?.recipients.some((r) => r.status === 'UNCERTAIN')).toBe(false);
    });

    it('prevents duplicate rerun executions for the same failed-recipient set', async () => {
      const { campaign, execution } = await createCampaignWithExecution(
        ['FAILED', 'FAILED'],
        'READY',
        'COMPLETED'
      );

      // First rerun
      const res1 = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );
      expect(res1.statusCode).toBe(201);
      const firstExecutionId = res1.body.data.execution.id;

      // Re-fail the recipients in the rerun execution so the latest outcome is FAILED again
      const recipients = await prisma.campaignExecutionRecipient.findMany({
        where: { executionId: firstExecutionId },
      });
      for (const r of recipients) {
        await prisma.campaignExecutionRecipient.update({
          where: {
            executionId_recipientId: { executionId: firstExecutionId, recipientId: r.recipientId },
          },
          data: { status: 'FAILED' },
        });
      }

      // Second rerun with same failed recipients — should return the same execution
      const res2 = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );
      expect(res2.statusCode).toBe(201);
      expect(res2.body.data.execution.id).toBe(firstExecutionId);

      // Verify only one new execution was created (original + 1 rerun, no duplicate)
      const executions = await prisma.campaignExecution.count({ where: { campaignId: campaign.id } });
      expect(executions).toBe(2); // original + 1 rerun
    });

    it('returns 404 for unknown campaign', async () => {
      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/00000000-0000-0000-0000-000000000000/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );

      expect(res.statusCode).toBe(404);
      expect(res.body.error.code).toBe('CAMPAIGN_NOT_FOUND');
    });
  });
  describe('Phase 10B.3 route authorization (newly guarded)', () => {
    it('POST / create campaign: ADMIN/PRO allow, EDITOR deny, unauth 401', async () => {
      for (const role of ['ADMIN', 'PRO']) {
        const res = await httpRequest('POST', `${baseUrl}/api/campaigns/`, { 'x-test-user-role': role }, { name: 'c', status: 'DRAFT' });
        expect(res.statusCode).not.toBe(403);
        expect(res.statusCode).not.toBe(401);
      }
      const editor = await httpRequest('POST', `${baseUrl}/api/campaigns/`, { 'x-test-user-role': 'EDITOR' }, { name: 'c', status: 'DRAFT' });
      expect(editor.statusCode).toBe(403);
      const unauth = await httpRequest('POST', `${baseUrl}/api/campaigns/`, { 'x-test-auth': 'deny' }, { name: 'c', status: 'DRAFT' });
      expect(unauth.statusCode).toBe(401);
    });

    it('POST /:id/execution: ADMIN/PRO allow, EDITOR deny, unauth 401', async () => {
      const campaign = await prisma.campaign.create({ data: { name: 'c2', status: 'READY' } });
      for (const role of ['ADMIN', 'PRO']) {
        const res = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution`, { 'x-test-user-role': role });
        expect(res.statusCode).not.toBe(403);
        expect(res.statusCode).not.toBe(401);
      }
      const editor = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution`, { 'x-test-user-role': 'EDITOR' });
      expect(editor.statusCode).toBe(403);
      const unauth = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution`, { 'x-test-auth': 'deny' });
      expect(unauth.statusCode).toBe(401);
    });

    it('POST /:id/execution/rerun: ADMIN/PRO allow, EDITOR deny, unauth 401', async () => {
      const campaign = await prisma.campaign.create({ data: { name: 'c3', status: 'READY' } });
      for (const role of ['ADMIN', 'PRO']) {
        const res = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun`, { 'x-test-user-role': role });
        expect(res.statusCode).not.toBe(403);
        expect(res.statusCode).not.toBe(401);
      }
      const editor = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun`, { 'x-test-user-role': 'EDITOR' });
      expect(editor.statusCode).toBe(403);
      const unauth = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun`, { 'x-test-auth': 'deny' });
      expect(unauth.statusCode).toBe(401);
    });

    it('POST /:id/execution/cancel: ADMIN allow, PRO/EDITOR deny, unauth 401', async () => {
      const campaign = await prisma.campaign.create({ data: { name: 'c4', status: 'READY' } });
      const admin = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/cancel`, { 'x-test-user-role': 'ADMIN' });
      expect(admin.statusCode).not.toBe(403);
      expect(admin.statusCode).not.toBe(401);
      for (const role of ['PRO', 'EDITOR']) {
        const res = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/cancel`, { 'x-test-user-role': role });
        expect(res.statusCode).toBe(403);
      }
      const unauth = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/cancel`, { 'x-test-auth': 'deny' });
      expect(unauth.statusCode).toBe(401);
    });

    it('POST /:id/execution/:executionId/allow-repeat: ADMIN allow, PRO/EDITOR deny, unauth 401', async () => {
      const campaign = await prisma.campaign.create({ data: { name: 'c5', status: 'READY' } });
      const exec = await prisma.campaignExecution.create({ data: { campaignId: campaign.id, status: 'PAUSED', scheduledAt: new Date(), messageBody: 'b' } });
      const admin = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`, { 'x-test-user-role': 'ADMIN' }, { confirm: true });
      expect(admin.statusCode).not.toBe(403);
      expect(admin.statusCode).not.toBe(401);
      for (const role of ['PRO', 'EDITOR']) {
        const res = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`, { 'x-test-user-role': role }, { confirm: true });
        expect(res.statusCode).toBe(403);
      }
      const unauth = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`, { 'x-test-auth': 'deny' }, { confirm: true });
      expect(unauth.statusCode).toBe(401);
    });
  });

  describe('Phase 10B.3I — allow-repeat functional side effects', () => {
    it('ADMIN explicit confirmation sets allowRepeat on the correct execution and writes one REPEAT_AUTHORIZED', async () => {
      const campaign = await prisma.campaign.create({ data: { name: 'allow-repeat-functional', status: 'READY' } });
      const exec = await prisma.campaignExecution.create({
        data: { campaignId: campaign.id, status: 'PAUSED', scheduledAt: new Date(), messageBody: 'b', allowRepeat: false },
      });
      const other = await prisma.campaignExecution.create({
        data: { campaignId: campaign.id, status: 'PAUSED', scheduledAt: new Date(), messageBody: 'other', allowRepeat: false },
      });
      const auditBefore = await prisma.auditLog.count();

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`,
        { 'x-test-user-role': 'ADMIN' },
        { confirm: true },
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.data).toMatchObject({ id: exec.id, allowRepeat: true });

      const updated = await prisma.campaignExecution.findUnique({ where: { id: exec.id } });
      const untouched = await prisma.campaignExecution.findUnique({ where: { id: other.id } });
      expect(updated?.allowRepeat).toBe(true);
      expect(untouched?.allowRepeat).toBe(false);

      expect(await prisma.auditLog.count()).toBe(auditBefore + 1);
      const audits = await prisma.auditLog.findMany({
        where: { action: 'REPEAT_AUTHORIZED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actorUserId).toBe('test-user');
      expect(JSON.parse(audits[0]?.metadata ?? '{}')).toMatchObject({
        campaignId: campaign.id,
        executionId: exec.id,
        allowRepeat: true,
      });
    });

    it('missing confirmation is rejected without changing the business record or audit', async () => {
      const campaign = await prisma.campaign.create({ data: { name: 'allow-repeat-missing-confirm', status: 'READY' } });
      const exec = await prisma.campaignExecution.create({
        data: { campaignId: campaign.id, status: 'PAUSED', scheduledAt: new Date(), messageBody: 'b', allowRepeat: false },
      });
      const auditBefore = await prisma.auditLog.count();

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`,
        { 'x-test-user-role': 'ADMIN' },
        {},
      );

      expect(res.statusCode).toBe(400);
      expect(res.body.error.code).toBe('CONFIRMATION_REQUIRED');
      expect((await prisma.campaignExecution.findUnique({ where: { id: exec.id } }))?.allowRepeat).toBe(false);
      expect(await prisma.auditLog.count()).toBe(auditBefore);

      const resFalse = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`,
        { 'x-test-user-role': 'ADMIN' },
        { confirm: false },
      );
      expect(resFalse.statusCode).toBe(400);
      expect((await prisma.campaignExecution.findUnique({ where: { id: exec.id } }))?.allowRepeat).toBe(false);
      expect(await prisma.auditLog.count()).toBe(auditBefore);
    });

    it('PRO, EDITOR and unauthenticated requests are denied without changing allowRepeat', async () => {
      const campaign = await prisma.campaign.create({ data: { name: 'allow-repeat-denied', status: 'READY' } });
      const exec = await prisma.campaignExecution.create({
        data: { campaignId: campaign.id, status: 'PAUSED', scheduledAt: new Date(), messageBody: 'b', allowRepeat: false },
      });

      for (const role of ['PRO', 'EDITOR']) {
        const res = await httpRequest(
          'POST',
          `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`,
          { 'x-test-user-role': role },
          { confirm: true },
        );
        expect(res.statusCode).toBe(403);
      }

      const unauth = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/${exec.id}/allow-repeat`,
        { 'x-test-auth': 'deny' },
        { confirm: true },
      );
      expect(unauth.statusCode).toBe(401);

      expect((await prisma.campaignExecution.findUnique({ where: { id: exec.id } }))?.allowRepeat).toBe(false);
      // The mocked auth middleware in this legacy harness does not write
      // AUTHORIZATION_DENIED; the real middleware and exact audit deltas are
      // asserted by campaignExecution.guardedRoutes.nonMutation.http.test.ts.
    });
  });
});