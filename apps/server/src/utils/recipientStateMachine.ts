/**
 * CampaignExecutionRecipient recipient status lifecycle.
 *
 * States:
 *   PENDING    — queued for delivery, awaiting worker pickup (sendable)
 *   SENDING    — provider call in progress; awaits response (in-flight, not sendable)
 *   RUNNING    — legacy: provider call in progress (replaced by SENDING) (in-flight, not sendable)
 *   SENT       — provider accepted the message; delivery receipt pending (already delivered)
 *   DELIVERED  — delivery confirmed by WhatsApp (already delivered)
 *   READ       — message read by recipient (already delivered)
 *   FAILED     — provider permanently rejected the message (retry-safe, sendable)
 *   UNCERTAIN  — outcome unknown (crash/restart during send); requires admin reconciliation before any re-send (NOT sendable)
 *   EXPIRED    — hard stop deadline passed, never sent; requires separate admin approval (NOT sendable)
 *
 * The recipient table column is a free-text String (no DB-level enum), so all of
 * the above values can be stored without a schema migration.
 */
export type RecipientStatus =
  | 'PENDING'
  | 'SENDING'
  | 'RUNNING' // Legacy: provider call in progress (replaced by SENDING)
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'UNCERTAIN'
  | 'AMBIGUOUS' // Provider acceptance uncertain; requires operator reconciliation
  | 'EXPIRED';

export const RECIPIENT_STATUSES: RecipientStatus[] = [
  'PENDING',
  'SENDING',
  'RUNNING', // Legacy support
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
  'UNCERTAIN',
  'AMBIGUOUS',
  'EXPIRED',
];

/**
 * Recipient statuses that mean "delivery is still in flight". A recipient in one
 * of these states must never be re-sent: a provider call is (or was recently)
 * in progress and the outcome is unknown.
 */
export const IN_FLIGHT_RECIPIENT_STATUSES: RecipientStatus[] = [
  'SENDING',
  'RUNNING', // Legacy support
];

/**
 * Recipient statuses that mean "delivery reached a final outcome". UNCERTAIN is
 * deliberately NOT terminal here: its outcome is unknown and must be resolved
 * through reconciliation, not treated as a success.
 */
export const TERMINAL_RECIPIENT_STATUSES: RecipientStatus[] = [
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
  'EXPIRED',
];

/**
 * Recipient statuses that are not a final delivery outcome.
 *
 * PENDING / SENDING / RUNNING remain auto-sendable by the worker (subject to
 * the deadline and sendable rules). UNCERTAIN and AMBIGUOUS will never be
 * auto-sent: they require operator reconciliation before any further action.
 * Neither group should be reported as "Complete" while present.
 */
export const UNRESOLVED_RECIPIENT_STATUSES: RecipientStatus[] = [
  'PENDING',
  'SENDING',
  'RUNNING',
  'UNCERTAIN',
  'AMBIGUOUS',
];

/**
 * Statuses that prove the message was ALREADY handed to the WhatsApp provider.
 * A row in one of these states must never be sent again.
 */
export const ALREADY_DELIVERED_RECIPIENT_STATUSES: RecipientStatus[] = [
  'SENT',
  'DELIVERED',
  'READ',
];

/**
 * Statuses from which a new send attempt may legitimately be made.
 * PENDING (never attempted / retry due) and FAILED (provider never accepted) are
 * the only sendable statuses. UNCERTAIN and EXPIRED are excluded.
 */
export const SENDABLE_RECIPIENT_STATUSES: RecipientStatus[] = ['PENDING', 'FAILED'];

/**
 * Confirmed retry-safe recipients for the "Rerun Failed" action.
 * Only FAILED recipients are included: the provider never accepted those
 * messages, so re-sending is safe. UNCERTAIN requires reconciliation and EXPIRED
 * requires separate admin approval, so both are excluded.
 */
export const RERUN_FAILED_ELIGIBLE_STATUSES: RecipientStatus[] = ['FAILED'];

