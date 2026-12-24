import { prisma } from '../../config/db';
import type { PrismaClient } from '@prisma/client';
import { validateWebhookConfig, loadWhatsAppWebhookConfig } from './config';
import { settleInFlightInTx } from '../globalStop.service';
import { recordAudit } from '../audit.service';

export type WhatsAppWebhookStatus = 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface NormalizedWebhookEvent {
  providerMessageId: string;
  status: WhatsAppWebhookStatus;
  recipientPhone?: string;
  timestamp?: Date;
  errorCode?: string;
  errorMessage?: string;
}

export interface WebhookProcessResult {
  success: boolean;
  executionRecipientId?: string;
  statusUpdated?: boolean;
  executionStatusUpdated?: boolean;
  error?: string;
}

/**
 * Normalizes Meta Cloud API webhook status events.
 * Returns an array of normalized events from the raw webhook payload.
 */
export function normalizeWebhookEvents(payload: unknown): NormalizedWebhookEvent[] {
  const events: NormalizedWebhookEvent[] = [];

  if (!payload || typeof payload !== 'object') {
    return events;
  }

  const root = payload as Record<string, unknown>;
  const entry = root.entry;

  if (!Array.isArray(entry)) {
    return events;
  }

  for (const entryItem of entry) {
    if (!entryItem || typeof entryItem !== 'object') continue;
    const changes = (entryItem as Record<string, unknown>).changes;

    if (!Array.isArray(changes)) continue;

    for (const change of changes) {
      if (!change || typeof change !== 'object') continue;
      const value = (change as Record<string, unknown>).value;

      if (!value || typeof value !== 'object') continue;
      const statuses = (value as Record<string, unknown>).statuses;

      if (!Array.isArray(statuses)) continue;

      for (const statusItem of statuses) {
        if (!statusItem || typeof statusItem !== 'object') continue;

        const id = (statusItem as Record<string, unknown>).id;
        const status = (statusItem as Record<string, unknown>).status;
        const timestamp = (statusItem as Record<string, unknown>).timestamp;
        const recipientId = (statusItem as Record<string, unknown>).recipient_id;
        const errors = (statusItem as Record<string, unknown>).errors;

        if (typeof id !== 'string' || typeof status !== 'string') continue;

        const normalizedStatus = normalizeStatus(status);
        if (!normalizedStatus) continue;

        let errorCode: string | undefined;
        let errorMessage: string | undefined;

        if (Array.isArray(errors) && errors.length > 0) {
          const firstError = errors[0] as Record<string, unknown>;
          errorCode = typeof firstError.code === 'string' ? firstError.code : undefined;
          errorMessage = typeof firstError.title === 'string' ? firstError.title :
            typeof firstError.message === 'string' ? firstError.message : undefined;
        }

        events.push({
          providerMessageId: id,
          status: normalizedStatus,
          recipientPhone: typeof recipientId === 'string' ? recipientId : undefined,
          timestamp: typeof timestamp === 'string' ? new Date(parseInt(timestamp, 10) * 1000) :
            timestamp instanceof Date ? timestamp : undefined,
          errorCode,
          errorMessage,
        });
      }
    }
  }

  return events;
}

function normalizeStatus(status: string): WhatsAppWebhookStatus | null {
  const upper = status.toUpperCase();
  if (upper === 'SENT' || upper === 'DELIVERED' || upper === 'READ' || upper === 'FAILED') {
    return upper as WhatsAppWebhookStatus;
  }
  return null;
}

/**
 * Delivery-status invariant (single source of truth).
 *
 * The stored `status` must always reflect the strongest known delivery
 * evidence. Timestamps are the evidence; the status is derived from them:
 *
 *   readAt      != null  -> READ       (wins outright)
 *   deliveredAt != null  -> DELIVERED
 *   sentAt      != null  -> SENT
 *   otherwise            -> keep the current status (PENDING/RUNNING/FAILED)
 *
 * OpenWA can emit READ without a preceding DELIVERED event, so DELIVERED is
 * NOT required before READ. A record must never show SENT together with a
 * populated readAt.
 */
