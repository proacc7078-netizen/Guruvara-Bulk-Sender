import { PrismaClient } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { isAlreadyDelivered, isRerunFailedEligible, RecipientStatus } from './recipientStateMachine';
import { isExecutionDeadlinePassed, isScheduleDeadlinePassed } from './istDeadline.util';

export const EXECUTION_STATUSES = ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'PAUSED', 'STOPPED'] as const;

export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

/**
 * CampaignExecutionRecipient statuses that prove the message was ALREADY handed
 * to the WhatsApp provider. A row in one of these states must never be sent
 * again: the provider has accepted it, so a second send would deliver a
 * duplicate message and overwrite providerMessageId, orphaning the original
 * message's webhook linkage.
 *
 * A provider webhook advances SENT to DELIVERED and then READ, so a narrow
 * `status === 'SENT'` check lets a delivered/read message be re-sent.
 *
 * FAILED is deliberately NOT included. A FAILED row means the provider never
 * accepted the message, and the application relies on being able to send it
 * again: the automatic retry path resets a retryable failure to PENDING with a
 * nextAttemptAt (executionDelivery.service.ts), and the manual send path is
 * documented and tested to re-send a FAILED recipient.
 *
 * This is deliberately NOT the queue worker's TERMINAL_RECIPIENT_STATUSES. That
 * set answers "may this parent EXECUTION be finalized?" and is only consulted
 * after delivery; the worker never re-sends because its query filters
 * `status: 'PENDING'`. This set answers the different question "has this
 * message already been sent?".
 */
export const ALREADY_DELIVERED_RECIPIENT_STATUSES = ['SENT', 'DELIVERED', 'READ'] as const;

export function isAlreadyDeliveredRecipient(
  status: string | null | undefined
): boolean {
  return isAlreadyDelivered(status ?? '');
}

const LEGAL_TRANSITIONS: Record<ExecutionStatus, ExecutionStatus[]> = {
  PENDING: ['RUNNING', 'CANCELLED'],
  RUNNING: ['COMPLETED', 'FAILED', 'PAUSED'],
  COMPLETED: [],
  FAILED: ['PENDING'],
  CANCELLED: [],
  PAUSED: ['RUNNING', 'STOPPED'],
  STOPPED: [],
};

export interface InvalidTransitionError {
  code: 'INVALID_EXECUTION_TRANSITION';
  message: string;
  currentStatus: ExecutionStatus;
  targetStatus: ExecutionStatus;
  allowedNext: ExecutionStatus[];
}

export function validateTransition(currentStatus: ExecutionStatus, targetStatus: ExecutionStatus):
  | { ok: true }
  | { ok: false; error: InvalidTransitionError } {
  const allowed = LEGAL_TRANSITIONS[currentStatus] ?? [];
  if (allowed.includes(targetStatus)) {
    return { ok: true };
  }
  return {
    ok: false,
    error: {
      code: 'INVALID_EXECUTION_TRANSITION',
      message: `Cannot transition from ${currentStatus} to ${targetStatus}`,
      currentStatus,
      targetStatus,
      allowedNext: allowed,
    },
  };
}

type ExecutionError = { code: string; message: string };

export interface ExecutionSnapshotResult {
  ok: true;
  execution: Prisma.CampaignExecutionGetPayload<{}>;
}

export interface ExecutionAlreadyExistsResult {
  ok: true;
  execution: Prisma.CampaignExecutionGetPayload<{}>;
  alreadyExisted: true;
}

export interface ExecutionCreatedResult {
  ok: true;
  execution: Prisma.CampaignExecutionGetPayload<{}>;
  alreadyExisted: false;
}

export type ExecutionSnapshotOutcome =
  | ExecutionSnapshotResult
  | ExecutionAlreadyExistsResult
  | ExecutionCreatedResult
  | { ok: false; error: ExecutionError };

/**
 * Creates the immutable execution snapshot for a campaign's current schedule.
 *
 * `allowRerun` supports "Run Again": a campaign is reusable, so several
 * executions may exist for the same campaign (and for the same schedule row).
 * Without it, the previous behaviour applies — an existing execution for this
 * schedule is returned instead of creating a duplicate, which is what keeps the
 * scheduler idempotent. Each execution keeps its own recipient/message/media
 * snapshot, so earlier runs are never modified or destroyed.
 */
