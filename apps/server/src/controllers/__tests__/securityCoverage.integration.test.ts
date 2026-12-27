import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, readdirSync, statSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import argon2 from 'argon2';
import express from 'express';
import {
  createSessionLifecycleMiddleware,
  createSessionMiddleware,
  loadSessionConfig,
} from '../../config/session.config';
import { prisma } from '../../config/db';
import authRoutes from '../../routes/auth.routes';
import recipientsRoutes from '../../routes/recipients.routes';
import importsRoutes from '../../routes/imports.routes';
import mediaRoutes from '../../routes/media.routes';
import { createErrorHandler, createNotFoundHandler } from '../../middleware/errorHandling';
import { createRequestContext } from '../../middleware/requestContext';

const PASSWORD = 'CorrectHorseBatteryStaple1!';
const STRONG_SECRET = 'Kilo-Security-Coverage-Test-0123456789abcdefABCDEF';

const setup = vi.hoisted(() => {
  const tempRoot = process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp';
  const normalizedTempRoot = tempRoot.replace(/\\/g, '/');
  const databasePath = `${normalizedTempRoot}/security-coverage-${process.pid}-${Date.now()}.db`;
  const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.NODE_ENV = 'test';
  process.env.WHATSAPP_PROVIDER = 'none';
  process.env.BACKUP_ENCRYPTION_MASTER_KEY = 'test-security-coverage-key-0123456789abcdef';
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
  activityBackup: { schedule: vi.fn() },
}));

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const storageDir = path.resolve(repoRoot, 'storage', 'uploads');

const servers: Server[] = [];
let baseUrl = '';
let storageSnapshot = new Set<string>();

const users: Record<'lockout' | 'import' | 'legacy', { id: string; email: string }> = {
  lockout: { id: '', email: 'lockout-security@test.local' },
  import: { id: '', email: 'import-security@test.local' },
  legacy: { id: '', email: 'legacy-security@test.local' },
};

function listen(app: express.Express): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer(app);
    servers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Unable to determine listening port'));
        return;
      }
      resolve(`http://127.0.0.1:${(address as { port: number }).port}`);
    });
  });
}

function sessionCookie(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  const raw = cookies.find((cookie) => cookie.startsWith('connect.sid='));
  if (!raw) return '';
  const value = raw.split(';')[0];
  return value === 'connect.sid=' ? '' : value;
}

function createApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(createRequestContext());
  app.use(createSessionMiddleware(loadSessionConfig({ NODE_ENV: 'test', SESSION_SECRET: STRONG_SECRET })));
  app.use(createSessionLifecycleMiddleware(loadSessionConfig({ NODE_ENV: 'test', SESSION_SECRET: STRONG_SECRET })));
  app.use('/api/auth', authRoutes);
  app.use('/api/recipients', recipientsRoutes);
  app.use('/api/imports', importsRoutes);
  app.use('/api/media', mediaRoutes);
  app.use(createNotFoundHandler());
  app.use(createErrorHandler());
  return app;
}

async function login(email: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(response.status).toBe(200);
  const cookie = sessionCookie(response);
  expect(cookie).not.toBe('');
  return cookie;
}

async function authed(path: string, cookie: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      ...(cookie ? { cookie } : {}),
    },
  });
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zm1sAAAAASUVORK5CYII=',
  'base64',
);

function uploadForm(buffer: Buffer, contentType: string, filename = 'test.bin'): FormData {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: contentType }), filename);
  return form;
}

function snapshotStorage(): Set<string> {
  if (!existsSync(storageDir)) return new Set();
  return new Set(readdirSync(storageDir));
}

function removeNewStorageFiles(before: Set<string>): void {
  if (!existsSync(storageDir)) return;
  for (const entry of readdirSync(storageDir)) {
    if (before.has(entry)) continue;
    const fullPath = path.join(storageDir, entry);
    if (statSync(fullPath).isFile()) unlinkSync(fullPath);
  }
}

beforeAll(async () => {
  if (!setup.databasePath.startsWith(tmpdir().replace(/\\/g, '/'))) {
    throw new Error('Refusing to run against a non-temporary database path');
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
    { cwd: repoRoot, env: { ...process.env, DATABASE_URL: setup.databaseUrl }, stdio: 'inherit' },
  );

  const passwordHash = await argon2.hash(PASSWORD);
  for (const user of Object.values(users)) {
    const created = await prisma.user.create({
      data: { email: user.email, password: passwordHash, role: 'ADMIN' },
    });
    user.id = created.id;
  }

  baseUrl = await listen(createApp());
}, 120_000);

