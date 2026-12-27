/**
 * Phase 10B.3I — guarded-route authorization and non-mutation tests.
 *
 * Covers the five guarded routes for unauthenticated (401) and authenticated
 * non-authorized (403) requests, with before/after snapshots of every business
 * table. The authorization middleware is NOT mocked: real requireAuth/requireRole
 * reads the User role from the disposable database and the real audit middleware
 * records AUTHORIZATION_DENIED. The test session is injected by a tiny test-only
 * middleware because there is no login flow in this harness; the actual
 * authentication/authorization decision and DB role lookup are real.
 *
 * The database is an explicit PrismaClient in os.tmpdir(). config/db is mocked
 * so every route/controller/service in this module graph receives that client.
 * The protected databases are hashed before/after and are never opened.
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
import { prisma as testPrisma } from '../../config/db';
import { passwordFingerprint } from '../../config/session.config';
import { cancelExecution } from '../../utils/campaignExecution.util';
import { evaluateDeliveryGate } from '../../services/deliveryGate.service';

const setup = vi.hoisted(() => {
  const tempRoot = process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp';
  const normalizedTempRoot = tempRoot.replace(/\\/g, '/');
  const databasePath = `${normalizedTempRoot}/phase10b3i-guarded-${process.pid}-${Date.now()}.db`;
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

vi.mock('../../services/backup/backup.activity', () => ({
  activityBackup: {
    beforeExecution: vi.fn(async () => ({ ok: true, backupId: 'test-backup' })),
    schedule: vi.fn(),
  },
}));

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = setup.databasePath;
const databaseUrl = setup.databaseUrl;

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
    const actualSha256 = sha256File(database).toLowerCase();
    protectedHashes.set(database, actualSha256);
  }
}

function assertProtectedDatabasesUnchanged(): void {
  for (const database of protectedDatabases) {
    const actualSha256 = sha256File(database).toLowerCase();
    if (actualSha256 !== protectedHashes.get(database)) {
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

const BUSINESS_MODELS = [
  'recipient',
  'recipientTag',
  'tag',
  'user',
  'loginAttempt',
  'media',
  'message',
  'campaign',
  'campaignSchedule',
  'campaignExecution',
  'campaignExecutionRecipient',
  'campaignRecipient',
  'providerState',
  'globalStop',
  'inFlightRequest',
  'recipientSuppression',
  'recipientSendClaim',
] as const;

type BusinessSnapshot = Record<(typeof BUSINESS_MODELS)[number], unknown[]>;

function canonicalize(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

async function dumpTable(model: (typeof BUSINESS_MODELS)[number]): Promise<unknown[]> {
  const rows = await (prisma as any)[model].findMany();
  return canonicalize(rows.sort((a: any, b: any) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) as unknown[];
}

async function snapshotAll(): Promise<{ business: BusinessSnapshot; audit: unknown[] }> {
  const business = {} as BusinessSnapshot;
  for (const model of BUSINESS_MODELS) {
    business[model] = await dumpTable(model);
  }
  const audit = await dumpTable('auditLog' as never);
  return { business, audit };
}

function newAuditRows(before: unknown[], after: unknown[]): any[] {
  const beforeIds = new Set((before as any[]).map((row) => row.id));
  return (after as any[]).filter((row) => !beforeIds.has(row.id));
}

function expectBusinessUnchanged(before: BusinessSnapshot, after: BusinessSnapshot): void {
  for (const model of BUSINESS_MODELS) {
    expect(after[model], `Business table ${model} changed after a denied request`).toEqual(before[model]);
  }
}

async function waitForNewAudit(
  before: unknown[],
  predicate: (row: any) => boolean,
  timeoutMs = 3000,
): Promise<any | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const after = await snapshotAll();
    const match = newAuditRows(before, after.audit).find(predicate);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function executionWithRecipients(executionId: string) {
  const execution = await prisma.campaignExecution.findUniqueOrThrow({ where: { id: executionId } });
  const recipients = await prisma.campaignExecutionRecipient.findMany({
    where: { executionId },
    orderBy: { recipientId: 'asc' },
  });
  return { execution, recipients };
}

async function waitForAuditAction(before: unknown[], action: string) {
  return waitForNewAudit(before, (row) => row.action === action);
}

async function httpRequest(
  method: string,
  url: string,
  userId: string | undefined,
  body?: unknown,
): Promise<{ status: number; body: any; raw: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (userId) headers['x-test-user-id'] = userId;
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let parsed: any = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = raw;
  }
  return { status: response.status, body: parsed, raw };
}

let prisma: PrismaClient;
let server: ReturnType<typeof createServer>;
let baseUrl = '';
let sequence = 0;
const testSessionFingerprints = new Map<string, string>();

async function resetDatabase(): Promise<void> {
  await prisma.recipientSendClaim.deleteMany({});
  await prisma.inFlightRequest.deleteMany({});
  await prisma.recipientSuppression.deleteMany({});
  await prisma.globalStop.deleteMany({});
  await prisma.providerState.deleteMany({});
  await prisma.auditLog.deleteMany({});
  await prisma.loginAttempt.deleteMany({});
  await prisma.campaignExecutionRecipient.deleteMany({});
  await prisma.campaignExecution.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.campaignSchedule.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.media.deleteMany({});
  await prisma.message.deleteMany({});
  await prisma.recipientTag.deleteMany({});
  await prisma.tag.deleteMany({});
  await prisma.recipient.deleteMany({});
  await prisma.user.deleteMany({});
}

async function makeUser(role: string): Promise<string> {
  sequence += 1;
  const user = await prisma.user.create({
    data: {
      email: `user-${role}-${process.pid}-${sequence}@test.local`,
      password: 'not-used-by-auth-middleware',
      role,
      displayName: `Test ${role} ${sequence}`,
    },
  });
  testSessionFingerprints.set(user.id, passwordFingerprint(user.password));
  return user.id;
}

async function makeMessage(): Promise<string> {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Test Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  return message.id;
}

async function makeCampaign(name: string, messageId: string, status = 'READY'): Promise<string> {
  sequence += 1;
  const campaign = await prisma.campaign.create({
    data: { name: `${name}-${process.pid}-${sequence}`, messageId, status },
  });
  return campaign.id;
}

async function makeRecipient(): Promise<string> {
  sequence += 1;
  const recipient = await prisma.recipient.create({
    data: {
      name: `Test Recipient ${sequence}`,
      whatsappNumber: `155520${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `nonmutation-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
  return recipient.id;
}

async function addAudience(campaignId: string, recipientIds: string[]): Promise<void> {
  for (const recipientId of recipientIds) {
    await prisma.campaignRecipient.create({ data: { campaignId, recipientId } });
  }
}

async function makeSchedule(campaignId: string, scheduledAt = new Date(Date.now() - 60_000)): Promise<string> {
  const schedule = await prisma.campaignSchedule.create({
    data: { campaignId, scheduledAt, timezone: 'Asia/Kolkata', status: 'SCHEDULED' },
  });
  return schedule.id;
}

async function makeExecution(options: {
  campaignId: string;
  scheduleId: string | null;
  status?: string;
  allowRepeat?: boolean;
  recipientIds?: string[];
  recipientStatuses?: Record<string, string>;
  completed?: boolean;
}): Promise<string> {
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: options.campaignId,
      scheduleId: options.scheduleId,
      status: options.status ?? 'PENDING',
      scheduledAt: new Date(Date.now() - 60_000),
      startedAt: options.status === 'PENDING' ? null : new Date(Date.now() - 120_000),
      completedAt: options.completed ? new Date(Date.now() - 30_000) : null,
      allowRepeat: options.allowRepeat ?? false,
      messageBody: 'Test body',
    },
  });
  for (const recipientId of options.recipientIds ?? []) {
    await prisma.campaignExecutionRecipient.create({
      data: {
        executionId: execution.id,
        recipientId,
        whatsappNumber: (await prisma.recipient.findUniqueOrThrow({ where: { id: recipientId } })).whatsappNumber,
        name: `Recipient ${recipientId}`,
        status: options.recipientStatuses?.[recipientId] ?? 'PENDING',
      },
    });
  }
  return execution.id;
}

function fixtureCampaignWithAudience() {
  return makeCampaignWithMessageAndAudience();
}

async function makeCampaignWithMessageAndAudience(): Promise<{ campaignId: string; messageId: string; recipientIds: string[] }> {
  const messageId = await makeMessage();
  const campaignId = await makeCampaign('Non-mutation fixture', messageId);
  const recipientIds = [await makeRecipient(), await makeRecipient()];
  await addAudience(campaignId, recipientIds);
  return { campaignId, messageId, recipientIds };
}

async function assertDeniedRequest(options: {
  method: string;
  path: string;
  body?: unknown;
  userId?: string;
  expectedStatus: number;
  expectedAuditDelta: number;
  requiredRoles?: string[];
  actualRole?: string;
}): Promise<void> {
  const before = await snapshotAll();
  const response = await httpRequest(options.method, `${baseUrl}${options.path}`, options.userId, options.body);
  expect(response.status).toBe(options.expectedStatus);

  if (options.expectedStatus === 403) {
    const denied = await waitForNewAudit(before.audit, (row) => row.action === 'AUTHORIZATION_DENIED');
    expect(denied).not.toBeNull();
    expect(denied.actorUserId).toBe(options.userId);
    expect(JSON.parse(denied.metadata ?? '{}')).toMatchObject({
      requiredRoles: options.requiredRoles,
      actualRole: options.actualRole,
      method: options.method,
      path: options.path,
    });
    expect(newAuditRows(before.audit, (await snapshotAll()).audit)).toHaveLength(1);
  } else {
    await sleep(300);
    const afterAudit = (await snapshotAll()).audit;
    expect(newAuditRows(before.audit, afterAudit)).toHaveLength(0);
  }

  const after = await snapshotAll();
  expectBusinessUnchanged(before.business, after.business);
  expect(newAuditRows(before.audit, after.audit)).toHaveLength(options.expectedAuditDelta);
}

beforeAll(async () => {
  prisma = testPrisma;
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

  // Sentinel written through the app's explicit client and read back from the
  // same temp file with a separate read-only connection. The protected DBs are
  // deliberately not opened.
  const sentinelName = `NONMUTATION_SENTINEL_${process.pid}_${Date.now()}`;
  await prisma.message.create({ data: { name: sentinelName, body: 'sentinel', status: 'READY' } });
  const tempFile = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = tempFile.prepare('SELECT COUNT(*) AS count FROM Message WHERE name = ?').get(sentinelName) as
      | { count: number }
      | undefined;
    expect(row?.count).toBe(1);
  } finally {
    tempFile.close();
  }
  await prisma.message.deleteMany({ where: { name: sentinelName } });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const userId = req.headers['x-test-user-id'];
    if (typeof userId === 'string' && userId.length > 0) {
      (req as any).session = {
      userId,
      passwordFingerprint: testSessionFingerprints.get(userId),
    };
    }
    next();
  });
  app.use('/api/campaigns', (await import('../../routes/campaigns.routes')).default);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to start the test HTTP server');
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  assertProtectedDatabasesUnchanged();
});

afterEach(async () => {
  assertProtectedDatabasesUnchanged();
});

afterAll(async () => {
  assertProtectedDatabasesUnchanged();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  if (prisma) await prisma.$disconnect();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      rmSync(`${databasePath}${suffix}`, { force: true });
    } catch {
      /* temp file may linger briefly on Windows */
    }
  }
});

