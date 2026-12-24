import fs from 'fs';
import path from 'path';
import { prisma } from '../../config/db';
import { resolveBackupDirectory } from './backup.paths';
import { BackupError } from './backup.types';
import {
  processWebhookEvents,
  type NormalizedWebhookEvent,
  type WhatsAppWebhookStatus,
} from '../whatsapp/whatsappWebhook.service';

/**
 * Phase 4.4 — Centralized restore-in-progress guard.
 *
 * A database restore replaces the SQLite file by renaming a verified copy over
 * the live file. That swap must never race an admitted writer: an HTTP handler,
 * a manual send, a webhook settlement, a test send, the queue worker or the
 * campaign scheduler writing to the pre-swap database would (a) lose its write
 * silently when the file is replaced and (b) corrupt the restore's own
 * assumptions (journal, checksums, rollback snapshot). This module is the one
 * place that knows "a restore owns the database right now".
 *
 * State machine:
 * - IDLE: no restore. Requests are admitted and tracked (see trackActiveRequest).
 * - PREPARING: a restore has claimed the guard (beginRestore) but has not yet
 *   paused/drained writers. New non-exempt requests are already refused 503:
 *   admission stops the moment the guard flips, so drain only has to wait for
 *   requests admitted BEFORE the flip (plus in-flight provider calls), never
 *   for an ever-growing stream of new writers. The single exemption is the
 *   initiating restore request itself (Correction A): it must not count as an
 *   active writer or waitForDrain() would wait on itself forever.
 * - RESTORING: writers are paused and drained; the journal/media/DB swap runs.
 * - BLOCKED: a restore failed in a way that left a pending-restore marker
 *   (rollback incomplete). The guard stays latched — HTTP, worker and
 *   scheduler stay off — until manual filesystem recovery removes the marker
 *   and the process restarts (or clearBlockedRestore is called). There is
 *   deliberately no admin "clear" endpoint in this phase.
 *
 * Writers admitted before the flip are counted (Correction B): EVERY admitted
 * Prisma-accessing API request is tracked (GET and POST alike — reads are
 * still touching the file that is about to be replaced), and the counter is
 * decremented exactly once per request. Only two request classes are never
 * tracked: GET /api/health (touches no database at all) and the initiating
 * restore request (Correction A exemption, narrowly scoped to that one
 * route pattern — not the whole backup API).
 *
 * Webhooks during a restore (Correction C): returning 503 alone is NOT a
 * reliable spool for OpenWA, so signature-verified events are additionally
 * written to a durable on-disk spool (fsync) and replayed once the guard
 * releases. Why 503 alone fails for OpenWA (researched against the vendor
 * docs, 2026-12):
 * - docs.open-wa.org/guides/webhooks: on a non-2xx response, timeout or
 *   network error, delivery is retried until `retryCount` TOTAL attempts
 *   (default 3 = 1 attempt + 2 retries), exponential backoff 5/10/20/40s,
 *   `retryCount` range 0-5 where 0 or 1 means no retry. Worst-case retry
 *   window is ~15-75 seconds.
 * - openwa.dev (v5 `@open-wa/integration-webhook`): retries default to 3
 *   AFTER the first attempt (1s/2s/4s backoff); durability is disabled by
 *   default and the in-memory queue is lost on process restart.
 * A restore may block writers for up to the 120s drain timeout plus the swap,
 * which exceeds OpenWA's entire retry window: the event would be dropped by
 * retries exhausting (or by a restart wiping the in-memory queue) and never
 * reappear. Meta Cloud API retries are reliable (~24h), which is why 503
 * alone sufficed there historically — but the spool is provider-agnostic and
 * is applied to both. The 503 is still returned after spooling: it is the
 * correct "retryable, nothing processed yet" signal for Meta, and for OpenWA
 * it simply costs one duplicate copy that replay deduplicates by strongest
 * evidence (processWebhookEvents is idempotent).
 */

export type RestoreGuardState = 'IDLE' | 'PREPARING' | 'RESTORING' | 'BLOCKED';

export class RestoreInProgressError extends Error {
  readonly code = 'RESTORE_IN_PROGRESS';
  readonly status = 503;
  readonly restoreId: string | null;

  constructor(restoreId: string | null = null) {
    super('Database restore in progress. Please retry.');
    this.name = 'RestoreInProgressError';
    this.restoreId = restoreId;
  }
}

let state: RestoreGuardState = 'IDLE';
let activeRestoreId: string | null = null;
let activeWriters = 0;

