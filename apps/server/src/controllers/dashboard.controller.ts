import { Request, Response } from 'express';
import { prisma } from '../config/db';
import { IST_OFFSET_MS, isScheduleDeadlinePassed } from '../utils/istDeadline.util';
import { getProviderHealthSnapshot } from '../services/providerHealth.service';

/**
 * GET /api/dashboard
 *
 * Minimal operational summary built entirely from real rows. No stored
 * counters, no mock values, no new analytics architecture: every number is a
 * count or a read of the tables the rest of the CMS already uses.
 */
export const getDashboardSummary = async (req: Request, res: Response) => {
  try {
    // Local calendar day for "today" in the server's own timezone, which is how
    // the rest of the app renders dates. The window is inclusive/exclusive so a
    // row is counted exactly once.
    const now = new Date();
    // Calendar-day "today" statistics are computed in Asia/Kolkata (IST) so the
    // dashboard day matches the same-day IST execution deadline semantics.
    const istNowMs = now.getTime() + IST_OFFSET_MS;
    const istDayStartMs = Math.floor(istNowMs / 86400000) * 86400000;
    const startOfToday = new Date(istDayStartMs - IST_OFFSET_MS);
    const startOfTomorrow = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);

    const [
      totalRecipients,
      activeRecipients,
      scheduledCampaigns,
      sentToday,
      deliveredToday,
      readToday,
      failedToday,
      nextSchedule,
      recentActivity,
      activeExecutions,
    ] = await Promise.all([
      prisma.recipient.count(),
      prisma.recipient.count({ where: { status: 'ACTIVE' } }),
      // "Scheduled" means genuinely upcoming: a SCHEDULED plan whose send time
      // is still in the future. Stale development/test schedules whose
      // scheduledAt has already passed are NOT upcoming work and must not be
      // counted, otherwise the dashboard reports scheduled campaigns that can
      // never run.
      prisma.campaignSchedule.count({ where: { status: 'SCHEDULED', scheduledAt: { gt: now } } }),
      prisma.campaignExecutionRecipient.count({ where: { sentAt: { gte: startOfToday, lt: startOfTomorrow } } }),
      prisma.campaignExecutionRecipient.count({ where: { deliveredAt: { gte: startOfToday, lt: startOfTomorrow } } }),
      prisma.campaignExecutionRecipient.count({ where: { readAt: { gte: startOfToday, lt: startOfTomorrow } } }),
      prisma.campaignExecutionRecipient.count({ where: { status: 'FAILED', updatedAt: { gte: startOfToday, lt: startOfTomorrow } } }),
      // The nearest genuinely future SCHEDULED plan (stale past plans are skipped).
      prisma.campaignSchedule.findFirst({
        where: { status: 'SCHEDULED', scheduledAt: { gt: now } },
        orderBy: { scheduledAt: 'asc' },
        select: {
          id: true,
          scheduledAt: true,
          timezone: true,
          campaign: { select: { id: true, name: true, status: true } },
        },
      }),
      // A small, read-only slice of the existing History model.
      prisma.campaignExecutionRecipient.findMany({
        orderBy: { updatedAt: 'desc' },
        take: 8,
        select: {
          executionId: true,
          recipientId: true,
          name: true,
          whatsappNumber: true,
          status: true,
          sentAt: true,
          deliveredAt: true,
          readAt: true,
          updatedAt: true,
          execution: { select: { id: true, campaign: { select: { name: true } } } },
        },
      }),
      // Active campaign executions with their recipients, used to build the
      // per-execution progress and delivery funnel sections of the dashboard.
      prisma.campaignExecution.findMany({
        select: {
          id: true,
          campaign: { select: { name: true } },
          recipients: {
            select: {
              executionId: true,
              recipientId: true,
              status: true,
              sentAt: true,
            },
          },
        },
      }),
    ]);

  // === Campaign execution progress per active execution ===
  const executionProgress = activeExecutions.map((exec) => {
    const recipients = exec.recipients;
    const total = recipients.length;
    const pending = recipients.filter((r) => r.status === 'PENDING').length;
    const inFlight = recipients.filter(
      (r) => r.status === 'SENDING' || r.status === 'RUNNING'
    ).length;
    const sent = recipients.filter((r) => r.status === 'SENT').length;
    const delivered = recipients.filter((r) => r.status === 'DELIVERED').length;
    const read = recipients.filter((r) => r.status === 'READ').length;
    const failed = recipients.filter((r) => r.status === 'FAILED').length;
    const expired = recipients.filter((r) => r.status === 'EXPIRED').length;
    const uncertain = recipients.filter((r) => r.status === 'UNCERTAIN').length;
    const ambiguous = recipients.filter((r) => r.status === 'AMBIGUOUS').length;

    // SENT + DELIVERED + READ count as delivery progress. FAILED and EXPIRED are
    // terminal non-delivery outcomes. PENDING / SENDING / RUNNING are remaining
    // auto-sendable work. UNCERTAIN / AMBIGUOUS will never auto-complete and
    // require operator attention; none of them should be reported as Complete.
    const deliveredCount = sent + delivered + read;
    const remainingWork = pending + inFlight;
    const unresolved = uncertain + ambiguous;

    const nowMs = Date.now();
    const windowStartMs = nowMs - 30 * 60 * 1000;
    const sentInWindow = recipients.filter((r) => {
      const sentAtMs = r.sentAt ? r.sentAt.getTime() : null;
      // Honest throughput: only count real, non-future provider-accepted sends.
      return (
        sentAtMs != null &&
        Number.isFinite(sentAtMs) &&
        sentAtMs <= nowMs &&
        sentAtMs >= windowStartMs
      );
    }).length;
    const ratePerMinute = sentInWindow / 30;

    let estimateText, estimateMinutes, estimateAt;
    if (remainingWork > 0) {
      // Actual remaining send workload: pending plus in-flight accepts.
      if (Number.isFinite(ratePerMinute) && ratePerMinute > 0) {
        estimateMinutes = Math.ceil(remainingWork / ratePerMinute);
        estimateAt = new Date(nowMs + estimateMinutes * 60 * 1000);
        estimateText = `Est. ${estimateAt.toLocaleTimeString()} (${estimateMinutes} min remaining)`;
      } else {
        estimateText = 'Estimate unavailable — no provider-accepted sends in window';
        estimateMinutes = null;
        estimateAt = null;
      }
    } else if (unresolved > 0) {
      estimateText = 'Unresolved — operator attention required';
      estimateMinutes = null;
      estimateAt = null;
    } else {
      // No remaining auto-sendable work and no unresolved recipients.
      if (failed > 0 || expired > 0) {
        estimateText = 'Completed with failures';
      } else {
        estimateText = 'Complete';
      }
      estimateMinutes = 0;
      estimateAt = new Date(nowMs);
    }

    return {
      executionId: exec.id,
      campaignName: exec.campaign?.name || 'Unknown',
      totalRecipients: total,
      pendingRecipients: pending,
      currentlyProcessing: inFlight,
      providerAcceptedSends: sent,
      deliveredRecipients: delivered,
      readRecipients: read,
      failedRecipients: failed,
      uncertainRecipients: uncertain,
      ambiguousRecipients: ambiguous,
      expiredRecipients: expired,
      progressPercent: total > 0 ? Math.round(deliveredCount / total * 100) : 0,
      completionEstimate: {
        text: estimateText,
        minutesRemaining: estimateMinutes,
        estimatedAt: estimateAt ? estimateAt.toISOString() : null,
        isEstimate: true,
      },
    };
  });

  // === Delivery funnel (provider acceptance vs delivery confirmation) ===
  const allRecipients = activeExecutions.flatMap((exec) => exec.recipients);

  const dedupedRecipients = new Map<
    string,
    { executionId: string; recipientId: string; status: string }
  >();

  allRecipients.forEach((r) => {
    const key = `${r.executionId}:${r.recipientId}`;
    const existing = dedupedRecipients.get(key);
    if (!existing) {
      dedupedRecipients.set(key, {
        executionId: r.executionId,
        recipientId: r.recipientId,
        status: r.status,
      });
    } else {
      const statusPriority: Record<string, number> = {
        EXPIRED: 6,
        FAILED: 5,
        READ: 4,
        DELIVERED: 3,
        SENT: 2,
        UNCERTAIN: 1,
        AMBIGUOUS: 1,
        PENDING: 0,
        SENDING: 0,
      };
      const existingPriority = statusPriority[existing.status] || 0;
      const newPriority = statusPriority[r.status] || 0;
      if (newPriority > existingPriority) {
        dedupedRecipients.set(key, {
          executionId: r.executionId,
          recipientId: r.recipientId,
          status: r.status,
        });
      }
    }
  });

  const funnel = {
    providerAccepted: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    uncertain: 0,
    ambiguous: 0,
    expired: 0,
    pending: 0,
    inFlight: 0,
  };

  dedupedRecipients.forEach((r) => {
    switch (r.status) {
      case 'SENT':
        funnel.providerAccepted++;
        break;
      case 'DELIVERED':
        funnel.delivered++;
        break;
      case 'READ':
        funnel.read++;
        break;
      case 'FAILED':
        funnel.failed++;
        break;
      case 'UNCERTAIN':
        funnel.uncertain++;
        break;
      case 'AMBIGUOUS':
        funnel.ambiguous++;
        break;
      case 'EXPIRED':
        funnel.expired++;
        break;
      case 'PENDING':
        funnel.pending++;
        break;
      case 'SENDING':
        funnel.inFlight++;
        break;
    }
  });

  // === Expired scheduled campaigns (same-day IST 23:59:59.999 deadline) ===
  // Shared semantics with the worker/scheduler; display only, no DB mutation.
  const allSchedules = await prisma.campaignSchedule.findMany({
    where: { status: 'SCHEDULED' },
    select: {
      id: true,
      scheduledAt: true,
      timezone: true,
      campaign: {
        select: { id: true, name: true, status: true },
      },
    },
  });

  const expiredSchedules = allSchedules.filter((schedule) =>
    isScheduleDeadlinePassed(schedule.scheduledAt, now)
  ).map((schedule) => ({
    campaignName: schedule.campaign?.name || 'Unknown',
    campaignId: schedule.campaign?.id || '',
    scheduledAt: schedule.scheduledAt.toISOString(),
    timezone: schedule.timezone,
    scheduleId: schedule.id,
    expiredStatus: 'expired',
    operatorActionRequired: true,
  }));

  // Read-only provider health snapshot for the dashboard. No recovery probe is
  // initiated and no provider state is mutated. Redacted to a safe summary so
  // any authenticated role (including EDITOR) can view it; sensitive
  // probe ownership/epoch are excluded here and available only via the ADMIN
  // /api/safety/provider-state view.
  let providerSummary: Record<string, unknown>;
  try {
    const ph = await getProviderHealthSnapshot();
    providerSummary = {
      provider: ph.provider,
      providerAuthFailed: ph.providerAuthFailed,
      blocked: ph.blocked,
      connection: { status: ph.connection.status },
    };
  } catch {
    providerSummary = {
      provider: 'unknown',
      providerAuthFailed: false,
      blocked: { blocked: false, reason: 'Provider status is currently unavailable.' },
      connection: { status: 'UNAVAILABLE' },
    };
  }

  return res.json({
    success: true,
    data: {
      generatedAt: now.toISOString(),
      provider: providerSummary,
      today: {
        from: startOfToday.toISOString(),
        to: startOfTomorrow.toISOString(),
      },
      totals: { totalRecipients, activeRecipients, scheduledCampaigns },
      todayCounts: { sentToday, deliveredToday, readToday, failedToday },
      nextScheduledCampaign: nextSchedule
        ? {
            scheduleId: nextSchedule.id,
            campaignId: nextSchedule.campaign.id,
            campaignName: nextSchedule.campaign.name,
            campaignStatus: nextSchedule.campaign.status,
            scheduledAt: nextSchedule.scheduledAt.toISOString(),
            timezone: nextSchedule.timezone,
          }
        : null,
      recentActivity: recentActivity.map((row) => ({
        executionId: row.executionId,
        campaignId: row.execution.id,
        campaignName: row.execution.campaign.name,
        recipientName: row.name,
        recipientPhone: row.whatsappNumber,
        status: row.status,
        sentAt: row.sentAt ? row.sentAt.toISOString() : null,
        deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
        readAt: row.readAt ? row.readAt.toISOString() : null,
        updatedAt: row.updatedAt.toISOString(),
      })),
      executionProgress,
      deliveryFunnel: funnel,
      completionEstimates: executionProgress.map((execution) => execution.completionEstimate),
      expiredScheduledCampaigns: expiredSchedules,
    },
  });
  } catch (error) {
    return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Failed to load dashboard summary' } });
  }
};