afterAll(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await prisma.$disconnect();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(`${setup.databasePath}${suffix}`, { force: true });
  }
});

beforeEach(async () => {
  await prisma.recipient.deleteMany();
  await prisma.media.deleteMany();
  await prisma.loginAttempt.deleteMany();
  await prisma.auditLog.deleteMany();
  storageSnapshot = snapshotStorage();
});

afterEach(() => {
  removeNewStorageFiles(storageSnapshot);
});

describe('login brute-force lockout', () => {
  it('locks the account+IP after the threshold and audits the lockout', async () => {
    const cookie = await login(users.lockout.email);
    expect(cookie).not.toBe('');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: users.lockout.email, password: 'wrong-password' }),
      });
      expect(response.status).toBe(401);
    }

    const locked = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: users.lockout.email, password: PASSWORD }),
    });
    expect(locked.status).toBe(429);
    const body = (await locked.json()) as { error: { code: string; retryAfterSeconds: number } };
    expect(body.error.code).toBe('LOGIN_THROTTLED');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'LOGIN_LOCKED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).not.toBeNull();
  });

  it('clears failed attempts after a successful login', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: users.import.email, password: 'wrong-password' }),
      });
      expect(response.status).toBe(401);
    }

    const success = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: users.import.email, password: PASSWORD }),
    });
    expect(success.status).toBe(200);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: users.import.email, password: 'wrong-password' }),
      });
      expect(response.status).toBe(401);
    }

    const successAfterReset = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: users.import.email, password: PASSWORD }),
    });
    expect(successAfterReset.status).toBe(200);
  });
});

describe('media upload authorization, size, type, and cleanup', () => {
  it('requires authentication and rejects disallowed MIME types', async () => {
    const anonymous = await fetch(`${baseUrl}/api/media`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' },
      body: uploadForm(PNG, 'image/png'),
    });
    expect(anonymous.status).toBe(401);

    const cookie = await login(users.legacy.email);
    const disallowed = await authed('/api/media', cookie, {
      method: 'POST',
      body: uploadForm(PNG, 'text/plain', 'disallowed.txt'),
    });
    expect(disallowed.status).toBe(400);
    expect((await disallowed.json()).error.code).toBe('VALIDATION_ERROR');
    expect(await prisma.media.count()).toBe(0);
  });

  it('accepts an allowed image, records it, and removes the file on cleanup', async () => {
    const cookie = await login(users.import.email);
    const upload = await authed('/api/media', cookie, {
      method: 'POST',
      body: uploadForm(PNG, 'image/png', 'avatar.png'),
    });
    expect(upload.status).toBe(201);
    const body = (await upload.json()) as { data: { id: string; mimeType: string; size: number; storagePath: string } };
    expect(body.data.mimeType).toBe('image/png');
    expect(body.data.size).toBe(PNG.length);
    expect(body.data.storagePath).toBe(path.join(storageDir, path.basename(body.data.storagePath)));
    expect(statSync(body.data.storagePath).isFile()).toBe(true);

    const stored = await prisma.media.findUnique({ where: { id: body.data.id } });
    expect(stored).not.toBeNull();
    expect(stored?.filename).toBe('avatar.png');

    await prisma.media.delete({ where: { id: body.data.id } });
    unlinkSync(body.data.storagePath);
  });

  it('rejects an oversized upload with 413 without creating a media row', async () => {
    const cookie = await login(users.legacy.email);
    const before = snapshotStorage();
    const oversized = await authed('/api/media', cookie, {
      method: 'POST',
      body: uploadForm(Buffer.alloc(5 * 1024 * 1024 + 1), 'image/png', 'large.png'),
    });
    expect(oversized.status).toBe(413);
    expect(await prisma.media.count()).toBe(0);
    removeNewStorageFiles(before);
  });
});

