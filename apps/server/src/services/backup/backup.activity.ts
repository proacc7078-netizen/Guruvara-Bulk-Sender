import fs from 'fs';
import path from 'path';
import { backupService, BackupService } from './backup.service';
import { resolveBackupDirectory } from './backup.paths';
import { describeError } from './backup.types';

export interface ActivityBackupOptions {
  trigger: string;
  before?: boolean;
}

interface PendingState {
  pending: boolean;
  nextEligibleAt: number;
  trigger: string;
}

export class ActivityBackupService {
  private lock: Promise<void> | null = null;
  private pendingTimer: NodeJS.Timeout | null = null;
  private deferredTimer: NodeJS.Timeout | null = null;
  private lastRun = 0;
  private readonly debounceMs = 5000;
  private readonly minIntervalMs = 60000;
  private readonly stateFile: string;

  constructor(private readonly service: BackupService = backupService) {
    const dir = resolveBackupDirectory(process.env);
    this.stateFile = path.join(dir, '.activity-backup-pending.json');
    const restored = this.readPendingState();
    if (restored?.pending) {
      const wait = Math.max(restored.nextEligibleAt - Date.now(), 1000);
      this.deferredTimer = setTimeout(() => { void this.runNow(restored.trigger); }, wait);
    }
  }

  private readPendingState(): PendingState | null {
    try {
      if (!fs.existsSync(this.stateFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<PendingState>;
      if (typeof parsed.nextEligibleAt !== 'number' || typeof parsed.trigger !== 'string') return null;
      return { pending: true, nextEligibleAt: parsed.nextEligibleAt, trigger: parsed.trigger };
    } catch {
      return null;
    }
  }

  private writePendingState(trigger: string): void {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const state: PendingState = { pending: true, nextEligibleAt: Date.now() + this.minIntervalMs, trigger };
      fs.writeFileSync(this.stateFile, JSON.stringify(state), 'utf8');
    } catch {
      // best effort
    }
  }

  private clearPendingState(): void {
    try {
      if (fs.existsSync(this.stateFile)) fs.unlinkSync(this.stateFile);
    } catch {
      // best effort
    }
  }

  async runNow(trigger: string): Promise<{ ok: boolean; backupId?: string; error?: string }> {
    while (this.lock) await this.lock;
    let resolveLock!: () => void;
    this.lock = new Promise<void>((r) => { resolveLock = r; });
    try {
      const now = Date.now();
      if (now - this.lastRun < this.minIntervalMs) {
        this.writePendingState(trigger);
        const wait = this.minIntervalMs - (now - this.lastRun);
        if (this.deferredTimer) clearTimeout(this.deferredTimer);
        this.deferredTimer = setTimeout(() => { void this.runNow(trigger); }, Math.max(wait, 1000));
        return { ok: true, error: 'deferred' };
      }
      const summary = await this.service.createBackup({ kind: 'ACTIVITY', retention: false, audit: { trigger } });
      this.lastRun = Date.now();
      this.clearPendingState();
      return { ok: true, backupId: summary.backupId };
    } catch (e) {
      return { ok: false, error: describeError(e) };
    } finally {
      this.lock = null;
      resolveLock();
    }
  }

  schedule(trigger: string): void {
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = setTimeout(() => { void this.runNow(trigger); }, this.debounceMs);
  }

  async beforeDestructive(trigger: string): Promise<{ ok: boolean; backupId?: string; error?: string }> {
    return this.runNow(trigger);
  }

  async beforeExecution(trigger: string): Promise<{ ok: boolean; backupId?: string; error?: string }> {
    const res = await this.runNow(trigger);
    if (!res.ok) return res;
    if (res.backupId) {
      try { await this.service.verifyBackup(res.backupId); } catch (e) { return { ok: false, error: describeError(e) }; }
    }
    return res;
  }
}

export const activityBackup = new ActivityBackupService();
