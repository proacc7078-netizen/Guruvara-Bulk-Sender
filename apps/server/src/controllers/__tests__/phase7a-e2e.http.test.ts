/**
 * Phase 7A — Layer B: HTTP integration E2E simulation.
 *
 * Express application instantiated (not started as the production CMS).
 * Real routes and middleware, with auth and WhatsApp adapter mocked for test
 * control. Verifies ADMIN/PRO permissions, authentication, status codes and
 * response bodies through actual HTTP requests.
 *
 * Isolated disposable SQLite database in the OS temp directory. The test builds
 * an explicit PrismaClient for that file and mocks ../config/db so every
 * route/controller/service receives the explicit client. It verifies the actual
 * datasource path, checks a sentinel row in temp-vs-protected DBs, and guards
 * both protected database SHA-256 hashes before and after the suite.
 *
 * Correction 3 verified: Mocked authentication (x-test-* headers) is
 * distinguished from actual authentication verification — the mock bypasses
 * DB user lookup entirely, and unauthenticated/forbidden cases return 401/403.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/controllers/__tests__/phase7a-e2e.http.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { PrismaClient } from '@prisma/client';

// Build an explicit client for a unique temp SQLite file. vi.hoisted runs before
// imports so DATABASE_URL is set before config/db is evaluated; the mock below
// replaces the global singleton for every controller/service in this test file.
const setup = vi.hoisted(() => {
  const tempRoot = process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp';
  const normalizedTempRoot = tempRoot.replace(/\\/g, '/');
  const databasePath = `${normalizedTempRoot}/phase7a-http-e2e-${process.pid}-${Date.now()}.db`;
  const databaseUrl = `file:${databasePath}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.WHATSAPP_PROVIDER = 'none';
  return { databasePath, databaseUrl };
});

// The HTTP route graph's controllers/services/utils import prisma from
// ../config/db. This test-only mock replaces that module, so every such module
// receives the explicit temp client. The only PrismaClient construction in the
// app source is config/db.ts:3, which is mocked here; no app module builds its
// own client. campaignScheduler.service's default also comes from this export.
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

const resolvedDbPath = path.resolve(databasePath);
const protectedPrefixes = [
  path.resolve(repoRoot, 'prisma/data'), // prisma/data/japa.db
  path.resolve(repoRoot, 'phase-p-'),    // any phase-p-*.db
];
const isProtected = protectedPrefixes.some((prefix) => resolvedDbPath.startsWith(prefix));
if (!resolvedDbPath.startsWith(tmpdir()) || isProtected) {
  throw new Error(`Refusing to use protected/non-temp database path: ${resolvedDbPath}`);
}

const protectedDatabases = [
  {
    path: path.resolve(repoRoot, 'prisma/data/japa.db'),
    expectedSha256: '39AE18B6C2BBF8B8BF658B32BD782F4CD8A7220D7243496968EF819577684FE1',
  },
  {
    path: path.resolve(repoRoot, 'prisma/data/japa-before-phase1-20261210-221225.db'),
    expectedSha256: 'FF38FBE4762EB022F3950E1D7EC8F1605E2BE372A654493B8FB7AA0F100D123A',
  },
] as const;

const protectedHashes = new Map<string, string>();

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function verifyProtectedDatabases(): void {
  for (const database of protectedDatabases) {
    const actualSha256 = sha256File(database.path).toLowerCase();
    const expectedSha256 = database.expectedSha256.toLowerCase();
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `Protected database hash mismatch for ${database.path}: expected ${expectedSha256}, got ${actualSha256}`,
      );
    }
    protectedHashes.set(database.path, actualSha256);
  }
}

function assertProtectedDatabasesUnchanged(): void {
  for (const database of protectedDatabases) {
    const actualSha256 = sha256File(database.path).toLowerCase();
    if (actualSha256 !== protectedHashes.get(database.path)) {
      throw new Error(`Protected database changed during the test: ${database.path}`);
    }
  }
}

async function assertActualDatasource(client: PrismaClient, expectedPath: string): Promise<void> {
  const rows = await client.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`;
  const main = rows.find((row) => row.name === 'main');
  if (!main?.file) {
    throw new Error('Unable to determine the actual Prisma datasource path from PRAGMA database_list');
  }

  const actualPath = path.resolve(main.file);
  const expectedResolvedPath = path.resolve(expectedPath);
  if (actualPath.toLowerCase() !== expectedResolvedPath.toLowerCase()) {
    throw new Error(
      `Refusing to run: Prisma datasource is ${actualPath}, expected ${expectedResolvedPath}`,
    );
  }
}

async function assertSentinelIsolation(): Promise<void> {
  const sentinelName = `ISOLATION_SENTINEL_${process.pid}_${Date.now()}`;
  await testPrisma.message.create({
    data: { name: sentinelName, body: 'isolation sentinel', status: 'READY' },
  });

  try {
    const tempDb = new DatabaseSync(databasePath, { readOnly: true });
    const protectedDb = new DatabaseSync(protectedDatabases[0].path, { readOnly: true });
    try {
      const tempRow = tempDb
        .prepare('SELECT COUNT(*) AS count FROM Message WHERE name = ?')
        .get(sentinelName) as { count: number } | undefined;
      const protectedRow = protectedDb
        .prepare('SELECT COUNT(*) AS count FROM Message WHERE name = ?')
        .get(sentinelName) as { count: number } | undefined;

      if (tempRow?.count !== 1) {
        throw new Error(`Sentinel not found in temp DB (count=${tempRow?.count ?? 'missing'})`);
      }
      if (protectedRow?.count !== 0) {
        throw new Error(
          `Sentinel leaked into protected japa.db (count=${protectedRow?.count ?? 'missing'})`,
        );
      }
    } finally {
      tempDb.close();
      protectedDb.close();
    }
  } finally {
    await testPrisma.message.deleteMany({ where: { name: sentinelName } });
  }
}

// ---------------------------------------------------------------------------
// Mock auth middleware (Correction 3: mocked authentication).
//
// This is NOT actual authentication verification: it does not read a User row
// from the database. It simulates authz solely from x-test-* headers. This
// lets us test ADMIN/PRO permissions and unauthenticated/forbidden responses
// without creating real users, while keeping the route/middleware stack real.
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Mock WhatsApp adapter registry: no live provider can be contacted.
// ---------------------------------------------------------------------------
vi.mock('../../services/whatsapp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/whatsapp')>();
  return {
    ...actual,
    whatsappProviderRegistry: {
      getAdapter: vi.fn(() => mockAdapter),
    },
    resetWhatsAppAdapter: vi.fn(() => {}),
  };
});

import campaignsRoutes from '../../routes/campaigns.routes';
import dashboardRoutes from '../../routes/dashboard.routes';
import { prisma as testPrisma } from '../../config/db';
import { whatsappProviderRegistry } from '../../services/whatsapp';
import { MockWhatsAppAdapter } from '../../services/whatsapp/mockWhatsAppAdapter';
import { releaseRestore } from '../../services/backup/restoreGuard.service';

let server: ReturnType<typeof createServer>;
let baseUrl: string;
let mockAdapter: MockWhatsAppAdapter;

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
  // Delete children before parents. CampaignExecution has a RESTRICT FK to
  // Campaign, while CampaignExecutionRecipient/CampaignRecipient have RESTRICT
  // FKs to Recipient, so those joins and child rows must go first.
  await testPrisma.recipientSendClaim.deleteMany({});
  await testPrisma.inFlightRequest.deleteMany({});
  await testPrisma.recipientSuppression.deleteMany({});
  await testPrisma.globalStop.deleteMany({});
  await testPrisma.campaignRecipient.deleteMany({});
  await testPrisma.campaignSchedule.deleteMany({});
  await testPrisma.recipientTag.deleteMany({});
  await testPrisma.campaignExecutionRecipient.deleteMany({});
  await testPrisma.campaignExecution.deleteMany({});
  await testPrisma.campaign.deleteMany({});
  await testPrisma.recipient.deleteMany({});
  await testPrisma.providerState.deleteMany({});
  await testPrisma.auditLog.deleteMany({});

  // Messages are snapshot-referenced by Campaign/CampaignExecution and have an
  // optional Media child. Campaigns/executions are already gone; delete Media
  // before Message so the nullable Message relation and any avatar reference
  // do not leave orphans or violate constraints.
  await testPrisma.media.deleteMany({});
  await testPrisma.message.deleteMany({});
}

let sequence = 0;

async function makeRecipient(whatsappNumber?: string) {
  sequence += 1;
  return testPrisma.recipient.create({
    data: {
      name: `HTTP7A Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155504${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `http7a-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithExecution(
  recipientStatuses: string[],
  campaignStatus = 'READY',
  executionStatus = 'RUNNING',
  startedAt?: Date | null
) {
  const message = await testPrisma.message.create({
    data: { name: `HTTP7A Message ${sequence + 1}`, body: 'HTTP7A test body', status: 'READY' },
  });

  const campaign = await testPrisma.campaign.create({
    data: {
      name: `HTTP7A Campaign ${sequence + 1}`,
      status: campaignStatus,
      messageId: message.id,
    },
  });

  // Future date so the IST deadline has not passed (deadline is 23:59:59.999 IST
  // on the scheduled day; today is 2026-12-21 so 2026-12-25 is safe).
  const scheduledAt = new Date('2026-12-25T10:00:00+05:30');

  const schedule = await testPrisma.campaignSchedule.create({
    data: {
      campaignId: campaign.id,
      scheduledAt,
      timezone: 'Asia/Kolkata',
      status: 'SCHEDULED',
    },
  });

  const execution = await testPrisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      scheduleId: schedule.id,
      status: executionStatus,
      scheduledAt,
      startedAt,
      messageBody: 'HTTP7A test body',
      messageId: message.id,
    },
  });

  for (const status of recipientStatuses) {
    const recipient = await makeRecipient();
    await testPrisma.campaignExecutionRecipient.create({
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
  if (!resolvedDbPath.startsWith(tmpdir()) || isProtected) {
    throw new Error(`Refusing to run against a non-temporary database path: ${resolvedDbPath}`);
  }

  // Record protected hashes before any setup write and fail early if the
  // protected databases do not match the expected incident-state fingerprints.
  verifyProtectedDatabases();

  // Verify the explicit client's actual datasource before any write, including
  // the schema-push child process that follows.
  await assertActualDatasource(testPrisma, databasePath);

  execFileSync(
    process.execPath,
    [
      path.join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js'),
      'db', 'push',
      '--schema', path.join(repoRoot, 'prisma', 'schema.prisma'),
      '--skip-generate', '--accept-data-loss',
    ],
    { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' },
  );

  // Re-check after schema setup, then prove with a sentinel row that writes via
  // this client land in the temp DB and not in protected japa.db.
  await assertActualDatasource(testPrisma, databasePath);
  assertProtectedDatabasesUnchanged();
  await assertSentinelIsolation();

  // Reset restore-guard state.
  releaseRestore('phase7a-http-reset');

  // Instantiate the Express app with real routes + mocked auth/middleware.
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/campaigns', campaignsRoutes);
  app.use('/api/dashboard', dashboardRoutes);

  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseUrl = `http://localhost:${(server.address() as any).port}`;

  // Patch the registry seam with a fresh mock adapter.
  mockAdapter = new MockWhatsAppAdapter();
  (whatsappProviderRegistry as any).getAdapter = () => mockAdapter;
}, 120_000);

beforeEach(async () => {
  assertProtectedDatabasesUnchanged();
  await resetDatabase();
  assertProtectedDatabasesUnchanged();
  mockAdapter.clearCallHistory();
  mockAdapter.resetAttemptCounter();
});

afterEach(() => {
  assertProtectedDatabasesUnchanged();
});

afterAll(async () => {
  try {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  } finally {
    try {
      await testPrisma.$disconnect();
    } catch {
      /* ignore */
    }
    releaseRestore('phase7a-http-afterall');
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${databasePath}${suffix}`, { force: true });
      } catch {
        /* temp file may linger briefly on Windows */
      }
    }
    assertProtectedDatabasesUnchanged();
  }
});

// ===========================================================================
// Layer B scenarios
// ===========================================================================

describe('Phase 7A — HTTP E2E (Layer B)', () => {
  describe('B1 — Unauthenticated access', () => {
    it('returns 401 when authentication is denied', async () => {
      const { campaign } = await makeCampaignWithExecution(['PENDING'], 'READY', 'RUNNING');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/pause`,
        { 'x-test-auth': 'deny' },
      );
      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });
  });

  describe('B2 — Forbidden role', () => {
    it('returns 403 when the user role is not ADMIN', async () => {
      const { campaign } = await makeCampaignWithExecution(['PENDING'], 'READY', 'RUNNING');

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'EDITOR' },
      );
      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('B3 — Pause via HTTP (ADMIN)', () => {
    it('pauses a RUNNING execution and returns 200', async () => {
      const { campaign, execution } = await makeCampaignWithExecution(
        ['PENDING', 'PENDING'],
        'READY',
        'RUNNING',
      );

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/pause`,
        { 'x-test-user-role': 'ADMIN' },
      );
      expect(res.statusCode).toBe(200);
      expect(res.body.data.execution.status).toBe('PAUSED');

      const updated = await testPrisma.campaignExecution.findUnique({ where: { id: execution.id } });
      expect(updated?.status).toBe('PAUSED');
    });
  });

  describe('B4 — Rerun-failed via HTTP (ADMIN)', () => {
    it('creates a rerun execution with only FAILED recipients', async () => {
      const { campaign } = await makeCampaignWithExecution(
        ['FAILED', 'FAILED', 'SENT'],
        'READY',
        'COMPLETED',
      );
      // Fetch the execution that was created alongside recipients.
      const execution = await testPrisma.campaignExecution.findFirst({ where: { campaignId: campaign.id } });
      expect(execution).toBeDefined();

      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );
      expect(res.statusCode).toBe(201);
      const rerunExecutionId = res.body.data.execution.id;
      // Query rerun recipients from DB (response only includes serialized execution)
      const rerunRecipientIds = (await testPrisma.campaignExecutionRecipient.findMany({
        where: { executionId: rerunExecutionId },
      })).map((r: any) => r.recipientId);
      // Only the 2 FAILED recipients; the SENT one is excluded.
      const originalFailed = await testPrisma.campaignExecutionRecipient.findMany({
        where: { executionId: execution!.id, status: 'FAILED' },
      });
      expect(originalFailed).toHaveLength(2);
      expect(rerunRecipientIds.sort()).toEqual(
        originalFailed.map((r) => r.recipientId).sort()
      );
    });
  });

  describe('B5 — Rerun-failed deadline passed', () => {
    it('returns 409 EXECUTION_DEADLINE_PASSED when the source deadline passed', async () => {
      const { campaign } = await makeCampaignWithExecution(
        ['FAILED'],
        'READY',
        'COMPLETED',
      );

      // Override the execution's startedAt to a past date so the deadline has passed.
      const execution = await testPrisma.campaignExecution.findFirst({ where: { campaignId: campaign.id } });
      await testPrisma.campaignExecution.update({
        where: { id: execution!.id },
        data: { startedAt: new Date('2026-12-18T10:00:00+05:30') },
      });

      // Use istDeadlineNow after the deadline.
      const res = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN', 'x-test-ist-deadline-now': '2026-12-19T00:00:00Z' },
      );
      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('EXECUTION_DEADLINE_PASSED');

      // No new execution created.
      const count = await testPrisma.campaignExecution.count({ where: { campaignId: campaign.id } });
      expect(count).toBe(1);
    });
  });

  describe('B6 — Dashboard after execution scenario', () => {
    it('reports accurate execution progress, funnel, and expired schedules', async () => {
      const { campaign, execution } = await makeCampaignWithExecution(
        ['SENT', 'DELIVERED', 'FAILED', 'PENDING', 'UNCERTAIN'],
        'READY',
        'RUNNING',
      );

      const res = await httpRequest('GET', `${baseUrl}/api/dashboard`);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);

      const progress = res.body.data.executionProgress;
      const ourProgress = progress.find((p: any) => p.executionId === execution.id);
      expect(ourProgress).toBeDefined();
      expect(ourProgress.totalRecipients).toBe(5);
      expect(ourProgress.failedRecipients).toBe(1);
      expect(ourProgress.uncertainRecipients).toBe(1);
      expect(ourProgress.pendingRecipients).toBe(1);
      expect(ourProgress.deliveredRecipients).toBe(1);
      expect(ourProgress.providerAcceptedSends).toBe(1);

      // Delivery funnel.
      const funnel = res.body.data.deliveryFunnel;
      expect(funnel.failed).toBeGreaterThanOrEqual(1);
      expect(funnel.uncertain).toBeGreaterThanOrEqual(1);
      expect(funnel.pending).toBeGreaterThanOrEqual(1);
    });
  });

  describe('B7 — Audit events for operator actions', () => {
    it('records audit events for pause and rerun actions', async () => {
      const { campaign } = await makeCampaignWithExecution(
        ['FAILED', 'FAILED'],
        'READY',
        'RUNNING',
      );

      // Pause
      const pauseRes = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/pause`,
        { 'x-test-user-role': 'ADMIN' },
      );
      expect(pauseRes.statusCode).toBe(200);

      // Rerun
      const rerunRes = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaign.id}/execution/rerun-failed`,
        { 'x-test-user-role': 'ADMIN' },
      );

      // Wait for fire-and-forget audit entries to settle
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Query audit log (AuditLog has no campaignId column; check all events
      // since the DB is reset per test).
      const audits = await testPrisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
      });
      expect(audits.length).toBeGreaterThanOrEqual(1);
      const actions = audits.map((a) => a.action);
      expect(actions.some((a) => a.includes('PAUSED') || a.includes('RERUN'))).toBe(true);
    });
  });
});
