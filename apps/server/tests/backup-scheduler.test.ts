/**
 * Backup Scheduler Tests
 * Tests for getNextScheduledTime() and scheduler behaviour
 */

import { BackupSchedulerService } from '../src/services/backup/backup.scheduler';
import { BackupService } from '../src/services/backup/backup.service';

// Mock BackupService for testing
const mockBackupService = {
  createBackup: async () => ({ backupId: 'backup-test-123' }),
  runRetention: async () => ({ deleted: [] }),
} as unknown as BackupService;

// Test configuration
const testConfig = {
  enabled: true,
  intervalHours: 24,
  retentionCount: 10,
  pollIntervalMs: 60000,
  directory: './storage/backups',
  scheduleDayOfWeek: 4, // Thursday
  scheduleHour: 2,      // 02:00
  scheduleTimezone: 'Asia/Kolkata', // UTC+5:30
};

// Helper to create scheduler instance with test config
function createTestScheduler(config = testConfig) {
  return new BackupSchedulerService(mockBackupService, config, 60000);
}

// Test getNextScheduledTime for various scenarios
function runTests() {
  console.log('Running Backup Scheduler Tests...\n');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✓ ${message}`);
      passed++;
    } else {
      console.log(`  ✗ ${message}`);
      failed++;
    }
  }

  // Test 1: Wednesday before Thursday's scheduled time
  console.log('Test 1: Wednesday before Thursday scheduled time');
  const wedBefore = new Date('2026-12-02T10:00:00+05:30'); // Wednesday 10:00 IST
  const scheduler1 = createTestScheduler();
  const next1 = scheduler1['getNextScheduledTime'](wedBefore);
  // Should be Thursday Dec 3, 02:00 IST
  const expected1 = new Date('2026-12-03T02:00:00+05:30');
  assert(next1.getTime() === expected1.getTime(), `Wednesday 10:00 -> next is Thursday 02:00 (got ${next1.toISOString()})`);

  // Test 2: Thursday before the scheduled hour
  console.log('\nTest 2: Thursday before scheduled hour');
  const thuBefore = new Date('2026-12-03T01:00:00+05:30'); // Thursday 01:00 IST
  const scheduler2 = createTestScheduler();
  const next2 = scheduler2['getNextScheduledTime'](thuBefore);
  // Should be Thursday Dec 3, 02:00 IST (same day)
  const expected2 = new Date('2026-12-03T02:00:00+05:30');
  assert(next2.getTime() === expected2.getTime(), `Thursday 01:00 -> next is Thursday 02:00 (got ${next2.toISOString()})`);

  // Test 3: Thursday after the scheduled hour
  console.log('\nTest 3: Thursday after scheduled hour');
  const thuAfter = new Date('2026-12-03T03:00:00+05:30'); // Thursday 03:00 IST
  const scheduler3 = createTestScheduler();
  const next3 = scheduler3['getNextScheduledTime'](thuAfter);
  // Should be NEXT Thursday Dec 10, 02:00 IST
  const expected3 = new Date('2026-12-10T02:00:00+05:30');
  assert(next3.getTime() === expected3.getTime(), `Thursday 03:00 -> next is next Thursday 02:00 (got ${next3.toISOString()})`);

  // Test 4: Friday
  console.log('\nTest 4: Friday');
  const fri = new Date('2026-12-04T10:00:00+05:30'); // Friday 10:00 IST
  const scheduler4 = createTestScheduler();
  const next4 = scheduler4['getNextScheduledTime'](fri);
  // Should be next Thursday Dec 10, 02:00 IST
  const expected4 = new Date('2026-12-10T02:00:00+05:30');
  assert(next4.getTime() === expected4.getTime(), `Friday 10:00 -> next is next Thursday 02:00 (got ${next4.toISOString()})`);

  // Test 5: Application restart before scheduled time (Wednesday restart)
  console.log('\nTest 5: Application restart before scheduled time (Wednesday)');
  const wedRestart = new Date('2026-12-02T08:00:00+05:30'); // Wednesday 08:00 IST
  const scheduler5 = createTestScheduler();
  const next5 = scheduler5['getNextScheduledTime'](wedRestart);
  // Should be Thursday Dec 3, 02:00 IST
  const expected5 = new Date('2026-12-03T02:00:00+05:30');
  assert(next5.getTime() === expected5.getTime(), `Wednesday restart 08:00 -> next is Thursday 02:00 (got ${next5.toISOString()})`);

  // Test 6: Application restart after scheduled time (Friday restart - missed Thursday)
  console.log('\nTest 6: Application restart after scheduled time (Friday - missed Thursday)');
  const friRestart = new Date('2026-12-04T08:00:00+05:30'); // Friday 08:00 IST
  const scheduler6 = createTestScheduler();
  const next6 = scheduler6['getNextScheduledTime'](friRestart);
  // Should be next Thursday Dec 10, 02:00 IST (not the missed Thursday)
  const expected6 = new Date('2026-12-10T02:00:00+05:30');
  assert(next6.getTime() === expected6.getTime(), `Friday restart 08:00 -> next is next Thursday 02:00 (got ${next6.toISOString()})`);

  // Test 7: Missed Thursday while application was offline (app starts on Saturday)
  console.log('\nTest 7: Missed Thursday while offline (app starts Saturday)');
  const satStart = new Date('2026-12-05T10:00:00+05:30'); // Saturday 10:00 IST
  const scheduler7 = createTestScheduler();
  const next7 = scheduler7['getNextScheduledTime'](satStart);
  // Should be next Thursday Dec 10, 02:00 IST
  const expected7 = new Date('2026-12-10T02:00:00+05:30');
  assert(next7.getTime() === expected7.getTime(), `Saturday start 10:00 -> next is next Thursday 02:00 (got ${next7.toISOString()})`);

  // Test 8: Asia/Kolkata timezone (UTC+5:30)
  console.log('\nTest 8: Asia/Kolkata timezone verification');
  const kolkataTime = new Date('2026-12-02T20:30:00Z'); // Wednesday 20:30 UTC = Thursday 02:00 IST
  const scheduler8 = createTestScheduler();
  const next8 = scheduler8['getNextScheduledTime'](kolkataTime);
  // At 20:30 UTC on Wednesday, it's 02:00 IST on Thursday - exactly the scheduled time
  // Since it's exactly at the scheduled hour (02:00) with minute=0, second=0, it should schedule for THIS Thursday
  const expected8 = new Date('2026-12-03T02:00:00+05:30');
  assert(next8.getTime() === expected8.getTime(), `Wednesday 20:30 UTC -> Thursday 02:00 IST (got ${next8.toISOString()})`);

  // Test 9: DST transition - America/New_York (EST/EDT)
  console.log('\nTest 9: DST transition - America/New_York (March forward)');
  // DST starts March 8, 2026 at 02:00 EST -> 03:00 EDT
  // Before DST (March 7, 2026 - Saturday, EST, UTC-5)
  const dstConfig = { ...testConfig, scheduleTimezone: 'America/New_York' };
  const scheduler9 = createTestScheduler(dstConfig);
  
  // Test before DST (March 7, 2026 - Saturday, before DST starts March 8)
  const beforeDst = new Date('2026-03-07T12:00:00-05:00'); // Saturday noon EST
  const next9a = scheduler9['getNextScheduledTime'](beforeDst);
  // Next Thursday is March 12, 2026 at 02:00 EDT (DST already active)
  const expected9a = new Date('2026-03-12T02:00:00-04:00'); // 02:00 EDT = 06:00 UTC
  assert(next9a.getTime() === expected9a.getTime(), `Before DST (Mar 7) -> Mar 12 02:00 EDT (got ${next9a.toISOString()})`);

  // Test after DST (March 14, 2026 - Saturday, after DST started March 8)
  const afterDst = new Date('2026-03-14T12:00:00-04:00'); // Saturday noon EDT
  const next9b = scheduler9['getNextScheduledTime'](afterDst);
  // Next Thursday is March 19, 2026 at 02:00 EDT
  const expected9b = new Date('2026-03-19T02:00:00-04:00');
  assert(next9b.getTime() === expected9b.getTime(), `After DST (Mar 14) -> Mar 19 02:00 EDT (got ${next9b.toISOString()})`);

  // Test 10: DST fall back - America/New_York (November backward)
  console.log('\nTest 10: DST fall back - America/New_York (November backward)');
  // DST ends Nov 1, 2026 at 02:00 EDT -> 01:00 EST
  // Before fall back (Oct 31)
  const beforeFallBack = new Date('2026-10-31T12:00:00-04:00'); // Saturday noon EDT
  const next10a = scheduler9['getNextScheduledTime'](beforeFallBack);
  // Next Thursday is Nov 5, 2026 at 02:00 EST (after fall back)
  const expected10a = new Date('2026-11-05T02:00:00-05:00');
  assert(next10a.getTime() === expected10a.getTime(), `Before fall back (Oct 31) -> Nov 5 02:00 EST (got ${next10a.toISOString()})`);

  // After fall back (Nov 7)
  const afterFallBack = new Date('2026-11-07T12:00:00-05:00'); // Saturday noon EST
  const next10b = scheduler9['getNextScheduledTime'](afterFallBack);
  // Next Thursday is Nov 12, 2026 at 02:00 EST
  const expected10b = new Date('2026-11-12T02:00:00-05:00');
  assert(next10b.getTime() === expected10b.getTime(), `After fall back (Nov 7) -> Nov 12 02:00 EST (got ${next10b.toISOString()})`);

  // Test 11: UTC timezone
  console.log('\nTest 11: UTC timezone');
  const utcConfig = { ...testConfig, scheduleTimezone: 'UTC' };
  const scheduler11 = createTestScheduler(utcConfig);
  const utcTime = new Date('2026-12-02T20:00:00Z'); // Wednesday 20:00 UTC
  const next11 = scheduler11['getNextScheduledTime'](utcTime);
  // Next Thursday Dec 3, 02:00 UTC
  const expected11 = new Date('2026-12-03T02:00:00.000Z');
  assert(next11.getTime() === expected11.getTime(), `Wednesday 20:00 UTC -> Thursday 02:00 UTC (got ${next11.toISOString()})`);

  // Test 12: Exactly at scheduled time
  console.log('\nTest 12: Exactly at scheduled time');
  const exactTime = new Date('2026-12-03T02:00:00+05:30'); // Thursday 02:00:00 IST
  const scheduler12 = createTestScheduler();
  const next12 = scheduler12['getNextScheduledTime'](exactTime);
  // At exactly 02:00:00, minute=0, second=0, should schedule for THIS Thursday
  const expected12 = new Date('2026-12-03T02:00:00+05:30');
  assert(next12.getTime() === expected12.getTime(), `Thursday 02:00:00 -> Thursday 02:00:00 (got ${next12.toISOString()})`);

  // Test 13: One second after scheduled time
  console.log('\nTest 13: One second after scheduled time');
  const oneSecAfter = new Date('2026-12-03T02:00:01+05:30'); // Thursday 02:00:01 IST
  const scheduler13 = createTestScheduler();
  const next13 = scheduler13['getNextScheduledTime'](oneSecAfter);
  // Should be next Thursday
  const expected13 = new Date('2026-12-10T02:00:00+05:30');
  assert(next13.getTime() === expected13.getTime(), `Thursday 02:00:01 -> next Thursday 02:00:00 (got ${next13.toISOString()})`);

  // Summary
  console.log(`\n--- Test Results ---`);
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  console.log(`Total:  ${passed + failed}`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests();