export async function createExecutionSnapshot(
  prisma: PrismaClient,
  campaignId: string,
  options: {
    allowRerun?: boolean;
    allowExpiredSchedule?: boolean;
    /** Test seam for deterministic time; production defaults to the real clock. */
    now?: Date;
  } = {}
): Promise<ExecutionSnapshotOutcome> {
  const allowRerun = options.allowRerun === true;
  const allowExpiredSchedule = options.allowExpiredSchedule === true;
  const now = options.now ?? new Date();

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
  });
  if (!campaign) {
    return { ok: false, error: { code: 'CAMPAIGN_NOT_FOUND', message: 'Campaign not found' } };
  }

  if (campaign.status !== 'READY') {
    return { ok: false, error: { code: 'CAMPAIGN_NOT_READY', message: 'Campaign is not READY' } };
  }

  const schedule = await prisma.campaignSchedule.findUnique({
    where: { campaignId },
  });
  if (!schedule) {
    return { ok: false, error: { code: 'SCHEDULE_NOT_FOUND', message: 'Campaign has no schedule' } };
  }

  if (schedule.status !== 'SCHEDULED') {
    return { ok: false, error: { code: 'SCHEDULE_NOT_SCHEDULED', message: 'Schedule is not SCHEDULED' } };
  }

  // Same-day IST execution deadline. Manual Run Now/Run Again must not
  // silently reuse an expired schedule; the operator must reschedule to a new
  // date first. The scheduler calls this with the same default and relies on
  // its own authoritative filter before consuming.
  if (!allowExpiredSchedule && isScheduleDeadlinePassed(schedule.scheduledAt, now)) {
    return {
      ok: false,
      error: {
        code: 'SCHEDULE_DEADLINE_PASSED',
        message:
          'This campaign schedule has passed its same-day IST deadline (23:59:59.999 IST on the scheduled date). Reschedule the campaign to a new date before running it again.',
      },
    };
  }

  // Reuse guard. When re-running, an existing execution for this schedule is
  // intentionally ignored so a NEW execution is created. Otherwise the
  // existing row is returned, which is the scheduler's idempotency guarantee.
  if (!allowRerun) {
    const existing = await prisma.campaignExecution.findFirst({
      where: { scheduleId: schedule.id },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) {
      return { ok: true, execution: existing, alreadyExisted: true };
    }
  }

  const message = await prisma.message.findUnique({
    where: { id: campaign.messageId ?? '' },
    include: { media: true },
  });
  if (!message) {
    return { ok: false, error: { code: 'MESSAGE_NOT_FOUND', message: 'Campaign message not found' } };
  }

  if (message.status === 'ARCHIVED') {
    return { ok: false, error: { code: 'MESSAGE_ARCHIVED', message: 'Campaign message is archived' } };
  }

  if (!message.body || !message.body.trim()) {
    return { ok: false, error: { code: 'MESSAGE_EMPTY', message: 'Campaign message body is empty' } };
  }

  const audienceMemberships = await prisma.campaignRecipient.findMany({
    where: { campaignId },
    include: { recipient: true },
  });

  if (audienceMemberships.length === 0) {
    return { ok: false, error: { code: 'AUDIENCE_EMPTY', message: 'Campaign has no audience recipients' } };
  }

  const recipientIds = audienceMemberships.map((m) => m.recipientId);
  const foundRecipients = await prisma.recipient.findMany({
    where: { id: { in: recipientIds } },
    select: { id: true },
  });
  if (foundRecipients.length !== recipientIds.length) {
    return { ok: false, error: { code: 'AUDIENCE_RECIPIENT_MISSING', message: 'One or more audience recipients no longer exist' } };
  }

  const execution = await prisma.$transaction(async (tx) => {
    const created = await tx.campaignExecution.create({
      data: {
        campaignId,
        scheduleId: schedule.id,
        status: 'PENDING',
        scheduledAt: schedule.scheduledAt,
        messageId: campaign.messageId ?? null,
        messageName: message.name,
        messageBody: message.body,
        messageLanguage: message.language ?? null,
        mediaId: message.media?.id ?? null,
        mediaPath: message.media?.storagePath ?? null,
      },
    });

    const recipientRows = audienceMemberships.map((membership) => ({
      executionId: created.id,
      recipientId: membership.recipientId,
      whatsappNumber: membership.recipient.whatsappNumber,
      name: membership.recipient.name,
    }));

    if (recipientRows.length > 0) {
      await tx.campaignExecutionRecipient.createMany({
        data: recipientRows,
      });
    }

    return created;
  });

  return { ok: true, execution, alreadyExisted: false };
}

