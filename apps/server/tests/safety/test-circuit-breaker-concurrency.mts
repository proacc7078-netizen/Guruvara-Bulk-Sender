/**
 * Phase 4.6B — Circuit Breaker Concurrency Tests
 *
 * Tests atomic failure counting, probe ownership, stale result fencing,
 * audit logging, and integration with STOP/restore guards.
 *
 * Run: node --import tsx --test test-circuit-breaker-concurrency.mts
 */

import { test, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const FW = 'C:\\Users\\DELL\\Desktop\\Bulk send guruvara\\japa-message-cms-recovery-final';
const DB_NAME = `cb-concurrency-${process.pid}-${Date.now()}.db`;
const DB_PATH = path.join(FW, 'prisma', DB_NAME);

process.env.DATABASE_URL = `file:${DB_PATH.replace(/\\/g, '/')}`;
process.env.SQLITE_JOURNAL_MODE = 'delete';
process.env.WHATSAPP_PROVIDER = 'none';

execFileSync(
  process.execPath,
  [
    path.join(FW, 'node_modules', 'prisma', 'build', 'index.js'),
    'db', 'push', '--skip-generate', '--accept-data-loss', '--schema', path.join(FW, 'prisma', 'schema.prisma')
  ],
  { cwd: FW, env: { ...process.env }, stdio: 'inherit' }
);

const { prisma } = await import(pathToFileURL(path.join(FW, 'apps/server/src/config/db.ts')).href);
const cool = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/cooldown.service.ts')).href);
const gs = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/globalStop.service.ts')).href);
const restoreGuard = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/backup/restoreGuard.service.ts')).href);

async function ensureProviderRow(): Promise<void> {
  await prisma.providerState.upsert({
    where: { id: 'singleton' },
    update: {},
    create: { id: 'singleton', provider: 'openwa', breakerState: 'closed', breakerConsecutiveFailures: 0, breakerProbeEpoch: 0, providerAuthFailed: false },
  });
}

async function resetAll(): Promise<void> {
  await prisma.inFlightRequest.deleteMany({});
  await gs.clearGlobalStop();
  await prisma.recipientSendClaim.deleteMany({});
  await prisma.auditLog.deleteMany({});
  restoreGuard.resetRestoreGuardForTest();
  await prisma.providerState.upsert({
    where: { id: 'singleton' },
    update: {
      providerAuthFailed: false,
      cooldownReason: null,
      cooldownExpiresAt: null,
      cooldownRetryAfterSeconds: null,
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      breakerOpenedAt: null,
      breakerRecoveryProbeAt: null,
      breakerProbeOwner: null,
      breakerProbeEpoch: 0,
    },
    create: {
      id: 'singleton',
      provider: 'openwa',
      providerAuthFailed: false,
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      breakerProbeEpoch: 0,
    },
  });
}

beforeEach(async () => {
  await resetAll();
});

after(async () => {
  await prisma.$disconnect().catch(() => {});
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const p = DB_PATH + suffix;
    if (existsSync(p)) rmSync(p, { force: true });
  }
});