export interface DeliveryStatusEvidence {
  status: string;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
}

export function resolveDeliveryStatus(e: DeliveryStatusEvidence): { status: string } {
  if (e.readAt) return { status: 'READ' };
  if (e.deliveredAt) return { status: 'DELIVERED' };
  if (e.sentAt) return { status: 'SENT' };
  return { status: e.status };
}

/**
 * Monotonic status progression check.
 * Returns true if the transition is allowed (forward or same state).
 */
export function isValidStatusTransition(currentStatus: string, newStatus: WhatsAppWebhookStatus): boolean {
  const current = currentStatus.toUpperCase();
  const target = newStatus;

  // Same status is always allowed (idempotent)
  if (current === target) return true;

  // Define allowed forward transitions
  const order: Record<WhatsAppWebhookStatus, number> = {
    SENT: 1,
    DELIVERED: 2,
    READ: 3,
    FAILED: 4, // FAILED is terminal but we allow it to be set from any state
  };

  const currentOrder = order[current as WhatsAppWebhookStatus];
  const targetOrder = order[target];

  // If current status is not in our order, allow transition (unknown/legacy)
  if (currentOrder === undefined) return true;

  // FAILED can be set from any state
  if (target === 'FAILED') return true;

  // Only allow forward transitions
  return targetOrder > currentOrder;
}

/**
 * Finds an execution recipient by provider message ID.
 */
export async function findRecipientByProviderMessageId(
  providerMessageId: string,
  client: PrismaClient = prisma
): Promise<{ executionId: string; recipientId: string; status: string } | null> {
  const recipient = await client.campaignExecutionRecipient.findFirst({
    where: { providerMessageId },
    select: { executionId: true, recipientId: true, status: true },
  });

  if (!recipient) return null;

  return {
    executionId: recipient.executionId,
    recipientId: recipient.recipientId,
    status: recipient.status,
  };
}

/**
 * Updates the execution recipient with the webhook status.
 * Returns true if the status was actually updated.
 */
