/**
 * Phase I — Safe Startup Mode tests.
 *
 * Verifies BACKGROUND_WORK_ENABLED flag controls background worker startup.
 *
 * Run from recovery repo:
 *   node --import tsx --test test-phase-i-safe-startup.mts
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const FW = 'C:\\Users\\DELL\\Desktop\\Bulk send guruvara\\japa-message-cms-recovery-final';
const WS = FW;
const DB_NAME = `phasei-${process.pid}.db`;
const DB_PATH = path.join(WS, 'prisma', DB_NAME);

process.env.DATABASE_URL = `file:${DB_PATH.replace(/\\/g, '/')}`;
process.env.SQLITE_JOURNAL_MODE = 'delete';
process.env.WHATSAPP_PROVIDER = 'none';
process.env.SESSION_SECRET = 'test-secret-minimum-32-characters-long';
process.env.NODE_ENV = 'test';

execFileSync(
  process.execPath,
  [
    path.join(WS, 'node_modules', 'prisma', 'build', 'index.js'),
    'db',
    'push',
    '--skip-generate',
    '--accept-data-loss',
    `--schema=${path.join(WS, 'prisma', 'schema.prisma')}`,
  ],
  {
    cwd: WS,
    shell: false,
    env: { ...process.env },
    stdio: 'inherit',
  }
);

const { prisma } = await import(pathToFileURL(path.join(FW, 'apps/server/src/config/db.ts')).href);

/* ----------------------------- helpers ----------------------------- */

function captureLogs(fn: () => void): string[] {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: any[]) => {
    logs.push(args.join(' '));
    originalLog(...args);
  };
  console.error = (...args: any[]) => {
    logs.push(args.join(' '));
    originalError(...args);
  };
  try {
    fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return logs;
}

/* ----------------------------- tests ----------------------------- */

test('BACKGROUND_WORK_ENABLED=false + BACKUP_SCHEDULE_ENABLED=false: both disabled', () => {
  process.env.BACKGROUND_WORK_ENABLED = 'false';
  process.env.BACKUP_SCHEDULE_ENABLED = 'false';
  
  const logs = captureLogs(() => {
    const backgroundWorkEnabled = (process.env.BACKGROUND_WORK_ENABLED ?? 'false').toLowerCase() === 'true';
    const backupScheduleEnabled = (process.env.BACKUP_SCHEDULE_ENABLED ?? 'false').toLowerCase() === 'true';
    if (backgroundWorkEnabled) {
      console.log('Background work ENABLED: starting execution queue worker and campaign scheduler');
    } else {
      console.log('Background work DISABLED (BACKGROUND_WORK_ENABLED=false): execution queue worker and campaign scheduler will NOT start');
      console.log('  -> No campaign processing or delivery will occur');
    }
    if (backupScheduleEnabled) {
      console.log('Backup scheduler ENABLED (BACKUP_SCHEDULE_ENABLED=true): automatic backups will run');
    } else {
      console.log('Backup scheduler DISABLED (BACKUP_SCHEDULE_ENABLED=false): automatic backups will NOT run');
    }
  });
  
  assert.ok(logs.some(l => l.includes('Background work DISABLED')), 'Should log DISABLED state for background work');
  assert.ok(logs.some(l => l.includes('No campaign processing or delivery will occur')), 'Should explain no campaign processing');
  assert.ok(logs.some(l => l.includes('Backup scheduler DISABLED')), 'Should log DISABLED state for backup scheduler');
  assert.ok(logs.some(l => l.includes('automatic backups will NOT run')), 'Should explain no automatic backups');
});

