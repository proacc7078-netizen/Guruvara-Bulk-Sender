/**
 * Phase 10B.6B — Backup security integration tests.
 *
 * Real BackupService/controller paths against a disposable SQLite database and
 * a disposable backup directory. Encryption keys are test-only. Protected
 * databases and historical backups are never touched: every test asserts the
 * protected database hashes and the real storage/backups directory is unused.
 *
 * Run from the repository root:
 *   npx vitest run apps/server/src/services/__tests__/backupSecurity.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import argon2 from 'argon2';
import express from 'express';
import session from 'express-session';
import { create as tarCreate } from 'tar';
import type { PrismaClient } from '@prisma/client';

const TEST_PASSWORD = 'Passw0rd!test';
const KEY_A = '1111111111111111111111111111111111111111111111111111111111111111';
const KEY_B = '2222222222222222222222222222222222222222222222222222222222222222';

const setup = vi.hoisted(() => {
  const tempRoot = (process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp').replace(/\\/g, '/');
  const databasePath = `${tempRoot}/backup-security-${process.pid}-${Date.now()}.db`;
  const backupDir = `${tempRoot}/backup-security-backups-${process.pid}-${Date.now()}`;
  process.env.DATABASE_URL = `file:${databasePath}`;
  process.env.BACKUP_DIR = backupDir;
  process.env.WHATSAPP_PROVIDER = 'none';
  process.env.BACKUP_ENCRYPTION_MASTER_KEY = '1111111111111111111111111111111111111111111111111111111111111111';
  delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;
  return {
    databasePath,
    databaseUrl: `file:${databasePath}`,
    backupDir,
    KEY_A: '1111111111111111111111111111111111111111111111111111111111111111',
    KEY_B: '2222222222222222222222222222222222222222222222222222222222222222',
  };
});

vi.mock('../../config/db', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: setup.databaseUrl } },
  });
  return { prisma };
});

import authRoutes from '../../routes/auth.routes';
import backupsRoutes from '../../routes/backups.routes';
import { restoreGuardMiddleware } from '../../middleware/restoreGuard.middleware';
import { prisma } from '../../config/db';
import { BackupService, backupService } from '../backup/backup.service';
import { BackupError } from '../backup/backup.types';
import { inspectEncryptedArchive } from '../backup/backupEncryption';
import {
  clearBlockedRestore,
  getRestoreGuardState,
  releaseRestore,
  resetRestoreGuardForTest,
} from '../backup/restoreGuard.service';
import {
  BACKUP_CHECKSUM_EXTENSION,
  BACKUP_MANIFEST_ENTRY,
  BACKUP_METADATA_EXTENSION,
} from '../backup/backup.types';

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const protectedDatabases = [
  path.resolve(repoRoot, 'prisma', 'data', 'japa.db'),
  path.resolve(repoRoot, 'prisma', 'data', 'japa-before-phase1-20261210-221225.db'),
] as const;

const protectedHashes = new Map<string, string>();

function sha256Buffer(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function normalizePathPrefix(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isTemporaryPath(candidate: string): boolean {
  const root = normalizePathPrefix(tmpdir());
  return normalizePathPrefix(candidate).startsWith(`${root}/`);
}

function sha256File(filePath: string): string {
  return sha256Buffer(readFileSync(filePath));
}

function assertProtectedDatabasesUnchanged(): void {
  for (const database of protectedDatabases) {
    if (!existsSync(database)) continue;
    expect(sha256File(database)).toBe(protectedHashes.get(database));
  }
}

function backupFiles(): string[] {
  return readdirSync(setup.backupDir)
    .filter((name) => name.endsWith('.tar.gz') || name.endsWith('.sha256') || name.endsWith('.manifest.json'))
    .sort();
}

function directorySnapshot(): string {
  return readdirSync(setup.backupDir).sort().join('\n');
}

function snapshotDatabaseTo(targetFile: string): Promise<void> {
  if (existsSync(targetFile)) rmSync(targetFile, { force: true });
  return prisma.$executeRawUnsafe(`VACUUM INTO '${targetFile.replace(/\\/g, '/')}'`).then(() => undefined);
}

async function createSentinelCampaign(name: string) {
  return prisma.campaign.create({ data: { name } });
}

async function campaignNames(): Promise<string[]> {
  return (await prisma.campaign.findMany({ orderBy: { createdAt: 'asc' } })).map((campaign) => campaign.name);
}

async function waitForAudit(
  action: string,
  predicate?: (metadata: Record<string, unknown>) => boolean,
  timeoutMs = 5_000
): Promise<{ action: string; metadata: Record<string, unknown>; actorUserId: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.auditLog.findMany({
      where: { action },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    for (const row of rows) {
      let metadata: Record<string, unknown> = {};
      try {
        metadata = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : {};
      } catch {
        metadata = {};
      }
      if (!predicate || predicate(metadata)) {
        return { action: row.action, metadata, actorUserId: row.actorUserId };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for audit ${action}`);
}

function makeTempApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use(
    session({
      name: 'connect.sid',
      secret: 'backup-security-test-session-secret-0123456789abcdef',
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'strict' },
    })
  );
  app.use(restoreGuardMiddleware);
  app.use('/api/auth', authRoutes);
  app.use('/api/backups', backupsRoutes);
  return app;
}

let server: ReturnType<typeof createServer>;
let baseUrl = '';

interface HttpResult {
  status: number;
  body: any;
  setCookie: string[];
}

function httpRequestRaw(
  method: string,
  url: string,
  options: { body?: unknown; cookie?: string } = {}
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url, baseUrl);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (options.cookie) headers.cookie = options.cookie;

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: (server.address() as any).port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          const setCookie = res.headers['set-cookie'];
          resolve({
            status: res.statusCode ?? 0,
            body: data ? JSON.parse(data) : null,
            setCookie: Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [],
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(JSON.stringify(options.body));
    req.end();
  });
}

async function login(email: string): Promise<string> {
  const response = await httpRequestRaw('POST', '/api/auth/login', {
    body: { email, password: TEST_PASSWORD },
  });
  expect(response.status).toBe(200);
  expect(response.setCookie.length).toBeGreaterThan(0);
  return response.setCookie[0].split(';')[0];
}

async function resetData(): Promise<void> {
  await prisma.campaignExecutionRecipient.deleteMany({});
  await prisma.campaignExecution.deleteMany({});
  await prisma.campaignSchedule.deleteMany({});
  await prisma.campaignRecipient.deleteMany({});
  await prisma.recipientTag.deleteMany({});
  await prisma.campaign.deleteMany({});
  await prisma.message.deleteMany({});
  await prisma.recipient.deleteMany({});
  await prisma.media.deleteMany({});
  await prisma.providerState.deleteMany({});
  await prisma.auditLog.deleteMany({});
  await prisma.inFlightRequest.deleteMany({});
  await prisma.globalStop.deleteMany({});
  await prisma.recipientSuppression.deleteMany({});
  await prisma.recipientSendClaim.deleteMany({});
  await prisma.loginAttempt.deleteMany({});
}

/**
 * Builds a complete legacy plaintext backup (tar.gz + manifest sidecar +
 * checksum) from the current disposable database using VACUUM INTO, so the
 * fixture is transactionally consistent without touching the live database.
 */
