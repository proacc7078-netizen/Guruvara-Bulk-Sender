import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import axios from 'axios';
import { Sidebar } from '../components/Sidebar';
import {
  AlertCircle,
  ArrowRight,
  CalendarClock,
  CheckCircle,
  Clock3,
  Eye,
  FileSpreadsheet,
  Megaphone,
  Plus,
  RefreshCw,
  Send,
  TriangleAlert,
  Users,
  XCircle,
} from 'lucide-react';

interface NextScheduledCampaign {
  scheduleId: string;
  campaignId: string;
  campaignName: string;
  campaignStatus: string;
  scheduledAt: string;
  timezone: string;
}

interface RecentActivityItem {
  executionId: string;
  campaignName: string;
  recipientName: string | null;
  recipientPhone: string;
  status: string;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  updatedAt: string;
}

interface DeliveryFunnel {
  providerAccepted: number;
  delivered: number;
  read: number;
  failed: number;
  uncertain: number;
  ambiguous: number;
  expired: number;
  pending: number;
  inFlight: number;
}

interface ExecutionProgress {
  executionId: string;
  campaignName: string;
  totalRecipients: number;
  pendingRecipients: number;
  currentlyProcessing: number;
  providerAcceptedSends: number;
  deliveredRecipients: number;
  readRecipients: number;
  failedRecipients: number;
  uncertainRecipients: number;
  ambiguousRecipients: number;
  expiredRecipients: number;
  progressPercent: number;
  completionEstimate: {
    text: string;
    minutesRemaining: number | null;
    estimatedAt: string | null;
    isEstimate: boolean;
  };
}

interface ExpiredSchedule {
  campaignName: string;
  campaignId: string;
  scheduledAt: string;
  timezone: string;
  scheduleId: string;
  expiredStatus: string;
  operatorActionRequired: boolean;
}

/** Pre-scheduling ETA projection returned by GET /api/campaigns/:id/schedule/projection */
interface ScheduleProjection {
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

interface DashboardData {
  generatedAt: string;
  provider: {
    provider: string;
    providerAuthFailed: boolean;
    blocked: { blocked: boolean; reason: string };
    connection: { status: string };
  };
  totals: { totalRecipients: number; activeRecipients: number; scheduledCampaigns: number };
  todayCounts: { sentToday: number; deliveredToday: number; readToday: number; failedToday: number };
  nextScheduledCampaign: NextScheduledCampaign | null;
  recentActivity: RecentActivityItem[];
  executionProgress: ExecutionProgress[];
  deliveryFunnel: DeliveryFunnel;
  completionEstimates: Array<{ text: string; isEstimate: boolean }>;
  expiredScheduledCampaigns: ExpiredSchedule[];
}

function formatDateTime(iso: string, timezone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

function formatISTDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Unavailable';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'Unavailable';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(date) + ' IST';
  } catch {
    return 'Unavailable';
  }
}

function formatTimeOnly(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'Unavailable';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(date);
  } catch {
    return 'Unavailable';
  }
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'READ':
      return 'border-success/40 bg-success/10 text-success';
    case 'DELIVERED':
      return 'border-success/40 bg-success/10 text-success';
    case 'SENT':
      return 'border-info/40 bg-info/10 text-info';
    case 'FAILED':
      return 'border-destructive/40 bg-destructive/10 text-destructive';
    default:
      return 'border-border bg-muted text-muted-foreground';
  }
}

function statusTileTone(label: string): string {
  switch (label) {
    case 'Pending':
      return 'text-warning';
    case 'Processing':
      return 'text-info';
    case 'Provider Accepted':
      return 'text-info';
    case 'Delivered':
      return 'text-success';
    case 'Read':
      return 'text-success';
    case 'Failed':
      return 'text-destructive';
    case 'Uncertain':
      return 'text-warning';
    case 'Ambiguous':
      return 'text-warning';
    case 'Expired':
      return 'text-muted-foreground';
    default:
      return 'text-foreground';
  }
}

function MetricCard({
  icon,
  label,
  value,
  hint,
  hintTone,
}: {
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  hintTone?: string;
}) {
  return (
    <div className="app-card app-card-padded flex flex-col justify-between gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</span>
        <span className="text-muted-foreground">{icon}</span>
      </div>
      <p className="text-2xl font-bold tabular-nums tracking-tight text-foreground">{value}</p>
      {hint ? (
        <p className="text-xs font-normal text-muted-foreground">
          <span className={hintTone ?? ''}>{hint}</span>
        </p>
      ) : null}
    </div>
  );
}

function PrimaryStatusTile({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: number;
  sub: string;
  tone: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={`mt-1 text-xl font-bold tabular-nums ${tone}`}>{value.toLocaleString('en-US')}</p>
      <p className="mt-1 text-[11px] font-normal text-muted-foreground">{sub}</p>
    </div>
  );
}