describe('Phase 10B.3I — denied guarded-route non-mutation (401/403)', () => {
  it('POST / — unauthenticated 401 creates no campaign and no audit row', async () => {
    await makeCampaignWithMessageAndAudience();
    await assertDeniedRequest({
      method: 'POST',
      path: '/api/campaigns/',
      body: { name: 'Denied Create', status: 'READY' },
      expectedStatus: 401,
      expectedAuditDelta: 0,
    });
  });

  it('POST / — EDITOR (non-canonical role) 403 creates no campaign and writes exactly one AUTHORIZATION_DENIED', async () => {
    const editorId = await makeUser('EDITOR');
    await makeCampaignWithMessageAndAudience();
    await assertDeniedRequest({
      method: 'POST',
      path: '/api/campaigns/',
      body: { name: 'Denied Create', status: 'READY' },
      userId: editorId,
      expectedStatus: 403,
      expectedAuditDelta: 1,
      requiredRoles: ['ADMIN', 'PRO'],
      actualRole: '[INVALID]',
    });
  });

  it('POST /:id/execution — unauthenticated 401 creates no execution', async () => {
    const { campaignId } = await fixtureCampaignWithAudience();
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution`,
      body: {},
      expectedStatus: 401,
      expectedAuditDelta: 0,
    });
  });

  it('POST /:id/execution — EDITOR (non-canonical role) 403 creates no execution and writes exactly one AUTHORIZATION_DENIED', async () => {
    const editorId = await makeUser('EDITOR');
    const { campaignId } = await fixtureCampaignWithAudience();
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution`,
      body: {},
      userId: editorId,
      expectedStatus: 403,
      expectedAuditDelta: 1,
      requiredRoles: ['ADMIN', 'PRO'],
      actualRole: '[INVALID]',
    });
  });

  it('POST /:id/execution/rerun — unauthenticated 401 creates no new execution', async () => {
    const { campaignId } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    await makeExecution({ campaignId, scheduleId, status: 'COMPLETED', completed: true, recipientIds: [], recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/rerun`,
      body: {},
      expectedStatus: 401,
      expectedAuditDelta: 0,
    });
  });

  it('POST /:id/execution/rerun — EDITOR (non-canonical role) 403 creates no new execution and writes exactly one AUTHORIZATION_DENIED', async () => {
    const editorId = await makeUser('EDITOR');
    const { campaignId } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    await makeExecution({ campaignId, scheduleId, status: 'COMPLETED', completed: true, recipientIds: [], recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/rerun`,
      body: {},
      userId: editorId,
      expectedStatus: 403,
      expectedAuditDelta: 1,
      requiredRoles: ['ADMIN', 'PRO'],
      actualRole: '[INVALID]',
    });
  });

  it('POST /:id/execution/cancel — unauthenticated 401 leaves the PENDING execution PENDING', async () => {
    const { campaignId, recipientIds } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    await makeExecution({ campaignId, scheduleId, status: 'PENDING', recipientIds, recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/cancel`,
      body: {},
      expectedStatus: 401,
      expectedAuditDelta: 0,
    });
  });

  it('POST /:id/execution/cancel — PRO 403 leaves the PENDING execution PENDING and writes exactly one AUTHORIZATION_DENIED', async () => {
    const proId = await makeUser('PRO');
    const { campaignId, recipientIds } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    await makeExecution({ campaignId, scheduleId, status: 'PENDING', recipientIds, recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/cancel`,
      body: {},
      userId: proId,
      expectedStatus: 403,
      expectedAuditDelta: 1,
      requiredRoles: ['ADMIN'],
      actualRole: 'PRO',
    });
  });

  it('POST /:id/execution/cancel — EDITOR (non-canonical role) 403 leaves the PENDING execution PENDING and writes exactly one AUTHORIZATION_DENIED', async () => {
    const editorId = await makeUser('EDITOR');
    const { campaignId, recipientIds } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    await makeExecution({ campaignId, scheduleId, status: 'PENDING', recipientIds, recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/cancel`,
      body: {},
      userId: editorId,
      expectedStatus: 403,
      expectedAuditDelta: 1,
      requiredRoles: ['ADMIN'],
      actualRole: '[INVALID]',
    });
  });

  it('POST allow-repeat — unauthenticated 401 leaves allowRepeat false and writes no audit row', async () => {
    const { campaignId } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const executionA = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    const executionB = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/${executionA}/allow-repeat`,
      body: { confirm: true },
      expectedStatus: 401,
      expectedAuditDelta: 0,
    });
    const executions = await prisma.campaignExecution.findMany({ where: { id: { in: [executionA, executionB] } } });
    expect(executions.every((execution) => execution.allowRepeat === false)).toBe(true);
  });

  it('POST allow-repeat — PRO 403 leaves allowRepeat false and writes exactly one AUTHORIZATION_DENIED', async () => {
    const proId = await makeUser('PRO');
    const { campaignId } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const executionA = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    const executionB = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/${executionA}/allow-repeat`,
      body: { confirm: true },
      userId: proId,
      expectedStatus: 403,
      expectedAuditDelta: 1,
      requiredRoles: ['ADMIN'],
      actualRole: 'PRO',
    });
    const executions = await prisma.campaignExecution.findMany({ where: { id: { in: [executionA, executionB] } } });
    expect(executions.every((execution) => execution.allowRepeat === false)).toBe(true);
  });

  it('POST allow-repeat — EDITOR (non-canonical role) 403 leaves allowRepeat false and writes exactly one AUTHORIZATION_DENIED', async () => {
    const editorId = await makeUser('EDITOR');
    const { campaignId } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const executionA = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    const executionB = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    await assertDeniedRequest({
      method: 'POST',
      path: `/api/campaigns/${campaignId}/execution/${executionA}/allow-repeat`,
      body: { confirm: true },
      userId: editorId,
      expectedStatus: 403,
      expectedAuditDelta: 1,
      requiredRoles: ['ADMIN'],
      actualRole: '[INVALID]',
    });
    const executions = await prisma.campaignExecution.findMany({ where: { id: { in: [executionA, executionB] } } });
    expect(executions.every((execution) => execution.allowRepeat === false)).toBe(true);
  });

  it('positive control — ADMIN POST / creates a campaign and records CAMPAIGN_CREATE', async () => {
    const adminId = await makeUser('ADMIN');
    const before = await snapshotAll();
    const response = await httpRequest('POST', `${baseUrl}/api/campaigns/`, adminId, { name: 'Created Campaign', status: 'READY' });
    expect(response.status).toBe(201);
    const created = response.body.data;
    expect(created.name).toBe('Created Campaign');

    const audit = await waitForNewAudit(before.audit, (row) => row.action === 'CAMPAIGN_CREATE');
    expect(audit).not.toBeNull();
    expect(audit.actorUserId).toBe(adminId);

    const after = await snapshotAll();
    expect(after.business.campaign.length).toBe(before.business.campaign.length + 1);
    expect(after.business.campaign.some((campaign: any) => campaign.id === created.id)).toBe(true);
  });

  it('positive control — PRO can create an execution and it is PENDING with the audience', async () => {
    const proId = await makeUser('PRO');
    const { campaignId } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const before = await snapshotAll();
    const response = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaignId}/execution`, proId, {});
    expect(response.status).toBe(201);
    const executionId = response.body.data.execution.id;
    const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
    expect(execution?.status).toBe('PENDING');
    const rows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId } });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'PENDING')).toBe(true);
    expect(newAuditRows(before.audit, (await snapshotAll()).audit).length).toBeGreaterThan(0);
  });
});