export async function updateRecipientStatus(
  executionId: string,
  recipientId: string,
  event: NormalizedWebhookEvent,
  client: PrismaClient = prisma
): Promise<{ updated: boolean; oldStatus: string; newStatus: string }> {
  return client.$transaction(async (tx) => {
    const current = await tx.campaignExecutionRecipient.findUnique({
      where: { executionId_recipientId: { executionId, recipientId } },
      select: {
        status: true,
        attemptCount: true,
        nextAttemptAt: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        errorCode: true,
        providerMessageId: true,
      },
    });

    if (!current) {
      return { updated: false, oldStatus: '', newStatus: '' };
    }

    const currentStatus = current.status.toUpperCase();

    // Check monotonic progression
    if (!isValidStatusTransition(currentStatus, event.status)) {
      // Backward/contradictory evidence (e.g. DELIVERED arriving after an
      // operator resolved the recipient as FAILED) must not move the stored
      // status, but it is preserved in the audit log so the evidence is
      // never silently lost. The in-flight row and send claim are untouched.
      await recordAudit(
        'WEBHOOK_CONTRADICTORY_EVIDENCE',
        undefined,
        {
          executionId,
          recipientId,
          providerMessageId: event.providerMessageId,
          webhookStatus: event.status,
          currentStatus: current.status,
          errorCode: current.errorCode,
          webhookErrorCode: event.errorCode ?? null,
          webhookErrorMessage: event.errorMessage ?? null,
        },
        tx
      );
      return { updated: false, oldStatus: current.status, newStatus: current.status };
    }

    // Special case: an operator-resolved FAILED recipient receiving a FAILED
    // webhook stays FAILED with the operator marker; positive evidence was
    // already handled above as contradictory and status can never regress.
    const isOperatorResolvedFailed =
      current.status === 'FAILED' && current.errorCode === 'OPERATOR_RESOLVED_FAILED';

    // Prepare update data
    const updateData: Record<string, unknown> = {
      status: event.status,
    };

    // Clear retry scheduling on any terminal webhook status
    if (event.status === 'SENT' || event.status === 'DELIVERED' || event.status === 'READ') {
      updateData.nextAttemptAt = null;
      updateData.errorCode = null;
      updateData.errorMessage = null;
    } else if (event.status === 'FAILED') {
      // Preserve webhook error information. A webhook FAILED alone NEVER
      // releases the send claim and never makes the recipient auto-resendable
      // (providerMessageId is present, which blocks claim reuse), so this
      // cannot cause a duplicate delivery.
      updateData.webhookErrorCode = event.errorCode ?? null;
      updateData.webhookErrorMessage = event.errorMessage ?? null;
      updateData.nextAttemptAt = null;
      if (!isOperatorResolvedFailed) {
        updateData.errorCode = event.errorCode ?? 'WEBHOOK_FAILED';
      }
    }

    // Add timestamps. An already-recorded delivery/read instant is never
    // overwritten: duplicate or replayed webhooks (OpenWA retries) and stale
    // out-of-order events must not rewrite the original observation. First wins.
    if (event.status === 'DELIVERED' && !current.deliveredAt) {
      updateData.deliveredAt = event.timestamp ?? new Date();
    }
    if (event.status === 'READ' && !current.readAt) {
      updateData.readAt = event.timestamp ?? new Date();
    }

    // Enforce the status invariant against the timestamps that will be persisted.
    // A READ event with no prior DELIVERED still yields READ, and the status can
    // never end up weaker than the evidence already recorded.
    //
    // `event.status` (NOT the previous status) is passed in as the fallback: a
    // terminal FAILED event never carries sentAt/deliveredAt/readAt, so
    // resolveDeliveryStatus() falls through to this value. Passing the previous
    // status here made FAILED a no-op — the error was captured but the status
    // stayed at its old value (SENT/PENDING) and the execution never failed.
    const effectiveStatus = isOperatorResolvedFailed
      ? 'FAILED'
      : resolveDeliveryStatus({
          status: event.status,
          sentAt: current.sentAt ?? (event.status === 'SENT' || event.status === 'DELIVERED' || event.status === 'READ'
            ? (event.timestamp ?? new Date())
            : null),
          deliveredAt: (updateData.deliveredAt as Date | undefined) ?? current.deliveredAt,
          readAt: (updateData.readAt as Date | undefined) ?? current.readAt,
        }).status;
    updateData.status = effectiveStatus;

    await tx.campaignExecutionRecipient.update({
      where: { executionId_recipientId: { executionId, recipientId } },
      data: updateData,
    });

    // In-flight settlement in the same transaction. The send claim is NEVER
    // deleted here: claim retention is what prevents any later execution or
    // manual resend from handing this recipient to the provider again.
    if (effectiveStatus === 'SENT' || effectiveStatus === 'DELIVERED' || effectiveStatus === 'READ') {
      await settleInFlightInTx(tx, executionId, recipientId, 'COMPLETED', ['IN_FLIGHT', 'AMBIGUOUS']);
    } else if (effectiveStatus === 'FAILED' && !isOperatorResolvedFailed) {
      await settleInFlightInTx(tx, executionId, recipientId, 'FAILED', ['IN_FLIGHT', 'AMBIGUOUS']);
    }

    // Contradictory evidence: the webhook said one thing, stronger stored
    // evidence (or an operator resolution) kept a different status. Preserve
    // the provider evidence in the audit log even though the status stands.
    if (event.status !== effectiveStatus) {
      await recordAudit(
        'WEBHOOK_CONTRADICTORY_EVIDENCE',
        undefined,
        {
          executionId,
          recipientId,
          providerMessageId: event.providerMessageId,
          webhookStatus: event.status,
          currentStatus: current.status,
          effectiveStatus,
          webhookErrorCode: event.errorCode ?? null,
          webhookErrorMessage: event.errorMessage ?? null,
        },
        tx
      );
    }

    return { updated: true, oldStatus: current.status, newStatus: effectiveStatus };
  });
}