export function getRestoreGuardState(): {
  state: RestoreGuardState;
  restoreId: string | null;
  activeWriters: number;
} {
  return { state, restoreId: activeRestoreId, activeWriters };
}

export function getActiveRestoreId(): string | null {
  return activeRestoreId;
}

export function getActiveWriterCount(): number {
  return activeWriters;
}

/** True while any restore phase (or the latched BLOCKED state) owns the database. */
export function isRestoreActive(): boolean {
  return state !== 'IDLE';
}

/**
 * Claims the guard for a restore (IDLE -> PREPARING). Synchronous on purpose:
 * flipping state before any await means a second restore interleaving cannot
 * slip between the check and the assignment. Throws RestoreInProgressError
 * when a restore is already active (including the BLOCKED latch).
 */
export function beginRestore(restoreId: string): string {
  if (state !== 'IDLE') {
    throw new RestoreInProgressError(activeRestoreId);
  }
  state = 'PREPARING';
  activeRestoreId = restoreId;
  return restoreId;
}

/** PREPARING -> RESTORING, once writers are paused and drained. No-op otherwise. */
export function enterRestoringPhase(restoreId?: string): void {
  if (state !== 'PREPARING') return;
  if (restoreId !== undefined && activeRestoreId !== restoreId) return;
  state = 'RESTORING';
}

/**
 * Releases the guard back to IDLE, but only for the restore that owns it
 * (compare-and-clear): a stale failure path must never clear a newer
 * restore's claim. Never releases the BLOCKED latch — a blocked restore is
 * cleared only by manual recovery (marker removal + restart/clear).
 */
export function releaseRestore(restoreId: string): boolean {
  if (state === 'BLOCKED') return false;
  if (activeRestoreId !== restoreId) return false;
  state = 'IDLE';
  activeRestoreId = null;
  return true;
}

/**
 * Latches the guard BLOCKED: the database may be half-restored, so every
 * writer stays off until manual filesystem recovery. Idempotent; an explicit
 * restoreId wins as the latched identity.
 */
export function latchBlockedRestore(restoreId?: string | null): void {
  state = 'BLOCKED';
  if (restoreId !== undefined && restoreId !== null) {
    activeRestoreId = restoreId;
  }
}

/** Clears a BLOCKED latch back to IDLE. Only valid after manual marker removal. */
export function clearBlockedRestore(): void {
  if (state !== 'BLOCKED') return;
  state = 'IDLE';
  activeRestoreId = null;
}

/** Test-only: reset the restore guard to IDLE state. */
export function resetRestoreGuardForTest(): void {
  state = 'IDLE';
  activeRestoreId = null;
  activeWriters = 0;
}

/**
 * Startup reconciliation: when a pending-restore marker exists on disk the
 * previous process died (or rolled back incompletely) mid-restore, so the
 * guard starts latched BLOCKED and worker/scheduler must not resume.
 * Returns true when the guard was latched.
 */
export function initializeRestoreGuard(pendingRestoreId: string | null): boolean {
  if (pendingRestoreId) {
    latchBlockedRestore(pendingRestoreId);
    return true;
  }
  return state === 'BLOCKED';
}

/** Throws RestoreInProgressError while a restore (or BLOCKED latch) is active. */
export function assertNotRestoring(): void {
  if (isRestoreActive()) {
    throw new RestoreInProgressError(activeRestoreId);
  }
}

/**
 * Counts one admitted writer. Returns an exactly-once release function: the
 * HTTP middleware wires it to finish/close events, and calling it more than
 * once (e.g. both finish and close firing) decrements only once.
 */
export function trackActiveRequest(): () => void {
  activeWriters += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeWriters = Math.max(0, activeWriters - 1);
  };
}

export interface WaitForDrainOptions {
  timeoutMs: number;
  pollMs?: number;
  /** Injectable in-flight counter for tests; defaults to the singleton Prisma. */
  inFlightCount?: () => Promise<number>;
}

/**
 * Waits until every admitted writer has finished AND no provider request is
 * in flight. Throws BackupError('RESTORE_DRAIN_TIMEOUT', 503) when the
 * deadline passes first — the caller must then abort the restore BEFORE any
 * journal/swap step so the live database stays untouched.
 */
export async function waitForDrain(options: WaitForDrainOptions): Promise<void> {
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + options.timeoutMs;

  for (;;) {
    const inFlight = options.inFlightCount
      ? await options.inFlightCount()
      : await prisma.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } });

    if (activeWriters === 0 && inFlight === 0) return;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new BackupError(
        'RESTORE_DRAIN_TIMEOUT',
        `Timed out after ${options.timeoutMs}ms waiting for writers to drain before restore (activeWriters=${activeWriters}, inFlight=${inFlight})`,
        503,
        { stage: 'drain', timeoutMs: options.timeoutMs, activeWriters, inFlightCount: inFlight },
      );
    }

    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remainingMs)));
  }
}