describe('Phase 10B.3I — allow-repeat functional assertions', () => {
  async function allowRepeatFixture() {
    const adminId = await makeUser('ADMIN');
    const { campaignId } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const executionA = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    const executionB = await makeExecution({ campaignId, scheduleId, status: 'PENDING', allowRepeat: false, recipientIds: [], recipientStatuses: {} });
    return { adminId, campaignId, executionA, executionB };
  }

  it('ADMIN explicit confirmation succeeds and authorizes only the correct execution', async () => {
    const { adminId, campaignId, executionA, executionB } = await allowRepeatFixture();
    const before = await snapshotAll();

    const response = await httpRequest(
      'POST',
      `${baseUrl}/api/campaigns/${campaignId}/execution/${executionA}/allow-repeat`,
      adminId,
      { confirm: true },
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: executionA, allowRepeat: true });

    const executions = await prisma.campaignExecution.findMany({ where: { id: { in: [executionA, executionB] } } });
    const a = executions.find((execution) => execution.id === executionA)!;
    const b = executions.find((execution) => execution.id === executionB)!;
    expect(a.allowRepeat).toBe(true);
    expect(b.allowRepeat).toBe(false);

    const audit = await waitForAuditAction(before.audit, 'REPEAT_AUTHORIZED');
    expect(audit).not.toBeNull();
    expect(audit.actorUserId).toBe(adminId);
    expect(JSON.parse(audit.metadata ?? '{}')).toMatchObject({
      campaignId,
      executionId: executionA,
      allowRepeat: true,
    });
    expect(newAuditRows(before.audit, (await snapshotAll()).audit)).toHaveLength(1);
  });

  it('missing confirmation is rejected without changing the business record or audit', async () => {
    const { adminId, campaignId, executionA, executionB } = await allowRepeatFixture();
    const before = await snapshotAll();

    const response = await httpRequest(
      'POST',
      `${baseUrl}/api/campaigns/${campaignId}/execution/${executionA}/allow-repeat`,
      adminId,
      {},
    );

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('CONFIRMATION_REQUIRED');

    const after = await snapshotAll();
    expectBusinessUnchanged(before.business, after.business);
    expect(newAuditRows(before.audit, after.audit)).toHaveLength(0);

    const executions = await prisma.campaignExecution.findMany({ where: { id: { in: [executionA, executionB] } } });
    expect(executions.every((execution) => execution.allowRepeat === false)).toBe(true);
  });

  it('PRO, non-canonical EDITOR and unauthenticated requests are denied without REPEAT_AUTHORIZED', async () => {
    const proId = await makeUser('PRO');
    const editorId = await makeUser('EDITOR');
    const cases: Array<{ userId: string | undefined; status: number; actualRole?: string }> = [
      { userId: proId, status: 403, actualRole: 'PRO' },
      { userId: editorId, status: 403, actualRole: '[INVALID]' },
      { userId: undefined, status: 401 },
    ];

    for (const testCase of cases) {
      const { campaignId, executionA, executionB } = await allowRepeatFixture();
      const before = await snapshotAll();
      const response = await httpRequest(
        'POST',
        `${baseUrl}/api/campaigns/${campaignId}/execution/${executionA}/allow-repeat`,
        testCase.userId,
        { confirm: true },
      );
      expect(response.status).toBe(testCase.status);

      const after = await snapshotAll();
      expectBusinessUnchanged(before.business, after.business);
      if (testCase.status === 403) {
        const denied = await waitForNewAudit(before.audit, (row) => row.action === 'AUTHORIZATION_DENIED');
        expect(denied).not.toBeNull();
        expect(JSON.parse(denied.metadata ?? '{}')).toMatchObject({
          requiredRoles: ['ADMIN'],
          actualRole: testCase.actualRole,
          method: 'POST',
          path: `/api/campaigns/${campaignId}/execution/${executionA}/allow-repeat`,
        });
        expect(newAuditRows(before.audit, after.audit)).toHaveLength(1);
      } else {
        expect(newAuditRows(before.audit, after.audit)).toHaveLength(0);
      }
      expect((after.audit as any[]).some((row) => row.action === 'REPEAT_AUTHORIZED')).toBe(false);

      const executions = await prisma.campaignExecution.findMany({ where: { id: { in: [executionA, executionB] } } });
      expect(executions.every((execution) => execution.allowRepeat === false)).toBe(true);
    }
  });
});