/**
 * Recalculates execution status based on recipient states.
 * Returns the new execution status if changed, null otherwise.
 */
export async function recalculateExecutionStatus(
  executionId: string,
  client: PrismaClient = prisma
): Promise<string | null> {
  const recipients = await client.campaignExecutionRecipient.findMany({
    where: { executionId },
    select: { status: true },
  });

  if (recipients.length === 0) return null;

  // Check if any recipient is still in a pending state (PENDING or RUNNING)
  const anyPendingOrRunning = recipients.some((r) =>
    r.status === 'PENDING' || r.status === 'RUNNING'
  );

  if (anyPendingOrRunning) {
    return null; // Execution still in progress
  }

  // Check for FAILED recipients
  const anyFailed = recipients.some((r) => r.status === 'FAILED');
  const allTerminal = recipients.every((r) =>
    r.status === 'SENT' || r.status === 'DELIVERED' || r.status === 'READ' || r.status === 'FAILED'
  );

  const execution = await client.campaignExecution.findUnique({
    where: { id: executionId },
    select: { status: true },
  });

  if (!execution) return null;

  let currentExecStatus = execution.status;

  // If all recipients are in terminal states, finalize the execution. The
  // parent may still be PENDING when delivery happened through the manual
  // send endpoint (which never marks the parent RUNNING), so promote it to
  // RUNNING first rather than leaving a sent execution stuck at PENDING.
  if (allTerminal && (currentExecStatus === 'PENDING' || currentExecStatus === 'RUNNING')) {
    if (currentExecStatus === 'PENDING') {
      const promoted = await client.campaignExecution.update({
        where: { id: executionId },
        data: { status: 'RUNNING', startedAt: new Date() },
      });
      currentExecStatus = promoted.status;
    }

    if (anyFailed) {
      // Some failed - execution is FAILED
      await client.campaignExecution.update({
        where: { id: executionId },
        data: {
          status: 'FAILED',
          failedAt: new Date(),
          errorMessage: 'One or more recipients failed (webhook)',
        },
      });
      return 'FAILED';
    } else {
      // All successful (SENT, DELIVERED, or READ) - execution is COMPLETED
      await client.campaignExecution.update({
        where: { id: executionId },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
        },
      });
      return 'COMPLETED';
    }
  }

  return null;
}

const UNMATCHED_WEBHOOK_ACTION = 'WEBHOOK_UNMATCHED_EVENT';

/**
 * Durably preserves a webhook event whose providerMessageId has no matching
 * recipient row yet. The canonical case is a webhook arriving after the
 * provider accepted the message but before the delivery settlement
 * transaction commits providerMessageId: the event must not be discarded,
 * and the recipient must not be guessed by phone number or timing.
 * Reconciliation happens in reconcileUnmatchedWebhookEvents() once the
 * providerMessageId exists. If the audit insert itself fails, the error
 * propagates and the caller reports processing failure (HTTP 503), so the
 * provider retries instead of the evidence being lost.
 */
async function persistUnmatchedWebhookEvent(
  event: NormalizedWebhookEvent,
  client: PrismaClient = prisma
): Promise<void> {
  await client.auditLog.create({
    data: {
      action: UNMATCHED_WEBHOOK_ACTION,
      metadata: JSON.stringify({
        providerMessageId: event.providerMessageId,
        webhookStatus: event.status,
        errorCode: event.errorCode ?? null,
        errorMessage: event.errorMessage ?? null,
        timestamp: event.timestamp ? event.timestamp.toISOString() : null,
      }),
    },
  });
}

/**
 * Replays stored unmatched webhook events whose providerMessageId now
 * matches a recipient row. Each event is applied through the same
 * transactional updateRecipientStatus() path as a live webhook (including
 * contradictory-evidence auditing and claim retention), then the stored
 * row is marked reconciled. Application is idempotent (first timestamps
 * win), so a failure mid-replay is safely retried on the next sweep.
 * Events that still cannot match are left stored — never discarded and
 * never force-matched.
 */
