import { PrismaClient } from '@prisma/client';
import { ExecutionDeliveryService } from './executionDelivery.service';
import { CampaignProtectionService } from './campaignProtection.service';
import {
  ExecutionStatus,
  markExecutionCompleted,
  markExecutionFailed,
  markExecutionRunning,
  validateTransition,
} from '../utils/campaignExecution.util';
import { RecipientStatus } from '../utils/recipientStateMachine';
import { isExecutionDeadlinePassed } from '../utils/istDeadline.util';
import { executeRecoveryProbe, claimRecoveryProbe } from './cooldown.service';
import {
  getGlobalStop,
  settleGlobalStopIfComplete,
  settleInFlightInTx,
} from './globalStop.service';
import { reconcileUnmatchedWebhookEvents } from './whatsapp/whatsappWebhook.service';

/**
 * Recipient statuses that mean "delivery is still in flight". A parent
 * CampaignExecution must never be finalized while any of its recipients is in
 * one of these states. A recipient waiting for a scheduled retry counts as
 * in-flight (its status is PENDING with a future nextAttemptAt), so a retry
 * always keeps the execution open.
 */
const IN_FLIGHT_RECIPIENT_STATUSES: RecipientStatus[] = ['PENDING', 'SENDING', 'RUNNING'];

/**
 * Recipient statuses that mean delivery reached a final outcome. SENT is
 * terminal for the worker; the webhook may later refine it to DELIVERED/READ.
 * UNCERTAIN is deliberately excluded: its outcome is unresolved and requires
 * operator reconciliation before the parent execution can be finalized.
 */
const TERMINAL_RECIPIENT_STATUSES: RecipientStatus[] = [
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
  'EXPIRED',
];

export interface WorkerResult {
  processed: number;
  sent: number;
  failed: number;
  skipped: number;
  executionCompleted: number;
  executionFailed: number;
  recovered: number;
  retriesScheduled: number;
  paused: number;
}

export interface ExecutionQueueWorkerOptions {
  prisma: PrismaClient;
  pollIntervalMs?: number;
  /**
   * Test seam for deterministic time. Production defaults to the real clock.
   */
  clock?: () => Date;
}

export class ExecutionQueueWorker {
  private interval: NodeJS.Timeout | null = null;
  private running = false;
  private processing = false;
  private shuttingDown = false;
  private readonly prisma: PrismaClient;
  private readonly pollIntervalMs: number;
  private readonly clock: () => Date;

  constructor(options: ExecutionQueueWorkerOptions) {
    this.prisma = options.prisma;
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.clock = options.clock ?? (() => new Date());
  }

  start(): void {
    if (this.running) return;
    // A restart MUST clear the shutdown latch. Without this, start() after a
    // stop() (the backup-restore resume path in index.ts does exactly that)
    // would recreate the interval and report isRunning() === true while every
    // tick() short-circuits on the stale shuttingDown flag, so the worker would
    // silently never poll again. Mirrors CampaignSchedulerService.start().
    this.shuttingDown = false;
    this.running = true;
    this.interval = setInterval(() => {
      this.tick().catch((e) => console.error('Worker tick error:', e));
    }, this.pollIntervalMs);
    this.tick().catch((e) => console.error('Worker initial tick error:', e));
  }

  /**
   * Stops the polling loop and waits for an in-flight cycle to finish.
   *
   * Idempotent and safe to call when never started or already stopped. Clears
   * `running` so isRunning() reflects the real state instead of staying true
   * for the lifetime of the process. Mirrors
   * CampaignSchedulerService.stop().
   */
  async stop(): Promise<void> {
    this.shuttingDown = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    while (this.processing) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.running = false;
  }

  private async tick(): Promise<void> {
    if (this.shuttingDown || this.processing) return;
    await this.processCycle();
  }

