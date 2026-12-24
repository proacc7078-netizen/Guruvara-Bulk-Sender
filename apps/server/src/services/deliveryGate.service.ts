import { prisma } from '../config/db';
import { checkProviderEligibility, type DbClient } from './cooldown.service';
import { isAlreadyDeliveredRecipient } from '../utils/campaignExecution.util';

/**
 * Central delivery gate. EVERY sending entry point (queue worker and manual
 * send) must pass through evaluateDeliveryGate() before a provider request is
 * made. The gate is fail-closed: if the global stop state cannot be read, or
 * any required check errors, sending is refused.
 */

export type GateBlockCode =
  | 'GLOBAL_STOP'
  | 'STOP_STATE_UNKNOWN'
  | 'EXECUTION_NOT_RUNNABLE'
  | 'EXECUTION_ON_HOLD'
  | 'RECIPIENT_INELIGIBLE'
  | 'CONSENT_REQUIRED'
  | 'SUPPRESSED'
  | 'DUPLICATE_DELIVERY'
  | 'AMBIGUOUS'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_AUTH_FAILED';

export interface GateDecision {
  allowed: boolean;
  code?: GateBlockCode;
  reason?: string;
  /** When provider cooldown/breaker is the blocker, how long until eligible. */
  retryAfterMs?: number;
}

/**
 * Consent values that count as an affirmative opt-in. The only canonical
 * affirmative value written by the app is 'GRANTED'
 * (recipients.controller ALLOWED_CONSENT_STATUSES = GRANTED|PENDING|REVOKED).
 * Pending, revoked, missing, unknown or invalid values all block.
 */
const APPROVED_CONSENT = new Set(['granted']);

function consentGranted(status: string | null | undefined): boolean {
  if (!status) return false;
  return APPROVED_CONSENT.has(status.trim().toLowerCase());
}

export async function evaluateDeliveryGate(params: {
  executionId: string;
  recipientId: string;
  client?: DbClient;
}): Promise<GateDecision> {
  const client: DbClient = params.client ?? prisma;
  // 1. Global STOP — fail closed if unreadable.
  let stopActive: boolean;
  try {
    const stop = await client.globalStop.findUnique({
      where: { id: 'singleton' },
      select: { active: true },
    });
    if (!stop) {
      // No row yet = never stopped. Treat as inactive, but only after the
      // read succeeded (fail closed on read error below).
      stopActive = false;
    } else {
      stopActive = stop.active;
    }
  } catch {
    return {
      allowed: false,
      code: 'STOP_STATE_UNKNOWN',
      reason: 'Global stop state could not be read; failing closed.',
    };
  }
  if (stopActive) {
    return { allowed: false, code: 'GLOBAL_STOP', reason: 'Global sending stop is active.' };
  }

  // 2. Execution must be runnable.
  const execution = await client.campaignExecution.findUnique({
    where: { id: params.executionId },
    select: { status: true, allowRepeat: true, campaignId: true, holdReason: true, holdAt: true },
  });
  if (!execution) {
    return { allowed: false, code: 'EXECUTION_NOT_RUNNABLE', reason: 'Execution not found.' };
  }
  if (
    execution.status === 'CANCELLED' ||
    execution.status === 'STOPPED' ||
    execution.status === 'PAUSED' ||
    execution.status === 'COMPLETED'
  ) {
    return {
      allowed: false,
      code: 'EXECUTION_NOT_RUNNABLE',
      reason: `Execution status ${execution.status} is not runnable.`,
    };
  }

  // 2b. Execution hold check — persistent hold blocks all sends until cleared by admin.
  if (execution.holdReason) {
    return {
      allowed: false,
      code: 'EXECUTION_ON_HOLD',
      reason: `Execution is on hold: ${execution.holdReason} (applied ${execution.holdAt?.toISOString() ?? 'unknown'}).`,
    };
  }

  // 3. Recipient snapshot + duplicate/ambiguous protection.
  const recipient = await client.campaignExecutionRecipient.findUnique({
    where: {
      executionId_recipientId: { executionId: params.executionId, recipientId: params.recipientId },
    },
    select: {
      status: true,
      providerMessageId: true,
      recipient: { select: { consentStatus: true } },
    },
  });
  if (!recipient) {
    return { allowed: false, code: 'RECIPIENT_INELIGIBLE', reason: 'Recipient not found.' };
  }
  if (isAlreadyDeliveredRecipient(recipient.status)) {
    return { allowed: false, code: 'DUPLICATE_DELIVERY', reason: 'Recipient already delivered.' };
  }
  // AMBIGUOUS means the provider may or may not have accepted the message.
  // It must never be sent again automatically or manually until an operator
  // explicitly resolves it (DELIVERED/FAILED). Check this before
  // providerMessageId, because an AMBIGUOUS recipient with a providerMessageId
  // is an ambiguous outcome, not a simple duplicate delivery.
  if (recipient.status === 'AMBIGUOUS' || recipient.status === 'UNCERTAIN') {
    return {
      allowed: false,
      code: 'AMBIGUOUS',
      reason: 'Recipient outcome is ambiguous; manual reconciliation required before sending.',
    };
  }

  if (recipient.providerMessageId) {
    return {
      allowed: false,
      code: 'DUPLICATE_DELIVERY',
      reason: 'Recipient already accepted by provider (ambiguous); manual reconciliation required.',
    };
  }

  // 4. Consent must be affirmatively recorded (absence is not consent).
  if (!consentGranted(recipient.recipient?.consentStatus)) {
    return {
      allowed: false,
      code: 'CONSENT_REQUIRED',
      reason: 'Recipient consent is not recorded as granted.',
    };
  }

  // 5. Suppression / opt-out.
  const suppressed = await client.recipientSuppression.findUnique({
    where: { recipientId: params.recipientId },
    select: { recipientId: true },
  });
  if (suppressed) {
    return { allowed: false, code: 'SUPPRESSED', reason: 'Recipient is suppressed (opt-out).' };
  }

  // 6. Cross-execution duplicate protection within the same campaign.
  // Default: a recipient already delivered in a prior execution of this
  // campaign is not re-sent unless the execution is explicitly approved for
  // repeat (allowRepeat, set only via an audited admin action).
  if (!execution.allowRepeat) {
    const prior = await client.campaignExecutionRecipient.findFirst({
      where: {
        recipientId: params.recipientId,
        executionId: { not: params.executionId },
        status: { in: ['SENT', 'DELIVERED', 'READ'] },
        execution: { campaignId: execution.campaignId },
      },
      select: { executionId: true },
    });
    if (prior) {
      return {
        allowed: false,
        code: 'DUPLICATE_DELIVERY',
        reason:
          'Recipient already sent in a previous execution of this campaign; repeat requires explicit approval.',
      };
    }
  }

  // 7. Provider cooldown / circuit breaker.
  const eligibility = await checkProviderEligibility(client);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'provider-auth-failed') {
      return {
        allowed: false,
        code: 'PROVIDER_AUTH_FAILED',
        reason: eligibility.reason,
      };
    }
    return {
      allowed: false,
      code: 'PROVIDER_UNAVAILABLE',
      reason: eligibility.reason || 'provider-unavailable',
      retryAfterMs: eligibility.timeUntilEligibleMs,
    };
  }

  return { allowed: true };
}