export async function reconcileUnmatchedWebhookEvents(
  providerMessageId?: string,
  client: PrismaClient = prisma
): Promise<number> {
  const rows = await client.auditLog.findMany({
    where: { action: UNMATCHED_WEBHOOK_ACTION },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });

  let reconciled = 0;
  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.metadata ?? '{}');
    } catch {
      continue;
    }
    const storedProviderMessageId = typeof parsed.providerMessageId === 'string' ? parsed.providerMessageId : null;
    if (!storedProviderMessageId || parsed.reconciledWebhook === true) {
      continue;
    }
    if (providerMessageId && storedProviderMessageId !== providerMessageId) {
      continue;
    }

    const recipient = await findRecipientByProviderMessageId(storedProviderMessageId, client);
    if (!recipient) {
      continue;
    }

    const event = {
      providerMessageId: storedProviderMessageId,
      status: parsed.webhookStatus,
      errorCode: typeof parsed.errorCode === 'string' ? parsed.errorCode : undefined,
      errorMessage: typeof parsed.errorMessage === 'string' ? parsed.errorMessage : undefined,
      timestamp: typeof parsed.timestamp === 'string' ? new Date(parsed.timestamp) : undefined,
    } as NormalizedWebhookEvent;

    await updateRecipientStatus(recipient.executionId, recipient.recipientId, event, client);
    await recalculateExecutionStatus(recipient.executionId, client);
    await recordAudit('WEBHOOK_UNMATCHED_EVENT_RECONCILED', undefined, {
      providerMessageId: storedProviderMessageId,
      webhookStatus: parsed.webhookStatus,
      executionId: recipient.executionId,
      recipientId: recipient.recipientId,
      storedAuditId: row.id,
    }, client);
    await client.auditLog.update({
      where: { id: row.id },
      data: {
        metadata: JSON.stringify({
          ...parsed,
          reconciledWebhook: true,
          reconciledExecutionId: recipient.executionId,
          reconciledRecipientId: recipient.recipientId,
          reconciledAt: new Date().toISOString(),
        }),
      },
    });
    reconciled += 1;
  }

  return reconciled;
}

/**
 * Processes a batch of normalized webhook events.
 */
export async function processWebhookEvents(
  events: NormalizedWebhookEvent[],
  client: PrismaClient = prisma
): Promise<WebhookProcessResult[]> {
  const results: WebhookProcessResult[] = [];

  for (const event of events) {
    try {
      const recipient = await findRecipientByProviderMessageId(event.providerMessageId, client);

      if (!recipient) {
        // No recipient row carries this providerMessageId yet (e.g. the
        // webhook beat the delivery settlement transaction). Preserve the
        // evidence durably for reconciliation instead of discarding it;
        // recipient identity is never guessed from phone/time. A storage
        // failure throws into the catch below (reported failure, HTTP 503
        // from the controller) so the provider retries.
        await persistUnmatchedWebhookEvent(event, client);
        results.push({ success: true, error: 'Unknown provider message ID - stored for reconciliation' });
        continue;
      }

      const updateResult = await updateRecipientStatus(
        recipient.executionId,
        recipient.recipientId,
        event,
        client
      );

      let executionStatusUpdated = false;
      if (updateResult.updated) {
        const newExecStatus = await recalculateExecutionStatus(recipient.executionId, client);
        executionStatusUpdated = !!newExecStatus;
      }

      results.push({
        success: true,
        executionRecipientId: `${recipient.executionId}:${recipient.recipientId}`,
        statusUpdated: updateResult.updated,
        executionStatusUpdated,
      });
    } catch (error) {
      results.push({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  return results;
}

/**
 * Validates the webhook configuration is present.
 * Used by the controller to return appropriate errors.
 */
export function getWebhookConfigState(): { configured: boolean; error: Error | null } {
  const config = loadWhatsAppWebhookConfig();
  return validateWebhookConfig(config);
}

export { loadWhatsAppWebhookConfig };