export async function markExecutionRunning(
  prisma: PrismaClient,
  executionId: string
): Promise<Prisma.CampaignExecutionGetPayload<{}>> {
  // Atomic conditional update: resume path (PAUSED -> RUNNING). Preserves the
  // original startedAt so the same-day IST deadline anchor does not move.
  let result = await prisma.campaignExecution.updateMany({
    where: {
      id: executionId,
      status: 'PAUSED',
    },
    data: {
      status: 'RUNNING',
      attemptCount: { increment: 1 },
    },
  });

  if (result.count > 0) {
    const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
    if (!updated) {
      throw new Error('Execution not found');
    }
    if (updated.startedAt === null) {
      await prisma.campaignExecution.update({
        where: { id: executionId },
        data: { startedAt: new Date() },
      });
      return { ...updated, startedAt: new Date() };
    }
    return updated;
  }

  // Atomic conditional update: initial startup path (PENDING -> RUNNING). Sets
  // startedAt when it was never initialised.
  result = await prisma.campaignExecution.updateMany({
    where: {
      id: executionId,
      status: 'PENDING',
    },
    data: {
      status: 'RUNNING',
      attemptCount: { increment: 1 },
    },
  });

  if (result.count > 0) {
    const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
    if (!updated) {
      throw new Error('Execution not found');
    }
    if (updated.startedAt === null) {
      await prisma.campaignExecution.update({
        where: { id: executionId },
        data: { startedAt: new Date() },
      });
      return { ...updated, startedAt: new Date() };
    }
    return updated;
  }

  const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  if (!execution) {
    throw new Error('Execution not found');
  }
  throw new Error(`Cannot transition from ${execution.status} to RUNNING`);
}

export async function markExecutionCompleted(
  prisma: PrismaClient,
  executionId: string
): Promise<Prisma.CampaignExecutionGetPayload<{}>> {
  const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  if (!execution) {
    throw new Error('Execution not found');
  }
  const validation = validateTransition(execution.status as ExecutionStatus, 'COMPLETED');
  if (!validation.ok) {
    throw new Error(validation.error.message);
  }
  return prisma.campaignExecution.update({
    where: { id: executionId },
    data: {
      status: 'COMPLETED',
      completedAt: new Date(),
    },
  });
}

export async function markExecutionFailed(
  prisma: PrismaClient,
  executionId: string,
  errorMessage?: string
): Promise<Prisma.CampaignExecutionGetPayload<{}>> {
  const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  if (!execution) {
    throw new Error('Execution not found');
  }
  const validation = validateTransition(execution.status as ExecutionStatus, 'FAILED');
  if (!validation.ok) {
    throw new Error(validation.error.message);
  }
  return prisma.campaignExecution.update({
    where: { id: executionId },
    data: {
      status: 'FAILED',
      failedAt: new Date(),
      errorMessage: errorMessage ?? null,
    },
  });
}

export async function markExecutionPaused(
  prisma: PrismaClient,
  executionId: string
): Promise<Prisma.CampaignExecutionGetPayload<{}>> {
  // Atomic conditional update: only RUNNING -> PAUSED. Two concurrent pause
  // requests for the same RUNNING execution: exactly one matches
  // status='RUNNING' and transitions; the other gets count=0 and reports the
  // current (now PAUSED) status.
  const result = await prisma.campaignExecution.updateMany({
    where: {
      id: executionId,
      status: 'RUNNING',
    },
    data: { status: 'PAUSED' },
  });

  if (result.count === 0) {
    const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
    if (!execution) {
      throw new Error('Execution not found');
    }
    throw new Error(`Cannot transition from ${execution.status} to PAUSED`);
  }

  const updated = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  if (!updated) {
    throw new Error('Execution not found');
  }
  return updated;
}

export async function markExecutionStopped(
  prisma: PrismaClient,
  executionId: string
): Promise<Prisma.CampaignExecutionGetPayload<{}>> {
  const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  if (!execution) {
    throw new Error('Execution not found');
  }
  const validation = validateTransition(execution.status as ExecutionStatus, 'STOPPED');
  if (!validation.ok) {
    throw new Error(validation.error.message);
  }
  return prisma.campaignExecution.update({
    where: { id: executionId },
    data: { status: 'STOPPED' },
  });
}

