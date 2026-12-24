import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import axios from 'axios';
import { Sidebar } from '../components/Sidebar';
import { AlertCircle, ArrowRight, CalendarClock, CheckCircle, Clock3, Eye, FileSpreadsheet, Megaphone, Plus, RefreshCw, Send, TriangleAlert, UserCheck, Users, XCircle } from 'lucide-react';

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

export default function Dashboard() {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<DashboardData | null>(null);

  const load = useCallback(async (isRefresh = false) => {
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
    }
  }, [navigate]);

  useEffect(() => {
    load();
  }, [load]);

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
  const providerWarning = providerBlocked || providerHealth?.providerAuthFailed === true || providerUnavailable;

  const formatCount = (value: number | null | undefined) =>
    (Number.isFinite(value) ? Number(value) : 0).toLocaleString('en-US');

  const attentionItems: {
    title: string;
    detail: string;
    action?: { label: string; to: string };
  }[] = [];
  if (failedToday > 0) {
    attentionItems.push({
      title: `${failedToday} delivery ${failedToday === 1 ? 'failure' : 'failures'} today`,
      detail: 'Review the failed rows in History before retrying the campaign.',
      action: { label: 'Open History', to: '/history' },
    });
  }
  if (!hasRecipients) {
    attentionItems.push({
      title: 'No recipients yet',
      detail: 'Import recipients or add the first contact to start messaging.',
      action: { label: 'Go to Recipients', to: '/recipients' },
    });
  }

  const upcoming = data?.nextScheduledCampaign
    ? [
        {
          title: data.nextScheduledCampaign.campaignName,
          meta: `${formatDateTime(data.nextScheduledCampaign.scheduledAt, data.nextScheduledCampaign.timezone)} · ${data.nextScheduledCampaign.timezone}`,
          status: data.nextScheduledCampaign.campaignStatus,
        },
      ]
    : [];

  return (
    <div className="app-shell">
      <Sidebar />
      <main className="app-main">
        <div className="mx-auto w-full max-w-[1440px] space-y-6 px-4 py-6 sm:px-6 lg:px-8">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h1 className="page-title">Dashboard</h1>
              <p className="page-subtitle">Overview of your messaging activity and campaign operations.</p>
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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-5">
            <MetricCard
              icon={<Users className="h-5 w-5" aria-hidden="true" />}
              label="Total Recipients"
              value={(data?.totals.totalRecipients ?? 0).toLocaleString('en-US')}
              hint={hasRecipients ? `${activeRecipients.toLocaleString('en-US')} active` : 'No recipients yet'}
            />
            <MetricCard
              icon={<UserCheck className="h-5 w-5" aria-hidden="true" />}
              label="Active Recipients"
              value={activeRecipients.toLocaleString('en-US')}
              hint={hasRecipients && totalRecipients > 0 ? `${Math.round((activeRecipients / totalRecipients) * 100)}% reachable` : 'Import or add contacts'}
              hintTone="font-semibold text-primary"
            />
            <MetricCard
              icon={<Megaphone className="h-5 w-5" aria-hidden="true" />}
              label="Messages Sent Today"
              value={sentToday.toLocaleString('en-US')}
              hint="Across all campaigns"
            />
            <MetricCard
              icon={<CalendarClock className="h-5 w-5" aria-hidden="true" />}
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

          <section
            className="app-card app-card-padded space-y-3"
            aria-label="Provider Health"
          >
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
                      : 'border-success/40 bg-success/10 text-success'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${providerWarning ? 'bg-destructive' : 'bg-success'}`} aria-hidden="true" />
                  {providerBlocked ? 'Blocked' : providerHealth?.providerAuthFailed ? 'Auth failed' : providerUnavailable ? 'Unavailable' : 'Healthy'}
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
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Provider</p>
                <p className="mt-1 truncate text-sm font-semibold text-foreground">{providerHealth?.provider ?? 'unknown'}</p>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Connection</p>
                <p className={`mt-1 text-sm font-semibold ${providerUnavailable ? 'text-destructive' : 'text-foreground'}`}>
                  {providerHealth?.connection?.status ?? 'UNAVAILABLE'}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Auth</p>
                <p className={`mt-1 text-sm font-semibold ${providerHealth?.providerAuthFailed ? 'text-destructive' : 'text-foreground'}`}>
                  {providerHealth?.providerAuthFailed ? 'Failed' : 'Healthy'}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Blocked</p>
                <p className={`mt-1 text-sm font-semibold ${providerBlocked ? 'text-destructive' : 'text-foreground'}`}>
                  {providerBlocked ? 'Yes' : 'No'}
                </p>
              </div>
            </div>
            {providerWarning && providerHealth?.blocked?.reason ? (
              <p className="text-xs font-normal text-destructive">{providerHealth.blocked.reason}</p>
            ) : null}
          </section>

          {/* Execution-level progress: executions are shown as units; no synthetic batch IDs are created. */}
          <section className="space-y-4" aria-label="Execution Progress">
            <div className="flex flex-wrap items-end justify-between gap-2">
              <div>
                <h2 className="card-title">Execution Progress</h2>
                <p className="meta-text mt-0.5">Live recipient status for each active campaign execution.</p>
              </div>
              <span className="text-xs font-medium text-muted-foreground">
                {executionProgress.length} active {executionProgress.length === 1 ? 'execution' : 'executions'}
              </span>
            </div>
            {executionProgress.length > 0 ? (
              <div className="grid grid-cols-1 gap-4">
                {executionProgress.map((execution) => {
                  const progress = Math.min(100, Math.max(0,
                    Number.isFinite(execution.progressPercent) ? execution.progressPercent : 0
                  ));
                  const statusMetrics = [
                    ['Pending', execution.pendingRecipients],
                    ['Processing', execution.currentlyProcessing],
                    ['Provider accepted', execution.providerAcceptedSends],
                    ['Delivered', execution.deliveredRecipients],
                    ['Read', execution.readRecipients],
                    ['Failed', execution.failedRecipients],
                    ['Uncertain', execution.uncertainRecipients],
                    ['Ambiguous', execution.ambiguousRecipients],
                    ['Expired', execution.expiredRecipients],
                  ] as const;

                  return (
                    <article key={execution.executionId} className="app-card app-card-padded space-y-4">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0">
                          <h3 className="text-sm font-bold text-foreground">{execution.campaignName}</h3>
                          <p className="meta-text mt-1 font-mono">Execution {execution.executionId}</p>
                        </div>
                        <div className="shrink-0 text-left sm:text-right">
                          <p className="text-xl font-bold tabular-nums text-foreground">{progress.toFixed(1)}%</p>
                          <p className="meta-text">{formatCount(execution.totalRecipients)} recipients</p>
                        </div>
                      </div>
                      <div
                        className="h-2.5 overflow-hidden rounded-full bg-muted"
                        role="progressbar"
                        aria-label={`${execution.campaignName} progress`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={progress}
                      >
                        <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${progress}%` }} />
                      </div>
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-8">
                        {statusMetrics.map(([label, value]) => (
                          <div key={label} className="rounded-lg border border-border bg-card px-3 py-2.5">
                            <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
                            <p className="mt-1 text-lg font-bold tabular-nums text-foreground">{formatCount(value)}</p>
                          </div>
                        ))}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div className="app-card app-card-padded">
                <p className="text-sm text-muted-foreground">No active campaign executions.</p>
              </div>
            )}
          </section>

          {/* These are distinct status counts, not additive funnel stages. */}
          <section className="app-card app-card-padded space-y-4" aria-label="Delivery Funnel">
            <div>
              <h2 className="card-title">Delivery Funnel</h2>
              <p className="meta-text mt-0.5">Execution-level recipient status snapshot. Counts reflect each active execution's recipients and should not be added together as unique people across campaigns.</p>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {([
                ['Provider accepted', deliveryFunnel.providerAccepted, 'text-info'],
                ['Delivered', deliveryFunnel.delivered, 'text-success'],
                ['Read', deliveryFunnel.read, 'text-success'],
                ['Failed', deliveryFunnel.failed, 'text-destructive'],
                ['Uncertain', deliveryFunnel.uncertain, 'text-warning'],
                ['Ambiguous', deliveryFunnel.ambiguous, 'text-warning'],
                ['Expired', deliveryFunnel.expired, 'text-muted-foreground'],
                ['Pending', deliveryFunnel.pending, 'text-foreground'],
                ['In flight', deliveryFunnel.inFlight, 'text-primary'],
              ] as const).map(([label, value, tone]) => (
                <div key={label} className="rounded-lg border border-border bg-card p-3">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
                  <p className={`mt-1 text-2xl font-bold tabular-nums ${tone}`}>{formatCount(value)}</p>
                </div>
              ))}
            </div>
          </section>

          <section className="app-card app-card-padded space-y-4" aria-label="Completion Estimates">
            <div>
              <h2 className="card-title">Estimated Completion</h2>
              <p className="meta-text mt-0.5">Provider-acceptance throughput estimates; actual completion times may vary.</p>
            </div>
            {executionProgress.length > 0 ? (
              <div className="divide-y divide-border">
                {executionProgress.map((execution) => (
                  <div key={execution.executionId} className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">{execution.campaignName}</p>
                      <p className="meta-text font-mono">{execution.executionId}</p>
                    </div>
                    <div className="sm:max-w-[55%] sm:text-right">
                      <p className="text-sm font-medium text-foreground">
                        {execution.completionEstimate?.text || 'Estimate unavailable'}
                      </p>
                      <p className="meta-text">Estimate only · based on recent provider-accepted sends</p>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No active executions to estimate.</p>
            )}
          </section>

          <section className="app-card app-card-padded space-y-4" aria-label="Expired Scheduled Campaigns">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="card-title">Expired Scheduled Campaigns</h2>
                <p className="meta-text mt-0.5">These schedules passed their same-day IST delivery deadline.</p>
              </div>
              <span className="rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-semibold text-warning">
                {expiredSchedules.length} require review
              </span>
            </div>
            {expiredSchedules.length > 0 ? (
              <div className="space-y-3">
                {expiredSchedules.map((schedule) => (
                  <div key={schedule.scheduleId} className="flex flex-col gap-2 rounded-lg border border-warning/30 bg-warning/5 p-3.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">{schedule.campaignName}</p>
                      <p className="meta-text mt-1">
                        Scheduled {formatDateTime(schedule.scheduledAt, schedule.timezone)} · {schedule.timezone}
                      </p>
                      <p className="meta-text mt-1">Schedule {schedule.scheduleId}</p>
                    </div>
                    <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
                      <span className="rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-xs font-semibold text-warning">
                        {schedule.expiredStatus || 'Expired'}
                      </span>
                      {schedule.operatorActionRequired ? (
                        <span className="text-xs font-semibold text-warning">Operator action required</span>
                      ) : (
                        <span className="text-xs text-muted-foreground">No action currently flagged</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No expired scheduled campaigns require attention.</p>
            )}
          </section>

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
              <section className="app-card app-card-padded" aria-label="Needs Attention">
                <div className="mb-4 flex items-center justify-between border-b border-border pb-3">
                  <h3 className="flex items-center gap-2 text-sm font-bold text-foreground">
                    <TriangleAlert className="h-5 w-5 text-warning" aria-hidden="true" />
                    Needs Attention
                  </h3>
                  <span className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] font-semibold text-warning">
                    {attentionItems.length} {attentionItems.length === 1 ? 'item' : 'items'}
                  </span>
                </div>
                {attentionItems.length > 0 ? (
                  <div className="space-y-3">
                    {attentionItems.map((alert) => (
                      <div key={alert.title} className="space-y-1 rounded-lg border border-warning/40 bg-warning/10 p-3.5">
                        <p className="text-xs font-semibold text-foreground">{alert.title}</p>
                        <p className="text-xs font-normal leading-relaxed text-muted-foreground">{alert.detail}</p>
                        {alert.action ? (
                          <div className="pt-1">
                            <button
                              onClick={() => navigate(alert.action!.to)}
                              className="inline-flex items-center gap-1 text-xs font-semibold text-warning hover:underline"
                            >
                              {alert.action.label}
                              <ArrowRight className="h-[14px] w-[14px]" aria-hidden="true" />
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs font-normal leading-relaxed text-muted-foreground">
                    Nothing needs attention right now. Today&rsquo;s sends are on track.
                  </p>
                )}
              </section>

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
                {upcoming.length > 0 ? (
                  <div className="space-y-3">
                    {upcoming.map((item) => (
                      <div key={item.title} className="space-y-2 rounded-lg border border-border bg-card p-3.5 transition-colors hover:border-muted-foreground/40">
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-xs font-bold leading-tight text-foreground">{item.title}</span>
                          <span className="whitespace-nowrap rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary">
                            {item.status}
                          </span>
                        </div>
                        <p className="text-xs font-normal text-muted-foreground">{item.meta}</p>
                      </div>
                    ))}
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
        </div>
      </main>
    </div>
  );
}