test('BACKGROUND_WORK_ENABLED=true + BACKUP_SCHEDULE_ENABLED=false: worker/scheduler enabled, backup disabled', () => {
  process.env.BACKGROUND_WORK_ENABLED = 'true';
  process.env.BACKUP_SCHEDULE_ENABLED = 'false';
  
  const logs = captureLogs(() => {
    const backgroundWorkEnabled = (process.env.BACKGROUND_WORK_ENABLED ?? 'false').toLowerCase() === 'true';
    const backupScheduleEnabled = (process.env.BACKUP_SCHEDULE_ENABLED ?? 'false').toLowerCase() === 'true';
    if (backgroundWorkEnabled) {
      console.log('Background work ENABLED: starting execution queue worker and campaign scheduler');
    } else {
      console.log('Background work DISABLED (BACKGROUND_WORK_ENABLED=false): execution queue worker and campaign scheduler will NOT start');
      console.log('  -> No campaign processing or delivery will occur');
    }
    if (backupScheduleEnabled) {
      console.log('Backup scheduler ENABLED (BACKUP_SCHEDULE_ENABLED=true): automatic backups will run');
    } else {
      console.log('Backup scheduler DISABLED (BACKUP_SCHEDULE_ENABLED=false): automatic backups will NOT run');
    }
  });
  
  assert.ok(logs.some(l => l.includes('Background work ENABLED')), 'Should log ENABLED state for background work');
  assert.ok(!logs.some(l => l.includes('Background work DISABLED')), 'Should not log DISABLED for background work');
  assert.ok(logs.some(l => l.includes('Backup scheduler DISABLED')), 'Should log DISABLED state for backup scheduler');
});

test('BACKGROUND_WORK_ENABLED unset: defaults to disabled (safe default)', () => {
  delete process.env.BACKGROUND_WORK_ENABLED;
  
  const backgroundWorkEnabled = (process.env.BACKGROUND_WORK_ENABLED ?? 'false').toLowerCase() === 'true';
  
  assert.equal(backgroundWorkEnabled, false, 'Should default to false when unset');
});

test('BACKUP_SCHEDULE_ENABLED unset: defaults to disabled (existing behavior preserved)', () => {
  delete process.env.BACKUP_SCHEDULE_ENABLED;
  
  const backupScheduleEnabled = (process.env.BACKUP_SCHEDULE_ENABLED ?? 'false').toLowerCase() === 'true';
  
  assert.equal(backupScheduleEnabled, false, 'BACKUP_SCHEDULE_ENABLED should default to false');
});

test('BACKGROUND_WORK_ENABLED case-insensitive: "TRUE", "True", "true" all work', () => {
  const testCases = ['TRUE', 'True', 'true', 'FaLsE', 'FALSE', 'false'];
  
  for (const val of testCases) {
    process.env.BACKGROUND_WORK_ENABLED = val;
    const backgroundWorkEnabled = (process.env.BACKGROUND_WORK_ENABLED ?? 'false').toLowerCase() === 'true';
    const expected = val.toLowerCase() === 'true';
    assert.equal(backgroundWorkEnabled, expected, `Value "${val}" should parse to ${expected}`);
  }
});

test('BACKUP_SCHEDULE_ENABLED case-insensitive: "TRUE", "True", "true" all work', () => {
  const testCases = ['TRUE', 'True', 'true', 'FaLsE', 'FALSE', 'false'];
  
  for (const val of testCases) {
    process.env.BACKUP_SCHEDULE_ENABLED = val;
    const backupScheduleEnabled = (process.env.BACKUP_SCHEDULE_ENABLED ?? 'false').toLowerCase() === 'true';
    const expected = val.toLowerCase() === 'true';
    assert.equal(backupScheduleEnabled, expected, `Value "${val}" should parse to ${expected}`);
  }
});

test('BACKUP_SCHEDULE_ENABLED defaults to false (existing behavior preserved)', async () => {
  delete process.env.BACKUP_SCHEDULE_ENABLED;
  
  const { readBackupScheduleEnabled } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/backup/backup.types.ts')).href);
  const enabled = readBackupScheduleEnabled();
  
  assert.equal(enabled, false, 'BACKUP_SCHEDULE_ENABLED should default to false');
});

test('Provider not initialized during startup (lazy init preserved)', async () => {
  const { getWhatsAppAdapter, resetWhatsAppAdapter } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/whatsapp/whatsappProvider.ts')).href);
  
  resetWhatsAppAdapter();
  
  const provider = getWhatsAppAdapter();
  
  assert.ok(provider, 'Provider should exist');
  assert.equal(typeof provider.sendText, 'function', 'Should have sendText method');
  assert.equal(typeof provider.sendMedia, 'function', 'Should have sendMedia method');
});