  async processCycle(): Promise<WorkerResult> {
    if (this.shuttingDown) {
      // A stopped worker must not perform delivery work, even if a cycle is
      // requested directly. This makes stop() authoritative: nothing is sent
      // while the worker is paused (for example during a backup restore).
      // A worker that was never started has shuttingDown === false, so explicit
      // single-cycle callers (scheduler handoff, tests) are unaffected.
      return { processed: 0, sent: 0, failed: 0, skipped: 0, executionCompleted: 0, executionFailed: 0, recovered: 0, retriesScheduled: 0, paused: 0 };
    }
    if (this.processing) return { processed: 0, sent: 0, failed: 0, skipped: 0, executionCompleted: 0, executionFailed: 0, recovered: 0, retriesScheduled: 0, paused: 0 };
    this.processing = true;

    const result: WorkerResult = { processed: 0, sent: 0, failed: 0, skipped: 0, executionCompleted: 0, executionFailed: 0, recovered: 0, retriesScheduled: 0, paused: 0 };

    try {
      await this.recoverStaleInFlight();
      result.recovered = this._recoveredCount;

      // Periodic reconciliation of durable unmatched webhook events (no provider
      // sends; idempotent; preserves contradictory-evidence safeguards and never
      // overwrites stronger/newer delivery evidence). Uses the worker's injected
      // client, so it works against the disposable test DB and the real one.
      try {
        const reconciledEvents = await reconcileUnmatchedWebhookEvents(undefined, this.prisma);
        if (reconciledEvents > 0) {
          console.log(`Reconciled ${reconciledEvents} stored unmatched webhook event(s).`);
        }
      } catch (error) {
        console.error('Unmatched webhook reconciliation error:', error instanceof Error ? error.message : error);
      }

      // Read Global STOP once for this cycle. When active, skip the circuit
      // breaker recovery probe (a verifyConnection provider call) and gate every
      // batch below before its session-health verify / claim / send. Any provider
      // call already in flight is allowed to settle.
      const cycleStop = await getGlobalStop(this.prisma);

      // Execute circuit breaker recovery probe if eligible, after the
      // crash-recovery / safety gates, so the probe itself re-verifies
      // ownership and guards before calling verifyConnection(). Skipped while
      // Global STOP is active (no provider calls under STOP).
      if (!cycleStop.active) {
        try {
          const claimResult = await claimRecoveryProbe('execution-queue-worker', this.prisma);
          if (claimResult.claimed && claimResult.probeOwner && claimResult.probeEpoch !== undefined) {
            const probeResult = await executeRecoveryProbe(claimResult.probeOwner, claimResult.probeEpoch, this.prisma);
            if (probeResult.result.accepted) {
              console.log(`Circuit breaker recovery probe completed: ${probeResult.result.newState}`);
            }
          }
        } catch (error) {
          console.error('Circuit breaker recovery probe error:', error);
        }
      }

      const now = this.clock();
      const pending = await this.prisma.campaignExecutionRecipient.findMany({
        where: {
          status: 'PENDING',
          OR: [
            { nextAttemptAt: null },
            { nextAttemptAt: { lte: now } },
          ],
          execution: {
            // RUNNING parents are dispatched normally. PENDING parents whose
            // scheduledAt is due are promoted to RUNNING by
            // ensureExecutionRunning below, which is the production path for
            // fresh scheduler/manual/rerun snapshots. PAUSED/STOPPED/CANCELLED/
            // COMPLETED/FAILED stay excluded; future-scheduled PENDING rows are
            // excluded by scheduledAt <= now.
            status: { in: ['RUNNING', 'PENDING'] },
            scheduledAt: { lte: now },
          },
        },
        include: {
          execution: {
            select: {
              id: true,
              status: true,
              scheduledAt: true,
              startedAt: true,
              scheduleId: true,
            },
          },
        },
      });

      // Group recipients by execution so the session health check runs once per
      // execution batch, before any recipient in that batch is sent.
      const executionsToProcess = new Map<string, typeof pending>();
      for (const recipient of pending) {
        const execRecipients = executionsToProcess.get(recipient.executionId) || [];
        execRecipients.push(recipient);
        executionsToProcess.set(recipient.executionId, execRecipients);
      }

      for (const [executionId, recipients] of executionsToProcess) {
        if (this.shuttingDown) break;

        // Global STOP gate (re-read per batch): checked BEFORE the session-health
        // verify and before any claim/send. When active, skip the batch entirely
        // — no verifyConnection provider call, no claim, no send. Any provider
        // call already in flight is allowed to settle. (Fix B: STOP ordering.)
        const batchStop = await getGlobalStop(this.prisma);
        if (batchStop.active) {
          result.skipped += recipients.length;
          continue;
        }

        // Same-day IST deadline: check before claiming this batch. The anchor
        // is the execution's original startedAt date (or scheduledAt when it
        // has not started), so pause/resume and later cycles cannot extend it.
        // Expired batches are skipped, not finalised, and their recipients
        // remain PENDING for operator action.
        const batchExecution = recipients[0]?.execution;
        if (batchExecution && isExecutionDeadlinePassed(batchExecution, now)) {
          result.skipped += recipients.length;
          continue;
        }

        // Promote a freshly created PENDING execution to RUNNING exactly once,
        // through the shared status-scoped transition. The atomic recipient
        // claim below still prevents a second worker from dispatching the same
        // batch; if this execution is not RUNNING/PENDING (race, pause, cancel,
        // terminal state) the whole batch is skipped rather than sent.
        const batchStatus = batchExecution?.status as ExecutionStatus | undefined;
        if (!(await this.ensureExecutionRunning(executionId, batchStatus))) {
          result.skipped += recipients.length;
          continue;
        }

        // Check the WhatsApp session before processing this execution's batch.
        // An unhealthy session pauses the execution instead of resuming it
        // automatically — a healthy session alone never auto-resumes a PAUSED
        // execution (PAUSED executions are excluded from the selection above).
        const sessionHealth = await CampaignProtectionService.checkSessionBeforeBatch(executionId, this.prisma);
        if (!sessionHealth.healthy) {
          const protectionResult = await CampaignProtectionService.onSessionError(executionId, {
            code: 'WHATSAPP_PROVIDER_UNAVAILABLE',
            message: sessionHealth.message,
            httpStatus: sessionHealth.httpStatus,
          }, this.prisma);
          if (protectionResult.paused) {
            result.paused += recipients.length;
            continue;
          }
        }

        for (let recipientIndex = 0; recipientIndex < recipients.length; recipientIndex++) {
          const recipient = recipients[recipientIndex];
          if (this.shuttingDown) break;

          // Defensive delivery-boundary gate (NOT_DUE_BELOW). The query above
          // already filters future executions, but the send decision is repeated
          // here, immediately before the adapter is invoked, so a clock change
          // or a concurrently created future execution can never leak an early
          // send. Waiting is not a failure: the row keeps its PENDING status,
          // its nextAttemptAt is left untouched, attemptCount is not incremented
          // and no retry is consumed — the next normal poll re-evaluates.
          if (recipient.execution.scheduledAt.getTime() > this.clock().getTime()) {
            result.skipped++;
            continue;
          }

          // Re-read the parent immediately before every provider send, including
          // the deadline anchor fields. A prior recipient may have caused the
          // execution to be paused or cancelled while this batch was running.
          // Never rely only on the status captured by the initial query.
          const freshExecution = await this.prisma.campaignExecution.findUnique({
            where: { id: recipient.executionId },
            select: {
              status: true,
              scheduledAt: true,
              startedAt: true,
              scheduleId: true,
            },
          });
          if (!freshExecution || freshExecution.status !== 'RUNNING') {
            // Count this recipient and all remaining members of the batch as
            // skipped; do not call the provider after the parent leaves RUNNING.
            result.skipped += recipients.length - recipientIndex;
            break;
          }

          // Re-check the immutable same-day IST deadline immediately before the
          // provider call. If it has passed, stop this batch: remaining rows
          // stay PENDING, no attempt/retry is consumed, and the next cycle also
          // skips the execution, so there is no next-day carryover.
          if (isExecutionDeadlinePassed(freshExecution, this.clock())) {
            result.skipped += recipients.length - recipientIndex;
            break;
          }

          // Global STOP re-check immediately before claiming/sending this
          // recipient: if STOP became active mid-batch, stop this batch — no
          // claim and no send for this or any remaining recipient. (Fix B)
          const stopNow = await getGlobalStop(this.prisma);
          if (stopNow.active) {
            result.skipped += recipients.length - recipientIndex;
            break;
          }

          try {
            const deliveryService = new ExecutionDeliveryService(this.prisma);
            const execRecipientId = `${recipient.executionId}:${recipient.recipientId}`;
            const sendResult = await deliveryService.sendExecutionRecipient(execRecipientId);
            result.processed++;

            if (sendResult.success) {
              result.sent++;
            } else if (sendResult.retryScheduled) {
              result.retriesScheduled++;
            } else {
              result.failed++;
              // A non-configuration provider/session error may warrant pausing
              // the execution so remaining recipients are not hammered against
              // a dead or misconfigured session.
              if (sendResult.errorCode && sendResult.errorCode !== 'WHATSAPP_CONFIGURATION_INVALID') {
                const protectionResult = await CampaignProtectionService.onSessionError(recipient.executionId, {
                  code: sendResult.errorCode,
                  message: sendResult.errorMessage || 'Unknown error',
                  httpStatus: sendResult.metaError?.httpStatus,
                }, this.prisma);
                if (protectionResult.paused) {
                  result.paused++;
                }
              }
            }

            const execStatus = await this.updateExecutionStatus(recipient.executionId);
            if (execStatus === 'COMPLETED') result.executionCompleted++;
            if (execStatus === 'FAILED') result.executionFailed++;

            // Some provider/session failures explicitly require the rest of
            // this batch to stop, even if the parent status has not yet changed.
            if (sendResult.stopBatch) break;
          } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code === 'AMBIGUOUS' || code === 'RECIPIENT_INELIGIBLE') {
              // Safety-critical gate throw: stop the current batch. No
              // subsequent recipient in this batch may be claimed or sent.
              // The AMBIGUOUS recipient itself was not sent (claim threw before
              // the provider call) and its transaction rolled back unchanged.
              result.failed++;
              result.processed++;
              try {
                const execStatus = await this.updateExecutionStatus(recipient.executionId);
                if (execStatus === 'FAILED') result.executionFailed++;
              } catch { }
              break;
            }
            result.failed++;
            result.processed++;
            try {
              const execStatus = await this.updateExecutionStatus(recipient.executionId);
              if (execStatus === 'FAILED') result.executionFailed++;
            } catch { }
          }
        }
      }

