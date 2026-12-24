/**
 * Phase 8C — Provider Health Visibility (read-only) tests.
 *
 * Covers role permissions (ADMIN full / PRO operational / EDITOR redacted /
 * unauthenticated 401 / invalid role 403), accurate provider-state reporting,
 * active cooldown, authentication failure, circuit-breaker states (CLOSED/OPEN/
 * HALF_OPEN), unavailable provider (distinct from healthy), and the read-only
 * invariant (no provider-state mutation, no recovery probe, no verifyConnection).
 *
 * Uses a disposable temp SQLite DB and a fake adapter. No live provider.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase8c-health-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

process.env.DATABASE_URL = databaseUrl;
process.env.WHATSAPP_PROVIDER = 'none';

type SafetyController = typeof import('../../controllers/safety.controller');
type DashboardController = typeof import('../../controllers/dashboard.controller');
type RegistryType = typeof import('../../services/whatsapp').whatsappProviderRegistry;

let safety: SafetyController;
let dashboard: DashboardController;
let prisma: PrismaClient;
let singletonPrisma: PrismaClient;
let registry: RegistryType;
let originalGetAdapter: RegistryType['getAdapter'];

type ConnStatus = 'CONNECTED' | 'DISCONNECTED' | 'CONNECTING' | 'throw';
let connectionStatus: ConnStatus = 'DISCONNECTED';
let getStatusCalls = 0;
let verifyConnectionCalls = 0;

const fakeAdapter: any = {
  getStatus: async () => {
    getStatusCalls += 1;
    if (connectionStatus === 'throw') throw new Error('adapter unavailable');
    return connectionStatus;
  },
  verifyConnection: async () => {
    verifyConnectionCalls += 1;
    return { verified: true, reason: 'VERIFIED', message: 'ok' };
  },
  getConfigSummary: () => ({ provider: 'openwa' }),
};

function mockRes(): any {
  const res: any = {
    statusCode: 200,
    body: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(body: any) { this.body = body; return this; },
  };
  return res;
}

function reqWithSession(userId?: string) {
  return { session: userId ? { userId } : {}, ip: '127.0.0.1' } as any;
}

async function resetDatabase(): Promise<void> {
  await prisma.auditLog.deleteMany();
  await prisma.providerState.deleteMany();
  await prisma.user.deleteMany();
}

let sequence = 0;
async function seedUser(role: 'ADMIN' | 'PRO'): Promise<string> {
  sequence += 1;
  const user = await prisma.user.create({
    data: { email: `phase8c-${role}-${sequence}@test.local`, password: 'unused', role },
  });
  return user.id;
}

async function setProviderState(overrides: Record<string, unknown> = {}): Promise<void> {
  await prisma.providerState.deleteMany({ where: { id: 'singleton' } });
  await prisma.providerState.create({
    data: {
      id: 'singleton',
      provider: 'openwa',
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      providerAuthFailed: false,
      ...overrides,
    },
  });
}

function fullProviderState() {
  return prisma.providerState.findUnique({ where: { id: 'singleton' } });
}

describe('Phase 8C — Provider Health Visibility (read-only)', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }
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

    const safetyModule = await import('../../controllers/safety.controller');
    const dashboardModule = await import('../../controllers/dashboard.controller');
    const whatsappModule = await import('../../services/whatsapp');
    const dbModule = await import('../../config/db');

    safety = safetyModule;
    dashboard = dashboardModule;
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    singletonPrisma = dbModule.prisma;
    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    registry.getAdapter = () => fakeAdapter;
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    connectionStatus = 'DISCONNECTED';
    getStatusCalls = 0;
    verifyConnectionCalls = 0;
    registry.getAdapter = () => fakeAdapter;
    await setProviderState({});
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    if (singletonPrisma) await singletonPrisma.$disconnect();
    if (prisma) await prisma.$disconnect();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${databasePath}${suffix}`, { force: true });
    }
  });

  describe('role permissions', () => {
    it('unauthenticated → 401', async () => {
      const res = mockRes();
      await safety.getProviderState(reqWithSession(undefined), res);
      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('unknown user (no DB row) → 401', async () => {
      const res = mockRes();
      await safety.getProviderState(reqWithSession('does-not-exist'), res);
      expect(res.statusCode).toBe(401);
    });

    it('invalid role → 403 (fail closed)', async () => {
      const spy = vi.spyOn(singletonPrisma.user, 'findUnique').mockResolvedValue({ id: 'x', role: 'BOGUS' } as any);
      try {
        const res = mockRes();
        await safety.getProviderState(reqWithSession('x'), res);
        expect(res.statusCode).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      } finally {
        spy.mockRestore();
      }
    });

    it('EDITOR → redacted summary (no breaker/cooldown/probe internals)', async () => {
      const spy = vi.spyOn(singletonPrisma.user, 'findUnique').mockResolvedValue({ id: 'editor', role: 'EDITOR' } as any);
      try {
        await setProviderState({ breakerState: 'open', cooldownReason: '429', cooldownExpiresAt: new Date(Date.now() + 600000), breakerProbeOwner: 'worker-1', breakerProbeEpoch: 7 });
        const res = mockRes();
        await safety.getProviderState(reqWithSession('editor'), res);
        expect(res.statusCode).toBe(200);
        // Redacted: safe summary only, no sensitive internals.
        expect(res.body.data.provider).toBeDefined();
        expect(res.body.data.blocked).toBeDefined();
        expect(res.body.data.connection).toBeDefined();
        expect(res.body.data.circuitBreaker).toBeUndefined();
        expect(res.body.data.cooldown).toBeUndefined();
        expect(res.body.data.recoveryProbe).toBeUndefined();
        expect(res.body.data.breakerProbeOwner).toBeUndefined();
        expect(res.body.data.breakerProbeEpoch).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    it('PRO → operational without sensitive probe ownership/epoch', async () => {
      const proId = await seedUser('PRO');
      await setProviderState({ breakerState: 'open', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 7 });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(proId), res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.circuitBreaker.state).toBe('OPEN');
      expect(res.body.data.recoveryProbe.available).toBeDefined();
      // Sensitive internals excluded for PRO.
      expect(res.body.data.breakerProbeOwner).toBeUndefined();
      expect(res.body.data.breakerProbeEpoch).toBeUndefined();
      expect(res.body.data.recoveryProbe.owner).toBeUndefined();
      expect(res.body.data.recoveryProbe.epoch).toBeUndefined();
    });

    it('ADMIN → full view including sensitive probe ownership/epoch', async () => {
      const adminId = await seedUser('ADMIN');
      await setProviderState({ breakerState: 'open', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 7 });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.breakerProbeOwner).toBe('worker-1');
      expect(res.body.data.breakerProbeEpoch).toBe(7);
      expect(res.body.data.recoveryProbe.owner).toBe('worker-1');
      expect(res.body.data.recoveryProbe.epoch).toBe(7);
    });
  });

  describe('accurate provider-state reporting', () => {
    it('healthy closed, no cooldown, CONNECTED → not blocked, eligible', async () => {
      const adminId = await seedUser('ADMIN');
      connectionStatus = 'CONNECTED';
      await setProviderState({ breakerState: 'closed', providerAuthFailed: false });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      expect(res.statusCode).toBe(200);
      const d = res.body.data;
      expect(d.providerAuthFailed).toBe(false);
      expect(d.circuitBreaker.state).toBe('CLOSED');
      expect(d.cooldown.active).toBe(false);
      expect(d.blocked.blocked).toBe(false);
      expect(d.eligibility.eligible).toBe(true);
      expect(d.connection.status).toBe('CONNECTED');
    });

    it('authentication failure → blocked with auth reason, latch reported', async () => {
      const adminId = await seedUser('ADMIN');
      await setProviderState({ providerAuthFailed: true });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      const d = res.body.data;
      expect(d.providerAuthFailed).toBe(true);
      expect(d.blocked.blocked).toBe(true);
      expect(d.blocked.reason).toMatch(/authentication/i);
      expect(d.eligibility.eligible).toBe(false);
    });

    it('active 429 cooldown → blocked with reason and expiry', async () => {
      const adminId = await seedUser('ADMIN');
      const expires = new Date(Date.now() + 300000);
      await setProviderState({ cooldownReason: '429', cooldownExpiresAt: expires, cooldownRetryAfterSeconds: 300 });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      const d = res.body.data;
      expect(d.cooldown.active).toBe(true);
      expect(d.cooldown.reason).toBe('429');
      expect(d.cooldown.remainingMs).toBeGreaterThan(0);
      expect(d.cooldown.expiresAt).toBe(expires.toISOString());
      expect(d.cooldown.retryAfterSeconds).toBe(300);
      expect(d.blocked.blocked).toBe(true);
      expect(d.eligibility.eligible).toBe(false);
    });

    it('circuit breaker OPEN → blocked HALF_OPEN/OPEN accurate and probe availability derived', async () => {
      const adminId = await seedUser('ADMIN');
      // OPEN with elapsed probe window → probe available.
      await setProviderState({
        breakerState: 'open',
        breakerConsecutiveFailures: 5,
        breakerOpenedAt: new Date(Date.now() - 600000),
        breakerRecoveryProbeAt: new Date(Date.now() - 1000),
      });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      const d = res.body.data;
      expect(d.circuitBreaker.state).toBe('OPEN');
      expect(d.circuitBreaker.consecutiveFailures).toBe(5);
      expect(d.blocked.blocked).toBe(true);
      expect(d.blocked.reason).toMatch(/circuit breaker/i);
      expect(d.recoveryProbe.available).toBe(true);
    });

    it('circuit breaker HALF_OPEN → blocked and not available while lease active', async () => {
      const adminId = await seedUser('ADMIN');
      await setProviderState({
        breakerState: 'halfOpen',
        breakerRecoveryProbeAt: new Date(Date.now() + 600000),
      });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      const d = res.body.data;
      expect(d.circuitBreaker.state).toBe('HALF_OPEN');
      expect(d.blocked.blocked).toBe(true);
      expect(d.blocked.reason).toMatch(/half.?open|recovery probe/i);
      expect(d.recoveryProbe.available).toBe(false);
    });
  });

  describe('unavailable provider distinguished from healthy', () => {
    it('adapter getStatus throws → connection UNAVAILABLE (not falsely healthy/blocked)', async () => {
      const adminId = await seedUser('ADMIN');
      connectionStatus = 'throw';
      await setProviderState({ breakerState: 'closed', providerAuthFailed: false });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      const d = res.body.data;
      expect(d.connection.status).toBe('UNAVAILABLE');
      // UNAVAILABLE is not reported as a provider-side block, and is distinct
      // from a healthy CONNECTED state.
      expect(d.blocked.blocked).toBe(false);
      expect(d.connection.status).not.toBe('CONNECTED');
      expect(d.blocked.reason).toMatch(/could not be determined|unavailable/i);
    });
  });

  describe('read-only invariant', () => {
    it('does not mutate provider state and does not initiate a probe/verifyConnection', async () => {
      const adminId = await seedUser('ADMIN');
      const before = await fullProviderState();
      const beforeJson = JSON.stringify(before);

      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      expect(res.statusCode).toBe(200);

      const after = await fullProviderState();
      const afterJson = JSON.stringify(after);
      expect(afterJson).toBe(beforeJson); // no provider-state mutation

      // Adapter status read is allowed; verification/recovery probe is NOT.
      expect(getStatusCalls).toBeGreaterThan(0);
      expect(verifyConnectionCalls).toBe(0);

      // No probe/recovery audit events emitted by a read.
      const probeAudits = await prisma.auditLog.count({
        where: { action: { in: ['PROVIDER_CIRCUIT_HALF_OPEN', 'PROVIDER_CIRCUIT_OPENED', 'PROVIDER_CIRCUIT_CLOSED', 'PROVIDER_STATE_RESET'] } },
      });
      expect(probeAudits).toBe(0);
    });

    it('does not clear an expired cooldown (no mutating cooldown read)', async () => {
      const adminId = await seedUser('ADMIN');
      const expired = new Date(Date.now() - 1000);
      await setProviderState({ cooldownReason: '429', cooldownExpiresAt: expired });
      const res = mockRes();
      await safety.getProviderState(reqWithSession(adminId), res);
      const row = await fullProviderState();
      // Expired cooldown reported inactive but the row is NOT cleared by the read.
      expect(res.body.data.cooldown.active).toBe(false);
      expect(row?.cooldownExpiresAt?.getTime()).toBe(expired.getTime());
      expect(row?.cooldownReason).toBe('429');
    });

    it('dashboard includes a redacted provider summary and initiates no probe', async () => {
      const adminId = await seedUser('ADMIN');
      await setProviderState({ breakerState: 'open', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 9 });
      const res = mockRes();
      await dashboard.getDashboardSummary(reqWithSession(adminId), res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.provider).toBeDefined();
      // Redacted: no sensitive probe internals in the dashboard summary.
      expect(res.body.data.provider.breakerProbeOwner).toBeUndefined();
      expect(res.body.data.provider.breakerProbeEpoch).toBeUndefined();
      expect(verifyConnectionCalls).toBe(0);
      const probeAudits = await prisma.auditLog.count({
        where: { action: { in: ['PROVIDER_CIRCUIT_HALF_OPEN', 'PROVIDER_CIRCUIT_OPENED', 'PROVIDER_STATE_RESET'] } },
      });
      expect(probeAudits).toBe(0);
      // Provider state unchanged by dashboard refresh.
      const row = await fullProviderState();
      expect(row?.breakerProbeOwner).toBe('worker-1');
      expect(row?.breakerProbeEpoch).toBe(9);
    });
  });
});