async function createPlaintextBackup(
  backupId: string,
  options: { corruptDatabase?: boolean } = {}
): Promise<string> {
  const staging = mkdtempSync(`${setup.backupDir}/.staging-legacy-${backupId}-`);
  try {
    const databasePath = path.join(staging, 'database', 'database.sqlite');
    mkdirSync(path.dirname(databasePath), { recursive: true });
    await snapshotDatabaseTo(databasePath);
    if (options.corruptDatabase) {
      writeFileSync(databasePath, Buffer.from('this is not a sqlite database'));
    }

    const databaseStat = statSync(databasePath);
    const manifest = {
      backupFormatVersion: 1,
      backupId,
      createdAt: new Date().toISOString(),
      kind: 'MANUAL',
      appVersion: 'test',
      application: { nodeVersion: process.version, platform: process.platform },
      mediaRootLabel: 'storage/uploads',
      database: {
        fileName: 'database.sqlite',
        sizeBytes: databaseStat.size,
        sha256: sha256File(databasePath),
        sqliteHeaderValid: true,
      },
      media: { included: false, fileCount: 0, totalSizeBytes: 0, files: [] },
      archiveFileName: `${backupId}.tar.gz`,
      archiveFormat: 'PLAINTEXT',
    };

    writeFileSync(path.join(staging, BACKUP_MANIFEST_ENTRY), JSON.stringify(manifest, null, 2));
    const archivePath = path.join(staging, `${backupId}.tar.gz`);
    await tarCreate(
      {
        cwd: staging,
        file: archivePath,
        gzip: true,
        portable: true,
        follow: false,
        noMtime: true,
        preservePaths: false,
      },
      [BACKUP_MANIFEST_ENTRY, 'database']
    );

    const archive = readFileSync(archivePath);
    const archiveSha = sha256Buffer(archive);
    const sidecar = { ...manifest, archiveSizeBytes: archive.length, archiveSha256: archiveSha };
    writeFileSync(`${archivePath}${BACKUP_METADATA_EXTENSION}`, JSON.stringify(sidecar, null, 2));
    writeFileSync(`${archivePath}${BACKUP_CHECKSUM_EXTENSION}`, `${archiveSha}\n`);

    renameSync(archivePath, path.join(setup.backupDir, `${backupId}.tar.gz`));
    renameSync(
      `${archivePath}${BACKUP_METADATA_EXTENSION}`,
      path.join(setup.backupDir, `${backupId}.tar.gz${BACKUP_METADATA_EXTENSION}`)
    );
    renameSync(
      `${archivePath}${BACKUP_CHECKSUM_EXTENSION}`,
      path.join(setup.backupDir, `${backupId}.tar.gz${BACKUP_CHECKSUM_EXTENSION}`)
    );
    return backupId;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function makeBackup(options: { includeMedia?: boolean; kind?: 'MANUAL' | 'SCHEDULED' | 'ACTIVITY' | 'PRE_RESTORE' } = {}) {
  return backupService.createBackup({
    kind: options.kind ?? 'MANUAL',
    includeMedia: options.includeMedia ?? false,
    retention: false,
  });
}

function writeIncompleteEncryptedFixture(sourceBackupId: string, targetBackupId: string, cutHeader: boolean): void {
  const sourceArchive = path.join(setup.backupDir, `${sourceBackupId}.tar.gz`);
  const archive = readFileSync(sourceArchive);
  const headerLength = archive.readUInt32BE(0);
  const cut = cutHeader
    ? 4 + Math.floor(headerLength / 2)
    : Math.max(4 + headerLength + 64, Math.floor(archive.length * 0.75));
  const truncated = archive.subarray(0, cut);
  const targetArchive = path.join(setup.backupDir, `${targetBackupId}.tar.gz`);
  writeFileSync(targetArchive, truncated);

  const sourceSidecar = JSON.parse(
    readFileSync(`${sourceArchive}${BACKUP_METADATA_EXTENSION}`, 'utf8')
  ) as Record<string, unknown>;
  const sidecar = {
    ...sourceSidecar,
    backupId: targetBackupId,
    archiveFileName: `${targetBackupId}.tar.gz`,
    archiveSizeBytes: truncated.length,
    archiveSha256: sha256Buffer(truncated),
  };
  writeFileSync(`${targetArchive}${BACKUP_METADATA_EXTENSION}`, JSON.stringify(sidecar, null, 2));
  writeFileSync(`${targetArchive}${BACKUP_CHECKSUM_EXTENSION}`, `${sha256Buffer(truncated)}\n`);
}

describe('Phase 10B.6B backup security', () => {
  beforeAll(async () => {
    if (!isTemporaryPath(setup.databasePath) || !isTemporaryPath(setup.backupDir)) {
      throw new Error('Refusing non-temporary backup security test paths');
    }
    mkdirSync(setup.backupDir, { recursive: true });
    for (const database of protectedDatabases) {
      if (existsSync(database)) protectedHashes.set(database, sha256File(database));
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
      { cwd: repoRoot, env: { ...process.env, DATABASE_URL: setup.databaseUrl }, stdio: 'inherit' }
    );

    const passwordHash = await argon2.hash(TEST_PASSWORD);
    await prisma.user.createMany({
      data: [
        { email: 'admin@test.local', password: passwordHash, role: 'ADMIN' },
        { email: 'pro@test.local', password: passwordHash, role: 'PRO' },
        { email: 'editor@test.local', password: passwordHash, role: 'EDITOR' },
      ],
    });

    const app = makeTempApp();
    server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  }, 120_000);

  beforeEach(async () => {
    await resetData();
    rmSync(setup.backupDir, { recursive: true, force: true });
    mkdirSync(setup.backupDir, { recursive: true });
    process.env.BACKUP_ENCRYPTION_MASTER_KEY = setup.KEY_A;
    delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;
    resetRestoreGuardForTest();
    releaseRestore('backup-security-test-reset');
    clearBlockedRestore();
  });

  afterEach(async () => {
    assertProtectedDatabasesUnchanged();
    resetRestoreGuardForTest();
    releaseRestore('backup-security-test-after');
    clearBlockedRestore();
    rmSync(path.join(setup.backupDir, '.restore-journal'), { recursive: true, force: true });
    rmSync(path.join(setup.backupDir, '.restore-webhook-spool.jsonl'), { force: true });
  });

  afterAll(async () => {
    assertProtectedDatabasesUnchanged();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
    rmSync(setup.backupDir, { recursive: true, force: true });
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${setup.databasePath}${suffix}`, { force: true });
      } catch {
        /* temp cleanup only */
      }
    }
  });

  describe('Legacy plaintext restore', () => {
    it('is rejected by default, leaves the database and backups untouched, and writes no restore marker', async () => {
      await createSentinelCampaign('legacy-default-sentinel');
      const legacyId = await createPlaintextBackup('backup-legacy-default');
      await prisma.campaign.create({ data: { name: 'legacy-default-after' } });

      const beforeNames = await campaignNames();
      const beforeFiles = directorySnapshot();

      await expect(
        backupService.restoreBackup(legacyId, { confirmed: true })
      ).rejects.toMatchObject({
        code: 'LEGACY_UNENCRYPTED_RESTORE_NOT_ALLOWED',
        httpStatus: 403,
      });

      expect(await campaignNames()).toEqual(beforeNames);
      expect(directorySnapshot()).toBe(beforeFiles);
      expect(backupService.readPendingRestore()).toBeNull();
      expect(getRestoreGuardState().state).toBe('IDLE');
      expect(existsSync(path.join(setup.backupDir, `${legacyId}.tar.gz`))).toBe(true);
    });

    it('succeeds with explicit opt-in, creates a safety backup, audits, and removes temporary plaintext', async () => {
      await createSentinelCampaign('legacy-optin-sentinel');
      const legacyId = await createPlaintextBackup('backup-legacy-optin');
      await prisma.campaign.create({ data: { name: 'legacy-optin-after' } });

      const tempSnapshot = readdirSync(tmpdir()).filter((name) =>
        /^japa-backup-(decrypt|restore-decrypt)-|^\.restore-tmp-/.test(name)
      );

      const result = await backupService.restoreBackup(legacyId, {
        confirmed: true,
        allowLegacyUnencrypted: true,
      });

      expect(result.restored).toBe(true);
      expect(result.databaseRestored).toBe(true);
      expect(await prisma.campaign.findFirst({ where: { name: 'legacy-optin-after' } })).toBeNull();
      expect(await prisma.campaign.findFirst({ where: { name: 'legacy-optin-sentinel' } })).toBeTruthy();
      expect(backupService.readPendingRestore()).toBeNull();
      expect(getRestoreGuardState().state).toBe('IDLE');

      const completed = await waitForAudit('BACKUP_RESTORE_COMPLETED', (meta) => meta.backupId === legacyId);
      expect(completed.metadata.result).toBe('SUCCESS');
      await waitForAudit('BACKUP_RESTORE_STARTED', (meta) => meta.backupId === legacyId);
      const safetyId = result.safetyBackupId;
      expect(safetyId).toBeTruthy();
      if (!safetyId) throw new Error('Restore result is missing safetyBackupId');
      const safetySummary = await backupService.getBackup(safetyId);
      expect(safetySummary).not.toBeNull();
      expect(safetySummary?.kind).toBe('PRE_RESTORE');
      expect((await backupService.verifyBackup(safetyId)).valid).toBe(true);

      const newTempDirs = readdirSync(tmpdir()).filter((name) =>
        /^japa-backup-(decrypt|restore-decrypt)-|^\.restore-tmp-/.test(name)
      );
      expect(newTempDirs.filter((name) => !tempSnapshot.includes(name))).toEqual([]);
      expect(readdirSync(setup.backupDir).some((name) => name.startsWith('.restore-tmp-'))).toBe(false);
    });

    it('rejects an invalid plaintext archive even with opt-in and preserves existing backups', async () => {
      const good = await makeBackup();
      const invalidId = await createPlaintextBackup('backup-legacy-invalid', { corruptDatabase: true });
      await prisma.campaign.create({ data: { name: 'invalid-archive-after' } });
      const beforeNames = await campaignNames();

      await expect(
        backupService.restoreBackup(invalidId, { confirmed: true, allowLegacyUnencrypted: true })
      ).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

      expect(await campaignNames()).toEqual(beforeNames);
      expect(backupService.readPendingRestore()).toBeNull();
      expect(getRestoreGuardState().state).toBe('IDLE');
      expect((await backupService.verifyBackup(good.backupId)).valid).toBe(true);
      expect(existsSync(path.join(setup.backupDir, `${good.backupId}.tar.gz`))).toBe(true);
    });
  });

  describe('Controller authorization', () => {
    it('rejects unauthenticated and non-admin restores without mutation and records denial audits', async () => {
      await createSentinelCampaign('auth-sentinel');
      const legacyId = await createPlaintextBackup('backup-legacy-auth');
      await prisma.campaign.create({ data: { name: 'auth-after' } });
      const adminCookie = await login('admin@test.local');
      const proCookie = await login('pro@test.local');
      const editorCookie = await login('editor@test.local');

      const beforeNames = await campaignNames();
      const beforeFiles = directorySnapshot();
      const beforeAuditCount = await prisma.auditLog.count();

      const restoreBody = { confirmRestore: true, allowLegacyUnencrypted: true };
      const unauth = await httpRequestRaw('POST', `/api/backups/${legacyId}/restore`, { body: restoreBody });
      expect(unauth.status).toBe(401);

      const editor = await httpRequestRaw('POST', `/api/backups/${legacyId}/restore`, {
        cookie: editorCookie,
        body: restoreBody,
      });
      expect(editor.status).toBe(403);

      const pro = await httpRequestRaw('POST', `/api/backups/${legacyId}/restore`, {
        cookie: proCookie,
        body: restoreBody,
      });
      expect(pro.status).toBe(403);

      expect(await campaignNames()).toEqual(beforeNames);
      expect(directorySnapshot()).toBe(beforeFiles);
      expect(await prisma.auditLog.count()).toBe(beforeAuditCount + 2);

      await waitForAudit(
        'AUTHORIZATION_DENIED',
        (meta) =>
          meta.path === `/api/backups/${legacyId}/restore` &&
          (meta.actualRole === 'EDITOR' || meta.actualRole === '[INVALID]')
      );
      await waitForAudit(
        'AUTHORIZATION_DENIED',
        (meta) => meta.path === `/api/backups/${legacyId}/restore` && meta.actualRole === 'PRO'
      );

      const restoreStarts = await prisma.auditLog.count({
        where: { action: 'BACKUP_RESTORE_STARTED', metadata: { contains: legacyId } },
      });
      expect(restoreStarts).toBe(0);
      expect(adminCookie).toBeTruthy();
    });

    it('allows ADMIN legacy opt-in, denies PRO/EDITOR with opt-in, and audits the authorized restore', async () => {
      await createSentinelCampaign('http-optin-sentinel');
      const legacyId = await createPlaintextBackup('backup-legacy-http');
      await prisma.campaign.create({ data: { name: 'http-optin-after' } });
      const adminCookie = await login('admin@test.local');
      const proCookie = await login('pro@test.local');
      const editorCookie = await login('editor@test.local');

      const proRes = await httpRequestRaw('POST', `/api/backups/${legacyId}/restore`, {
        cookie: proCookie,
        body: { confirmRestore: true, allowLegacyUnencrypted: true },
      });
      expect(proRes.status).toBe(403);
      const editorRes = await httpRequestRaw('POST', `/api/backups/${legacyId}/restore`, {
        cookie: editorCookie,
        body: { confirmRestore: true, allowLegacyUnencrypted: true },
      });
      expect(editorRes.status).toBe(403);
      expect(await campaignNames()).toContain('http-optin-after');

      const adminRes = await httpRequestRaw('POST', `/api/backups/${legacyId}/restore`, {
        cookie: adminCookie,
        body: { confirmRestore: true, allowLegacyUnencrypted: true },
      });
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.data.restored).toBe(true);
      expect(await prisma.campaign.findFirst({ where: { name: 'http-optin-after' } })).toBeNull();
      expect(await prisma.campaign.findFirst({ where: { name: 'http-optin-sentinel' } })).toBeTruthy();

      const completed = await waitForAudit('BACKUP_RESTORE_COMPLETED', (meta) => meta.backupId === legacyId);
      const started = await waitForAudit('BACKUP_RESTORE_STARTED', (meta) => meta.backupId === legacyId);
      const safetyId = completed.metadata.safetyBackupId;
      expect(typeof safetyId).toBe('string');
      if (typeof safetyId !== 'string') throw new Error('Restore completion audit is missing safetyBackupId');
      const startedSafetyId = started.metadata.safetyBackupId;
      expect(typeof startedSafetyId).toBe('string');
      if (typeof startedSafetyId !== 'string') throw new Error('Restore start audit is missing safetyBackupId');
      expect(startedSafetyId).toBe(safetyId);
      const safetySummary = await backupService.getBackup(safetyId);
      expect(safetySummary).not.toBeNull();
      expect(safetySummary?.kind).toBe('PRE_RESTORE');
      expect((await backupService.verifyBackup(safetyId)).valid).toBe(true);
      expect(adminCookie).toBeTruthy();
    });

    it('rejects ADMIN legacy restore without opt-in, audits the rejection, and does not mutate', async () => {
      await createSentinelCampaign('admin-nooptin-sentinel');
      const legacyId = await createPlaintextBackup('backup-legacy-nooptin');
      await prisma.campaign.create({ data: { name: 'admin-nooptin-after' } });
      const adminCookie = await login('admin@test.local');
      const beforeNames = await campaignNames();
      const beforeFiles = directorySnapshot();

      const response = await httpRequestRaw('POST', `/api/backups/${legacyId}/restore`, {
        cookie: adminCookie,
        body: { confirmRestore: true },
      });

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('LEGACY_UNENCRYPTED_RESTORE_NOT_ALLOWED');
      expect(await campaignNames()).toEqual(beforeNames);
      expect(directorySnapshot()).toBe(beforeFiles);
      expect(backupService.readPendingRestore()).toBeNull();

      await waitForAudit('BACKUP_RESTORE_FAILED', (meta) => {
        return (
          meta.backupId === legacyId &&
          meta.errorCode === 'LEGACY_UNENCRYPTED_RESTORE_NOT_ALLOWED' &&
          meta.stage === 'legacy-auth'
        );
      });
    });

    it('rejects a missing confirmation without mutation and rejects a tampered confirmation id', async () => {
      await createSentinelCampaign('confirm-sentinel');
      const encrypted = await makeBackup();
      await prisma.campaign.create({ data: { name: 'confirm-after' } });
      const adminCookie = await login('admin@test.local');
      const beforeNames = await campaignNames();
      const beforeFiles = directorySnapshot();

      const missing = await httpRequestRaw('POST', `/api/backups/${encrypted.backupId}/restore`, {
        cookie: adminCookie,
        body: { allowLegacyUnencrypted: true },
      });
      expect(missing.status).toBe(400);
      expect(missing.body.error.code).toBe('CONFIRMATION_REQUIRED');

      const mismatch = await httpRequestRaw('POST', `/api/backups/${encrypted.backupId}/restore`, {
        cookie: adminCookie,
        body: { confirmRestore: true, confirmBackupId: 'backup-not-the-same' },
      });
      expect(mismatch.status).toBe(400);
      expect(mismatch.body.error.code).toBe('CONFIRMATION_MISMATCH');

      expect(await campaignNames()).toEqual(beforeNames);
      expect(directorySnapshot()).toBe(beforeFiles);
      expect(await prisma.auditLog.count({ where: { action: 'BACKUP_RESTORE_STARTED' } })).toBe(0);
    });
  });

  describe('Interrupted backup handling', () => {
    it('rejects a truncated encrypted archive with a valid checksum and preserves the good backup', async () => {
      const good = await makeBackup();
      await prisma.campaign.create({ data: { name: 'partial-after' } });
      const beforeNames = await campaignNames();

      writeIncompleteEncryptedFixture(good.backupId, 'backup-partial-archive', false);

      const inspection = inspectEncryptedArchive(path.join(setup.backupDir, 'backup-partial-archive.tar.gz'));
      expect(inspection.kind).toBe('encrypted');

      const verification = await backupService.verifyBackup('backup-partial-archive');
      expect(verification.valid).toBe(false);
      expect(
        verification.errors.some((error) =>
          ['BACKUP_DECRYPTION_FAILED', 'ARCHIVE_UNREADABLE', 'ARCHIVE_CORRUPTED'].includes(error.code)
        )
      ).toBe(true);

      await expect(
        backupService.restoreBackup('backup-partial-archive', { confirmed: true })
      ).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

      expect(await campaignNames()).toEqual(beforeNames);
      expect(backupService.readPendingRestore()).toBeNull();
      expect(getRestoreGuardState().state).toBe('IDLE');
      expect((await backupService.verifyBackup(good.backupId)).valid).toBe(true);
    });

    it('rejects header-truncated encryption as incomplete, never as plaintext, even with legacy opt-in', async () => {
      const good = await makeBackup();
      await prisma.campaign.create({ data: { name: 'incomplete-after' } });
      const beforeNames = await campaignNames();

      writeIncompleteEncryptedFixture(good.backupId, 'backup-incomplete-encryption', true);

      const inspection = inspectEncryptedArchive(path.join(setup.backupDir, 'backup-incomplete-encryption.tar.gz'));
      expect(inspection.kind).toBe('incomplete');

      const verification = await backupService.verifyBackup('backup-incomplete-encryption');
      expect(verification.valid).toBe(false);
      expect(verification.errors.some((error) => error.code === 'BACKUP_ENCRYPTION_INCOMPLETE')).toBe(true);

      await expect(
        backupService.restoreBackup('backup-incomplete-encryption', {
          confirmed: true,
          allowLegacyUnencrypted: true,
        })
      ).rejects.toMatchObject({ code: 'BACKUP_ENCRYPTION_INCOMPLETE' });

      expect(await campaignNames()).toEqual(beforeNames);
      expect(backupService.readPendingRestore()).toBeNull();
      expect((await backupService.verifyBackup(good.backupId)).valid).toBe(true);
    });

    it('cleans plaintext staging and releases the lock when createBackup fails mid-flight', async () => {
      const before = directorySnapshot();
      const faulty = new BackupService();
      (faulty as unknown as {
        stageMedia: (mediaRoot: string, mediaStageDir: string) => Promise<unknown>;
      }).stageMedia = async (_mediaRoot, mediaStageDir) => {
        const stagingRoot = path.dirname(mediaStageDir);
        writeFileSync(path.join(stagingRoot, 'interrupted-plaintext.tar.gz'), Buffer.from('plaintext archive'));
        throw new BackupError('INTERRUPTED_BACKUP', 'Simulated interruption after plaintext staging', 500);
      };

      await expect(faulty.createBackup({ includeMedia: true, retention: false })).rejects.toMatchObject({
        code: 'INTERRUPTED_BACKUP',
      });

      expect(directorySnapshot()).toBe(before);
      expect(readdirSync(setup.backupDir).some((name) => name.startsWith('.staging-'))).toBe(false);

      const recovered = await backupService.createBackup({ includeMedia: false, retention: false });
      expect(recovered.backupId).toMatch(/^backup-/);
    });

    it('fails createBackup controlled when keys are missing and preserves existing backups', async () => {
      const good = await makeBackup();
      const before = directorySnapshot();

      delete process.env.BACKUP_ENCRYPTION_MASTER_KEY;
      delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;

      await expect(backupService.createBackup({ includeMedia: false, retention: false })).rejects.toMatchObject({
        code: 'BACKUP_ENCRYPTION_KEY_MISSING',
      });

      expect(directorySnapshot()).toBe(before);
      expect(readdirSync(setup.backupDir).some((name) => name.startsWith('.staging-'))).toBe(false);
      expect(existsSync(path.join(setup.backupDir, `${good.backupId}.tar.gz`))).toBe(true);
      expect((await backupService.verifyBackup(good.backupId)).valid).toBe(false);

      process.env.BACKUP_ENCRYPTION_MASTER_KEY = setup.KEY_B;
      process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS = setup.KEY_A;
      const recovered = await backupService.createBackup({ includeMedia: false, retention: false });
      expect(recovered.backupId).toBeTruthy();
      expect((await backupService.verifyBackup(good.backupId)).valid).toBe(true);
    });
  });

  describe('Key rotation', () => {
    it('restores an old backup after rotation and restores a new backup with the current key', async () => {
      await createSentinelCampaign('rotation-sentinel');
      const oldBackup = await makeBackup();
      await prisma.campaign.create({ data: { name: 'rotation-old-after' } });

      process.env.BACKUP_ENCRYPTION_MASTER_KEY = setup.KEY_B;
      process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS = setup.KEY_A;

      const restoredOld = await backupService.restoreBackup(oldBackup.backupId, { confirmed: true });
      expect(restoredOld.restored).toBe(true);
      expect(await prisma.campaign.findFirst({ where: { name: 'rotation-old-after' } })).toBeNull();
      expect(await prisma.campaign.findFirst({ where: { name: 'rotation-sentinel' } })).toBeTruthy();

      const newBackup = await makeBackup();
      await prisma.campaign.create({ data: { name: 'rotation-new-after' } });
      const restoredNew = await backupService.restoreBackup(newBackup.backupId, { confirmed: true });
      expect(restoredNew.restored).toBe(true);
      expect(await prisma.campaign.findFirst({ where: { name: 'rotation-new-after' } })).toBeNull();
      expect(await prisma.campaign.findFirst({ where: { name: 'rotation-sentinel' } })).toBeTruthy();
      expect(backupService.readPendingRestore()).toBeNull();
    });

    it('fails controlled when the previous key is missing, without a partial restore', async () => {
      await createSentinelCampaign('missing-prev-sentinel');
      const oldBackup = await makeBackup();
      await prisma.campaign.create({ data: { name: 'missing-prev-after' } });

      process.env.BACKUP_ENCRYPTION_MASTER_KEY = setup.KEY_B;
      delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;

      const verification = await backupService.verifyBackup(oldBackup.backupId);
      expect(verification.valid).toBe(false);
      expect(verification.errors.some((error) => error.code === 'BACKUP_DECRYPTION_FAILED')).toBe(true);

      const beforeNames = await campaignNames();
      const beforeFiles = directorySnapshot();
      await expect(
        backupService.restoreBackup(oldBackup.backupId, { confirmed: true })
      ).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

      expect(await campaignNames()).toEqual(beforeNames);
      expect(directorySnapshot()).toBe(beforeFiles);
      expect(backupService.readPendingRestore()).toBeNull();
      expect(getRestoreGuardState().state).toBe('IDLE');
      expect((await backupService.verifyBackup(oldBackup.backupId)).valid).toBe(false);
    });

    it('fails create/restore controlled when no keys are available and releases the lock', async () => {
      const good = await makeBackup();
      const before = directorySnapshot();

      delete process.env.BACKUP_ENCRYPTION_MASTER_KEY;
      delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;

      await expect(backupService.createBackup({ includeMedia: false, retention: false })).rejects.toMatchObject({
        code: 'BACKUP_ENCRYPTION_KEY_MISSING',
      });
      expect(directorySnapshot()).toBe(before);

      await expect(backupService.restoreBackup(good.backupId, { confirmed: true })).rejects.toMatchObject({
        code: 'BACKUP_INVALID',
      });
      expect(backupService.readPendingRestore()).toBeNull();
      expect(getRestoreGuardState().state).toBe('IDLE');

      process.env.BACKUP_ENCRYPTION_MASTER_KEY = setup.KEY_B;
      process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS = setup.KEY_A;
      const recovered = await backupService.createBackup({ includeMedia: false, retention: false });
      expect(recovered.backupId).toBeTruthy();
      expect((await backupService.verifyBackup(good.backupId)).valid).toBe(true);
    });
  });
});