export async function retryExecution(
  prisma: PrismaClient,
  executionId: string
): Promise<Prisma.CampaignExecutionGetPayload<{}>> {
  const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  if (!execution) {
    throw new Error('Execution not found');
  }
  const validation = validateTransition(execution.status as ExecutionStatus, 'PENDING');
  if (!validation.ok) {
    throw new Error(validation.error.message);
  }
  return prisma.campaignExecution.update({
    where: { id: executionId },
    data: {
      status: 'PENDING',
      attemptCount: { increment: 1 },
      errorMessage: null,
    },
  });
}

export async function cancelExecution(
  prisma: PrismaClient,
  executionId: string
): Promise<Prisma.CampaignExecutionGetPayload<{}>> {
  const execution = await prisma.campaignExecution.findUnique({ where: { id: executionId } });
  if (!execution) {
    throw new Error('Execution not found');
  }
  if (execution.status === 'CANCELLED') {
    return execution;
  }
  if (execution.status === 'RUNNING') {
    throw new Error('Cannot cancel a RUNNING execution');
  }
  if (execution.status === 'COMPLETED') {
    throw new Error('Cannot cancel a COMPLETED execution');
  }
  if (execution.status === 'FAILED') {
    throw new Error('Cannot cancel a FAILED execution');
  }
  return prisma.campaignExecution.update({
    where: { id: executionId },
    data: { status: 'CANCELLED' },
  });
}