export function isInFlight(status: string): boolean {
  return IN_FLIGHT_RECIPIENT_STATUSES.includes(status as RecipientStatus);
}

export function isTerminal(status: string): boolean {
  return TERMINAL_RECIPIENT_STATUSES.includes(status as RecipientStatus);
}

export function isAlreadyDelivered(status: string): boolean {
  return ALREADY_DELIVERED_RECIPIENT_STATUSES.includes(status as RecipientStatus);
}

export function isSendable(status: string): boolean {
  const s = status as RecipientStatus;
  // Already delivered: SENT, DELIVERED, READ — never re-send.
  if (ALREADY_DELIVERED_RECIPIENT_STATUSES.includes(s)) return false;
  // In-flight: SENDING, RUNNING — outcome unknown, never re-send.
  // PENDING is not in IN_FLIGHT_RECIPIENT_STATUSES, so it is sendable here.
  if (IN_FLIGHT_RECIPIENT_STATUSES.includes(s)) return false;
  // UNCERTAIN requires reconciliation before any re-send.
  if (s === 'UNCERTAIN') return false;
  // EXPIRED requires separate admin approval before any re-send.
  if (s === 'EXPIRED') return false;
  // PENDING and FAILED are sendable.
  return SENDABLE_RECIPIENT_STATUSES.includes(s);
}

export function isUncertain(status: string): boolean {
  return status === 'UNCERTAIN';
}

export function isExpired(status: string): boolean {
  return status === 'EXPIRED';
}

export function isRerunFailedEligible(status: string): boolean {
  return RERUN_FAILED_ELIGIBLE_STATUSES.includes(status as RecipientStatus);
}

export function validateLateSuccessReconciliation(context: {
  status: string;
  errorCode: string | null;
  providerMessageId?: string | null;
}): { ok: true } | { ok: false; error: { code: string; message: string } } {
  const eligible =
    context.status === 'FAILED' &&
    context.errorCode === 'OPERATOR_RESOLVED_FAILED' &&
    typeof context.providerMessageId === 'string' &&
    context.providerMessageId.trim().length > 0;
  if (!eligible) {
    return {
      ok: false,
      error: {
        code: 'LATE_SUCCESS_NOT_ELIGIBLE',
        message: 'Late-success reconciliation requires an operator-resolved FAILED recipient and a provider message ID',
      },
    };
  }
  return { ok: true };
}

export function getStrongestDeliveryStatus(
  currentStatus: RecipientStatus,
  sentAt: Date | null,
  deliveredAt: Date | null,
  readAt: Date | null,
): RecipientStatus {
  if (readAt) return 'READ';
  if (deliveredAt) return 'DELIVERED';
  if (sentAt) return 'SENT';
  return currentStatus;
}

export const RECIPIENT_STATUS_LABELS: Record<RecipientStatus, string> = {
  PENDING: 'Pending',
  SENDING: 'Sending',
  RUNNING: 'Running (Legacy)',
  SENT: 'Sent',
  DELIVERED: 'Delivered',
  READ: 'Read',
  FAILED: 'Failed',
  UNCERTAIN: 'Uncertain',
  AMBIGUOUS: 'Ambiguous',
  EXPIRED: 'Expired',
};

export const RECIPIENT_STATUS_DESCRIPTIONS: Record<RecipientStatus, string> = {
  PENDING: 'Queued for delivery, awaiting worker pickup',
  SENDING: 'Provider call in progress, awaiting response',
  RUNNING: 'Legacy status: provider call in progress (replaced by SENDING)',
  SENT: 'Provider accepted message; delivery receipt pending',
  DELIVERED: 'Delivery confirmed by WhatsApp',
  READ: 'Message read by recipient',
  FAILED: 'Provider permanently rejected message',
  UNCERTAIN: 'Outcome unknown (crash/restart during send); requires reconciliation',
  AMBIGUOUS: 'Provider acceptance uncertain; requires operator reconciliation before re-send.',
  EXPIRED: 'Hard stop deadline passed; never sent',
};