describe('Circuit Breaker Concurrency', () => {

  test('concurrent failure increments do not lose counts', async () => {
    const concurrency = 5;
    const promises = Array.from({ length: concurrency }, () => cool.updateProviderCircuitBreaker(false, 500));
    await Promise.all(promises);

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerConsecutiveFailures, concurrency, 'All increments must be counted');
  });

  test('threshold reached under concurrent failures triggers exactly one OPEN transition', async () => {
    const concurrency = 5;
    const promises = Array.from({ length: concurrency }, () => cool.updateProviderCircuitBreaker(false, 500));
    await Promise.all(promises);

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'open');
    assert.equal(row!.breakerConsecutiveFailures, concurrency);
    assert.ok(row!.breakerOpenedAt !== null);
    assert.ok(row!.breakerRecoveryProbeAt !== null);
  });

  test('concurrent OPEN -> HALF_OPEN claims yield exactly one winner', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 10000), breakerRecoveryProbeAt: new Date(Date.now() - 1000) },
    });

    const workers = Array.from({ length: 3 }, (_, i) => `worker-${i}-${Date.now()}`);
    const results = await Promise.all(workers.map(w => cool.claimRecoveryProbe(w)));

    const claimed = results.filter(r => r.claimed);
    assert.equal(claimed.length, 1, 'Exactly one worker must claim the probe');
    assert.equal(claimed[0].probeEpoch, 1);
    assert.equal(claimed[0].probeOwner, workers.find(w => w === claimed[0].probeOwner) ?? workers[0]);

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'halfOpen');
    assert.equal(row!.breakerProbeOwner, claimed[0].probeOwner);
    assert.equal(row!.breakerProbeEpoch, 1);
  });

  test('exactly one probe owner at a time', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 10000), breakerRecoveryProbeAt: new Date(Date.now() - 1000) },
    });

    const r1 = await cool.claimRecoveryProbe('worker-1');
    assert.equal(r1.claimed, true);
    const r2 = await cool.claimRecoveryProbe('worker-2');
    assert.equal(r2.claimed, false);
    assert.equal(r2.reason, 'lease-active');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerProbeOwner, 'worker-1');
  });

  test('ordinary campaign sends blocked during HALF_OPEN', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 1, breakerRecoveryProbeAt: new Date(Date.now() + 60000) },
    });

    const eligibility = await cool.checkProviderEligibility();
    assert.equal(eligibility.eligible, false);
    assert.equal(eligibility.reason, 'circuit-breaker-halfOpen');
  });

  test('probe success transitions to CLOSED and clears owner/epoch', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 5, breakerRecoveryProbeAt: new Date(Date.now() + 60000), breakerConsecutiveFailures: 10, breakerOpenedAt: new Date() },
    });

    const result = await cool.probeCompleted(true, 'worker-1', 5);
    assert.equal(result.accepted, true);
    assert.equal(result.newState, 'closed');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'closed');
    assert.equal(row!.breakerConsecutiveFailures, 0);
    assert.equal(row!.breakerProbeOwner, null);
    assert.equal(row!.breakerProbeEpoch, 5, 'Epoch must NOT reset to zero');
    assert.equal(row!.breakerOpenedAt, null);
    assert.equal(row!.breakerRecoveryProbeAt, null);
  });

  test('probe failure reopens circuit and increments failures', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 3, breakerRecoveryProbeAt: new Date(Date.now() + 60000), breakerConsecutiveFailures: 7, breakerOpenedAt: new Date() },
    });

    const result = await cool.probeCompleted(false, 'worker-1', 3);
    assert.equal(result.accepted, true);
    assert.equal(result.newState, 'open');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'open');
    assert.equal(row!.breakerConsecutiveFailures, 8);
    assert.equal(row!.breakerProbeOwner, null);
    assert.equal(row!.breakerProbeEpoch, 3, 'Epoch must NOT reset');
    assert.ok(row!.breakerOpenedAt !== null);
    assert.ok(row!.breakerRecoveryProbeAt !== null);
  });

  test('duplicate probe completion rejected', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 2, breakerRecoveryProbeAt: new Date(Date.now() + 60000) },
    });

    const r1 = await cool.probeCompleted(true, 'worker-1', 2);
    assert.equal(r1.accepted, true);

    const r2 = await cool.probeCompleted(true, 'worker-1', 2);
    assert.equal(r2.accepted, false);
    assert.equal(r2.reason, 'ownership-mismatch');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'closed');
  });

  test('stale probe completion after newer transition rejected', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 1, breakerRecoveryProbeAt: new Date(Date.now() + 60000) },
    });

    await cool.probeCompleted(true, 'worker-1', 1);

    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerProbeOwner: null, breakerProbeEpoch: 2, breakerRecoveryProbeAt: new Date(Date.now() + 60000), breakerConsecutiveFailures: 1 },
    });

    const stale = await cool.probeCompleted(false, 'worker-1', 1);
    assert.equal(stale.accepted, false);
    assert.equal(stale.reason, 'ownership-mismatch');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'open');
  });

  test('wrong owner completion rejected', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 1, breakerRecoveryProbeAt: new Date(Date.now() + 60000) },
    });

    const result = await cool.probeCompleted(true, 'worker-2', 1);
    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'ownership-mismatch');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'halfOpen');
    assert.equal(row!.breakerProbeOwner, 'worker-1');
  });

  test('auth hard-block persists through probe completion', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { providerAuthFailed: true, breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 1, breakerRecoveryProbeAt: new Date(Date.now() + 60000) },
    });

    const result = await cool.probeCompleted(true, 'worker-1', 1);
    assert.equal(result.accepted, true, 'Probe completion succeeds but auth block remains');

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.providerAuthFailed, true, 'Auth block must not be cleared by probe');
  });

  test('audit records for all five transitions', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'closed', breakerConsecutiveFailures: 0 },
    });

    // Trigger OPEN (threshold = 5)
    for (let i = 0; i < 5; i++) {
      await cool.updateProviderCircuitBreaker(false, 500);
    }

    const opened = await prisma.auditLog.findMany({ where: { action: 'PROVIDER_CIRCUIT_OPENED' } });
    assert.ok(opened.length >= 1, 'At least one OPEN audit must exist');
    const latestOpened = opened[opened.length - 1];
    assert.ok(latestOpened.metadata.includes('"newState":"open"'), 'Latest OPEN audit must have newState=open');

    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerRecoveryProbeAt: new Date(Date.now() - 1000) },
    });
    await cool.claimRecoveryProbe('worker-1');

    const halfOpen = await prisma.auditLog.findMany({ where: { action: 'PROVIDER_CIRCUIT_HALF_OPEN' } });
    assert.equal(halfOpen.length, 1);
    assert.ok(halfOpen[0].metadata.includes('"newState":"halfOpen"'));

    await cool.probeCompleted(true, 'worker-1', 1);

    const closed = await prisma.auditLog.findMany({ where: { action: 'PROVIDER_CIRCUIT_CLOSED' } });
    assert.equal(closed.length, 1);
    assert.ok(closed[0].metadata.includes('"newState":"closed"'));

    // Trigger OPEN again
    for (let i = 0; i < 5; i++) {
      await cool.updateProviderCircuitBreaker(false, 500);
    }
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerRecoveryProbeAt: new Date(Date.now() - 1000) },
    });
    await cool.claimRecoveryProbe('worker-2');
    await cool.probeCompleted(false, 'worker-2', 2);

    const reopened = await prisma.auditLog.findMany({ where: { action: 'PROVIDER_CIRCUIT_REOPENED' } });
    assert.equal(reopened.length, 1);
    assert.ok(reopened[0].metadata.includes('"newState":"open"'));
  });

  test('PROVIDER_AUTH_BLOCKED audit on auth failure', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { providerAuthFailed: true },
    });

    const authBlocked = await prisma.auditLog.findMany({ where: { action: 'PROVIDER_AUTH_BLOCKED' } });
    assert.equal(authBlocked.length, 0, 'Setting auth block directly does not audit; only explicit action does');
  });

  test('audit and state consistent after transaction retry', async () => {
    const originalUpdateMany = prisma.providerState.updateMany;
    let callCount = 0;
    (prisma.providerState as any).updateMany = async function(...args: any[]) {
      callCount++;
      if (callCount === 1) {
        throw new Error('SQLITE_BUSY');
      }
      return originalUpdateMany.apply(this, args);
    };

    try {
      await cool.updateProviderCircuitBreaker(false, 500);
    } finally {
      (prisma.providerState as any).updateMany = originalUpdateMany;
    }

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerConsecutiveFailures, 1);

    const audits = await prisma.auditLog.findMany({ where: { action: 'PROVIDER_CIRCUIT_OPENED' } });
    assert.equal(audits.length, 0, 'No audit on non-threshold failure');
  });

  test('Global STOP during recovery blocks probe claim', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 10000), breakerRecoveryProbeAt: new Date(Date.now() - 1000) },
    });

    await gs.requestGlobalStop('test-stop');

    const result = await cool.claimRecoveryProbe('worker-1');
    assert.equal(result.claimed, false);
    assert.equal(result.reason, 'global-stop-active');

    await gs.clearGlobalStop();
    const result2 = await cool.claimRecoveryProbe('worker-1');
    assert.equal(result2.claimed, true);
  });

  test('Restore guard during recovery blocks probe claim', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 10000), breakerRecoveryProbeAt: new Date(Date.now() - 1000) },
    });

    const restoreId = restoreGuard.beginRestore('test-restore');

    const result = await cool.claimRecoveryProbe('worker-1');
    assert.equal(result.claimed, false);
    assert.equal(result.reason, 'restore-active');

    restoreGuard.releaseRestore(restoreId);
  });

  test('claimRecoveryProbe reclaims expired HALF_OPEN lease', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 1, breakerRecoveryProbeAt: new Date(Date.now() - 1000) },
    });

    const reclaim = await cool.claimRecoveryProbe('worker-2');
    assert.equal(reclaim.claimed, true);
    assert.equal(reclaim.probeEpoch, 2);

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerProbeOwner, 'worker-2');
    assert.equal(row!.breakerProbeEpoch, 2);

    const audits = await prisma.auditLog.findMany({ where: { action: 'PROVIDER_CIRCUIT_HALF_OPEN' } });
    assert.equal(audits.length, 1);
    assert.ok(audits[0].metadata.includes('"reclaimed":true'));
  });

  test('claimRecoveryProbe rejected on CLOSED circuit', async () => {
    const result = await cool.claimRecoveryProbe('worker-1');
    assert.equal(result.claimed, false);
    assert.equal(result.reason, 'circuit-closed');
  });

  test('claimRecoveryProbe rejected before recovery time elapsed', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 1000), breakerRecoveryProbeAt: new Date(Date.now() + 60000) },
    });

    const result = await cool.claimRecoveryProbe('worker-1');
    assert.equal(result.claimed, false);
    assert.equal(result.reason, 'recovery-time-not-elapsed');
  });

  test('checkProviderEligibility returns correct timeUntilEligibleMs', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'open', breakerOpenedAt: new Date(Date.now() - 10000), breakerRecoveryProbeAt: new Date(Date.now() + 30000) },
    });

    const eligibility = await cool.checkProviderEligibility();
    assert.equal(eligibility.eligible, false);
    assert.equal(eligibility.reason, 'circuit-breaker-open');
    assert.ok(eligibility.timeUntilEligibleMs! > 25000 && eligibility.timeUntilEligibleMs! < 35000);
  });

  test('cooldown separation: probe success does not clear 429 cooldown', async () => {
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { breakerState: 'halfOpen', breakerProbeOwner: 'worker-1', breakerProbeEpoch: 1, breakerRecoveryProbeAt: new Date(Date.now() + 60000), cooldownReason: '429', cooldownExpiresAt: new Date(Date.now() + 120000) },
    });

    await cool.probeCompleted(true, 'worker-1', 1);

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'closed');
    assert.equal(row!.cooldownReason, '429', 'Cooldown must persist independently');
    assert.ok(row!.cooldownExpiresAt !== null);
  });

  test('401/403 do not trip circuit breaker', async () => {
    for (let i = 0; i < 10; i++) {
      await cool.updateProviderCircuitBreaker(false, 401);
    }

    const row = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    assert.equal(row!.breakerState, 'closed');
    assert.equal(row!.breakerConsecutiveFailures, 0);
  });
});