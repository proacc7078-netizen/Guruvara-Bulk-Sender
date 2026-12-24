import fs from 'fs';
import path from 'path';
import { BackupService, backupService } from './backup.service';
import { resolveBackupDirectory } from './backup.paths';
import {
  BACKUP_SCHEDULER_STATE_FILE,
  BackupScheduleConfig,
  BackupScheduleCycleResult,
  BackupScheduleState,
  describeError,
  isBackupError,
  readBackupIntervalHours,
  readBackupRetentionCount,
  readBackupScheduleDayOfWeek,
  readBackupScheduleEnabled,
  readBackupScheduleHour,
  readBackupScheduleTimezone,
  readBackupSchedulerPollIntervalMs,
} from './backup.types';

/**
 * Phase 5.12 — automatic backup scheduling.
 *
 * This is a dedicated, additive service: it never touches campaign scheduling,
 * the delivery worker or the retry logic. It only calls the backup service.
 *
 * Design notes:
 * - Automatic backups are OFF unless `BACKUP_SCHEDULE_ENABLED=true`.
 * - The due-check is persisted in `<backup dir>/.backup-scheduler-state.json`,
 *   so the schedule survives a normal application restart (the in-memory timer
 *   is only the polling mechanism, never the source of truth).
 * - Only one backup/restore runs at a time (shared process-local lock), so a
 *   manual backup and a scheduled backup can never collide.
 * - Failures are logged and recorded in the state file; the next attempt waits a
 *   full interval instead of retrying in a tight loop.
 */

export function readBackupScheduleConfig(env: NodeJS.ProcessEnv = process.env): BackupScheduleConfig {
  return {
    enabled: readBackupScheduleEnabled(env),
    intervalHours: readBackupIntervalHours(env),
    retentionCount: readBackupRetentionCount(env),
    pollIntervalMs: readBackupSchedulerPollIntervalMs(env),
    directory: resolveBackupDirectory(env),
    scheduleDayOfWeek: readBackupScheduleDayOfWeek(env),
    scheduleHour: readBackupScheduleHour(env),
    scheduleTimezone: readBackupScheduleTimezone(env),
  };
}

export function createEmptyBackupScheduleState(): BackupScheduleState {
  return {
    lastRunAt: null,
    lastAttemptAt: null,
    lastCompletedAt: null,
    lastStatus: 'NEVER',
    lastBackupId: null,
    lastError: null,
    lastRetentionDeleted: 0,
  };
}

export function readBackupScheduleState(stateFilePath: string): BackupScheduleState {
  const empty = createEmptyBackupScheduleState();
  try {
    if (!fs.existsSync(stateFilePath)) return empty;
    const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8')) as Partial<BackupScheduleState>;
    return {
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
      lastAttemptAt: typeof parsed.lastAttemptAt === 'string' ? parsed.lastAttemptAt : null,
      lastCompletedAt: typeof parsed.lastCompletedAt === 'string' ? parsed.lastCompletedAt : null,
      lastStatus:
        parsed.lastStatus === 'SUCCESS' || parsed.lastStatus === 'FAILED' ? parsed.lastStatus : 'NEVER',
      lastBackupId: typeof parsed.lastBackupId === 'string' ? parsed.lastBackupId : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      lastRetentionDeleted:
        typeof parsed.lastRetentionDeleted === 'number' ? parsed.lastRetentionDeleted : 0,
    };
  } catch {
    return empty;
  }
}