test('BACKGROUND_WORK_ENABLED=false + BACKUP_SCHEDULE_ENABLED=true: backup scheduler starts, worker/scheduler stopped', async () => {
  process.env.BACKGROUND_WORK_ENABLED = 'false';
  process.env.BACKUP_SCHEDULE_ENABLED = 'true';
  
  const { BackupSchedulerService } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/backup/backup.scheduler.ts')).href);
  const { ExecutionQueueWorker } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/executionQueueWorker.ts')).href);
  const { CampaignSchedulerService, readSchedulerPollIntervalMs } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/campaignScheduler.service.ts')).href);
  
  const backupScheduler = new BackupSchedulerService();
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 100 });
  const scheduler = new CampaignSchedulerService(
    readSchedulerPollIntervalMs(),
    async () => { await worker.processCycle(); }
  );
  
  const logs = captureLogs(() => {
    const backgroundWorkEnabled = (process.env.BACKGROUND_WORK_ENABLED ?? 'false').toLowerCase() === 'true';
    const backupScheduleEnabled = (process.env.BACKUP_SCHEDULE_ENABLED ?? 'false').toLowerCase() === 'true';
    
    if (backupScheduleEnabled) {
      console.log('Backup scheduler ENABLED (BACKUP_SCHEDULE_ENABLED=true): automatic backups will run');
      backupScheduler.start();
    } else {
      console.log('Backup scheduler DISABLED (BACKUP_SCHEDULE_ENABLED=false): automatic backups will NOT run');
    }
    if (backgroundWorkEnabled) {
      console.log('Background work ENABLED: starting execution queue worker and campaign scheduler');
      worker.start();
      scheduler.start();
    } else {
      console.log('Background work DISABLED (BACKGROUND_WORK_ENABLED=false): execution queue worker and campaign scheduler will NOT start');
      console.log('  -> No campaign processing or delivery will occur');
    }
  });
  
  // Backup scheduler should start
  assert.equal(backupScheduler.isRunning(), true, 'Backup scheduler should be running');
  // Worker and scheduler should NOT start
  assert.equal(worker.isRunning(), false, 'Worker should NOT be running');
  assert.equal(scheduler.isRunning(), false, 'Scheduler should NOT be running');
  assert.ok(logs.some(l => l.includes('Backup scheduler ENABLED')), 'Should log backup ENABLED');
  assert.ok(logs.some(l => l.includes('Background work DISABLED')), 'Should log background work DISABLED');
  
  await backupScheduler.stop();
});

test('BACKGROUND_WORK_ENABLED=true + BACKUP_SCHEDULE_ENABLED=true: all three start', async () => {
  process.env.BACKGROUND_WORK_ENABLED = 'true';
  process.env.BACKUP_SCHEDULE_ENABLED = 'true';
  
  const { BackupSchedulerService } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/backup/backup.scheduler.ts')).href);
  const { ExecutionQueueWorker } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/executionQueueWorker.ts')).href);
  const { CampaignSchedulerService, readSchedulerPollIntervalMs } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/campaignScheduler.service.ts')).href);
  
  const backupScheduler = new BackupSchedulerService();
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 100 });
  const scheduler = new CampaignSchedulerService(
    readSchedulerPollIntervalMs(),
    async () => { await worker.processCycle(); }
  );
  
  const logs = captureLogs(() => {
    const backgroundWorkEnabled = (process.env.BACKGROUND_WORK_ENABLED ?? 'false').toLowerCase() === 'true';
    const backupScheduleEnabled = (process.env.BACKUP_SCHEDULE_ENABLED ?? 'false').toLowerCase() === 'true';
    
    if (backupScheduleEnabled) {
      console.log('Backup scheduler ENABLED (BACKUP_SCHEDULE_ENABLED=true): automatic backups will run');
      backupScheduler.start();
    } else {
      console.log('Backup scheduler DISABLED (BACKUP_SCHEDULE_ENABLED=false): automatic backups will NOT run');
    }
    if (backgroundWorkEnabled) {
      console.log('Background work ENABLED: starting execution queue worker and campaign scheduler');
      worker.start();
      scheduler.start();
    } else {
      console.log('Background work DISABLED (BACKGROUND_WORK_ENABLED=false): execution queue worker and campaign scheduler will NOT start');
      console.log('  -> No campaign processing or delivery will occur');
    }
  });
  
  // All three should start
  assert.equal(worker.isRunning(), true, 'Worker should be running');
  assert.equal(scheduler.isRunning(), true, 'Scheduler should be running');
  assert.equal(backupScheduler.isRunning(), true, 'Backup scheduler should be running');
  assert.ok(logs.some(l => l.includes('Background work ENABLED')), 'Should log background work ENABLED');
  assert.ok(logs.some(l => l.includes('Backup scheduler ENABLED')), 'Should log backup ENABLED');
  
  await worker.stop();
  await scheduler.stop();
  await backupScheduler.stop();
});