// ---------------------------------------------------------------------------
// Durable webhook spool (Correction C)
// ---------------------------------------------------------------------------

export type RestoreSpoolSource = 'meta' | 'openwa';

interface SpoolRecord {
  spooledAt: string;
  source: RestoreSpoolSource;
  event: {
    providerMessageId: string;
    status: string;
    recipientPhone?: string;
    errorCode?: string;
    errorMessage?: string;
    timestamp?: string;
  };
}

export function restoreSpoolPath(): string {
  return path.join(resolveBackupDirectory(), '.restore-webhook-spool.jsonl');
}

/**
 * Appends one SIGNATURE-VERIFIED webhook event to the durable spool and
 * fsyncs it before returning. Callers must verify the provider signature
 * first — unauthenticated payloads are never spooled. Synchronous on purpose:
 * the append+fsync completes before the controller answers 503, so an
 * acknowledged-as-spooled event survives a crash.
 */
export function spoolWebhookEventDuringRestore(
  source: RestoreSpoolSource,
  event: NormalizedWebhookEvent,
): void {
  const spoolPath = restoreSpoolPath();
  fs.mkdirSync(path.dirname(spoolPath), { recursive: true });

  const record: SpoolRecord = {
    spooledAt: new Date().toISOString(),
    source,
    event: {
      providerMessageId: event.providerMessageId,
      status: event.status,
      ...(event.recipientPhone ? { recipientPhone: event.recipientPhone } : {}),
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
      ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
      ...(event.timestamp instanceof Date
        ? { timestamp: event.timestamp.toISOString() }
        : {}),
    },
  };

  const fd = fs.openSync(spoolPath, 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(record)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const SPOOLABLE_STATUSES: readonly WhatsAppWebhookStatus[] = ['SENT', 'DELIVERED', 'READ', 'FAILED'];

/**
 * Replays spooled webhook events into the (restored) database via the normal
 * processWebhookEvents path — strongest-evidence rules apply exactly as for a
 * live webhook, and unknown-message events are durably stored for later
 * reconciliation instead of dropped. No-op (returns 0) while the guard is
 * active, so a worker-cycle sweep can never write mid-restore.
 *
 * Lines whose processing reports failure are kept in the spool for the next
 * sweep; malformed lines are logged and dropped (they can never be parsed
 * into evidence). The spool file is removed when fully drained. Rewriting
 * goes through a temp file + rename so a crash mid-rewrite cannot truncate
 * the kept lines.
 */
export async function replayRestoreSpool(): Promise<number> {
  if (isRestoreActive()) return 0;

  const spoolPath = restoreSpoolPath();
  if (!fs.existsSync(spoolPath)) return 0;

  const lines = fs
    .readFileSync(spoolPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);

  const kept: string[] = [];
  let replayed = 0;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      console.error('[restore-guard] Dropping malformed webhook spool line');
      continue;
    }

    const raw = (parsed as { event?: Record<string, unknown> } | null)?.event;
    const providerMessageId = typeof raw?.providerMessageId === 'string' ? raw.providerMessageId : null;
    const status = typeof raw?.status === 'string' ? raw.status : null;
    if (
      !raw ||
      !providerMessageId ||
      !status ||
      !(SPOOLABLE_STATUSES as readonly string[]).includes(status)
    ) {
      console.error('[restore-guard] Dropping invalid webhook spool record (missing providerMessageId/status)');
      continue;
    }

    const event: NormalizedWebhookEvent = {
      providerMessageId,
      status: status as WhatsAppWebhookStatus,
      recipientPhone: typeof raw.recipientPhone === 'string' ? raw.recipientPhone : undefined,
      timestamp: typeof raw.timestamp === 'string' ? new Date(raw.timestamp) : undefined,
      errorCode: typeof raw.errorCode === 'string' ? raw.errorCode : undefined,
      errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage : undefined,
    };

    const results = await processWebhookEvents([event]);
    if (results.some((result) => !result.success)) {
      kept.push(line);
    } else {
      replayed += 1;
    }
  }

  if (kept.length === 0) {
    try {
      fs.unlinkSync(spoolPath);
    } catch {
      // already gone — nothing to clean up
    }
  } else {
    const tmpPath = `${spoolPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, `${kept.join('\n')}\n`, 'utf8');
    fs.renameSync(tmpPath, spoolPath);
  }

  return replayed;
}