export function writeBackupScheduleState(stateFilePath: string, state: BackupScheduleState): void {
  try {
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    const tempFile = `${stateFilePath}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tempFile, stateFilePath);
  } catch (error) {
    console.error('[backup-scheduler] could not persist scheduler state:', describeError(error));
  }
}

export class BackupSchedulerService {
  private interval: NodeJS.Timeout | null = null;
  private running = false;
  private processing = false;
  private state: BackupScheduleState;

  constructor(
    private readonly service: BackupService = backupService,
    private readonly config: BackupScheduleConfig = readBackupScheduleConfig(),
    private readonly tickIntervalMs: number = config.pollIntervalMs
  ) {
    this.state = readBackupScheduleState(this.getStateFilePath());
  }

  getStateFilePath(): string {
    return path.join(this.config.directory, BACKUP_SCHEDULER_STATE_FILE);
  }

  getConfig(): BackupScheduleConfig {
    return this.config;
  }

  getState(): BackupScheduleState {
    return this.state;
  }

  isRunning(): boolean {
    return this.running;
  }

  isProcessing(): boolean {
    return this.processing;
  }

  start(): void {
    if (this.running) return;
    if (!this.config.enabled) {
      // Automatic backups stay off: nothing is scheduled and no state is written.
      return;
    }
    this.running = true;
    this.interval = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    while (this.processing) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private async tick(): Promise<void> {
    if (!this.running || this.processing) return;
    try {
      await this.runCycle();
    } catch (error) {
      console.error('[backup-scheduler] cycle error:', describeError(error));
    }
  }

  private getNextScheduledTime(from: Date): Date {
    const { scheduleDayOfWeek, scheduleHour, scheduleTimezone } = this.config;
    const targetDay = scheduleDayOfWeek; // 0=Sunday, ..., 6=Saturday
    const targetHour = scheduleHour;
    const tz = scheduleTimezone || undefined;

    // Get the current day/hour in the target timezone
    // Use formatToParts with 'short' weekday and map to 0-6
    const dayNamesShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = formatter.formatToParts(from);
    const getPart = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
    const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun';
    const currentDay = dayNamesShort.indexOf(weekdayStr); // 0=Sunday, ..., 6=Saturday
    const currentHour = getPart('hour');
    const currentMinute = getPart('minute');
    const currentSecond = getPart('second');

    // Calculate days until next target day
    let daysUntil = (targetDay - currentDay + 7) % 7;
    // If today is the target day but we've already passed the target hour, schedule for next week
    if (daysUntil === 0 && (currentHour > targetHour || (currentHour === targetHour && (currentMinute > 0 || currentSecond > 0)))) {
      daysUntil = 7;
    }

    // Create the target date in the target timezone
    const targetDate = new Date(from);
    targetDate.setDate(targetDate.getDate() + daysUntil);

    // Set the time to the target hour in the target timezone
    // We need to construct the date at the target hour in the target timezone
    const targetParts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(targetDate);
    const getTargetPart = (type: string) => Number(targetParts.find((p) => p.type === type)?.value ?? '0');
    const year = getTargetPart('year');
    const month = getTargetPart('month') - 1; // 0-indexed
    const day = getTargetPart('day');

    // Create a date at the target hour in the target timezone, then convert to UTC
    const asLocal = new Date(Date.UTC(year, month, day, targetHour, 0, 0));
    // The above is interpreted as UTC, but we want it to represent the target hour in the target timezone
    // We need to adjust by the timezone offset at that instant
    const offsetMs = this.getTimezoneOffsetMs(asLocal, tz);
    return new Date(asLocal.getTime() - offsetMs);
  }

  private getTimezoneOffsetMs(date: Date, timezone?: string): number {
    if (!timezone) return 0;
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = formatter.formatToParts(date);
    const getPart = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
    const year = getPart('year');
    const month = getPart('month') - 1;
    const day = getPart('day');
    const hour = getPart('hour');
    const minute = getPart('minute');
    const second = getPart('second');
    const asLocal = Date.UTC(year, month, day, hour, minute, second);
    return asLocal - date.getTime();
  }

  private isDue(now: Date): boolean {
    const lastAttempt = this.state.lastAttemptAt ?? this.state.lastRunAt;
    if (!lastAttempt) return true;
    const last = Date.parse(lastAttempt);
    if (Number.isNaN(last)) return true;

    const nextScheduled = this.getNextScheduledTime(new Date(last));
    return now.getTime() >= nextScheduled.getTime();
  }

  /**
   * Runs one scheduler cycle. Duplicate prevention is deterministic: a second
   * concurrent call observes `processing === true` and returns immediately.
   */
  async runCycle(options: { force?: boolean } = {}): Promise<BackupScheduleCycleResult> {
    if (this.processing) return { ran: false, reason: 'already-running' };
    if (!this.config.enabled && options.force !== true) return { ran: false, reason: 'disabled' };

    const now = new Date();
    if (options.force !== true && !this.isDue(now)) return { ran: false, reason: 'not-due' };

    // Calculate the scheduled time this backup is for (the Thursday we're running for)
    const lastAttempt = this.state.lastAttemptAt ?? this.state.lastRunAt;
    const last = lastAttempt ? Date.parse(lastAttempt) : NaN;
    const scheduledFor = Number.isNaN(last) ? now : this.getNextScheduledTime(new Date(last));

    this.processing = true;
    try {
      const summary = await this.service.createBackup({
        kind: 'SCHEDULED',
        retention: false,
        audit: { trigger: 'SCHEDULED' },
      });

      const retention = await this.service.runRetention({ audit: { trigger: 'SCHEDULED' } });

      this.state = {
        lastRunAt: scheduledFor.toISOString(),
        lastAttemptAt: now.toISOString(),
        lastCompletedAt: now.toISOString(),
        lastStatus: 'SUCCESS',
        lastBackupId: summary.backupId,
        lastError: null,
        lastRetentionDeleted: retention.deleted.length,
      };
      writeBackupScheduleState(this.getStateFilePath(), this.state);

      return { ran: true, backupId: summary.backupId, retentionDeleted: retention.deleted.length };
    } catch (error) {
      const errorCode = isBackupError(error) ? error.code : 'BACKUP_FAILED';
      const errorMessage = describeError(error);
      this.state = {
        ...this.state,
        lastAttemptAt: now.toISOString(),
        lastStatus: 'FAILED',
        lastError: errorMessage,
      };
      writeBackupScheduleState(this.getStateFilePath(), this.state);
      console.error('[backup-scheduler] scheduled backup failed:', errorCode, errorMessage);
      return { ran: false, reason: 'failed', errorCode, errorMessage };
    } finally {
      this.processing = false;
    }
  }
}

/** Shared scheduler instance used by index.ts and the Settings API. */
export const backupScheduler = new BackupSchedulerService();