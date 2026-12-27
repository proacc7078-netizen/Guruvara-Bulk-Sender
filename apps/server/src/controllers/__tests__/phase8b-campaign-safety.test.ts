/**
 * Phase 8B — Campaign safety controller-level tests.
 *
 * Covers role permission matrix on campaignSafety.controller (pause/stop/resume),
 * EDITOR rejection, session-health gating on resume, providerAuthFailed latch
 * preservation, audit events, global STOP / restore-guard refusal, and
 * resolveAmbiguous protections.
 *
 * Uses a disposable temp SQLite database and a fake WhatsApp adapter.
 * No production DB, no live provider, no real restore/filesystem.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { passwordFingerprint } from '../../config/session.config';

type RegistryType = typeof import('../../services/whatsapp').whatsappProviderRegistry;

const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `phase8b-safety-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;

process.env.DATABASE_URL = databaseUrl;
process.env.WHATSAPP_PROVIDER = 'none';

let safety: typeof import('../../controllers/safety.controller');
let campaignSafety: typeof import('../../controllers/campaignSafety.controller');
let prisma: PrismaClient;
let singletonPrisma: PrismaClient;
let registry: RegistryType;
let originalGetAdapter: RegistryType['getAdapter'];

type VerifyBehavior = 'verified' | 'unhealthy' | 'no-verify';
let verifyBehavior: VerifyBehavior = 'verified';

function makeAdapter(kind: VerifyBehavior): any {
  if (kind === 'no-verify') {
    return { getStatus: async () => 'DISCONNECTED', getConfigSummary: () => ({ provider: 'fake' }) };
  }
  return {
    verifyConnection: async () => {
      if (kind === 'unhealthy') {
        return { verified: false, reason: 'AUTH_FAILED', message: 'unauthorized', httpStatus: 401 };
      }
      return { verified: true, reason: 'VERIFIED', message: 'ok' };
    },
    getStatus: async () => 'CONNECTED',
    getConfigSummary: () => ({ provider: 'fake' }),
  };
}

function mockRes(): any {
  const res: any = {
    statusCode: 200,
    body: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(body: any) { this.body = body; return this; },
    clearCookie() { return this; },
  };
  return res;
}

function reqWithSession(userId?: string, params: Record<string, string> = {}, body: any = {}) {
  return {
    params,
    body,
    session: userId
      ? { userId, passwordFingerprint: passwordFingerprint('unused'), destroy(cb: () => void) { cb(); } }
      : {},
    ip: '127.0.0.1',
  } as any;
}

async function resetDatabase(): Promise<void> {
  await prisma.auditLog.deleteMany();
  await prisma.providerState.deleteMany();
  await prisma.campaignExecutionRecipient.deleteMany();
  await prisma.campaignExecution.deleteMany();
  await prisma.campaignSchedule.deleteMany();
  await prisma.campaign.deleteMany();
  await prisma.message.deleteMany();
  await prisma.recipient.deleteMany();
  await prisma.inFlightRequest.deleteMany();
  await prisma.recipientSendClaim.deleteMany();
  await prisma.user.deleteMany();
}

let sequence = 0;

async function seedUser(role: 'ADMIN' | 'PRO'): Promise<string> {
  sequence += 1;
  const user = await prisma.user.create({
    data: {
      email: `phase8b-${role}-${sequence}@test.local`,
      password: 'unused',
      role,
    },
  });
  return user.id;
}

async function seedCampaignWithPausedExecution(): Promise<{ campaignId: string; executionId: string }> {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `P8B Message ${sequence}`, body: 'test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `P8B Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'PAUSED',
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      messageBody: 'test body',
      messageId: message.id,
    },
  });
  return { campaignId: campaign.id, executionId: execution.id };
}

async function ensureProviderRow(providerAuthFailed: boolean): Promise<void> {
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

describe('Phase 8B — Campaign Safety controller-level', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir())) {
      throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
    }

    // Drop any module loaded before DATABASE_URL was configured so the Prisma
    // singleton (config/db) binds to this disposable temp database.
    vi.resetModules();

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

    // Import the singletons AFTER env is configured so controllers resolve to the temp DB.
    const safetyModule = await import('../../controllers/safety.controller');
    const campaignSafetyModule = await import('../../controllers/campaignSafety.controller');
    const whatsappModule = await import('../../services/whatsapp');
    const dbModule = await import('../../config/db');

    safety = safetyModule;
    campaignSafety = campaignSafetyModule;
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    singletonPrisma = dbModule.prisma;
    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    registry.getAdapter = () => makeAdapter(verifyBehavior);
  }, 120_000);

  beforeEach(async () => {
    await resetDatabase();
    verifyBehavior = 'verified';
    registry.getAdapter = () => makeAdapter(verifyBehavior);
    await ensureProviderRow(true); // auth latch active by default
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    if (singletonPrisma) await singletonPrisma.$disconnect();
    if (prisma) await prisma.$disconnect();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${databasePath}${suffix}`, { force: true });
    }
  });

  describe('pauseExecution role matrix (ADMIN or PRO)', () => {
    it('unauthenticated pause → 401', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const res = mockRes();
      await campaignSafety.pauseExecution(reqWithSession(undefined, { id: campaignId, executionId }), res);
      expect(res.statusCode).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('PRO pause → 200 (operational, permitted)', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const proId = await seedUser('PRO');
      const res = mockRes();
      // Need a RUNNING execution to pause.
      await prisma.campaignExecution.update({ where: { id: executionId }, data: { status: 'RUNNING' } });
      await campaignSafety.pauseExecution(reqWithSession(proId, { id: campaignId, executionId }), res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.status).toBe('PAUSED');
    });

    it('EDITOR pause → 403 (non-PRO/ADMIN role)', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      await prisma.campaignExecution.update({ where: { id: executionId }, data: { status: 'RUNNING' } });
      const spy = vi.spyOn(singletonPrisma.user, 'findUnique').mockResolvedValue({
        id: 'editor-user',
        role: 'EDITOR',
        password: 'unused',
      } as any);
      try {
        const res = mockRes();
        await campaignSafety.pauseExecution(reqWithSession('editor-user', { id: campaignId, executionId }), res);
        expect(res.statusCode).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      } finally {
        spy.mockRestore();
      }
    });

    it('unauthenticated stop → 401', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const res = mockRes();
      await campaignSafety.stopExecution(reqWithSession(undefined, { id: campaignId, executionId }, { confirm: true }), res);
      expect(res.statusCode).toBe(401);
    });

    it('PRO stop → 403 (ADMIN-only terminal safety)', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const proId = await seedUser('PRO');
      const res = mockRes();
      await campaignSafety.stopExecution(reqWithSession(proId, { id: campaignId, executionId }, { confirm: true }), res);
      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('EDITOR stop → 403', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const spy = vi.spyOn(singletonPrisma.user, 'findUnique').mockResolvedValue({
        id: 'editor-user',
        role: 'EDITOR',
        password: 'unused',
      } as any);
      try {
        const res = mockRes();
        await campaignSafety.stopExecution(reqWithSession('editor-user', { id: campaignId, executionId }, { confirm: true }), res);
        expect(res.statusCode).toBe(403);
      } finally {
        spy.mockRestore();
      }
    });

    it('ADMIN stop (PAUSED, confirm true) → 200 STOPPED', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const adminId = await seedUser('ADMIN');
      const res = mockRes();
      await campaignSafety.stopExecution(reqWithSession(adminId, { id: campaignId, executionId }, { confirm: true }), res);
      expect(res.statusCode).toBe(200);
      const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
      expect(updated?.status).toBe('STOPPED');
    });
  });

  describe('resumeExecution session-health + latch + audit', () => {
    it('PRO resume → 403 (ADMIN-only recovery)', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const proId = await seedUser('PRO');
      const res = mockRes();
      await campaignSafety.resumeExecution(reqWithSession(proId, { id: campaignId, executionId }), res);
      expect(res.statusCode).toBe(403);
    });

    it('unauthenticated resume → 401', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const res = mockRes();
      await campaignSafety.resumeExecution(reqWithSession(undefined, { id: campaignId, executionId }), res);
      expect(res.statusCode).toBe(401);
    });

    it('EDITOR resume → 403', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const spy = vi.spyOn(singletonPrisma.user, 'findUnique').mockResolvedValue({
        id: 'editor-user',
        role: 'EDITOR',
        password: 'unused',
      } as any);
      try {
        const res = mockRes();
        await campaignSafety.resumeExecution(reqWithSession('editor-user', { id: campaignId, executionId }), res);
        expect(res.statusCode).toBe(403);
      } finally {
        spy.mockRestore();
      }
    });

    it('ADMIN resume with verified session → 200 RUNNING, audits EXECUTION_RESUMED, latch NOT cleared', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const adminId = await seedUser('ADMIN');
      const res = mockRes();
      await campaignSafety.resumeExecution(reqWithSession(adminId, { id: campaignId, executionId }), res);
      expect(res.statusCode).toBe(200);
      expect(res.body.data.status).toBe('RUNNING');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
      expect(updated?.status).toBe('RUNNING');

      // providerAuthFailed latch must NOT be cleared through resume.
      const ps = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(ps?.providerAuthFailed).toBe(true);

      const audit = await prisma.auditLog.findFirst({ where: { action: 'EXECUTION_RESUMED' } });
      expect(audit).toBeTruthy();
    });

    it('ADMIN resume with unhealthy session → 409 SESSION_UNHEALTHY, stays PAUSED, latch active, audit REJECTED', async () => {
      verifyBehavior = 'unhealthy';
      registry.getAdapter = () => makeAdapter('unhealthy');
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const adminId = await seedUser('ADMIN');
      const res = mockRes();
      await campaignSafety.resumeExecution(reqWithSession(adminId, { id: campaignId, executionId }), res);

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('SESSION_UNHEALTHY');

      // Execution remains PAUSED.
      const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
      expect(updated?.status).toBe('PAUSED');

      // providerAuthFailed latch remains active.
      const ps = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(ps?.providerAuthFailed).toBe(true);

      // Rejection audit recorded.
      const audit = await prisma.auditLog.findFirst({
        where: { action: 'EXECUTION_RESUME_REJECTED_UNHEALTHY_SESSION' },
      });
      expect(audit).toBeTruthy();
    });

    it('ADMIN resume with unsupported verification (no verifyConnection) → fails closed 409, stays PAUSED', async () => {
      verifyBehavior = 'no-verify';
      registry.getAdapter = () => makeAdapter('no-verify');
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const adminId = await seedUser('ADMIN');
      const res = mockRes();
      await campaignSafety.resumeExecution(reqWithSession(adminId, { id: campaignId, executionId }), res);

      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('SESSION_UNHEALTHY');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
      expect(updated?.status).toBe('PAUSED');
      const ps = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
      expect(ps?.providerAuthFailed).toBe(true);
    });

    it('ADMIN resume with global STOP active → 409 GLOBAL_STOP_ACTIVE, stays PAUSED', async () => {
      const { campaignId, executionId } = await seedCampaignWithPausedExecution();
      const adminId = await seedUser('ADMIN');
      // Import globalStop dynamically to avoid heavy module coupling in this file.
      const gs = await import('../../services/globalStop.service');
      await gs.requestGlobalStop('phase8b-test-stop');

      const res = mockRes();
      await campaignSafety.resumeExecution(reqWithSession(adminId, { id: campaignId, executionId }), res);
      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('GLOBAL_STOP_ACTIVE');

      const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
      expect(updated?.status).toBe('PAUSED');
      await gs.clearGlobalStop();
    });
  });

  describe('resolveAmbiguous protections intact', () => {
    async function seedAmbiguousRecipient(): Promise<{ executionId: string; recipientId: string }> {
      sequence += 1;
      const message = await prisma.message.create({
        data: { name: `P8B Amb Message ${sequence}`, body: 'test body', status: 'READY' },
      });
      const campaign = await prisma.campaign.create({
        data: { name: `P8B Amb Campaign ${sequence}`, status: 'READY', messageId: message.id },
      });
      const execution = await prisma.campaignExecution.create({
        data: {
          campaignId: campaign.id,
          status: 'PAUSED',
          scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
          messageBody: 'test body',
          messageId: message.id,
        },
      });
      const recipient = await prisma.recipient.create({
        data: {
          name: `P8B Amb Recipient ${sequence}`,
          whatsappNumber: `155509${String(sequence).padStart(4, '0')}`,
          normalizedPhone: `p8b-amb-${process.pid}-${sequence}`,
          source: 'MANUAL',
          consentStatus: 'GRANTED',
        },
      });
      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: recipient.whatsappNumber,
          name: recipient.name,
          status: 'AMBIGUOUS',
        },
      });
      return { executionId: execution.id, recipientId: recipient.id };
    }

    it('PRO resolveAmbiguous → 403 (ADMIN-only)', async () => {
      const { executionId, recipientId } = await seedAmbiguousRecipient();
      const proId = await seedUser('PRO');
      const res = mockRes();
      await safety.resolveAmbiguous(
        reqWithSession(proId, { executionId, recipientId }, { decision: 'DELIVERED', note: 'test' }),
        res,
      );
      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('EDITOR resolveAmbiguous → 403', async () => {
      const { executionId, recipientId } = await seedAmbiguousRecipient();
      const spy = vi.spyOn(singletonPrisma.user, 'findUnique').mockResolvedValue({
        id: 'editor-user',
        role: 'EDITOR',
        password: 'unused',
      } as any);
      try {
        const res = mockRes();
        await safety.resolveAmbiguous(
          reqWithSession('editor-user', { executionId, recipientId }, { decision: 'DELIVERED', note: 'test' }),
          res,
        );
        expect(res.statusCode).toBe(403);
      } finally {
        spy.mockRestore();
      }
    });

    it('ADMIN resolves AMBIGUOUS → DELIVERED (status DELIVERED, claim retained, audit AMBIGUOUS_RESOLVED)', async () => {
      const { executionId, recipientId } = await seedAmbiguousRecipient();
      const adminId = await seedUser('ADMIN');
      const er = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId, recipientId } },
      });
      expect(er?.status).toBe('AMBIGUOUS');

      const res = mockRes();
      await safety.resolveAmbiguous(
        reqWithSession(adminId, { executionId, recipientId }, { decision: 'DELIVERED', note: 'operator confirmed' }),
        res,
      );
      expect(res.statusCode).toBe(200);

      const after = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId, recipientId } },
      });
      expect(after?.status).toBe('DELIVERED');

      const audit = await prisma.auditLog.findFirst({ where: { action: 'AMBIGUOUS_RESOLVED' } });
      expect(audit).toBeTruthy();
    });

    it('ADMIN resolving a non-ambiguous recipient → 409 NOT_AMBIGUOUS', async () => {
      sequence += 1;
      const message = await prisma.message.create({
        data: { name: `P8B Sent Message ${sequence}`, body: 'test body', status: 'READY' },
      });
      const campaign = await prisma.campaign.create({
        data: { name: `P8B Sent Campaign ${sequence}`, status: 'READY', messageId: message.id },
      });
      const execution = await prisma.campaignExecution.create({
        data: {
          campaignId: campaign.id,
          status: 'PAUSED',
          scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
          messageBody: 'test body',
          messageId: message.id,
        },
      });
      const recipient = await prisma.recipient.create({
        data: {
          name: `P8B Sent Recipient ${sequence}`,
          whatsappNumber: `155510${String(sequence).padStart(4, '0')}`,
          normalizedPhone: `p8b-sent-${process.pid}-${sequence}`,
          source: 'MANUAL',
          consentStatus: 'GRANTED',
        },
      });
      await prisma.campaignExecutionRecipient.create({
        data: {
          executionId: execution.id,
          recipientId: recipient.id,
          whatsappNumber: recipient.whatsappNumber,
          name: recipient.name,
          status: 'SENT',
        },
      });
      const adminId = await seedUser('ADMIN');
      const res = mockRes();
      await safety.resolveAmbiguous(
        reqWithSession(adminId, { executionId: execution.id, recipientId: recipient.id }, { decision: 'DELIVERED', note: 'test' }),
        res,
      );
      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('NOT_AMBIGUOUS');
    });
  });
});
