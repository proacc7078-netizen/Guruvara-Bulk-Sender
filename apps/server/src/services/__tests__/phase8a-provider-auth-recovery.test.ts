/**
 * Phase 8A — Provider Authentication Recovery.
 *
 * Tests verify-before-clear for clearProviderAuthBlock (ADMIN only) and the
 * internal audit boundary on resetProviderState(). Isolated temp SQLite +
 * fake adapter; WHATSAPP_PROVIDER=none for fail-closed isolation.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { passwordFingerprint } from '../../config/session.config';
import type { WhatsAppVerificationResult } from '../whatsapp/types';

type SafetyModule = typeof import('../../controllers/safety.controller');
type CooldownModule = typeof import('../cooldown.service');
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;
type DbModule = typeof import('../../config/db');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase8a-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

let prisma: PrismaClient;
let safety: SafetyModule;
let cooldown: CooldownModule;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let singletonPrisma: DbModule['prisma'];

let providerCalls = 0;
let verifyResult: WhatsAppVerificationResult = { verified: true, reason: 'VERIFIED', message: 'ok' };

const fakeAdapter: any = {
  verifyConnection: async (): Promise<WhatsAppVerificationResult> => {
    providerCalls += 1;
    return { ...verifyResult };
  },
  getConfigSummary: () => ({ provider: 'fake' }),
};

async function resetDatabase(): Promise<void> {
  await prisma.auditLog.deleteMany();
  await prisma.providerState.deleteMany();
  await prisma.user.deleteMany();
}

async function seedUser(role: 'ADMIN' | 'PRO'): Promise<string> {
  const user = await prisma.user.create({
    data: { email: `phase8a-${role}-${process.pid}-${Date.now()}@test.local`, password: 'unused', role },
  });
  return user.id;
}

async function seedAdmin(): Promise<string> { return seedUser('ADMIN'); }
async function seedPro(): Promise<string> { return seedUser('PRO'); }

function mockRes(): any {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  };
  return res;
}

async function ensureProviderRow(providerAuthFailed: boolean = true): Promise<void> {
  await prisma.providerState.upsert({
    where: { id: 'singleton' },
    update: {},
    create: {
      id: 'singleton',
      provider: 'openwa',
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      providerAuthFailed,
    },
  });
}

describe('Phase 8A — Provider Authentication Recovery', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.WHATSAPP_PROVIDER = 'none';
    vi.resetModules();

    execFileSync(
      process.execPath,
      [
        path.join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js'),
        'db', 'push',
        '--schema', path.join(repoRoot, 'prisma', 'schema.prisma'),
        '--skip-generate', '--accept-data-loss',
      ],
      { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' }
    );

    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

    const safetyModule: SafetyModule = await import('../../controllers/safety.controller');
    const cooldownModule: CooldownModule = await import('../cooldown.service');
    const whatsappModule = await import('../whatsapp');
    const dbModule: DbModule = await import('../../config/db');

    safety = safetyModule;
    cooldown = cooldownModule;
    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    singletonPrisma = dbModule.prisma;
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    providerCalls = 0;
    verifyResult = { verified: true, reason: 'VERIFIED', message: 'ok' };
    registry.getAdapter = () => fakeAdapter;
    await ensureProviderRow(true);
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    if (singletonPrisma) await singletonPrisma.$disconnect();
    if (prisma) await prisma.$disconnect();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${databasePath}${suffix}`, { force: true });
    }
  });

  // --- clearProviderAuthBlock: verify-before-clear ---

  it('1 ADMIN + confirm + verified: clears auth block, audits CLEARED', async () => {
    const adminId = await seedAdmin();
    const req: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ cleared: true });

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(false);

    const audit = await prisma.auditLog.findFirst({ where: { action: 'PROVIDER_AUTH_BLOCK_CLEARED' } });
    expect(audit).toBeTruthy();
    expect(providerCalls).toBe(1);
  });

  it('2 ADMIN + confirm + AUTH_FAILED: does NOT clear, audits REJECTED', async () => {
    const adminId = await seedAdmin();
    verifyResult = { verified: false, reason: 'AUTH_FAILED', message: 'unauthorized', httpStatus: 401 };
    const req: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('PROVIDER_AUTH_NOT_VERIFIED');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(true);

    const audit = await prisma.auditLog.findFirst({ where: { action: 'PROVIDER_AUTH_BLOCK_CLEAR_REJECTED' } });
    expect(audit).toBeTruthy();
    expect(providerCalls).toBe(1);
  });

  it('3 ADMIN + confirm + NOT_CONFIGURED: does NOT clear, fail closed', async () => {
    const adminId = await seedAdmin();
    verifyResult = { verified: false, reason: 'NOT_CONFIGURED', message: 'not configured' };
    const req: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(409);
    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(true);

    const audit = await prisma.auditLog.findFirst({ where: { action: 'PROVIDER_AUTH_BLOCK_CLEAR_REJECTED' } });
    expect(audit).toBeTruthy();
  });

  it('4 ADMIN + confirm + NETWORK_ERROR: does NOT clear, fail closed', async () => {
    const adminId = await seedAdmin();
    verifyResult = { verified: false, reason: 'NETWORK_ERROR', message: 'network error' };
    const req: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(409);
    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(true);
  });

  it('5 No confirm: 400 CONFIRMATION_REQUIRED', async () => {
    const adminId = await seedAdmin();
    const req: any = { body: {}, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('CONFIRMATION_REQUIRED');
    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(true);
    expect(providerCalls).toBe(0);
  });

  it('6 PRO role: 403 FORBIDDEN', async () => {
    const proId = await seedPro();
    const req: any = { body: { confirm: true }, session: { userId: proId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(true);
    expect(providerCalls).toBe(0);
  });

  it('7 Unauthenticated: 401 UNAUTHORIZED', async () => {
    const req: any = { body: { confirm: true }, session: {}, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('8 No auth block: 200 "No auth block to clear", no verification needed', async () => {
    const adminId = await seedAdmin();
    await prisma.providerState.update({ where: { id: 'singleton' }, data: { providerAuthFailed: false } });
    const req: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.message).toBe('No auth block to clear');
    expect(providerCalls).toBe(0);
  });

  it('9 Adapter without verifyConnection: 409 VERIFY_NOT_SUPPORTED', async () => {
    const adminId = await seedAdmin();
    registry.getAdapter = () => ({ getStatus: async () => 'DISCONNECTED' } as any);
    const req: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('VERIFY_NOT_SUPPORTED');
    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(true);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'PROVIDER_AUTH_BLOCK_CLEAR_REJECTED' } });
    expect(audit).toBeTruthy();
    expect(providerCalls).toBe(0);
  });

  it('10 Clear only touches auth block: cooldown and breaker untouched', async () => {
    const adminId = await seedAdmin();
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: {
        providerAuthFailed: true,
        cooldownReason: '429',
        cooldownExpiresAt: new Date(Date.now() + 3600_000),
        breakerState: 'open',
        breakerConsecutiveFailures: 5,
        breakerOpenedAt: new Date(),
      },
    });
    const req: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res = mockRes();

    await safety.clearProviderAuthBlock(req, res);

    expect(res.statusCode).toBe(200);
    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(false);
    expect(row?.cooldownReason).toBe('429');
    expect(row?.breakerState).toBe('open');
    expect(row?.breakerConsecutiveFailures).toBe(5);
  });

  it('12 Idempotent: second clear returns "No auth block to clear"', async () => {
    const adminId = await seedAdmin();
    const req1: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res1 = mockRes();
    await safety.clearProviderAuthBlock(req1, res1);
    expect(res1.statusCode).toBe(200);
    expect(res1.body.data.cleared).toBe(true);

    const req2: any = { body: { confirm: true }, session: { userId: adminId, passwordFingerprint: passwordFingerprint('unused') }, ip: '127.0.0.1' };
    const res2 = mockRes();
    await safety.clearProviderAuthBlock(req2, res2);
    expect(res2.statusCode).toBe(200);
    expect(res2.body.data.message).toBe('No auth block to clear');
    // No additional verification call for the second (no-op) clear.
    expect(providerCalls).toBe(1);
  });

  // --- resetProviderState() internal boundary ---

  it('11 resetProviderState() is audited when called', async () => {
    const adminId = await seedAdmin();
    await cooldown.resetProviderState(prisma, adminId, 'test-reset');

    const audit = await prisma.auditLog.findFirst({ where: { action: 'PROVIDER_STATE_RESET' } });
    expect(audit).toBeTruthy();
    if (!audit) throw new Error('audit not found');
    const meta = JSON.parse(audit.metadata || '{}');
    expect(meta.actorUserId).toBe(adminId);
    expect(meta.reason).toBe('test-reset');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    expect(row?.providerAuthFailed).toBe(false);
    expect(row?.breakerState).toBe('closed');
  });
});
