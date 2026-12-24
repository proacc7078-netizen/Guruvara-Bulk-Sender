/**
 * Authoritative same-day IST execution deadline.
 *
 * Deadline: 23:59:59.999 IST on the execution's calendar day (in IST).
 *
 * Anchor selection (no createdAt fallback):
 * - execution.startedAt exists  -> its original IST calendar date
 * - startedAt is null + scheduleId exists -> scheduledAt's IST calendar day
 * - startedAt is null + no schedule -> no deadline (null)
 *
 * Pause/resume preserves the original deadline because the anchor is the
 * immutable startedAt (or scheduledAt), never the resume time or createdAt.
 */

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Return 23:59:59.999 IST on the IST calendar day of `anchor`.
 */
export function getISTDeadlineForDate(anchor: Date): Date {
  const anchorISTMs = anchor.getTime() + IST_OFFSET_MS;
  const istDayNumber = Math.floor(anchorISTMs / 86400000);
  const deadlineISTMs =
    istDayNumber * 86400000 + 23 * 3600 * 1000 + 59 * 60 * 1000 + 999;
  return new Date(deadlineISTMs - IST_OFFSET_MS);
}

export interface ExecutionDeadlineAnchor {
  startedAt: Date | null;
  scheduledAt: Date;
  scheduleId: string | null;
}

/**
 * The deadline for an execution, or null when no deadline applies.
 */
export function getExecutionDeadline(
  execution: ExecutionDeadlineAnchor,
): Date | null {
  if (execution.startedAt) {
    return getISTDeadlineForDate(execution.startedAt);
  }
  if (execution.scheduleId) {
    return getISTDeadlineForDate(execution.scheduledAt);
  }
  return null;
}

/**
 * True when the execution may not start new provider calls.
 *
 * The comparison is inclusive at the deadline: exactly 23:59:59.999 IST is
 * already expired, matching the requirement that a claim at the deadline is
 * refused. A null deadline (immediate execution with no startedAt/schedule)
 * is not expired.
 */
export function isExecutionDeadlinePassed(
  execution: ExecutionDeadlineAnchor,
  now: Date = new Date(),
): boolean {
  const deadline = getExecutionDeadline(execution);
  return deadline !== null && now.getTime() >= deadline.getTime();
}

/**
 * Deadline for a CampaignSchedule, anchored to its scheduledAt IST date.
 */
export function isScheduleDeadlinePassed(
  scheduledAt: Date,
  now: Date = new Date(),
): boolean {
  return now.getTime() >= getISTDeadlineForDate(scheduledAt).getTime();
}