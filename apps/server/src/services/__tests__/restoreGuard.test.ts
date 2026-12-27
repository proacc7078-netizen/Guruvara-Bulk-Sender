/**
 * Phase 4.4 — centralized restore-in-progress guard.
 *
 * A database restore must never race a writer. These tests pin:
 * - (a) the guard state machine (begin/enter/release wrong-id/BLOCKED latch)
 * - (b) HTTP middleware admission: 503 RESTORE_IN_PROGRESS for everything
 *   except /api/health while active; exactly-once writer tracking of all
 *   admitted requests (GET + POST); the initiating restore request untracked
 *   only while IDLE; webhooks admitted so they can spool + 503
 * - Meta and OpenWA webhooks during a restore: signature-verified events are
 *   fsynced to the durable spool, answered 503, leave the row untouched, and
 *   replay to DELIVERED after release (OpenWA retries are too short-lived
 *   for a bare 503 to be safe — see restoreGuard.service.ts header)
 * - (c) manual send + test-send blocked before any provider call
 * - (d) claim-level gate during RESTORING: no claim/in-flight/attempt bump
 * - (e) drain waits for a held writer and for IN_FLIGHT rows
 * - (f) full create/restore round-trip reverts the DB, guard returns to IDLE,
 *   concurrent restore rejected by the backup lock
 * - (g) drain timeout (RESTORE_DRAIN_TIMEOUT_MS) aborts before journal/swap:
 *   DB unchanged, no marker, guard released
 * - (h) corrupt archive rejected BACKUP_INVALID before the guard ever flips
 * - (i) pending-marker startup latch: BLOCKED worker/halt, manual recovery
 * - (j) tracked GET held open blocks drain until exactly-once release
 *
 * Isolated temp SQLite (the singleton Prisma client, as in production wiring)
 * plus a temp BACKUP_DIR, fake adapter via the registry seam,
 * WHATSAPP_PROVIDER=none. The real storage/uploads tree is only ever read
 * (includeMedia:false backups; the restore's own PRE_RESTORE safety backup
 * walks it read-only).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SendResult } from '../whatsapp/types';

type GuardModule = typeof import('../backup/restoreGuard.service');
type MiddlewareModule = typeof import('../../middleware/restoreGuard.middleware');
type BackupModule = typeof import('../backup/backup.service');
type DeliveryModule = typeof import('../executionDelivery.service');
type WorkerModule = typeof import('../executionQueueWorker');
type WebhookControllerModule = typeof import('../../controllers/webhook.controller');
type WhatsAppControllerModule = typeof import('../../controllers/whatsapp.controller');
type Registry = typeof import('../whatsapp').whatsappProviderRegistry;
type DbModule = typeof import('../../config/db');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const databasePath = path.join(tmpdir(), `restoreGuard-test-${process.pid}-${Date.now()}.db`);
const databaseUrl = `file:${databasePath.replace(/\\/g, '/')}`;
const backupDir = path.join(tmpdir(), `restoreGuard-backups-${process.pid}-${Date.now()}`);

const META_APP_SECRET = 'phase44-meta-app-secret';
const OPENWA_SECRET = 'phase44-openwa-secret';

let rg: GuardModule;
let middleware: MiddlewareModule['restoreGuardMiddleware'];
let backupService: BackupModule['backupService'];
let delivery: InstanceType<DeliveryModule['ExecutionDeliveryService']>;
let worker: InstanceType<WorkerModule['ExecutionQueueWorker']>;
let webhookController: WebhookControllerModule;
let whatsappController: WhatsAppControllerModule;
let registry: Registry;
let originalGetAdapter: Registry['getAdapter'];
let prisma: DbModule['prisma'];

let sequence = 0;
let providerCalls = 0;
let verifyCalls = 0;
let sendImpl: (to: string) => Promise<SendResult> = async () => ({ success: true, providerMessageId: 'wamid.guard' });

const fakeAdapter: any = {
  sendText: async (to: string) => {
    providerCalls += 1;
    return sendImpl(to);
  },
  sendMedia: async (to: string) => {
    providerCalls += 1;
    return sendImpl(to);
  },
  verifyConnection: async () => {
    verifyCalls += 1;
    return { verified: true, reason: 'VERIFIED', message: 'ok' };
  },
  getStatus: async () => 'CONNECTED',
  getConfigSummary: () => ({ provider: 'fake' }),
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function resetGuard(): void {
  const snapshot = rg.getRestoreGuardState();
  if (snapshot.state === 'BLOCKED') {
    rg.clearBlockedRestore();
  } else if (snapshot.restoreId) {
    rg.releaseRestore(snapshot.restoreId);
  }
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

async function seedRecipient(opts?: { status?: string; providerMessageId?: string | null }): Promise<{
  campaignId: string;
  executionId: string;
  recipientId: string;
}> {
  sequence += 1;
  const campaign = await prisma.campaign.create({ data: { name: `restoreGuard test ${sequence}` } });
  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      status: 'RUNNING',
      scheduledAt: new Date(Date.now() - 1000),
      messageBody: 'restoreGuard test body',
    },
  });
  const recipient = await prisma.recipient.create({
    data: {
      name: `Restore Guard Recipient ${sequence}`,
      whatsappNumber: `155508${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `restoreGuard-test-${process.pid}-${sequence}`,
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
      status: opts?.status ?? 'PENDING',
      providerMessageId: opts?.providerMessageId ?? null,
      sentAt: opts?.providerMessageId ? new Date(Date.now() - 60_000) : null,
    },
  });
  return { campaignId: campaign.id, executionId: execution.id, recipientId: recipient.id };
}

async function recipientRow(executionId: string, recipientId: string) {
  return prisma.campaignExecutionRecipient.findUnique({
    where: { executionId_recipientId: { executionId, recipientId } },
  });
}

function mockExchange(method: string, url: string) {
  const reqHandlers: Record<string, () => void> = {};
  const resHandlers: Record<string, () => void> = {};
  const req: any = {
    method,
    originalUrl: url,
    url,
    once: (event: string, fn: () => void) => {
      reqHandlers[event] = fn;
    },
  };
  const res: any = {
    statusCode: 200,
    body: undefined,
    once: (event: string, fn: () => void) => {
      resHandlers[event] = fn;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  let nextCalls = 0;
  const next = () => {
    nextCalls += 1;
  };
  return {
    req,
    res,
    next,
    get nextCalls() {
      return nextCalls;
    },
    fireReq(event: string) {
      reqHandlers[event]?.();
    },
    fireRes(event: string) {
      resHandlers[event]?.();
    },
  };
}

function mockControllerRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    set() {
      return this;
    },
    send(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res;
}

function catchGuardError(fn: () => void): any {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

describe('Phase 4.4 restore guard', () => {
  beforeAll(async () => {
    if (!databasePath.startsWith(tmpdir()) || !backupDir.startsWith(tmpdir())) {
      throw new Error('Refusing to run against non-temporary database/backup paths');
    }
    process.env.DATABASE_URL = databaseUrl;
    process.env.BACKUP_DIR = backupDir;
    process.env.WHATSAPP_PROVIDER = 'none';
    // Disposable encryption key for the new encrypted backup format; never a production key.
    process.env.BACKUP_ENCRYPTION_MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    delete process.env.BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS;
    process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'phase44-verify-token';
    process.env.WHATSAPP_APP_SECRET = META_APP_SECRET;
    process.env.WHATSAPP_OPENWA_WEBHOOK_SECRET = OPENWA_SECRET;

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
      { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' }
    );

    rg = await import('../backup/restoreGuard.service');
    middleware = (await import('../../middleware/restoreGuard.middleware')).restoreGuardMiddleware;
    backupService = (await import('../backup/backup.service')).backupService;
    delivery = new (await import('../executionDelivery.service')).ExecutionDeliveryService(
      (await import('../../config/db')).prisma,
    );
    worker = new (await import('../executionQueueWorker')).ExecutionQueueWorker({
      prisma: (await import('../../config/db')).prisma,
    });
    webhookController = await import('../../controllers/webhook.controller');
    whatsappController = await import('../../controllers/whatsapp.controller');
    const whatsappModule = await import('../whatsapp');
    registry = whatsappModule.whatsappProviderRegistry;
    originalGetAdapter = registry.getAdapter;
    prisma = (await import('../../config/db')).prisma;
  }, 120_000);

  beforeEach(async () => {
    resetGuard();
    await resetDatabase();
    providerCalls = 0;
    verifyCalls = 0;
    sendImpl = async () => ({ success: true, providerMessageId: 'wamid.guard' });
    registry.getAdapter = () => fakeAdapter;
    delete process.env.RESTORE_DRAIN_TIMEOUT_MS;
    rmSync(rg.restoreSpoolPath(), { force: true });
    rmSync(path.join(backupDir, '.restore-journal'), { recursive: true, force: true });
  });

  afterAll(async () => {
    if (registry && originalGetAdapter) registry.getAdapter = originalGetAdapter;
    resetGuard();
    if (prisma) await prisma.$disconnect();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${databasePath}${suffix}`, { force: true });
      } catch {
        // temp cleanup only
      }
    }
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // temp cleanup only
    }
  });

  it('(a) guard state machine: begin/enter/release-wrong-id/second-begin/BLOCKED latch', () => {
    expect(rg.getRestoreGuardState()).toEqual({ state: 'IDLE', restoreId: null, activeWriters: 0 });
    expect(() => rg.assertNotRestoring()).not.toThrow();

    rg.beginRestore('restore-a');
    expect(rg.getRestoreGuardState().state).toBe('PREPARING');
    expect(rg.isRestoreActive()).toBe(true);

    const conflict = catchGuardError(() => rg.beginRestore('restore-other'));
    expect(conflict.code).toBe('RESTORE_IN_PROGRESS');
    expect(conflict.status).toBe(503);
    expect(conflict.restoreId).toBe('restore-a');

    const asserted = catchGuardError(() => rg.assertNotRestoring());
    expect(asserted.code).toBe('RESTORE_IN_PROGRESS');
    expect(asserted.restoreId).toBe('restore-a');

    rg.enterRestoringPhase('restore-a');
    expect(rg.getRestoreGuardState().state).toBe('RESTORING');

    // Compare-and-clear: a wrong-id release must not free the guard.
    expect(rg.releaseRestore('wrong-id')).toBe(false);
    expect(rg.getRestoreGuardState().state).toBe('RESTORING');

    expect(rg.releaseRestore('restore-a')).toBe(true);
    expect(rg.getRestoreGuardState().state).toBe('IDLE');

    // BLOCKED latch: not releasable by id, only by explicit clear.
    rg.latchBlockedRestore('restore-blocked');
    expect(rg.getRestoreGuardState().state).toBe('BLOCKED');
    expect(rg.releaseRestore('restore-blocked')).toBe(false);
    expect(rg.getRestoreGuardState().state).toBe('BLOCKED');
    rg.clearBlockedRestore();
    expect(rg.getRestoreGuardState().state).toBe('IDLE');
  });

  it('(b) middleware admission + exactly-once tracking + health/initiator exemptions', () => {
    // IDLE: POST and GET are admitted and tracked exactly once.
    const post = mockExchange('POST', '/api/campaigns');
    middleware(post.req, post.res, post.next);
    expect(post.nextCalls).toBe(1);
    expect(rg.getActiveWriterCount()).toBe(1);
    post.fireRes('finish');
    expect(rg.getActiveWriterCount()).toBe(0);
    post.fireRes('close');
    post.fireReq('close');
    expect(rg.getActiveWriterCount()).toBe(0);

    const get = mockExchange('GET', '/api/recipients');
    middleware(get.req, get.res, get.next);
    expect(get.nextCalls).toBe(1);
    expect(rg.getActiveWriterCount()).toBe(1);
    get.fireReq('close');
    expect(rg.getActiveWriterCount()).toBe(0);

    // IDLE: the initiating restore request is the untracked exemption.
    const initiator = mockExchange('POST', '/api/backups/backup-20260101-000000/restore');
    middleware(initiator.req, initiator.res, initiator.next);
    expect(initiator.nextCalls).toBe(1);
    expect(rg.getActiveWriterCount()).toBe(0);

    rg.beginRestore('restore-b');
    try {
      for (const [method, url] of [
        ['POST', '/api/campaigns'],
        ['GET', '/api/recipients'],
        ['POST', '/api/backups/backup-20260101-000000/restore'],
        ['GET', '/api/backups'],
      ] as const) {
        const blocked = mockExchange(method, url);
        middleware(blocked.req, blocked.res, blocked.next);
        expect(blocked.nextCalls).toBe(0);
        expect(blocked.res.statusCode).toBe(503);
        expect(blocked.res.body.error.code).toBe('RESTORE_IN_PROGRESS');
        expect(blocked.res.body.error.restoreId).toBe('restore-b');
        expect(blocked.res.body.error.retryable).toBe(true);
      }
      expect(rg.getActiveWriterCount()).toBe(0);

      const health = mockExchange('GET', '/api/health');
      middleware(health.req, health.res, health.next);
      expect(health.nextCalls).toBe(1);
      expect(rg.getActiveWriterCount()).toBe(0);

      const webhook = mockExchange('POST', '/api/webhooks/whatsapp');
      middleware(webhook.req, webhook.res, webhook.next);
      expect(webhook.nextCalls).toBe(1);
      expect(rg.getActiveWriterCount()).toBe(1);
      webhook.fireRes('finish');
      expect(rg.getActiveWriterCount()).toBe(0);
    } finally {
      rg.releaseRestore('restore-b');
    }
  });

  it('(b) Meta webhook during restore: verified event spooled + 503, row untouched, replay DELIVERED', async () => {
    const seeded = await seedRecipient({ status: 'SENT', providerMessageId: 'wamid.meta-spool' });
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [
                  {
                    id: 'wamid.meta-spool',
                    status: 'delivered',
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    recipient_id: '1555080001',
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const raw = Buffer.from(JSON.stringify(payload));
    const signature = `sha256=${crypto.createHmac('sha256', META_APP_SECRET).update(raw).digest('hex')}`;
    const req: any = {
      get: (header: string) => (header === 'X-Hub-Signature-256' ? signature : undefined),
      body: raw,
    };

    rg.beginRestore('restore-meta');
    try {
      const res = mockControllerRes();
      await (webhookController.receiveWebhook as any)(req, res);
      expect(res.statusCode).toBe(503);
      expect(res.body.errorCode).toBe('RESTORE_IN_PROGRESS');
      expect(res.body.restoreId).toBe('restore-meta');

      const row = await recipientRow(seeded.executionId, seeded.recipientId);
      expect(row?.status).toBe('SENT');
      expect(row?.deliveredAt).toBeNull();

      const spoolText = fs.readFileSync(rg.restoreSpoolPath(), 'utf8');
      expect(spoolText).toContain('wamid.meta-spool');
      expect(spoolText).toContain('"source":"meta"');
    } finally {
      rg.releaseRestore('restore-meta');
    }

    expect(await rg.replayRestoreSpool()).toBe(1);
    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('DELIVERED');
    expect(fs.existsSync(rg.restoreSpoolPath())).toBe(false);
  });

  it('(b) OpenWA webhook during restore: verified event spooled + 503, row untouched, replay DELIVERED', async () => {
    const seeded = await seedRecipient({ status: 'SENT', providerMessageId: 'wamid.openwa-spool' });
    const payload = {
      event: 'message.ack',
      timestamp: Date.now(),
      sessionId: 'session-1',
      idempotencyKey: 'idem-1',
      deliveryId: 'delivery-1',
      data: { waMessageId: 'wamid.openwa-spool', status: 'delivered' },
    };
    const raw = Buffer.from(JSON.stringify(payload));
    const signature = `sha256=${crypto.createHmac('sha256', OPENWA_SECRET).update(raw).digest('hex')}`;
    const req: any = {
      get: (header: string) => (header === 'X-OpenWA-Signature' ? signature : undefined),
      body: raw,
    };

    rg.beginRestore('restore-openwa');
    try {
      const res = mockControllerRes();
      await (webhookController.receiveOpenWAWebhook as any)(req, res);
      expect(res.statusCode).toBe(503);
      expect(res.body.errorCode).toBe('RESTORE_IN_PROGRESS');

      const row = await recipientRow(seeded.executionId, seeded.recipientId);
      expect(row?.status).toBe('SENT');
      expect(row?.deliveredAt).toBeNull();

      const spoolText = fs.readFileSync(rg.restoreSpoolPath(), 'utf8');
      expect(spoolText).toContain('wamid.openwa-spool');
      expect(spoolText).toContain('"source":"openwa"');
    } finally {
      rg.releaseRestore('restore-openwa');
    }

    expect(await rg.replayRestoreSpool()).toBe(1);
    const row = await recipientRow(seeded.executionId, seeded.recipientId);
    expect(row?.status).toBe('DELIVERED');
    expect(fs.existsSync(rg.restoreSpoolPath())).toBe(false);
  });

  it('(c) manual send and test-send blocked before any provider call while guard active', async () => {
    const seeded = await seedRecipient();

    rg.beginRestore('restore-c');
    try {
      const manual = mockExchange('POST', `/api/campaigns/${seeded.campaignId}/send`);
      middleware(manual.req, manual.res, manual.next);
      expect(manual.nextCalls).toBe(0);
      expect(manual.res.statusCode).toBe(503);

      const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('RESTORE_IN_PROGRESS');
      expect(result.stopBatch).toBe(true);
      expect(providerCalls).toBe(0);

      const row = await recipientRow(seeded.executionId, seeded.recipientId);
      expect(row?.status).toBe('PENDING');
      expect(row?.attemptCount).toBe(0);
      expect(await prisma.recipientSendClaim.count({ where: { recipientId: seeded.recipientId } })).toBe(0);
      expect(await prisma.inFlightRequest.count({ where: { recipientId: seeded.recipientId } })).toBe(0);

      const res = mockControllerRes();
      const req: any = { body: { to: '1555080001', message: 'guard test' } };
      await (whatsappController.sendTest as any)(req, res, () => { });
      expect(res.statusCode).toBe(503);
      expect(res.body.errorCode).toBe('RESTORE_IN_PROGRESS');
      expect(providerCalls).toBe(0);
    } finally {
      rg.releaseRestore('restore-c');
    }
  });

  it('(d) claim gate during RESTORING phase: PENDING/attempt/claims/in-flight all untouched', async () => {
    const seeded = await seedRecipient();

    rg.beginRestore('restore-d');
    rg.enterRestoringPhase('restore-d');
    try {
      expect(rg.getRestoreGuardState().state).toBe('RESTORING');
      const result = await delivery.sendExecutionRecipient(`${seeded.executionId}:${seeded.recipientId}`);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('RESTORE_IN_PROGRESS');
      expect(providerCalls).toBe(0);

      const row = await recipientRow(seeded.executionId, seeded.recipientId);
      expect(row?.status).toBe('PENDING');
      expect(row?.attemptCount).toBe(0);
      expect(await prisma.recipientSendClaim.count({})).toBe(0);
      expect(await prisma.inFlightRequest.count({})).toBe(0);
    } finally {
      rg.releaseRestore('restore-d');
    }
  });

  it('(e) waitForDrain waits for held writers and IN_FLIGHT rows, releases exactly once', async () => {
    const done = rg.trackActiveRequest();
    let settled = false;
    const drain = rg.waitForDrain({ timeoutMs: 5000, pollMs: 10 }).then(() => {
      settled = true;
    });
    await sleep(150);
    expect(settled).toBe(false);
    expect(rg.getActiveWriterCount()).toBe(1);

    done();
    done();
    expect(rg.getActiveWriterCount()).toBe(0);
    await drain;
    expect(settled).toBe(true);

    await prisma.inFlightRequest.create({
      data: { executionId: 'exec-drain', recipientId: 'rec-drain', workerId: 'restoreGuard-test', state: 'IN_FLIGHT' },
    });
    let settled2 = false;
    const drain2 = rg.waitForDrain({ timeoutMs: 5000, pollMs: 10 }).then(() => {
      settled2 = true;
    });
    await sleep(150);
    expect(settled2).toBe(false);

    await prisma.inFlightRequest.deleteMany({});
    await drain2;
    expect(settled2).toBe(true);
  });

  it('(f) full restore round-trip reverts DB, guard IDLE, concurrent restore rejected', async () => {
    const marker = await prisma.campaign.create({ data: { name: 'guard-restore-original' } });
    const summary = await backupService.createBackup({ kind: 'MANUAL', includeMedia: false, retention: false });
    expect(summary.backupId).toMatch(/^backup-/);

    await prisma.campaign.update({ where: { id: marker.id }, data: { name: 'mutated-after-backup' } });
    const postBackup = await prisma.campaign.create({ data: { name: 'created-after-backup' } });

    const first = backupService.restoreBackup(summary.backupId, { confirmed: true });
    await expect(backupService.restoreBackup(summary.backupId, { confirmed: true })).rejects.toMatchObject({
      code: 'BACKUP_OPERATION_IN_PROGRESS',
    });
    const result = await first;

    expect(result.restored).toBe(true);
    expect(result.databaseRestored).toBe(true);
    expect(rg.getRestoreGuardState().state).toBe('IDLE');
    expect(backupService.readPendingRestore()).toBeNull();

    const restoredMarker = await prisma.campaign.findUnique({ where: { id: marker.id } });
    expect(restoredMarker?.name).toBe('guard-restore-original');
    const restoredPost = await prisma.campaign.findUnique({ where: { id: postBackup.id } });
    expect(restoredPost).toBeNull();
  }, 120_000);

  it('(g) drain timeout aborts restore before journal/swap: DB untouched, guard released', async () => {
    const marker = await prisma.campaign.create({ data: { name: 'guard-drain-marker' } });
    const summary = await backupService.createBackup({ kind: 'MANUAL', includeMedia: false, retention: false });
    const postBackup = await prisma.campaign.create({ data: { name: 'guard-drain-post-backup' } });

    process.env.RESTORE_DRAIN_TIMEOUT_MS = '300';
    const done = rg.trackActiveRequest();
    try {
      await expect(backupService.restoreBackup(summary.backupId, { confirmed: true })).rejects.toMatchObject({
        code: 'RESTORE_DRAIN_TIMEOUT',
        httpStatus: 503,
      });
    } finally {
      done();
    }

    expect(rg.getRestoreGuardState().state).toBe('IDLE');
    expect(backupService.readPendingRestore()).toBeNull();
    expect(await prisma.campaign.findUnique({ where: { id: marker.id } })).toBeTruthy();
    expect(await prisma.campaign.findUnique({ where: { id: postBackup.id } })).toBeTruthy();
  }, 120_000);

  it('(h) corrupt archive rejected BACKUP_INVALID, guard never flips, no marker', async () => {
    const summary = await backupService.createBackup({ kind: 'MANUAL', includeMedia: false, retention: false });
    const archivePath = path.join(backupDir, `${summary.backupId}.tar.gz`);
    fs.appendFileSync(archivePath, Buffer.from('corrupt-tail-bytes'));

    await expect(backupService.restoreBackup(summary.backupId, { confirmed: true })).rejects.toMatchObject({
      code: 'BACKUP_INVALID',
    });

    expect(rg.getRestoreGuardState()).toEqual({ state: 'IDLE', restoreId: null, activeWriters: 0 });
    expect(backupService.readPendingRestore()).toBeNull();
  }, 120_000);

  it('(i) pending marker latches BLOCKED at startup: worker zeroed, HTTP 503, manual recovery clears', async () => {
    const journalDir = path.join(backupDir, '.restore-journal', 'test-blocked-restore');
    fs.mkdirSync(journalDir, { recursive: true });
    fs.writeFileSync(
      path.join(journalDir, 'restore-in-progress.json'),
      JSON.stringify({
        restoreId: 'test-blocked-restore',
        backupId: 'backup-x',
        safetyBackupId: null,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const pending = backupService.readPendingRestore();
    expect(pending?.restoreId).toBe('test-blocked-restore');
    expect(rg.initializeRestoreGuard(pending!.restoreId)).toBe(true);
    expect(rg.getRestoreGuardState().state).toBe('BLOCKED');

    const cycle = await worker.processCycle();
    expect(cycle).toEqual({
      processed: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      executionCompleted: 0,
      executionFailed: 0,
      recovered: 0,
      retriesScheduled: 0,
      paused: 0,
    });
    expect(verifyCalls).toBe(0);
    expect(providerCalls).toBe(0);

    const blocked = mockExchange('POST', '/api/campaigns');
    middleware(blocked.req, blocked.res, blocked.next);
    expect(blocked.nextCalls).toBe(0);
    expect(blocked.res.statusCode).toBe(503);
    expect(blocked.res.body.error.code).toBe('RESTORE_IN_PROGRESS');

    // Manual recovery: remove the marker, then clear the latch.
    rmSync(path.join(backupDir, '.restore-journal'), { recursive: true, force: true });
    expect(backupService.readPendingRestore()).toBeNull();
    rg.clearBlockedRestore();
    expect(rg.getRestoreGuardState().state).toBe('IDLE');

    const admitted = mockExchange('POST', '/api/campaigns');
    middleware(admitted.req, admitted.res, admitted.next);
    expect(admitted.nextCalls).toBe(1);
    admitted.fireRes('finish');
    expect(rg.getActiveWriterCount()).toBe(0);
  });

  it('(j) tracked GET held open blocks drain until finish releases it', async () => {
    const exchange = mockExchange('GET', '/api/recipients?page=1');
    middleware(exchange.req, exchange.res, exchange.next);
    expect(exchange.nextCalls).toBe(1);
    expect(rg.getActiveWriterCount()).toBe(1);

    let settled = false;
    const drain = rg.waitForDrain({ timeoutMs: 5000, pollMs: 10 }).then(() => {
      settled = true;
    });
    await sleep(150);
    expect(settled).toBe(false);

    exchange.fireRes('finish');
    await drain;
    expect(settled).toBe(true);
    expect(rg.getActiveWriterCount()).toBe(0);
  });

  it('(k) successful rollback cleans marker, releases guard, returns to IDLE', async () => {
    const summary = await backupService.createBackup({ kind: 'MANUAL', includeMedia: false, retention: false });
    expect(summary.backupId).toMatch(/^backup-/);

    const originalDbUrl = process.env.DATABASE_URL;
    const missingDbPath = path.join(tmpdir(), `missing-db-${process.pid}.db`);
    process.env.DATABASE_URL = `file:${missingDbPath.replace(/\\\\/g, '/')}`;
    try {
      await expect(backupService.restoreBackup(summary.backupId, { confirmed: true })).rejects.toMatchObject({
        code: 'DATABASE_FILE_MISSING',
      });

      expect(rg.getRestoreGuardState().state).toBe('IDLE');
      expect(backupService.readPendingRestore()).toBeNull();
    } finally {
      process.env.DATABASE_URL = originalDbUrl;
      try { fs.rmSync(missingDbPath, { force: true }); } catch { /* ignore */ }
    }
  });

  it('(l) rollback verification failure retains marker and BLOCKED guard', async () => {
    const summary = await backupService.createBackup({ kind: 'MANUAL', includeMedia: false, retention: false });
    expect(summary.backupId).toMatch(/^backup-/);

    const queryRawUnsafe = (prisma as any).$queryRawUnsafe;
    let failQueries = false;
    (prisma as any).$queryRawUnsafe = async (...args: any[]) => {
      if (failQueries) throw new Error('simulated verification failure');
      return queryRawUnsafe.apply(prisma, args);
    };
    try {
      failQueries = true;
      await expect(backupService.restoreBackup(summary.backupId, { confirmed: true })).rejects.toMatchObject({
        code: 'RESTORE_FAILED',
      });
    } finally {
      failQueries = false;
      (prisma as any).$queryRawUnsafe = queryRawUnsafe;
    }

    expect(rg.getRestoreGuardState().state).toBe('BLOCKED');
    expect(backupService.readPendingRestore()).not.toBeNull();
  });

  it('(m) startup with no pending marker → IDLE', () => {
    expect(rg.getRestoreGuardState().state).toBe('IDLE');
    expect(rg.initializeRestoreGuard(null)).toBe(false);
    expect(rg.getRestoreGuardState().state).toBe('IDLE');
  });

  it('(n) restart after successful rollback does not enter BLOCKED', async () => {
    const summary = await backupService.createBackup({ kind: 'MANUAL', includeMedia: false, retention: false });
    expect(summary.backupId).toMatch(/^backup-/);

    const originalDbUrl = process.env.DATABASE_URL;
    const missingDbPath = path.join(tmpdir(), `missing-db-${process.pid}-2.db`);
    process.env.DATABASE_URL = `file:${missingDbPath.replace(/\\\\/g, '/')}`;
    try {
      await expect(backupService.restoreBackup(summary.backupId, { confirmed: true })).rejects.toMatchObject({
        code: 'DATABASE_FILE_MISSING',
      });

      expect(rg.getRestoreGuardState().state).toBe('IDLE');
      expect(backupService.readPendingRestore()).toBeNull();
      expect(rg.initializeRestoreGuard(null)).toBe(false);
      expect(rg.getRestoreGuardState().state).toBe('IDLE');
    } finally {
      process.env.DATABASE_URL = originalDbUrl;
      try { fs.rmSync(missingDbPath, { force: true }); } catch { /* ignore */ }
    }
  });

  it('(o) restart after failed rollback remains BLOCKED', async () => {
    const summary = await backupService.createBackup({ kind: 'MANUAL', includeMedia: false, retention: false });
    expect(summary.backupId).toMatch(/^backup-/);

    const queryRawUnsafe = (prisma as any).$queryRawUnsafe;
    let failQueries = false;
    (prisma as any).$queryRawUnsafe = async (...args: any[]) => {
      if (failQueries) throw new Error('simulated verification failure');
      return queryRawUnsafe.apply(prisma, args);
    };
    try {
      failQueries = true;
      await expect(backupService.restoreBackup(summary.backupId, { confirmed: true })).rejects.toMatchObject({
        code: 'RESTORE_FAILED',
      });
    } finally {
      failQueries = false;
      (prisma as any).$queryRawUnsafe = queryRawUnsafe;
    }

    expect(rg.getRestoreGuardState().state).toBe('BLOCKED');
    expect(backupService.readPendingRestore()).not.toBeNull();

    const pending = backupService.readPendingRestore();
    expect(pending).not.toBeNull();
    expect(rg.initializeRestoreGuard(pending!.restoreId)).toBe(true);
    expect(rg.getRestoreGuardState().state).toBe('BLOCKED');
  });
});

// Helper to resolve the database file path from the test's DATABASE_URL.
function resolveDatabaseFilePathForTest(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url || !url.startsWith('file:')) return null;
  return url.slice('file:'.length);
}
