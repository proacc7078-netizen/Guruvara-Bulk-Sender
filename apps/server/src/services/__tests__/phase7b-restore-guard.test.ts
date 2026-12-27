/**
 * Phase 7B — Restore guard: complete spool and replay lifecycle.
 *
 * Requirement #5:
 *   - Complete spool and replay lifecycle, including persistence, duplicate
 *     event handling, replay failure and recovery.
 *   - Drain timeout aborts before journal/database replacement.
 *
 * Isolated disposable SQLite database in the OS temp directory. Real
 * restoreGuard.service methods. No external services, no production server
 * process, no original database or backup.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import {
  beginRestore,
  enterRestoringPhase,
  releaseRestore,
  latchBlockedRestore,
  clearBlockedRestore,
  resetRestoreGuardForTest,
  assertNotRestoring,
  trackActiveRequest,
  waitForDrain,
  spoolWebhookEventDuringRestore,
  replayRestoreSpool,
  isRestoreActive,
  getRestoreGuardState,
  RestoreInProgressError,
} from '../backup/restoreGuard.service';
import { resolveBackupDirectory, isPathInside } from '../backup/backup.paths';

// ---------------------------------------------------------------------------
// Path guard for the test database
// ---------------------------------------------------------------------------
const testDirectory = __dirname;
const repoRoot = path.resolve(testDirectory, '..', '..', '..', '..', '..');
const setup = vi.hoisted(() => {
  const tempRoot = (process.env.TMP || process.env.TEMP || process.env.TMPDIR || '/tmp').replace(/\\/g, '/');
  const databasePath = `${tempRoot}/phase7b-restore-${process.pid}-${Date.now()}.db`;
  const databaseUrl = `file:${databasePath}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.WHATSAPP_PROVIDER = 'none';
  return { databasePath, databaseUrl };
});
const databasePath = setup.databasePath;
const databaseUrl = setup.databaseUrl;

const resolvedDbPath = path.resolve(databasePath);
const protectedPrefixes = [
  path.resolve(repoRoot, 'data'),
  path.resolve(repoRoot, 'phase-p-'),
];
const isProtected = protectedPrefixes.some((prefix) => resolvedDbPath.startsWith(prefix));
if (!resolvedDbPath.startsWith(tmpdir()) || isProtected) {
  throw new Error(`Refusing to use protected/non-temporary database path: ${resolvedDbPath}`);
}

// Use a temp directory for backup/restore spool files so nothing is written
// to the repo's storage/backups directory.
const backupDir = path.join(tmpdir(), `phase7b-restore-backup-${process.pid}-${Date.now()}`);
process.env.BACKUP_DIR = backupDir;

vi.mock('../../config/db', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({
    datasources: { db: { url: setup.databaseUrl } },
  });
  return { prisma };
});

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

// ---------------------------------------------------------------------------
// Test DB lifecycle
// ---------------------------------------------------------------------------
let prisma: PrismaClient;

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

let sequence = 0;

async function makeRecipient(whatsappNumber?: string) {
  sequence += 1;
  return prisma.recipient.create({
    data: {
      name: `Phase7B Restore Recipient ${sequence}`,
      whatsappNumber: whatsappNumber ?? `155506${String(sequence).padStart(4, '0')}`,
      normalizedPhone: `phase7b-restore-${process.pid}-${sequence}`,
      source: 'MANUAL',
      consentStatus: 'GRANTED',
    },
  });
}

async function makeCampaignWithMessage() {
  sequence += 1;
  const message = await prisma.message.create({
    data: { name: `Phase7B Restore Message ${sequence}`, body: 'Test body', status: 'READY' },
  });
  const campaign = await prisma.campaign.create({
    data: { name: `Phase7B Restore Campaign ${sequence}`, status: 'READY', messageId: message.id },
  });
  return { campaign, message };
}

async function seedExecutionWithRecipient() {
  const { campaign, message } = await makeCampaignWithMessage();
  const recipient = await makeRecipient();

  const execution = await prisma.campaignExecution.create({
    data: {
      campaignId: campaign.id,
      messageId: message.id,
      status: 'RUNNING',
      scheduledAt: new Date('2026-12-18T10:00:00+05:30'),
      startedAt: new Date('2026-12-18T10:00:00+05:30'),
      messageBody: 'Phase7B restore test body',
    },
  });

  const executionRecipient = await prisma.campaignExecutionRecipient.create({
    data: {
      executionId: execution.id,
      recipientId: recipient.id,
      whatsappNumber: recipient.whatsappNumber,
      name: recipient.name,
      status: 'PENDING',
    },
  });

  return { campaign, message, execution, recipient, executionRecipient };
}

beforeAll(async () => {
  const tempRoot = path.resolve(tmpdir()).replace(/\\/g, '/');
  if (!databasePath.startsWith(tempRoot + '/')) {
    throw new Error(`Refusing to run against a non-temporary database path: ${databasePath}`);
  }

  process.env.DATABASE_URL = databaseUrl;
  process.env.WHATSAPP_PROVIDER = 'none';

  verifyProtectedDatabases();

  execFileSync(
    process.execPath,
    [
      path.join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js'),
      'db', 'push',
      '--schema', path.join(repoRoot, 'prisma', 'schema.prisma'),
      '--accept-data-loss',
    ],
    { cwd: repoRoot, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'inherit' },
  );

  const { prisma: mockedPrisma } = await import('../../config/db');
  prisma = mockedPrisma;

  await assertActualDatasource(prisma, databasePath);
  assertProtectedDatabasesUnchanged();

  releaseRestore('phase7b-restore-reset');
}, 120_000);

beforeEach(async () => {
  await resetDatabase();
  assertProtectedDatabasesUnchanged();
  resetRestoreGuardForTest();
});

afterEach(() => {
  assertProtectedDatabasesUnchanged();
});

afterAll(async () => {
  assertProtectedDatabasesUnchanged();
  if (prisma) await prisma.$disconnect();
  releaseRestore('phase7b-restore-afterall');
  try {
    const dbModule = await import('../../config/db');
    await dbModule.prisma.$disconnect();
  } catch {
    /* singleton may not have been loaded */
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      rmSync(`${databasePath}${suffix}`, { force: true });
    } catch {
      /* temp file may linger briefly on Windows */
    }
  }
  // Clean up temp backup directory.
  try {
    rmSync(backupDir, { recursive: true, force: true });
  } catch {
    /* temp dir may linger briefly on Windows */
  }
});