export default function Dashboard() {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<DashboardData | null>(null);

  // Pre-scheduling Projected ETA for the upcoming scheduled campaign.
  const [projection, setProjection] = useState<ScheduleProjection | null>(null);
  const [projectionLoading, setProjectionLoading] = useState(false);
  const [projectionError, setProjectionError] = useState('');

  const projectionKeyRef = useRef<string | null>(null);
  const projectionAbortRef = useRef<AbortController | null>(null);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollingRef = useRef(false);
  const activeWorkRef = useRef(false);

  // Primitive projection identity: dashboard polling may replace the campaign
  // object without changing the scheduled campaign itself.
  const projectionCampaignId = data?.nextScheduledCampaign?.campaignId ?? null;
  const projectionScheduledAt = data?.nextScheduledCampaign?.scheduledAt ?? null;
  const projectionTimezone = data?.nextScheduledCampaign?.timezone ?? null;
  const projectionKey = projectionCampaignId && projectionScheduledAt && projectionTimezone
    ? JSON.stringify([projectionCampaignId, projectionScheduledAt, projectionTimezone])
    : null;

  const load = useCallback(async (isRefresh = false) => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    if (isRefresh) setRefreshing(true);
    try {
      const response = await axios.get<{ success: boolean; data: DashboardData }>('/api/dashboard');
      if (response.data.success) {
        setData(response.data.data);
        setError('');
      } else {
        setError('Failed to load dashboard summary.');
      }
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 401) {
        navigate('/login');
        return;
      }
      setError('Unable to load dashboard. Please check your connection and try again.');
    } finally {
      setLoading(false);
      setRefreshing(false);
      pollingRef.current = false;
    }
  }, [navigate]);

  const fetchProjection = useCallback(async (key: string, campaignId: string, scheduledAt: string, timezone: string, signal?: AbortSignal) => {
    // Only proceed if this request is still the current one.
    if (projectionKeyRef.current !== key) return;

    setProjectionLoading(true);
    setProjectionError('');

    try {
      const res = await axios.get<{ success: boolean; data: ScheduleProjection }>(
        `/api/campaigns/${campaignId}/schedule/projection`,
        { params: { scheduledAt, timezone }, signal }
      );

      // Guard against a stale response overwriting a newer request's result.
      if (projectionKeyRef.current !== key) return;

      if (res.data.success) {
        setProjection(res.data.data);
      } else {
        setProjectionError('Failed to load projected ETA.');
      }
    } catch (err) {
      // Abort is expected when the scheduled campaign changes or the page unmounts.
      if (signal?.aborted || (axios.isAxiosError(err) && err.code === 'ERR_CANCELED')) return;
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        setProjectionError('Campaign not found.');
      } else {
        setProjectionError('Unable to load projected ETA.');
      }
    } finally {
      // Only clear loading if this request is still current.
      if (projectionKeyRef.current === key) {
        setProjectionLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!projectionKey || !projectionCampaignId || !projectionScheduledAt || !projectionTimezone) {
      projectionKeyRef.current = null;
      setProjection(null);
      setProjectionError('');
      setProjectionLoading(false);
      return;
    }

    // Same primitive key means the scheduled dispatch is unchanged. Do not
    // cancel or restart its request just because dashboard data was refreshed.
    if (projectionKeyRef.current === projectionKey) return;

    const controller = new AbortController();
    projectionAbortRef.current = controller;
    projectionKeyRef.current = projectionKey;
    setProjection(null);
    setProjectionError('');
    setProjectionLoading(true);

    void fetchProjection(
      projectionKey,
      projectionCampaignId,
      projectionScheduledAt,
      projectionTimezone,
      controller.signal,
    );

    return () => {
      // This cleanup owns only this effect's controller. It cannot abort a
      // newer request created by a later effect instance.
      controller.abort();
      if (projectionAbortRef.current === controller) {
        projectionAbortRef.current = null;
      }
    };
  }, [
    projectionKey,
    projectionCampaignId,
    projectionScheduledAt,
    projectionTimezone,
    fetchProjection,
  ]);

  useEffect(() => {
    load();
  }, [load]);

  const hasActiveWork = executionProgressSomeActiveWork(data);

  useEffect(() => {
    if (hasActiveWork === activeWorkRef.current) return;
    activeWorkRef.current = hasActiveWork;

    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }

    if (hasActiveWork) {
      timerRef.current = setInterval(() => {
        // load() exclusively owns the overlap lock for both manual and
        // automatic refreshes.
        void load(true);
      }, 30_000);
    }
  }, [hasActiveWork, load]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  if (loading) {
    return <div className="flex h-screen items-center justify-center">Loading...</div>;
  }

  const totalRecipients = data?.totals.totalRecipients ?? 0;
  const activeRecipients = data?.totals.activeRecipients ?? 0;
  const hasRecipients = totalRecipients > 0;
  const sentToday = data?.todayCounts.sentToday ?? 0;
  const deliveredToday = data?.todayCounts.deliveredToday ?? 0;
  const readToday = data?.todayCounts.readToday ?? 0;
  const failedToday = data?.todayCounts.failedToday ?? 0;
  const executionProgress = data?.executionProgress ?? [];
  const deliveryFunnel = data?.deliveryFunnel ?? {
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
  const expiredSchedules = data?.expiredScheduledCampaigns ?? [];
  const providerHealth = data?.provider;
  const providerBlocked = Boolean(providerHealth?.blocked?.blocked);
  const providerUnavailable = providerHealth?.connection?.status === 'UNAVAILABLE';
  const providerConnectionStatus = providerHealth?.connection?.status;
  const providerHealthyConnection = providerConnectionStatus === 'CONNECTED';
  const providerAuthFailed = providerHealth?.providerAuthFailed === true;
  const providerAuthValid = providerHealth?.providerAuthFailed === false;
  const providerAuthUnknown = providerHealth != null && typeof providerHealth.providerAuthFailed !== 'boolean';
  const providerSendingAvailable = providerHealthyConnection && providerAuthValid && !providerBlocked;
  const providerWarning = !providerHealthyConnection || !providerAuthValid || providerBlocked || providerUnavailable;

  const formatCount = (value: number | null | undefined) =>
    (Number.isFinite(value) ? Number(value) : 0).toLocaleString('en-US');

  // --- Primary execution selection ---
  // Approved priority (from the redesign spec):
  //   1. Unfinished execution with in-flight recipient work first,
  //   2. Other unfinished executions,
  //   3. Terminal executions are excluded from primary selection.
  //
  // API limitation: GET /api/dashboard does not expose CampaignExecution.status
  // (RUNNING / PAUSED / PENDING), startedAt, or scheduledAt for individual
  // executions. Without those fields the frontend cannot reliably distinguish
  // RUNNING from PAUSED, nor determine each execution's IST calendar day and
  // therefore its deadline. Estimated completion is NOT treated as an IST
  // deadline — it is only used as a tie-breaker for display ordering.
  const unfinishedExecutions = executionProgress.filter(
    (e) => e.completionEstimate.text !== 'Complete' && e.completionEstimate.text !== 'Completed with failures',
  );
  const primaryExecution =
    unfinishedExecutions.length > 0
      ? unfinishedExecutions.sort((a, b) => {
          const aInFlight = a.currentlyProcessing > 0 ? 0 : 1;
          const bInFlight = b.currentlyProcessing > 0 ? 0 : 1;
          if (aInFlight !== bInFlight) return aInFlight - bInFlight;
          const aTime = a.completionEstimate.estimatedAt
            ? new Date(a.completionEstimate.estimatedAt).getTime()
            : Infinity;
          const bTime = b.completionEstimate.estimatedAt
            ? new Date(b.completionEstimate.estimatedAt).getTime()
            : Infinity;
          return aTime - bTime;
        })[0]
      : null;
  const otherExecutions = executionProgress.filter(
    (e) => primaryExecution && e.executionId !== primaryExecution.executionId,
  );

  // --- Primary execution deadline state ---
  // API limitation: execution date (startedAt / scheduledAt) is not exposed by
  // GET /api/dashboard, so the execution's IST calendar day — and therefore its
  // same-day 23:59:59.999 IST deadline — cannot be established. Deadline status
  // is reported as unavailable rather than applying today's deadline to an
  // execution that may belong to another IST day.
  let deadlineState = 'Deadline unavailable — execution date not exposed by API';
  let etaDisplay = '—';
  let etaRemaining = '';
  let progressPct = 0;
  let sentOrRead = 0;

  if (primaryExecution) {
    const progress = Math.min(100, Math.max(0, primaryExecution.progressPercent));
    progressPct = progress;
    const deliveredCount =
      primaryExecution.providerAcceptedSends +
      primaryExecution.deliveredRecipients +
      primaryExecution.readRecipients;
    sentOrRead = deliveredCount;

    const estimate = primaryExecution.completionEstimate;
    const isComplete = estimate.text === 'Complete';
    const isCompletedWithFailures = estimate.text === 'Completed with failures';
    const isUnresolved = estimate.text?.startsWith('Unresolved');
    const isUnavailable = estimate.text?.startsWith('Estimate unavailable');
    const isEstimate = Boolean(estimate.isEstimate) && Number.isFinite(estimate.minutesRemaining);

    if (isComplete) {
      etaDisplay = 'Complete';
      etaRemaining = '';
    } else if (isCompletedWithFailures) {
      etaDisplay = 'Completed with failures';
      etaRemaining = '';
    } else if (isUnresolved) {
      etaDisplay = 'Unresolved';
      etaRemaining = 'operator attention required';
    } else if (isUnavailable) {
      etaDisplay = 'Estimate unavailable';
      etaRemaining = 'no provider-accepted sends in window';
    } else if (isEstimate && estimate.estimatedAt) {
      const etaTime = formatTimeOnly(estimate.estimatedAt);
      etaDisplay = etaTime === 'Unavailable' ? etaTime : `${etaTime} IST`;
      etaRemaining = `(${estimate.minutesRemaining} min remaining)`;
    } else {
      etaDisplay = estimate.text || '—';
      etaRemaining = '';
    }
  }

  // --- Attention items ---
  const attentionItems: {
    title: string;
    detail: string;
    icon: React.ReactNode;
    tone: 'expired' | 'unresolved' | 'failed' | 'warn';
    action?: { label: string; to: string };
  }[] = [];

  if (expiredSchedules.length > 0) {
    attentionItems.push({
      title: 'Expired scheduled campaign',
      detail: `${expiredSchedules.length} scheduled campaign${expiredSchedules.length === 1 ? '' : 's'} passed the same-day IST deadline. Recipients were not claimed; no automatic next-day carryover.`,
      icon: <Clock3 className="h-4 w-4" aria-hidden="true" />,
      tone: 'expired',
    });
  }

  const unresolvedCount = deliveryFunnel.uncertain + deliveryFunnel.ambiguous;
  if (unresolvedCount > 0) {
    attentionItems.push({
      title: 'Unresolved recipients',
      detail: `${deliveryFunnel.uncertain} UNCERTAIN and ${deliveryFunnel.ambiguous} AMBIGUOUS need operator reconciliation before any resend.`,
      icon: <TriangleAlert className="h-4 w-4 text-warning" aria-hidden="true" />,
      tone: 'unresolved',
    });
  }

  if (failedToday > 0) {
    attentionItems.push({
      title: `${failedToday} delivery ${failedToday === 1 ? 'failure' : 'failures'} today`,
      detail: 'Review the failed rows in History before retrying the campaign.',
      icon: <XCircle className="h-4 w-4 text-destructive" aria-hidden="true" />,
      tone: 'failed',
      action: { label: 'Open History', to: '/history' },
    });
  }

  const upcoming = data?.nextScheduledCampaign
    ? [
        {
          title: data.nextScheduledCampaign.campaignName,
          meta: `${formatDateTime(data.nextScheduledCampaign.scheduledAt, data.nextScheduledCampaign.timezone)} · ${data.nextScheduledCampaign.timezone}`,
          status: data.nextScheduledCampaign.campaignStatus,
          scheduledAt: data.nextScheduledCampaign.scheduledAt,
        },
      ]
    : [];

  return (
    <div className="app-shell">
      <Sidebar />
      <main className="app-main">
        <div className="mx-auto w-full max-w-[1440px] space-y-6 px-4 py-6 sm:px-6 lg:px-8">
          {/* Header */}
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h1 className="page-title">Dashboard</h1>
              <p className="page-subtitle">Operations overview for recipients, messages, campaigns and delivery.</p>
              {data && (
                <p className="meta-text mt-1">Updated {formatDateTime(data.generatedAt)}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => load(true)}
                disabled={refreshing}
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-3.5 text-[13px] font-medium text-foreground shadow-card transition-colors hover:bg-muted disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
                {refreshing ? 'Refreshing' : 'Refresh'}
              </button>
              <button
                onClick={() => navigate('/campaigns/new')}
                className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground shadow-card transition-colors hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                <Plus className="h-[18px] w-[18px]" aria-hidden="true" />
                New Campaign
              </button>
            </div>
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm font-medium text-destructive" role="alert">
              <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              {error}
            </div>
          )}

          {/* Section B: Overview KPIs */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-5">
            <MetricCard
              icon={<Users className="h-5 w-5" aria-hidden="true" />}
              label="Total Recipients"
              value={(data?.totals.totalRecipients ?? 0).toLocaleString('en-US')}
              hint={hasRecipients ? `${activeRecipients.toLocaleString('en-US')} active` : 'No recipients yet'}
            />
            <MetricCard
              icon={<CalendarClock className="h-5 w-5" aria-hidden="true" />}
              label="In Flight"
              value={deliveryFunnel.inFlight.toLocaleString('en-US')}
              hint="currently processing"
            />
            <MetricCard
              icon={<Send className="h-5 w-5" aria-hidden="true" />}
              label="Provider Accepted"
              value={deliveryFunnel.providerAccepted.toLocaleString('en-US')}
              hint="provider accepted (today)"
            />
            <MetricCard
              icon={<Megaphone className="h-5 w-5" aria-hidden="true" />}
              label="Scheduled Campaigns"
              value={data?.totals.scheduledCampaigns ?? 0}
              hint={
                data?.nextScheduledCampaign
                  ? `Next ${formatDateTime(data.nextScheduledCampaign.scheduledAt, data.nextScheduledCampaign.timezone)}`
                  : 'No upcoming dispatch'
              }
            />
            <MetricCard
              icon={<Send className="h-5 w-5" aria-hidden="true" />}
              label="Delivered Today"
              value={deliveredToday.toLocaleString('en-US')}
              hint={`${readToday.toLocaleString('en-US')} read · ${failedToday.toLocaleString('en-US')} failed`}
            />
          </div>
          <p className="text-[12px] text-muted-foreground mt-[-8px] mb-4">
            Provider acceptance, delivery and read are tracked as distinct statuses.
          </p>

          {/* Section C: Operational Attention */}
          <section className="app-card app-card-padded space-y-4" aria-label="Needs Attention">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="card-title">Attention</h2>
                <p className="meta-text mt-0.5">Operational items requiring review.</p>
              </div>
              <span
                className={`rounded-full border px-2.5 py-1 text-xs font-semibold ${
                  attentionItems.length > 0
                    ? 'border-warning/40 bg-warning/10 text-warning'
                    : 'border-success/40 bg-success/10 text-success'
                }`}
              >
                {attentionItems.length} {attentionItems.length === 1 ? 'item' : 'items'}
              </span>
            </div>
            {attentionItems.length > 0 ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {attentionItems.map((item) => {
                  const toneClass =
                    item.tone === 'expired'
                      ? 'border-warning/40 bg-warning/10'
                      : item.tone === 'unresolved'
                        ? 'border-warning/40 bg-warning/10'
                        : item.tone === 'failed'
                          ? 'border-destructive/40 bg-destructive/10'
                          : 'border-primary/40 bg-primary/10';
                  const textClass =
                    item.tone === 'failed' ? 'text-destructive' : 'text-warning';
                  return (
                    <div
                      key={item.title}
                      className={`space-y-1 rounded-lg border p-3.5 ${toneClass}`}
                    >
                      <div className="flex items-center gap-2">
                        <span className={`shrink-0 ${textClass}`}>{item.icon}</span>
                        <p className="text-xs font-semibold text-foreground">{item.title}</p>
                      </div>
                      <p className="text-xs font-normal leading-relaxed text-muted-foreground">
                        {item.detail}
                      </p>
                      {item.action ? (
                        <div className="pt-1">
                          <button
                            onClick={() => navigate(item.action!.to)}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-warning hover:underline"
                          >
                              {item.action!.label}
                            <ArrowRight className="h-[14px] w-[14px]" aria-hidden="true" />
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs font-normal leading-relaxed text-muted-foreground">
                Nothing needs attention right now. Today&rsquo;s sends are on track.
              </p>
            )}
          </section>

          {/* Section D: Primary Execution */}
          {primaryExecution && (
            <section className="app-card app-card-padded space-y-4" aria-label="Primary Execution">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="card-title">Primary Execution</h2>
                  <p className="meta-text mt-0.5">
                    Selected: unfinished execution with in-flight recipient work first, then earliest estimated completion (execution status and deadline date not exposed by dashboard API)
                  </p>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${
                    primaryExecution.currentlyProcessing > 0
                      ? 'border-success/40 bg-success/10 text-success'
                      : 'border-muted text-muted-foreground'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      primaryExecution.currentlyProcessing > 0 ? 'bg-success' : 'bg-muted'
                    }`} aria-hidden="true" />
                  {primaryExecution.currentlyProcessing > 0 ? 'In-flight work' : 'Work remaining'}
                </span>
              </div>
              <div className="rounded-lg border border-border bg-card p-4">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="font-semibold text-foreground">{primaryExecution.campaignName}</div>
                      <div className="text-[12px] font-mono text-muted-foreground mt-1">
                      Execution {primaryExecution.executionId} ·{' '}
                      {primaryExecution.currentlyProcessing > 0 ? 'In-flight work' : 'Work remaining'}
                    </div>
                  </div>
                </div>
                <div className="mt-4">
                  <div
                    className="h-2.5 overflow-hidden rounded-full bg-muted"
                    role="progressbar"
                    aria-label={`${primaryExecution.campaignName} progress`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progressPct}
                  >
                    <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${progressPct}%` }} />
                  </div>
                  <div className="mt-2 flex items-baseline gap-2">
                    <span className="text-xl font-bold tabular-nums text-foreground">
                      {progressPct}%
                    </span>
                    <span className="text-[13px] text-muted-foreground">
                      · {sentOrRead.toLocaleString('en-US')} / {primaryExecution.totalRecipients.toLocaleString('en-US')} sent or read
                    </span>
                  </div>
                </div>
                <div className="mt-4 flex items-center gap-3">
                  <span className="flex h-1.5 w-1.5 rounded-full bg-info animate-pulse" aria-hidden="true" />
                  <span className="text-xs font-medium text-foreground">Live ETA</span>
                  <span className="text-xs font-medium text-foreground">
                    — estimated completion <strong className="text-foreground">{etaDisplay}</strong>{' '}
                    {etaRemaining && <span className="text-muted-foreground">{etaRemaining}</span>}
                  </span>
                </div>
                <div className="mt-3 flex items-center gap-2 px-3 py-2 rounded-lg border border-border bg-muted/50">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">IST deadline</span>
                  <span className="text-xs font-semibold text-foreground">
                    unavailable — execution date not exposed by API
                  </span>
                  <span className="text-xs font-semibold text-muted-foreground">
                    {deadlineState}
                  </span>
                </div>
                <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <PrimaryStatusTile
                    label="Pending"
                    value={primaryExecution.pendingRecipients}
                    sub="awaiting send"
                    tone={statusTileTone('Pending')}
                  />
                  <PrimaryStatusTile
                    label="Processing"
                    value={primaryExecution.currentlyProcessing}
                    sub="in flight"
                    tone={statusTileTone('Processing')}
                  />
                  <PrimaryStatusTile
                    label="Provider Accepted"
                    value={primaryExecution.providerAcceptedSends}
                    sub="SENT"
                    tone={statusTileTone('Provider Accepted')}
                  />
                  <PrimaryStatusTile
                    label="Delivered"
                    value={primaryExecution.deliveredRecipients}
                    sub="delivered"
                    tone={statusTileTone('Delivered')}
                  />
                  <PrimaryStatusTile
                    label="Read"
                    value={primaryExecution.readRecipients}
                    sub="read"
                    tone={statusTileTone('Read')}
                  />
                  <PrimaryStatusTile
                    label="Failed"
                    value={primaryExecution.failedRecipients}
                    sub="permanent"
                    tone={statusTileTone('Failed')}
                  />
                  <PrimaryStatusTile
                    label="Uncertain"
                    value={primaryExecution.uncertainRecipients}
                    sub="needs reconciliation"
                    tone={statusTileTone('Uncertain')}
                  />
                  <PrimaryStatusTile
                    label="Ambiguous"
                    value={primaryExecution.ambiguousRecipients}
                    sub="needs reconciliation"
                    tone={statusTileTone('Ambiguous')}
                  />
                  <PrimaryStatusTile
                    label="Expired"
                    value={primaryExecution.expiredRecipients}
                    sub="not sent"
                    tone={statusTileTone('Expired')}
                  />
                </div>
              </div>
            </section>
          )}

          {/* Section E: Other Executions */}
          {otherExecutions.length > 0 && (
            <section className="app-card app-card-padded space-y-4" aria-label="Other Executions">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="card-title">Other Executions</h2>
                  <p className="meta-text mt-0.5">Compact views; do not compete with the primary execution.</p>
                </div>
              </div>
              <div className="space-y-3">
                {otherExecutions.map((execution) => {
                  const progress = Math.min(100, Math.max(0, execution.progressPercent));
                  const isComplete = execution.completionEstimate.text === 'Complete';
                  const isCompletedWithFailures = execution.completionEstimate.text === 'Completed with failures';
                  const isUnresolved = execution.completionEstimate.text?.startsWith('Unresolved');
                  const hasInFlight = execution.currentlyProcessing > 0;
                  const stateLabel = isComplete
                    ? 'Complete'
                    : isCompletedWithFailures
                      ? 'Completed with failures'
                      : isUnresolved
                        ? 'Unresolved'
                        : hasInFlight
                          ? 'In-flight work'
                          : 'Work remaining';
                  const stateTone = isComplete
                    ? 'text-success'
                    : isCompletedWithFailures
                      ? 'text-muted-foreground'
                      : isUnresolved
                        ? 'text-warning'
                        : hasInFlight
                          ? 'text-success'
                          : 'text-foreground';
                  const stateBg = isComplete
                    ? 'bg-success/10 border-success/40'
                    : isCompletedWithFailures
                      ? 'bg-muted/50 border-border'
                      : isUnresolved
                        ? 'bg-warning/10 border-warning/40'
                        : hasInFlight
                          ? 'bg-success/10 border-success/40'
                        : 'bg-muted/50 border-border';
                  return (
                    <div
                      key={execution.executionId}
                      className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card p-3.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <div className="font-semibold text-foreground leading-tight">
                            {execution.campaignName}
                          </div>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${stateTone} ${stateBg}`}
                          >
                            {stateLabel}
                          </span>
                        </div>
                        <div className="text-[12px] text-muted-foreground mt-1 leading-tight">
                          Execution {execution.executionId} ·{' '}
                          {formatCount(execution.providerAcceptedSends + execution.deliveredRecipients + execution.readRecipients)} / {formatCount(execution.totalRecipients)} sent · execution date not exposed by API
                        </div>
                      </div>
                      <div className="shrink-0 w-24">
                        <div className="flex items-end justify-between gap-1 mt-0.5">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${progress}%` }} />
                          </div>
                          <span className="text-[11px] font-semibold text-foreground">
                            {progress}%
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Section F: Recent Campaign Activity */}
          <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-12">
            <section className="app-card overflow-hidden xl:col-span-8" aria-label="Recent Campaign Activity">
              <div className="flex flex-col gap-3 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 className="card-title">Recent Campaign Activity</h2>
                  <p className="meta-text mt-0.5">Live delivery status for recent WhatsApp sends.</p>
                </div>
                <button
                  onClick={() => navigate('/history')}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                >
                  View all activity
                  <ArrowRight className="h-[15px] w-[15px]" aria-hidden="true" />
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b border-border bg-muted/50 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      <th scope="col" className="px-5 py-3">Campaign</th>
                      <th scope="col" className="px-4 py-3">Recipient</th>
                      <th scope="col" className="px-4 py-3">Updated</th>
                      <th scope="col" className="px-4 py-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data && data.recentActivity.length > 0 ? (
                      data.recentActivity.map((item) => (
                        <tr
                          key={`${item.executionId}:${item.campaignName}:${item.recipientPhone}`}
                          className="transition-colors hover:bg-muted/50"
                        >
                          <td className="px-5 py-3.5">
                            <p className="text-[13px] font-semibold text-foreground">{item.campaignName}</p>
                            <p className="meta-text mt-0.5 font-mono">{item.executionId.slice(0, 8)}</p>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3.5">
                            <p className="table-text">{item.recipientName || item.recipientPhone}</p>
                            {item.recipientName ? (
                              <p className="meta-text mt-0.5 tabular-nums">{item.recipientPhone}</p>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3.5 text-xs font-normal text-muted-foreground">
                            {formatDateTime(item.updatedAt)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3.5">
                            <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${statusBadgeClass(item.status)}`}>
                              <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                              {item.status}
                            </span>
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={4} className="px-5 py-6 text-sm font-normal text-muted-foreground">
                          No delivery activity yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className="flex items-center justify-between border-t border-border bg-card px-5 py-3.5 text-xs font-normal text-muted-foreground">
                <span>Showing {data?.recentActivity.length ?? 0} recent operations</span>
                <button
                  onClick={() => navigate('/campaigns')}
                  className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"
                >
                  View all campaigns
                  <ArrowRight className="h-[15px] w-[15px]" aria-hidden="true" />
                </button>
              </div>
            </section>

            <div className="space-y-6 xl:col-span-4">
              <section className="app-card app-card-padded" aria-label="Upcoming Dispatches">
                <div className="mb-4 flex items-center justify-between border-b border-border pb-3">
                  <h3 className="flex items-center gap-2 text-sm font-bold text-foreground">
                    <Clock3 className="h-5 w-5 text-primary" aria-hidden="true" />
                    Upcoming Dispatches
                  </h3>
                  <span className="text-xs font-medium text-muted-foreground">
                    {upcoming.length} scheduled
                  </span>
                </div>
                {projectionLoading ? (
                  <p className="text-xs font-normal text-muted-foreground">Loading projected ETA…</p>
                ) : projectionError ? (
                  <p className="text-xs font-normal text-destructive">{projectionError}</p>
                ) : upcoming.length > 0 ? (
                  <div className="space-y-3">
                    {upcoming.map((item) => {
                      const dispatchClass = 'space-y-2 rounded-lg border p-3.5 transition-colors border-border bg-card hover:border-muted-foreground/40';
                      return (
                        <div key={item.title} className={dispatchClass}>
                          <div className="flex items-start justify-between gap-2">
                            <span className="text-xs font-bold leading-tight text-foreground">{item.title}</span>
                            <span className="whitespace-nowrap rounded border px-2 py-0.5 text-[11px] font-semibold border-primary/40 bg-primary/10 text-primary">
                              {item.status}
                            </span>
                          </div>
                          <p className="text-xs font-normal text-muted-foreground">{item.meta}</p>
                          {/* Projected ETA from historical throughput (pre-scheduling, not live) */}
                          <div className="mt-2 rounded-lg border border-primary/40 bg-primary/5 p-2.5">
                            <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">
                              Projected ETA
                            </p>
                            {projection && projection.available && projection.projectedDurationMinutes != null && projection.projectedCompletionAt != null
                              ? (
                                <>
                                  <p className="mt-1 text-xs font-normal text-muted-foreground">
                                    Projected duration{' '}
                                    <span className="font-semibold text-foreground">
                                      ~{projection.projectedDurationMinutes} min
                                    </span>
                                  </p>
                                  <p className="mt-1 text-xs font-normal text-muted-foreground">
                                    Projected completion{' '}
                                    <span className="font-semibold text-foreground">
                                      {formatTimeOnly(projection.projectedCompletionAt)}
                                    </span>
                                  </p>
                                  <p className="mt-1 text-xs font-normal text-muted-foreground">
                                    IST deadline result:{' '}
                                    <span
                                      className={`font-semibold ${
                                        projection.withinDeadline === true
                                          ? 'text-success'
                                          : projection.withinDeadline === false
                                            ? 'text-destructive'
                                            : 'text-muted-foreground'
                                      }`}
                                    >
                                      {projection.withinDeadline === true
                                        ? `Within deadline${typeof projection.minutesToDeadline === 'number' && Number.isFinite(projection.minutesToDeadline) ? ` (${projection.minutesToDeadline} min remaining)` : ''}`
                                        : projection.withinDeadline === false
                                          ? `Exceeds deadline${typeof projection.minutesToDeadline === 'number' && Number.isFinite(projection.minutesToDeadline) ? ` by ${Math.abs(projection.minutesToDeadline)} min` : ''}`
                                          : 'Deadline result unavailable'}
                                    </span>
                                  </p>
                                  <p className="mt-1 text-xs font-normal text-muted-foreground">
                                    IST deadline: <span className="font-semibold text-foreground">{formatISTDateTime(projection.deadlineAt)}</span>
                                  </p>
                                </>
                              ) : projection && !projection.available
                                ? (
                                  <>
                                    <p className="mt-1 text-xs font-normal text-muted-foreground">
                                      Projected ETA unavailable — {projection.reason ?? 'insufficient historical data'}
                                    </p>
                                    <p className="mt-1 text-xs font-normal text-muted-foreground">
                                      Deadline assessment cannot be established without a valid projection.
                                    </p>
                                  </>
                                ) : null}
                          </div>
                          {projection && projection.available && projection.withinDeadline === false && (
                            <div className="mt-2 rounded-lg border border-warning/40 bg-warning/10 p-2">
                              <p className="text-[11px] font-semibold text-warning">
                                Projected completion exceeds the IST deadline. Recipients not sent by the deadline will not be claimed; no automatic next-day carryover.
                              </p>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs font-normal leading-relaxed text-muted-foreground">
                    No upcoming dispatch. Schedule a campaign to see it here.
                  </p>
                )}
              </section>

              <section className="app-card app-card-padded" aria-label="Today at a glance">
                <div className="mb-3 flex items-center justify-between border-b border-border pb-3">
                  <h3 className="flex items-center gap-2 text-sm font-bold text-foreground">
                    <FileSpreadsheet className="h-5 w-5 text-success" aria-hidden="true" />
                    Today at a Glance
                  </h3>
                  <span className="inline-flex items-center gap-1 rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[11px] font-semibold text-success">
                    <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                    Live
                  </span>
                </div>
                <dl className="space-y-2.5 text-xs font-normal text-muted-foreground">
                  <div className="flex items-center justify-between">
                    <dt>Messages sent</dt>
                    <dd className="font-semibold tabular-nums text-foreground">{sentToday.toLocaleString('en-US')}</dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt>Delivered</dt>
                    <dd className="flex items-center gap-1.5 font-semibold tabular-nums text-foreground">
                      <CheckCircle className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                      {deliveredToday.toLocaleString('en-US')}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt>Read</dt>
                    <dd className="flex items-center gap-1.5 font-semibold tabular-nums text-foreground">
                      <Eye className="h-3.5 w-3.5 text-info" aria-hidden="true" />
                      {readToday.toLocaleString('en-US')}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between">
                    <dt>Failed</dt>
                    <dd className="flex items-center gap-1.5 font-semibold tabular-nums text-foreground">
                      <XCircle className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
                      {failedToday.toLocaleString('en-US')}
                    </dd>
                  </div>
                </dl>
              </section>
            </div>
          </div>

          {/* Section H: Provider Health */}
          <section className="app-card app-card-padded space-y-4" aria-label="Provider Health">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="card-title">Provider Health</h2>
                <p className="meta-text mt-0.5">
                  Read-only connection and recovery status. Recovery actions require an admin in Settings.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${
                    providerWarning
                      ? 'border-destructive/40 bg-destructive/10 text-destructive'
                      : providerHealth
                        ? 'border-success/40 bg-success/10 text-success'
                        : 'border-border bg-muted text-muted-foreground'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${providerWarning ? 'bg-destructive' : providerHealth ? 'bg-success' : 'bg-muted'}`} aria-hidden="true" />
                  {providerHealth
                    ? providerBlocked ? 'Blocked' : providerAuthFailed ? 'Auth failed' : !providerAuthValid ? 'Auth unknown' : providerConnectionStatus === 'CONNECTED' ? 'Healthy' : providerConnectionStatus === 'DISCONNECTED' ? 'Disconnected' : providerConnectionStatus === 'CONNECTING' ? 'Connecting' : 'Unavailable'
                    : 'Unknown'}
                </span>
                {providerHealth ? (
                  <Link
                    to="/settings"
                    className="text-xs font-semibold text-primary hover:underline"
                  >
                    Manage
                  </Link>
                ) : null}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Connection state</div>
                <p className={`mt-1 truncate text-sm font-semibold ${
                  providerConnectionStatus === 'CONNECTED' ? 'text-success'
                  : providerConnectionStatus === 'DISCONNECTED' ? 'text-destructive'
                  : providerConnectionStatus === 'CONNECTING' ? 'text-warning'
                  : 'text-muted-foreground'
                }`}>
                  {providerConnectionStatus ?? 'Unknown'}
                </p>
                <p className="mt-1 text-[11px] font-normal text-muted-foreground">
                  {providerConnectionStatus === 'CONNECTED'
                    ? 'Connection is established.'
                    : providerConnectionStatus === 'DISCONNECTED'
                      ? 'Connection is disconnected.'
                      : providerConnectionStatus === 'CONNECTING'
                        ? 'Connection is in progress.'
                        : 'Connection status unavailable.'}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Authentication state</div>
                <p className={`mt-1 text-sm font-semibold ${providerAuthFailed ? 'text-destructive' : providerAuthValid ? 'text-success' : 'text-muted-foreground'}`}>
                  {providerAuthFailed ? 'Auth failed' : providerAuthValid ? 'Healthy' : 'Unknown'}
                </p>
                <p className="mt-1 text-[11px] font-normal text-muted-foreground">
                  {providerAuthUnknown || !providerHealth
                    ? 'Authentication state not available.'
                    : 'Authentication state reported by provider health snapshot.'}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Sending availability</div>
                <p className={`mt-1 text-sm font-semibold ${providerSendingAvailable ? 'text-success' : providerHealth ? 'text-destructive' : 'text-muted-foreground'}`}>
                  {providerSendingAvailable ? 'Available' : providerHealth ? 'Unavailable' : 'Unknown'}
                </p>
                <p className="mt-1 text-[11px] font-normal text-muted-foreground">
                  {providerHealth
                    ? providerSendingAvailable
                      ? `${deliveryFunnel.inFlight > 0 ? `${deliveryFunnel.inFlight.toLocaleString('en-US')} recipients in flight` : 'no recipients currently in flight'}`
                      : 'Sending is not available (connection, authentication, or provider block).'
                    : 'Sending availability unknown.'}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Provider</div>
                <p className="mt-1 truncate text-sm font-semibold text-foreground">{providerHealth?.provider ?? 'Unknown'}</p>
              </div>
            </div>
            {providerWarning && providerHealth?.blocked?.reason ? (
              <p className="text-xs font-normal text-destructive">{providerHealth.blocked.reason}</p>
            ) : null}
            <p className="text-[12px] text-muted-foreground mt-3">
              Connection, authentication and sending availability are shown separately. A healthy
              authentication does not imply a healthy connection or available sending.
            </p>
          </section>
        </div>
      </main>
    </div>
  );
}

function executionProgressSomeActiveWork(data: DashboardData | null): boolean {
  if (!data) return false;
  return data.executionProgress.some(
    (e) =>
      !e.completionEstimate ||
      (e.completionEstimate.text !== 'Complete' && e.completionEstimate.text !== 'Completed with failures'),
  );
}