      // Reconcile executions whose recipients are all terminal but whose parent
      // row was never finalized (e.g. the worker was interrupted between the
      // last delivery and the aggregate update, or a row created before the
      // PENDING -> RUNNING transition existed). Executions that still have
      // PENDING/SENDING/RUNNING recipients - including retry-scheduled ones -
      // are never touched here, so retries cannot finalize a parent prematurely.
      const reconciled = await this.finalizeTerminalExecutions();
      result.executionCompleted += reconciled.completed;
      result.executionFailed += reconciled.failed;
    } finally {
      this.processing = false;
    }

    return result;
  }

  private _recoveredCount = 0;

  /**
   * How long a recipient may sit in RUNNING before it is treated as abandoned.
   *
   * A RUNNING row means "a worker process is inside the provider send right
   * now". After a crash/restart that marker is stale and the row would
   * otherwise never be picked up again, because the worker's selection query
   * only looks at PENDING rows — the delivery would be silently lost and the
   * parent execution would stay RUNNING forever.
   *
   * The threshold must comfortably exceed the worst-case duration of a real
   * provider call, so a genuinely in-flight send on a healthy worker is never
   * stolen and double-sent. It is deliberately generous.
   */
  private static readonly STALE_IN_FLIGHT_MS = 10 * 60 * 1000;

  /**
   * Returns recipients stuck in SENDING or legacy RUNNING that no live worker
   * can still be working on: either the parent execution was CANCELLED (nothing
   * will ever deliver it), or the row has been in-flight for longer than the
   * staleness threshold (the owning process crashed).
   *
   * A real process crash must leave the recipient UNCERTAIN — the outcome is
   * unknown, so it must never be silently reset to PENDING (which would cause a
   * possible double-send if the provider already accepted it) and never left
   * permanently stuck in SENDING/RUNNING. UNCERTAIN requires operator
   * reconciliation before any re-send.
   *
   * The update is conditional (`where: { status: recipient.status }`) so a live
   * send that is genuinely in progress is never overwritten: if another process
   * already moved the row, the update matches zero rows and is skipped.
   */
  async recoverStaleInFlight(now: Date = new Date()): Promise<number> {
    const staleBefore = new Date(now.getTime() - ExecutionQueueWorker.STALE_IN_FLIGHT_MS);
    const stale = await this.prisma.campaignExecutionRecipient.findMany({
      where: {
        status: { in: ['RUNNING', 'SENDING'] },
        OR: [
          // Abandoned mid-flight: parent is still active but the row has not
          // been touched for longer than a legitimate send can take.
          { execution: { status: { not: 'CANCELLED' } }, updatedAt: { lte: staleBefore } },
          // Cancelled parent: never deliverable, recover immediately.
          { execution: { status: 'CANCELLED' } },
        ],
      },
      include: { execution: { select: { id: true, status: true } } },
    });

    let recovered = 0;
    for (const recipient of stale) {
      const changed = await this.prisma.$transaction(async (tx) => {
        // Settle the corresponding in-flight request IN_FLIGHT -> AMBIGUOUS with a
        // conditional update. settleInFlightInTx also reconciles the global STOP
        // (STOPPING -> STOPPED) when this was the last in-flight request, all
        // atomically in this transaction. Delivery claims are intentionally left
        // intact (claim retention prevents any later re-delivery).
        await settleInFlightInTx(tx, recipient.executionId, recipient.recipientId, 'AMBIGUOUS', ['IN_FLIGHT']);

        // Conditional update: only move the row if it is still in the status we
        // observed. A concurrent live send that already advanced the row will
        // not match, so we never overwrite a live send.
        const updated = await tx.campaignExecutionRecipient.updateMany({
          where: {
            executionId: recipient.executionId,
            recipientId: recipient.recipientId,
            status: recipient.status,
          },
          data: {
            status: 'UNCERTAIN',
            errorCode: 'STALE_IN_FLIGHT',
            errorMessage:
              recipient.execution?.status === 'CANCELLED'
                ? `Moved to UNCERTAIN from stale ${recipient.status} due to cancelled execution`
                : `Moved to UNCERTAIN from stale ${recipient.status} after restart (outcome unknown)`,
            nextAttemptAt: null,
          },
        });
        return updated.count > 0;
      });
      if (changed) recovered++;
    }

    // Backstop: reconcile a STOPPING global stop left with zero in-flight (e.g.
    // a restart where nothing is stale) so it reaches STOPPED. Uses the worker's
    // injected client; non-creating and a no-op when nothing is STOPPING.
    await settleGlobalStopIfComplete(this.prisma);

    this._recoveredCount = recovered;
    return recovered;
  }

  /**
   * Reconciles the parent CampaignExecution with the aggregate state of its
   * recipients.
   *
   * Rules (existing lifecycle semantics preserved):
   *  - any recipient still PENDING/RUNNING (including retry-scheduled) ->
   *    the execution is in progress: transition the parent to RUNNING when it
   *    is still PENDING, and finalize nothing.
   *  - all recipients terminal with at least one FAILED -> RUNNING -> FAILED.
   *  - all recipients terminal and none FAILED -> RUNNING -> COMPLETED.
   *  - already terminal parents (COMPLETED/FAILED/CANCELLED) are left as-is.
   *
   * Returns the new execution status when it was finalized, otherwise null.
   */
  private async updateExecutionStatus(executionId: string): Promise<ExecutionStatus | null> {
    const recipients = await this.prisma.campaignExecutionRecipient.findMany({
      where: { executionId },
      select: { status: true },
    });

    if (recipients.length === 0) return null;

    const execution = await this.prisma.campaignExecution.findUnique({
      where: { id: executionId },
      select: { status: true },
    });

    if (!execution) return null;

    const currentStatus = execution.status as ExecutionStatus;

    // UNCERTAIN is not a terminal outcome. Keep the parent unresolved until an
    // operator reconciles the recipient; never count it as success or failure.
    if (recipients.some((r) => r.status === 'UNCERTAIN')) return null;

    const stillInFlight = recipients.some((r) =>
      IN_FLIGHT_RECIPIENT_STATUSES.includes(r.status as RecipientStatus)
    );

    if (stillInFlight) {
      // Delivery is in progress for at least one recipient: reflect that on the
      // parent, but never finalize it.
      await this.ensureExecutionRunning(executionId, currentStatus);
      return null;
    }

    const allTerminal = recipients.every((r) =>
      TERMINAL_RECIPIENT_STATUSES.includes(r.status as RecipientStatus)
    );

    if (!allTerminal) return null;

    // A parent may only reach a terminal status from RUNNING, so a parent that
    // is still PENDING must transition PENDING -> RUNNING first.
    const runnable = await this.ensureExecutionRunning(executionId, currentStatus);
    if (!runnable) return null;

    const anyFailed = recipients.some((r) => r.status === 'FAILED');

    try {
      if (anyFailed) {
        await markExecutionFailed(this.prisma, executionId, 'One or more recipients failed permanently');
        return 'FAILED';
      }
      await markExecutionCompleted(this.prisma, executionId);
      return 'COMPLETED';
    } catch {
      // A concurrent transition already finalized (or moved) this execution.
      return null;
    }
  }

  /**
   * Ensures the parent execution is RUNNING, performing the legal
   * PENDING -> RUNNING transition through the shared execution utility when
   * needed. Returns true when the execution is (now) RUNNING, false when it
   * cannot or should not be moved (terminal state, missing row, race).
   */
  private async ensureExecutionRunning(
    executionId: string,
    knownStatus?: ExecutionStatus
  ): Promise<boolean> {
    let currentStatus = knownStatus;

    if (!currentStatus) {
      const execution = await this.prisma.campaignExecution.findUnique({
        where: { id: executionId },
        select: { status: true },
      });
      if (!execution) return false;
      currentStatus = execution.status as ExecutionStatus;
    }

    if (currentStatus === 'RUNNING') return true;
    if (currentStatus !== 'PENDING') return false;

    const validation = validateTransition(currentStatus, 'RUNNING');
    if (!validation.ok) return false;

    try {
      await markExecutionRunning(this.prisma, executionId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Repairs executions whose recipients are all terminal but whose parent row
   * was never finalized. Only executions that still have at least one recipient
   * and no recipient left in PENDING/RUNNING are considered, so a recipient
   * scheduled for retry always keeps its execution open.
   */
  async finalizeTerminalExecutions(): Promise<{ completed: number; failed: number }> {
    const candidates = await this.prisma.campaignExecution.findMany({
      where: {
        status: { in: ['PENDING', 'RUNNING'] },
        recipients: {
          some: {},
          // UNCERTAIN requires explicit reconciliation and must keep the parent
          // execution out of automatic terminal finalization.
          none: { status: { in: [...IN_FLIGHT_RECIPIENT_STATUSES, 'UNCERTAIN'] } },
        },
      },
      select: { id: true },
    });

    let completed = 0;
    let failed = 0;

    for (const candidate of candidates) {
      const outcome = await this.updateExecutionStatus(candidate.id);
      if (outcome === 'COMPLETED') completed++;
      if (outcome === 'FAILED') failed++;
    }

    return { completed, failed };
  }

  /**
   * True only while the polling loop is genuinely active.
   *
   * `running` is set by start() and cleared by stop(), so a stopped worker
   * reports false instead of staying true for the lifetime of the process.
   * (Settings diagnostics surface this as `workerState`.)
   */
  isRunning(): boolean {
    return this.running;
  }

  isProcessing(): boolean {
    return this.processing;
  }
}