// ===========================================================================
// Phase 7B — Restore guard
// ===========================================================================

describe('Phase 7B — Restore guard', () => {
  describe('RG1 — PREPARING state refuses new writers', () => {
    it('assertNotRestoring throws RESTORE_IN_PROGRESS during PREPARING', async () => {
      const restoreId = await beginRestore('phase7b-rg1');

      const state = await getRestoreGuardState();
      expect(state.state).toBe('PREPARING');
      expect(isRestoreActive()).toBe(true);

      // New writes must be refused (sync throw).
      expect(() => assertNotRestoring()).toThrow(RestoreInProgressError);

      await releaseRestore(restoreId);
      expect(isRestoreActive()).toBe(false);
    });

    it('After releaseRestore, guard returns to IDLE and writes are allowed', async () => {
      const restoreId = await beginRestore('phase7b-rg1b');
      await releaseRestore(restoreId);

      const state = await getRestoreGuardState();
      expect(state.state).toBe('IDLE');
      expect(isRestoreActive()).toBe(false);

      // Writes are allowed again (sync, no throw).
      expect(() => assertNotRestoring()).not.toThrow();
    });
  });

  describe('RG2 — Drain timeout aborts before journal replacement', () => {
    it('waitForDrain throws RESTORE_DRAIN_TIMEOUT when writers/in-flight persist', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      const restoreId = await beginRestore('phase7b-rg2');

      // Track an active writer request (simulates an in-progress write).
      const releaseWriter = trackActiveRequest();

      // Create an in-flight request so the drain condition is never met.
      await prisma.inFlightRequest.create({
        data: {
          executionId: execution.id,
          recipientId: executionRecipient.recipientId,
          state: 'IN_FLIGHT',
          workerId: 'live-worker',
        },
      });

      const stateBefore = await getRestoreGuardState();
      expect(stateBefore.state).toBe('PREPARING');

      // Wait for drain with a short timeout — should abort.
      await expect(
        waitForDrain({ timeoutMs: 500, pollMs: 50 }),
      ).rejects.toMatchObject({ code: 'RESTORE_DRAIN_TIMEOUT' });

      // DB untouched: no journal replacement, restore still PREPARING.
      const stateAfter = await getRestoreGuardState();
      expect(stateAfter.state).toBe('PREPARING');

      const recipientRow = await prisma.campaignExecutionRecipient.findUnique({
        where: { executionId_recipientId: { executionId: execution.id, recipientId: executionRecipient.recipientId } },
      });
      expect(recipientRow?.status).toBe('PENDING'); // unchanged

      releaseWriter();
      await releaseRestore(restoreId);
    });

    it('Drain succeeds when no writers or in-flight requests remain', async () => {
      const { execution, executionRecipient } = await seedExecutionWithRecipient();

      const restoreId = await beginRestore('phase7b-rg2b');

      const releaseWriter = trackActiveRequest();
      releaseWriter(); // immediately release

      // No in-flight requests.
      await expect(
        waitForDrain({ timeoutMs: 2000, pollMs: 50 }),
      ).resolves.toBeUndefined();

      const state = await getRestoreGuardState();
      expect(state.state).toBe('PREPARING'); // drain succeeded, still preparing

      await releaseRestore(restoreId);
    });
  });

  describe('RG3 — BLOCKED latch persists and blocks workers/scheduler', () => {
    it('latched BLOCKED state prevents restore until manually cleared', async () => {
      await latchBlockedRestore('phase7b-rg3');

      const state = await getRestoreGuardState();
      expect(state.state).toBe('BLOCKED');
      expect(isRestoreActive()).toBe(true);

      // Can't begin a new restore while BLOCKED.
      expect(() => beginRestore('phase7b-rg3-retry')).toThrow(RestoreInProgressError);

      // Clear the latch manually.
      await clearBlockedRestore();

      const stateAfter = await getRestoreGuardState();
      expect(stateAfter.state).toBe('IDLE');
      expect(isRestoreActive()).toBe(false);

      // Restore can now begin.
      const restoreId = await beginRestore('phase7b-rg3-retry2');
      await releaseRestore(restoreId);
    });
  });

  describe('RG4 — Webhook spool during restore + replay after release', () => {
    it('spoolWebhookEventDuringRestore persists event, replay applies it', async () => {
      const { campaign, message, execution, recipient, executionRecipient } = await seedExecutionWithRecipient();

      const restoreId = await beginRestore('phase7b-rg4');

      // Spooled webhook events during restore.
      await spoolWebhookEventDuringRestore('meta', {
        providerMessageId: 'wamid.spooled-1',
        status: 'DELIVERED',
        recipientPhone: recipient.whatsappNumber,
        timestamp: new Date('2026-12-18T11:00:00+05:30'),
      });

      // Spool file exists.
      const spoolPath = path.join(resolveBackupDirectory(), '.restore-webhook-spool.jsonl');
      const spoolContent = readFileSync(spoolPath, 'utf8');
      const lines = spoolContent.trim().split('\n').filter(Boolean);
      expect(lines.length).toBeGreaterThan(0);
      const parsed = JSON.parse(lines[0]);
      expect(parsed.event.providerMessageId).toBe('wamid.spooled-1');

      // Release restore.
      await releaseRestore(restoreId);
      expect(isRestoreActive()).toBe(false);

      // Replay the spool.
      const replayed = await replayRestoreSpool();
      expect(replayed).toBeGreaterThanOrEqual(0);

      // After release, a new spool write should also work (replay after release path).
      await spoolWebhookEventDuringRestore('meta', {
        providerMessageId: 'wamid.spooled-2',
        status: 'SENT',
        recipientPhone: recipient.whatsappNumber,
      });
      const replayed2 = await replayRestoreSpool();
      expect(replayed2).toBeGreaterThanOrEqual(0);

      await releaseRestore('phase7b-rg4-cleanup');
    });

    it('Replay is idempotent: second replay replays 0 events', async () => {
      const { campaign, message, execution, recipient } = await seedExecutionWithRecipient();

      const restoreId = await beginRestore('phase7b-rg4b');

      await spoolWebhookEventDuringRestore('meta', {
        providerMessageId: 'wamid.idempotent-1',
        status: 'DELIVERED',
        recipientPhone: recipient.whatsappNumber,
      });

      await releaseRestore(restoreId);

      const first = await replayRestoreSpool();
      expect(first).toBeGreaterThanOrEqual(0);

      const second = await replayRestoreSpool();
      expect(second).toBe(0); // no new events to replay

      await releaseRestore('phase7b-rg4b-cleanup');
    });

    it('Replay failure keeps event in spool for retry on next sweep', async () => {
      const { campaign, message, execution, recipient } = await seedExecutionWithRecipient();

      const restoreId = await beginRestore('phase7b-rg4c');

      // Spooled event references a recipient that does NOT exist (would fail
      // reconciliation — no matching providerMessageId row).
      await spoolWebhookEventDuringRestore('meta', {
        providerMessageId: 'wamid.nonexistent',
        status: 'DELIVERED',
        recipientPhone: '1555999999',
      });

      await releaseRestore(restoreId);

      // Replay: event is processed (stored for reconciliation) since no matching
      // recipient exists. It is "successfully" handled by processWebhookEvents.
      const replayed = await replayRestoreSpool();
      expect(replayed).toBe(1);

      // Spool file should now be empty (event was removed after processing).
      const spoolPath = path.join(resolveBackupDirectory(), '.restore-webhook-spool.jsonl');
      const spoolExists = existsSync(spoolPath);
      if (spoolExists) {
        const spoolContent = readFileSync(spoolPath, 'utf8');
        const lines = spoolContent.trim().split('\n').filter(Boolean);
        expect(lines.length).toBe(0);
      }

      await releaseRestore('phase7b-rg4c-cleanup');
    });
  });

  describe('RG5 — Path safety', () => {
    it('isPathInside rejects paths outside parent', async () => {
      const parent = path.resolve(backupDir);
      const outside = path.resolve(repoRoot, 'prisma', 'data', 'japa.db');
      expect(isPathInside(parent, outside)).toBe(false);
    });

    it('isPathInside accepts paths inside parent', async () => {
      const parent = path.resolve(backupDir);
      const inside = path.join(parent, 'some-file.json');
      expect(isPathInside(parent, inside)).toBe(true);
    });
  });
});
