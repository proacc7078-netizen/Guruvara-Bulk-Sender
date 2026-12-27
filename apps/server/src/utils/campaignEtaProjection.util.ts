/**
 * Pre-scheduling ETA projection.
 *
 * Projects how long a campaign execution will take based on historical
 * provider-acceptance throughput (sentAt timestamps) from previous executions
 * of the same campaign. This is a planning estimate shown BEFORE scheduling
 * confirmation; it is distinct from the live ETA computed after execution
 * starts and never overwrites or interferes with it.
 *
 * No arbitrary sending rate is assumed. If there is insufficient reliable
 * historical data, the projection is reported as unavailable.
 *
 * Throughput is computed as total provider-accepted sends divided by the sum
 * of per-execution wall-clock sending durations across informative historical
 * executions. This weights each accepted message equally and naturally
 * discounts short bursts (few sends, short duration) and long pauses between
 * executions (not part of any execution's sending window). Executions whose
 * sending window is shorter than MIN_ELAPSED_MINUTES are excluded so a near
 * instantaneous burst cannot inflate the representative rate.
 */

import { prisma } from '../config/db';
import { getISTDeadlineForDate } from './istDeadline.util';

const MS_PER_MINUTE = 60 * 1000;

// An execution is informative when at least this many recipients were
// provider-accepted (sentAt recorded). Single-message executions are too noisy
// to project from.
const MIN_INFORMATIVE_SENDS = 5;

// An execution's sending window must span at least this many minutes to be
// representative of sustained throughput. Near-instant bursts are excluded so
// they cannot inflate the representative rate.
const MIN_ELAPSED_MINUTES = 1;

// At least this many informative executions are needed for a projection.
const MIN_INFORMATIVE_EXECUTIONS = 1;

interface ExecutionThroughput {
  executionId: string;
  providerAcceptedSends: number;
  elapsedMinutes: number;
}

export interface EtaProjectionResult {
  available: boolean;
  reason?: string;
  totalRecipients?: number;
  historicalExecutionsUsed?: number;
  ratePerMinute?: number;
  projectedDurationMinutes?: number;
  projectedCompletionAt?: string | null;
  deadlineAt?: string | null;
  withinDeadline?: boolean | null;
  minutesToDeadline?: number | null;
}

/**
 * Project completion time for a campaign scheduled at `scheduledAt` in
 * `timezone`, based on historical provider-accepted throughput.
 */
export async function projectEtaForSchedule(
  campaignId: string,
  scheduledAt: Date,
  timezone: string
): Promise<EtaProjectionResult> {
  // 1. Total recipients planned for this campaign.
  const totalRecipients = await prisma.campaignRecipient.count({
    where: { campaignId },
  });

  if (totalRecipients === 0) {
    return {
      available: false,
      reason: 'No recipients planned for this campaign.',
    };
  }

  // 2. Historical throughput from completed executions of this campaign.
  // Only COMPLETED executions are considered: failed, cancelled, incomplete,
  // PENDING and RUNNING executions cannot distort the projection.
  const executions = await prisma.campaignExecution.findMany({
    where: {
      campaignId,
      status: 'COMPLETED',
    },
    include: {
      recipients: {
        select: {
          status: true,
          sentAt: true,
        },
      },
    },
    orderBy: { completedAt: 'desc' },
  });

  let totalProviderAcceptedSends = 0;
  let totalElapsedMinutes = 0;
  let informativeExecutions = 0;

  for (const execution of executions) {
    // Provider-accepted sends: any recipient with a recorded send timestamp.
    const accepted = execution.recipients.filter((r) => r.sentAt != null);

    if (accepted.length < MIN_INFORMATIVE_SENDS) continue;

    // Wall-clock execution time: startedAt (worker began processing) to
    // completedAt (parent marked COMPLETED). This includes startup delay
    // (startedAt -> first send) and final settlement (last send -> completedAt),
    // so the projected rate is conservative and matches the elapsed time an
    // operator will actually observe. Using only max(sentAt) - min(sentAt)
    // excludes those periods and materially overestimates throughput.
    const startedMs = execution.startedAt?.getTime();
    const completedMs = execution.completedAt?.getTime();

    if (
      typeof startedMs !== 'number' ||
      !Number.isFinite(startedMs) ||
      typeof completedMs !== 'number' ||
      !Number.isFinite(completedMs) ||
      completedMs <= startedMs
    ) {
      // Execution has no reliable wall-clock duration; cannot measure throughput.
      continue;
    }

    const elapsedMs = completedMs - startedMs;
    const elapsedMinutes = elapsedMs / MS_PER_MINUTE;

    // Skip near-instant executions so a short burst cannot inflate the rate.
    if (elapsedMinutes < MIN_ELAPSED_MINUTES) continue;

    totalProviderAcceptedSends += accepted.length;
    totalElapsedMinutes += elapsedMinutes;
    informativeExecutions += 1;
  }

  if (informativeExecutions < MIN_INFORMATIVE_EXECUTIONS) {
    return {
      available: false,
      reason:
        'No reliable historical sending data available for this campaign. Run an execution first to establish throughput.',
      totalRecipients,
    };
  }

  // 3. Representative rate: aggregate wall-clock throughput across informative
  // executions. Each accepted message counts equally; execution duration is
  // summed per execution so pauses between executions do not dilute the rate.
  const ratePerMinute = totalProviderAcceptedSends / totalElapsedMinutes;

  if (!Number.isFinite(ratePerMinute) || ratePerMinute <= 0) {
    return {
      available: false,
      reason:
        'Historical throughput could not be determined reliably. Run an execution first to establish throughput.',
      totalRecipients,
    };
  }

  // 4. Projected duration and completion.
  const projectedDurationMinutes = Math.ceil(totalRecipients / ratePerMinute);
  const projectedCompletionAt = new Date(
    scheduledAt.getTime() + projectedDurationMinutes * MS_PER_MINUTE
  );

  // 5. IST deadline check (same-IST-calendar-day deadline: 23:59:59.999 IST).
  const deadlineAt = getISTDeadlineForDate(scheduledAt);
  const withinDeadline =
    projectedCompletionAt.getTime() <= deadlineAt.getTime();
  const minutesToDeadline = Math.round(
    (deadlineAt.getTime() - scheduledAt.getTime()) / MS_PER_MINUTE
  );

  return {
    available: true,
    totalRecipients,
    historicalExecutionsUsed: informativeExecutions,
    ratePerMinute,
    projectedDurationMinutes,
    projectedCompletionAt: projectedCompletionAt.toISOString(),
    deadlineAt: deadlineAt.toISOString(),
    withinDeadline,
    minutesToDeadline,
  };
}