describe('Phase 10B.3I — cancel/rerun functional side effects and protections', () => {
  it('rerun — ADMIN creates a new PENDING execution from the same campaign/schedule and leaves the original untouched', async () => {
    const adminId = await makeUser('ADMIN');
    const { campaignId, recipientIds } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const originalId = await makeExecution({
      campaignId,
      scheduleId,
      status: 'COMPLETED',
      completed: true,
      allowRepeat: false,
      recipientIds,
      recipientStatuses: Object.fromEntries(recipientIds.map((id) => [id, 'SENT'])),
    });
    const original = await executionWithRecipients(originalId);
    const campaignBefore = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    const scheduleBefore = await prisma.campaignSchedule.findUniqueOrThrow({ where: { id: scheduleId } });
    const before = await snapshotAll();

    const response = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaignId}/execution/rerun`, adminId, {});
    expect(response.status).toBe(201);
    const newExecution = response.body.data.execution;
    expect(newExecution.id).not.toBe(originalId);
    expect(newExecution.status).toBe('PENDING');
    expect(newExecution.campaignId).toBe(campaignId);
    expect(newExecution.scheduleId).toBe(scheduleId);
    const newExecutionRow = await prisma.campaignExecution.findUniqueOrThrow({ where: { id: newExecution.id } });
    expect(newExecutionRow.messageBody).toBe('Test body');
    expect(newExecutionRow.messageId).toBe(campaignBefore.messageId);

    const newRows = await prisma.campaignExecutionRecipient.findMany({
      where: { executionId: newExecution.id },
      orderBy: { recipientId: 'asc' },
    });
    expect(newRows.map((row) => row.recipientId)).toEqual([...recipientIds].sort());
    expect(newRows.every((row) => row.status === 'PENDING')).toBe(true);

    const afterOriginal = await executionWithRecipients(originalId);
    expect(afterOriginal.execution.status).toBe('COMPLETED');
    expect(afterOriginal.execution.allowRepeat).toBe(false);
    expect(afterOriginal.execution.attemptCount).toBe(0);
    expect(afterOriginal.execution.completedAt?.toISOString()).toBe(original.execution.completedAt?.toISOString());
    expect(
      afterOriginal.recipients.map((row) => ({
        recipientId: row.recipientId,
        status: row.status,
        providerMessageId: row.providerMessageId,
        attemptCount: row.attemptCount,
      })),
    ).toEqual(
      original.recipients.map((row) => ({
        recipientId: row.recipientId,
        status: row.status,
        providerMessageId: row.providerMessageId,
        attemptCount: row.attemptCount,
      })),
    );

    const campaignAfter = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    const scheduleAfter = await prisma.campaignSchedule.findUniqueOrThrow({ where: { id: scheduleId } });
    expect(campaignAfter).toMatchObject({
      name: campaignBefore.name,
      status: campaignBefore.status,
      messageId: campaignBefore.messageId,
    });
    expect(scheduleAfter).toMatchObject({
      status: scheduleBefore.status,
      scheduledAt: scheduleBefore.scheduledAt,
      timezone: scheduleBefore.timezone,
    });

    const audit = await waitForAuditAction(before.audit, 'EXECUTION_RERUN');
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit.metadata ?? '{}')).toMatchObject({
      campaignId,
      executionId: newExecution.id,
      previousExecutions: 1,
    });
    expect(newAuditRows(before.audit, (await snapshotAll()).audit)).toHaveLength(1);
  });

  it('rerun — ARCHIVED campaign returns 400 without creating an execution or audit row', async () => {
    const adminId = await makeUser('ADMIN');
    const messageId = await makeMessage();
    const campaignId = await makeCampaign('Archived Rerun', messageId, 'ARCHIVED');
    const scheduleId = await makeSchedule(campaignId);
    await makeExecution({ campaignId, scheduleId, status: 'COMPLETED', completed: true, recipientIds: [], recipientStatuses: {} });
    const before = await snapshotAll();

    const response = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaignId}/execution/rerun`, adminId, {});

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('CAMPAIGN_NOT_READY');

    const after = await snapshotAll();
    expectBusinessUnchanged(before.business, after.business);
    expect(newAuditRows(before.audit, after.audit)).toHaveLength(0);
  });

  it('cancel — ADMIN cancels the PENDING execution and its recipients become ineligible via the delivery gate', async () => {
    const adminId = await makeUser('ADMIN');
    const { campaignId, recipientIds } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const executionId = await makeExecution({ campaignId, scheduleId, status: 'PENDING', recipientIds, recipientStatuses: {} });
    const before = await snapshotAll();

    const response = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaignId}/execution/cancel`, adminId, {});

    expect(response.status).toBe(200);
    expect(response.body.data.execution.status).toBe('CANCELLED');

    const cancelled = await executionWithRecipients(executionId);
    expect(cancelled.execution.status).toBe('CANCELLED');
    expect(cancelled.execution.completedAt).toBeNull();
    expect(cancelled.recipients).toHaveLength(recipientIds.length);
    expect(cancelled.recipients.every((row) => row.status === 'PENDING')).toBe(true);

    for (const recipient of cancelled.recipients) {
      const gate = await evaluateDeliveryGate({
        executionId,
        recipientId: recipient.recipientId,
        client: prisma,
      });
      expect(gate.allowed).toBe(false);
      expect(gate.code).toBe('EXECUTION_NOT_RUNNABLE');
    }

    const audit = await waitForAuditAction(before.audit, 'EXECUTION_CANCEL');
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit.metadata ?? '{}')).toMatchObject({
      campaignId,
      executionId,
      status: 'CANCELLED',
    });
    expect(newAuditRows(before.audit, (await snapshotAll()).audit)).toHaveLength(1);
  });

  it('cancel — ARCHIVED campaign returns 400 without mutating the execution or audit', async () => {
    const adminId = await makeUser('ADMIN');
    const messageId = await makeMessage();
    const campaignId = await makeCampaign('Archived Cancel', messageId, 'ARCHIVED');
    const scheduleId = await makeSchedule(campaignId);
    const executionId = await makeExecution({ campaignId, scheduleId, status: 'PENDING', recipientIds: [], recipientStatuses: {} });
    const before = await snapshotAll();

    const response = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaignId}/execution/cancel`, adminId, {});

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('CAMPAIGN_NOT_READY');

    const after = await snapshotAll();
    expectBusinessUnchanged(before.business, after.business);
    expect(newAuditRows(before.audit, after.audit)).toHaveLength(0);
    expect((await prisma.campaignExecution.findUnique({ where: { id: executionId } }))?.status).toBe('PENDING');
  });

  it('cancel utility — refuses RUNNING, COMPLETED and FAILED transitions', async () => {
    const { campaignId, recipientIds } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const cases = [
      { status: 'RUNNING', recipientStatus: 'SENDING', expected: 'Cannot cancel a RUNNING execution' },
      { status: 'COMPLETED', recipientStatus: 'SENT', expected: 'Cannot cancel a COMPLETED execution' },
      { status: 'FAILED', recipientStatus: 'FAILED', expected: 'Cannot cancel a FAILED execution' },
    ];

    for (const testCase of cases) {
      const executionId = await makeExecution({
        campaignId,
        scheduleId,
        status: testCase.status,
        completed: testCase.status !== 'RUNNING',
        recipientIds,
        recipientStatuses: Object.fromEntries(recipientIds.map((id) => [id, testCase.recipientStatus])),
      });
      await expect(cancelExecution(prisma, executionId)).rejects.toThrow(testCase.expected);
    }
  });

  it('cancel — READY campaign with a terminal latest execution performs the documented legacy reset', async () => {
    const adminId = await makeUser('ADMIN');
    const { campaignId, recipientIds } = await fixtureCampaignWithAudience();
    const scheduleId = await makeSchedule(campaignId);
    const oldExecutionId = await makeExecution({
      campaignId,
      scheduleId,
      status: 'COMPLETED',
      completed: true,
      allowRepeat: false,
      recipientIds,
      recipientStatuses: Object.fromEntries(recipientIds.map((id) => [id, 'SENT'])),
    });
    const before = await snapshotAll();

    const response = await httpRequest('POST', `${baseUrl}/api/campaigns/${campaignId}/execution/cancel`, adminId, {});

    expect(response.status).toBe(200);
    const cancelledId = response.body.data.execution.id;
    expect(cancelledId).not.toBe(oldExecutionId);
    expect(response.body.data.execution.status).toBe('CANCELLED');

    expect(await prisma.campaignExecution.findUnique({ where: { id: oldExecutionId } })).toBeNull();
    expect(await prisma.campaignExecutionRecipient.findMany({ where: { executionId: oldExecutionId } })).toHaveLength(0);

    const newRows = await prisma.campaignExecutionRecipient.findMany({ where: { executionId: cancelledId } });
    expect(newRows).toHaveLength(recipientIds.length);
    expect(newRows.every((row) => row.status === 'PENDING')).toBe(true);

    const audit = await waitForAuditAction(before.audit, 'EXECUTION_CANCEL');
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit.metadata ?? '{}')).toMatchObject({
      campaignId,
      executionId: cancelledId,
      status: 'CANCELLED',
    });
  });
});