describe('canonical recipient import', () => {
  it('creates only new rows, skips existing and within-request duplicates, and ignores client-supplied normalized phones', async () => {
    const existing = await prisma.recipient.create({
      data: {
        name: 'Existing',
        whatsappNumber: '+919876543210',
        normalizedPhone: '919876543210',
        source: 'EXISTING',
        status: 'ACTIVE',
      },
    });

    const cookie = await login(users.import.email);

    const duplicateCheck = await authed('/api/recipients/import-duplicates', cookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ normalizedPhones: ['919876543210', '919876543211'] }),
    });
    expect(duplicateCheck.status).toBe(200);
    const duplicateBody = (await duplicateCheck.json()) as {
      data: { duplicates: Array<{ normalizedPhone: string }>; checkedCount: number };
    };
    expect(duplicateBody.data.checkedCount).toBe(2);
    expect(duplicateBody.data.duplicates.map((item) => item.normalizedPhone)).toEqual(['919876543210']);

    const rows = [
      { rowNumber: 1, name: 'New', whatsappNumber: '+919876543212', normalizedPhone: 'WRONG' },
      { rowNumber: 2, name: 'Changed', whatsappNumber: '+919876543210', normalizedPhone: '919876543210' },
      { rowNumber: 3, name: 'Bad', whatsappNumber: 'not-a-phone', normalizedPhone: 'not-a-phone' },
      { rowNumber: 4, name: 'Duplicate', whatsappNumber: '+919876543212', normalizedPhone: '919876543212' },
      { rowNumber: 5, name: 'Canonical', whatsappNumber: '+919876543213', normalizedPhone: 'WRONG' },
    ];

    const importResponse = await authed('/api/recipients/import', cookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rows }),
    });
    expect(importResponse.status).toBe(200);
    const importBody = (await importResponse.json()) as {
      data: { summary: { total: number; created: number; skipped: number; failed: number }; results: Array<{ rowNumber: number; status: string }> };
    };
    expect(importBody.data.summary).toEqual({ total: 5, created: 2, skipped: 2, failed: 1 });
    const statuses = new Map(importBody.data.results.map((result) => [result.rowNumber, result.status]));
    expect(statuses.get(1)).toBe('CREATED');
    expect(statuses.get(2)).toBe('SKIPPED');
    expect(statuses.get(3)).toBe('FAILED');
    expect(statuses.get(4)).toBe('SKIPPED');
    expect(statuses.get(5)).toBe('CREATED');

    const unchanged = await prisma.recipient.findUnique({ where: { id: existing.id } });
    expect(unchanged?.name).toBe('Existing');

    const created = await prisma.recipient.findMany({
      where: { normalizedPhone: { in: ['919876543212', '919876543213'] } },
      orderBy: { normalizedPhone: 'asc' },
    });
    expect(created).toHaveLength(2);
    expect(created.every((recipient) => recipient.source === 'IMPORT')).toBe(true);
  });

  it('rejects more than 5000 rows without writing', async () => {
    const cookie = await login(users.import.email);
    const rows = Array.from({ length: 5001 }, (_, index) => ({
      rowNumber: index + 1,
      name: 'Row',
      whatsappNumber: `91987654${String(index).padStart(4, '0')}`,
      normalizedPhone: 'IGNORED',
    }));
    const response = await authed('/api/recipients/import', cookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rows }),
    });
    expect(response.status).toBe(400);
    expect(await prisma.recipient.count()).toBe(0);
  });
});

describe('legacy /api/imports exposure and canonical web boundary', () => {
  it('keeps the legacy upload route mounted, authenticated, and non-canonical', async () => {
    const cookie = await login(users.legacy.email);

    const anonymous = await fetch(`${baseUrl}/api/imports/preview`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' },
      body: uploadForm(Buffer.from('Name,WhatsApp Number\nLegacy,919876543214\n'), 'text/csv', 'legacy.csv'),
    });
    expect(anonymous.status).toBe(401);

    const preview = await authed('/api/imports/preview', cookie, {
      method: 'POST',
      body: uploadForm(Buffer.from('Name,WhatsApp Number\nLegacy,919876543214\n'), 'text/csv', 'legacy.csv'),
    });
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as { data: { summary: { totalRows: number; validCount: number } } };
    expect(previewBody.data.summary.totalRows).toBe(1);
    expect(previewBody.data.summary.validCount).toBe(1);

    const confirm = await authed('/api/imports/confirm', cookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'not-a-real-session' }),
    });
    expect(confirm.status).toBe(400);
    expect((await confirm.json()).error.code).toBe('INVALID_SESSION');
  });

  it('uses the canonical recipient endpoints and never /api/imports in the web wizard', async () => {
    const wizard = readFileSync(path.join(repoRoot, 'apps/web/src/pages/ImportWizard.tsx'), 'utf8');
    expect(wizard).not.toMatch(/\/api\/imports\//);
    expect(wizard).toContain("/api/recipients/import-duplicates");
    expect(wizard).toContain("/api/recipients/import");
  });
});