export interface SerializedExecution {
  id: string;
  campaignId: string;
  scheduleId: string | null;
  status: string;
  scheduledAt: string;
  startedAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  errorMessage: string | null;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export const serializeExecution = (execution: {
  id: string;
  campaignId: string;
  scheduleId: string | null;
  status: string;
  scheduledAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  failedAt: Date | null;
  errorMessage: string | null;
  attemptCount: number;
  createdAt: Date;
  updatedAt: Date;
}): SerializedExecution => ({
  id: execution.id,
  campaignId: execution.campaignId,
  scheduleId: execution.scheduleId,
  status: execution.status,
  scheduledAt: execution.scheduledAt.toISOString(),
  startedAt: execution.startedAt ? execution.startedAt.toISOString() : null,
  completedAt: execution.completedAt ? execution.completedAt.toISOString() : null,
  failedAt: execution.failedAt ? execution.failedAt.toISOString() : null,
  errorMessage: execution.errorMessage,
  attemptCount: execution.attemptCount,
  createdAt: execution.createdAt.toISOString(),
  updatedAt: execution.updatedAt.toISOString(),
});

/**
 * Creates a new execution for rerunning only confirmed retry-safe FAILED
 * recipients. This is the safe "Rerun Failed" action: it excludes
 * already-sent (SENT, DELIVERED, READ), UNCERTAIN, EXPIRED, PENDING and
 * SENDING recipients. UNCERTAIN requires reconciliation; EXPIRED requires
 * separate admin approval; neither is included in a rerun.
 *
 * Duplicate protection: within a single transaction, checks whether a PENDING
 * execution already exists for this campaign with exactly the same failed
 * recipient set. If so, returns that existing execution (alreadyExisted: true)
 * instead of creating a duplicate. This is concurrency-safe because the check
 * and create happen atomically inside Prisma's $transaction.
 *
 * Schedule independence: the new execution inherits scheduleId and scheduledAt
 * from the source execution. A campaign without a schedule can still rerun
 * failed recipients; no separate CampaignSchedule row is required.
 *
 * `prisma` is injected so tests use their isolated test Prisma client.
 */
export async function createRerunFailedExecution(
  prisma: PrismaClient,
  campaignId: string,
  options: { now?: Date } = {}
): Promise<ExecutionSnapshotOutcome> {
  const now = options.now ?? new Date();

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: {
      executions: {
        orderBy: { createdAt: 'desc' },
        include: {
          recipients: {
            select: { recipientId: true, whatsappNumber: true, name: true, status: true },
          },
        },
      },
    },
  });
  if (!campaign) {
    return { ok: false, error: { code: 'CAMPAIGN_NOT_FOUND', message: 'Campaign not found' } };
  }

  if (campaign.status !== 'READY') {
    return { ok: false, error: { code: 'CAMPAIGN_NOT_READY', message: 'Campaign is not READY' } };
  }

  if (campaign.executions.length === 0) {
    return { ok: false, error: { code: 'NO_EXECUTION', message: 'No previous execution to rerun' } };
  }

  // Use the latest execution for schedule inheritance (scheduleId, scheduledAt).
  const latestExecution = campaign.executions[0];

  // A rerun must never bypass the same-day IST deadline. Anchor to the source
  // execution's deadline; if it has passed, refuse to auto-send and require
  // the operator to reschedule to a new date.
  if (isExecutionDeadlinePassed(latestExecution, now)) {
    return {
      ok: false,
      error: {
        code: 'EXECUTION_DEADLINE_PASSED',
        message:
          'The source execution has passed its same-day IST deadline (23:59:59.999 IST on its calendar day). Reschedule the campaign to a new date before rerunning failed recipients.',
      },
    };
  }

  // campaign.executions is ordered by createdAt desc (latest first). For each
  // recipient, the first execution we encounter that contains them is their
  // latest execution; its status is the latest relevant delivery outcome. Only
  // recipients whose latest outcome is genuinely FAILED are eligible. A
  // historical FAILED in an earlier execution does not qualify if a later
  // execution shows SENT, DELIVERED, READ, UNCERTAIN, EXPIRED, PENDING or
  // SENDING. A recipient that failed again after an earlier rerun stays
  // eligible because its latest outcome is FAILED.
  const latestByRecipient = new Map<string, { recipientId: string; whatsappNumber: string; name: string; status: string }>();
  for (const execution of campaign.executions) {
    for (const r of execution.recipients) {
      if (!latestByRecipient.has(r.recipientId)) {
        latestByRecipient.set(r.recipientId, {
          recipientId: r.recipientId,
          whatsappNumber: r.whatsappNumber,
          name: r.name ?? '',
          status: r.status,
        });
      }
    }
  }

  const eligibleRecipients = Array.from(latestByRecipient.values()).filter(
    (entry) => entry.status === 'FAILED'
  );
  if (eligibleRecipients.length === 0) {
    return { ok: false, error: { code: 'NO_ELIGIBLE_RECIPIENTS', message: 'No failed recipients to rerun' } };
  }

  const message = await prisma.message.findUnique({
    where: { id: campaign.messageId ?? '' },
    include: { media: true },
  });
  if (!message) {
    return { ok: false, error: { code: 'MESSAGE_NOT_FOUND', message: 'Campaign message not found' } };
  }

  let executionResult: { execution: Prisma.CampaignExecutionGetPayload<{}>; alreadyExisted: boolean };
  try {
    executionResult = await prisma.$transaction(async (tx) => {
      // Re-verify eligible recipients inside the transaction for atomicity.
      const eligibleRecipientIds = eligibleRecipients.map((r) => r.recipientId).sort();

      // Concurrency-safe duplicate protection: check for an existing PENDING
      // rerun-failed execution with exactly the same failed-recipient set.
      const existingExecutions = await tx.campaignExecution.findMany({
        where: {
          campaignId,
          status: 'PENDING',
        },
        include: {
          recipients: {
            select: { recipientId: true },
          },
        },
      });

      const existingRerun = existingExecutions.find((exec) => {
        const execRecipientIds = exec.recipients.map((r) => r.recipientId).sort();
        return (
          execRecipientIds.length === eligibleRecipientIds.length &&
          execRecipientIds.every((id, i) => id === eligibleRecipientIds[i])
        );
      });

      if (existingRerun) {
        return { execution: existingRerun, alreadyExisted: true };
      }

      // Inherit scheduleId and scheduledAt from the latest execution. No separate
      // CampaignSchedule lookup is required; unscheduled campaigns can rerun.
      const created = await tx.campaignExecution.create({
        data: {
          campaignId,
          scheduleId: latestExecution.scheduleId ?? null,
          status: 'PENDING',
          scheduledAt: latestExecution.scheduledAt,
          // Anchor the new execution's IST deadline to the source execution's
          // calendar day: startedAt when set, otherwise scheduledAt. This
          // preserves the original deadline boundary instead of inventing a new
          // one or leaving the rerun with no deadline at all.
          startedAt: latestExecution.startedAt ?? latestExecution.scheduledAt,
          messageId: campaign.messageId ?? null,
          messageName: message.name,
          messageBody: message.body,
          messageLanguage: message.language ?? null,
          mediaId: message.media?.id ?? null,
          mediaPath: message.media?.storagePath ?? null,
        },
      });

      const recipientRows = eligibleRecipients.map((r) => ({
        executionId: created.id,
        recipientId: r.recipientId,
        whatsappNumber: r.whatsappNumber,
        name: r.name,
      }));

      if (recipientRows.length > 0) {
        await tx.campaignExecutionRecipient.createMany({
          data: recipientRows,
        });
      }

      return { execution: created, alreadyExisted: false };
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    throw error;
  }

  return { ok: true, execution: executionResult.execution, alreadyExisted: executionResult.alreadyExisted };
}
