import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import argon2 from 'argon2';
import express from 'express';
import type { SessionConfig } from '../../config/session.config';
import {
  createSessionLifecycleMiddleware,
  createSessionMiddleware,
  loadSessionConfig,
} from '../../config/session.config';
import { prisma } from '../../config/db';
import authRoutes from '../../routes/auth.routes';
import { createErrorHandler, createNotFoundHandler } from '../../middleware/errorHandling';

const PASSWORD = 'CorrectHorseBatteryStaple1!';
const NEW_PASSWORD = 'NewCorrectHorseBatteryStaple2!';
const STRONG_SECRET = 'Kilo-Auth-Test-Secret-0123456789abcdefABCDEF';

const setup = vi.hoisted(() => {
  const tempRoot = process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp';
  const normalizedTempRoot = tempRoot.replace(/\\/g, '/');
  const databasePath = `${normalizedTempRoot}/auth-session-lifecycle-${process.pid}-${Date.now()}.db`;
  const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.NODE_ENV = 'test';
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

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = setup.databasePath;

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
    const actualSha256 = sha256File(database).toLowerCase();
    if (actualSha256 !== protectedHashes.get(database)) {
      throw new Error(`Protected database changed during the test: ${database}`);
    }
  }
}

const servers: Server[] = [];
let mainBaseUrl = '';
let expiryBaseUrl = '';
let user: { id: string; email: string } | null = null;
let expiryUser: { id: string; email: string } | null = null;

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

function createApp(config: SessionConfig, legacyUserId?: string): express.Express {
  const app = express();
  app.use(express.json());
  app.use(createSessionMiddleware(config));
  app.use(createSessionLifecycleMiddleware(config));
  if (legacyUserId) {
    app.post('/test/session/legacy', async (req, res) => {
      req.session.userId = legacyUserId;
      req.session.createdAt = Date.now();
      req.session.lastActivityAt = Date.now();
      try {
        await new Promise<void>((resolve, reject) => {
          req.session.save((error) => (error ? reject(error) : resolve()));
        });
        res.json({ success: true });
      } catch {
        res.status(500).json({ success: false, error: { code: 'SESSION_SAVE_FAILED' } });
      }
    });
  }
  app.use('/api/auth', authRoutes);
  app.use(createNotFoundHandler());
  app.use(createErrorHandler());
  return app;
}

async function login(baseUrl: string, email: string, password: string) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = (await response.json().catch(() => null)) as unknown;
  return { status: response.status, body, cookie: sessionCookie(response) };
}

function authed(baseUrl: string, path: string, cookie: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      ...(cookie ? { cookie } : {}),
    },
  });
}

async function waitFor(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function latestRevokedAudit(reason: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const audits = await prisma.auditLog.findMany({
      where: { action: 'SESSION_REVOKED' },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    if (audits.length === 1) {
      const metadata = JSON.parse(audits[0].metadata ?? '{}') as { reason?: string };
      if (metadata.reason === reason) return;
    }
    await waitFor(50);
  }
  throw new Error(`Timed out waiting for SESSION_REVOKED reason ${reason}`);
}

beforeAll(async () => {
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

  verifyProtectedDatabases();

  const passwordHash = await argon2.hash(PASSWORD);
  user = await prisma.user.create({
    data: {
      email: 'admin-session-lifecycle@test.local',
      password: passwordHash,
      role: 'ADMIN',
      displayName: 'Session Lifecycle Admin',
    },
  });
  expiryUser = await prisma.user.create({
    data: {
      email: 'expiry-session-lifecycle@test.local',
      password: passwordHash,
      role: 'PRO',
      displayName: 'Expiry Lifecycle User',
    },
  });

  const mainConfig = loadSessionConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: STRONG_SECRET,
    SESSION_IDLE_TIMEOUT_MS: '1800000',
    SESSION_MAX_AGE_MS: '86400000',
  });
  mainBaseUrl = await listen(createApp(mainConfig, user.id));

  const expiryConfig = loadSessionConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: STRONG_SECRET,
    SESSION_IDLE_TIMEOUT_MS: '100',
    SESSION_MAX_AGE_MS: '10000',
  });
  expiryConfig.cookie.maxAge = 60000;
  expiryBaseUrl = await listen(createApp(expiryConfig));
}, 120_000);

afterAll(async () => {
  assertProtectedDatabasesUnchanged();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await prisma.$disconnect();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(`${databasePath}${suffix}`, { force: true });
  }
});

describe('auth session lifecycle', () => {
  it('revokes other sessions and keeps the current session after a password change', async () => {
    const first = await login(mainBaseUrl, user!.email, PASSWORD);
    expect(first.status).toBe(200);
    expect(first.cookie).not.toBe('');
    expect((await authed(mainBaseUrl, '/api/auth/me', first.cookie)).status).toBe(200);

    const second = await login(mainBaseUrl, user!.email, PASSWORD);
    expect(second.status).toBe(200);
    expect(second.cookie).not.toBe('');

    const change = await authed(mainBaseUrl, '/api/auth/change-password', first.cookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
        confirmPassword: NEW_PASSWORD,
      }),
    });
    expect(change.status).toBe(200);
    const newCookie = sessionCookie(change);
    expect(newCookie).not.toBe('');

    const revoked = await authed(mainBaseUrl, '/api/auth/me', second.cookie);
    expect(revoked.status).toBe(401);
    expect(((await revoked.json()) as { error: { code: string } }).error.code).toBe('SESSION_REVOKED');
    await latestRevokedAudit('PASSWORD_CHANGED');

    const current = await authed(mainBaseUrl, '/api/auth/me', newCookie);
    expect(current.status).toBe(200);
  });

  it('destroys the session on logout and clears the cookie', async () => {
    const loginResult = await login(mainBaseUrl, user!.email, NEW_PASSWORD);
    expect(loginResult.status).toBe(200);
    expect(loginResult.cookie).not.toBe('');

    const logout = await authed(mainBaseUrl, '/api/auth/logout', loginResult.cookie, { method: 'POST' });
    expect(logout.status).toBe(200);
    expect(sessionCookie(logout)).toBe('');

    const afterLogout = await authed(mainBaseUrl, '/api/auth/me', loginResult.cookie);
    expect(afterLogout.status).toBe(401);
  });

  it('revokes a session whose password fingerprint is missing', async () => {
    const legacy = await authed(mainBaseUrl, '/test/session/legacy', '', { method: 'POST' });
    expect(legacy.status).toBe(200);
    const cookie = sessionCookie(legacy);
    expect(cookie).not.toBe('');

    const me = await authed(mainBaseUrl, '/api/auth/me', cookie);
    expect(me.status).toBe(401);
    expect(((await me.json()) as { error: { code: string } }).error.code).toBe('SESSION_REVOKED');
    await latestRevokedAudit('MISSING_FINGERPRINT');
  });

  it('expires an idle session through the lifecycle middleware', async () => {
    const loginResult = await login(expiryBaseUrl, expiryUser!.email, PASSWORD);
    expect(loginResult.status).toBe(200);
    expect(loginResult.cookie).not.toBe('');

    await waitFor(150);
    const me = await authed(expiryBaseUrl, '/api/auth/me', loginResult.cookie);
    expect(me.status).toBe(401);
    expect(((await me.json()) as { error: { code: string } }).error.code).toBe('SESSION_EXPIRED');
    await latestRevokedAudit('SESSION_EXPIRED');
  });
});