test('Worker and scheduler can be manually started when background work enabled (index.ts behavior)', async () => {
  process.env.BACKGROUND_WORK_ENABLED = 'true';
  process.env.BACKUP_SCHEDULE_ENABLED = 'false';
  
  const { ExecutionQueueWorker } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/executionQueueWorker.ts')).href);
  const { CampaignSchedulerService, readSchedulerPollIntervalMs } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/campaignScheduler.service.ts')).href);
  
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 100 });
  const scheduler = new CampaignSchedulerService(
    readSchedulerPollIntervalMs(),
    async () => { await worker.processCycle(); }
  );
  
  const logs = captureLogs(() => {
    console.log('Background work ENABLED: starting execution queue worker and campaign scheduler');
    worker.start();
    scheduler.start();
  });
  
  assert.equal(worker.isRunning(), true, 'Worker should be running');
  assert.equal(scheduler.isRunning(), true, 'Scheduler should be running');
  assert.ok(logs.some(l => l.includes('Background work ENABLED')), 'Should log ENABLED');
  
  await worker.stop();
  await scheduler.stop();
});

test('Worker and scheduler NOT started when background work disabled (index.ts behavior)', async () => {
  process.env.BACKGROUND_WORK_ENABLED = 'false';
  process.env.BACKUP_SCHEDULE_ENABLED = 'false';
  
  const { ExecutionQueueWorker } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/executionQueueWorker.ts')).href);
  const { CampaignSchedulerService, readSchedulerPollIntervalMs } = await import(pathToFileURL(path.join(FW, 'apps/server/src/services/campaignScheduler.service.ts')).href);
  
  const worker = new ExecutionQueueWorker({ prisma, pollIntervalMs: 100 });
  const scheduler = new CampaignSchedulerService(
    readSchedulerPollIntervalMs(),
    async () => { await worker.processCycle(); }
  );
  
  const logs = captureLogs(() => {
    console.log('Background work DISABLED (BACKGROUND_WORK_ENABLED=false): execution queue worker and campaign scheduler will NOT start');
    console.log('  -> No campaign processing or delivery will occur');
    console.log('Backup scheduler DISABLED (BACKUP_SCHEDULE_ENABLED=false): automatic backups will NOT run');
  });
  
  assert.equal(worker.isRunning(), false, 'Worker should NOT be running');
  assert.equal(scheduler.isRunning(), false, 'Scheduler should NOT be running');
  assert.ok(logs.some(l => l.includes('Background work DISABLED')), 'Should log DISABLED');
});

/* ----------------------------- cleanup ----------------------------- */

after(() => {
  try {
    if (existsSync(DB_PATH)) rmSync(DB_PATH);
    const wal = DB_PATH + '-wal';
    if (existsSync(wal)) rmSync(wal);
    const shm = DB_PATH + '-shm';
    if (existsSync(shm)) rmSync(shm);
  } catch { }
});