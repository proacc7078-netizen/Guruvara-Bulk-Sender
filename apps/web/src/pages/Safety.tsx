import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Square,
  UserX,
  XCircle,
} from 'lucide-react';
import { Sidebar, ConfirmDialog } from '../components/Sidebar';
import { useCurrentUser } from '../hooks/useAuth';

type StopState = 'INACTIVE' | 'STOPPING' | 'STOPPED';

interface GlobalStop {
  active: boolean;
  state: StopState;
  reason: string | null;
  startedAt: string | null;
  inFlight: number;
}

interface AmbiguousRow {
  executionId: string;
  recipientId: string;
  status: string;
  attemptCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  providerMessageId: string | null;
  updatedAt: string;
  execution: { campaignId: string; messageName: string | null; status: string };
}

interface SuppressionRow {
  recipientId: string;
  reason: string;
  source: string | null;
  createdAt: string;
}

interface ApiErrorBody {
  error?: { code?: string; message?: string };
  errorMessage?: string;
}

function getApiErrorMessage(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err)) {
    const body = err.response?.data as ApiErrorBody | undefined;
    const message = body?.error?.message || body?.errorMessage;
    if (message) return message;
    if (err.response?.status === 403) return 'You do not have permission to perform this action';
  }
  return fallback;
}

type Banner = { tone: 'ok' | 'error'; text: string } | null;

interface ConfirmState {
  title: string;
  body: string;
  label: string;
  destructive: boolean;
  action: () => Promise<void>;
}

function StopBadge({ state }: { state: string }) {
  const config: Record<string, { cls: string; label: string; Icon: typeof ShieldCheck }> = {
    INACTIVE: { cls: 'border-success/40 bg-success/10 text-success', label: 'INACTIVE', Icon: ShieldCheck },
    STOPPING: { cls: 'border-amber-500/40 bg-amber-500/10 text-amber-600', label: 'STOPPING', Icon: ShieldAlert },
    STOPPED: { cls: 'border-destructive/40 bg-destructive/10 text-destructive', label: 'STOPPED', Icon: ShieldOff },
    ERROR: { cls: 'border-destructive/40 bg-destructive/10 text-destructive', label: 'UNKNOWN', Icon: AlertCircle },
  };
  const c = config[state] ?? config.ERROR;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-semibold ${c.cls}`}>
      <c.Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {c.label}
    </span>
  );
}

export default function Safety() {
  const { loading: authLoading, isAdmin } = useCurrentUser();

  const [stop, setStop] = useState<GlobalStop | null>(null);
  const [stopLoading, setStopLoading] = useState(true);
  const [stopError, setStopError] = useState<string | null>(null);

  const [ambiguous, setAmbiguous] = useState<AmbiguousRow[]>([]);
  const [ambLoading, setAmbLoading] = useState(false);
  const [ambError, setAmbError] = useState<string | null>(null);

  const [suppressions, setSuppressions] = useState<SuppressionRow[]>([]);
  const [supLoading, setSupLoading] = useState(false);
  const [supError, setSupError] = useState<string | null>(null);

  const [banner, setBanner] = useState<Banner>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // Campaign execution controls
  const [campaignId, setCampaignId] = useState('');
  const [executionId, setExecutionId] = useState('');
  const [execStatus, setExecStatus] = useState<string | null>(null);
  const [execMessage, setExecMessage] = useState<string | null>(null);
  const [execBusy, setExecBusy] = useState(false);

  // Suppression add form
  const [supRecipientId, setSupRecipientId] = useState('');
  const [supReason, setSupReason] = useState('');
  const [supBusy, setSupBusy] = useState(false);

  // Ambiguous resolve dialog
  const [resolveTarget, setResolveTarget] = useState<AmbiguousRow | null>(null);
  const [resolveDecision, setResolveDecision] = useState<'DELIVERED' | 'FAILED'>('DELIVERED');
  const [resolveNote, setResolveNote] = useState('');
  const [resolveBusy, setResolveBusy] = useState(false);

  const notify = (tone: 'ok' | 'error', text: string) => setBanner({ tone, text });

  const loadStop = useCallback(async () => {
    setStopLoading(true);
    setStopError(null);
    try {
      const res = await axios.get('/api/safety/global-stop');
      setStop(res.data?.data ?? null);
    } catch (err) {
      setStop(null);
      setStopError(getApiErrorMessage(err, 'Failed to load global stop state'));
    } finally {
      setStopLoading(false);
    }
  }, []);

  const loadAdmin = useCallback(async () => {
    setAmbLoading(true);
    setAmbError(null);
    setSupLoading(true);
    setSupError(null);
    try {
      const [ambRes, supRes] = await Promise.all([
        axios.get('/api/safety/ambiguous'),
        axios.get('/api/safety/suppressions'),
      ]);
      setAmbiguous(Array.isArray(ambRes.data?.data?.ambiguous) ? ambRes.data.data.ambiguous : []);
      setSuppressions(Array.isArray(supRes.data?.data?.suppressions) ? supRes.data.data.suppressions : []);
    } catch (err) {
      const msg = getApiErrorMessage(err, 'Failed to load safety data');
      setAmbError(msg);
      setSupError(msg);
    } finally {
      setAmbLoading(false);
      setSupLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStop();
  }, [loadStop]);

  useEffect(() => {
    if (isAdmin) void loadAdmin();
  }, [isAdmin, loadAdmin]);

  useEffect(() => {
    if (!banner || banner.tone !== 'ok') return;
    const t = setTimeout(() => setBanner(null), 4000);
    return () => clearTimeout(t);
  }, [banner]);

  const runConfirm = async () => {
    if (!confirm) return;
    setConfirmBusy(true);
    try {
      await confirm.action();
      setConfirm(null);
    } catch (err) {
      notify('error', getApiErrorMessage(err, 'Action failed'));
    } finally {
      setConfirmBusy(false);
    }
  };

  const activateStop = () =>
    setConfirm({
      title: 'Activate global STOP',
      body: 'This immediately blocks all new outbound sends across every campaign and worker. In-flight requests will settle. This does not send any messages.',
      label: 'Activate STOP',
      destructive: true,
      action: async () => {
        await axios.post('/api/safety/global-stop', { reason: 'Operator request', confirm: true });
        await loadStop();
        notify('ok', 'Global STOP activated.');
      },
    });

  const clearStop = () =>
    setConfirm({
      title: 'Clear global STOP',
      body: 'This re-enables sending. It is only available when no requests are in flight.',
      label: 'Clear STOP',
      destructive: false,
      action: async () => {
        await axios.post('/api/safety/global-stop/clear', { confirm: true });
        await loadStop();
        notify('ok', 'Global STOP cleared.');
      },
    });

  const runCampaign = (action: 'pause' | 'stop' | 'resume' | 'allow-repeat') => {
    const cid = campaignId.trim();
    const eid = executionId.trim();
    if (!cid || !eid) {
      notify('error', 'Campaign ID and Execution ID are required.');
      return;
    }
    const body = action === 'stop' || action === 'allow-repeat' ? { confirm: true } : {};
    setExecBusy(true);
    setExecMessage(null);
    return axios
      .post(`/api/campaigns/${encodeURIComponent(cid)}/execution/${encodeURIComponent(eid)}/${action}`, body)
      .then((res) => {
        const data = res.data?.data ?? {};
        setExecStatus(data.status ?? (data.allowRepeat ? 'allowRepeat=true' : null));
        notify('ok', `${action} applied.`);
      })
      .catch((err) => {
        const msg = getApiErrorMessage(err, `${action} failed`);
        setExecMessage(msg);
        notify('error', msg);
      })
      .finally(() => setExecBusy(false));
  };

  const pauseExec = () => runCampaign('pause');
  const resumeExec = () => runCampaign('resume');
  const stopExec = () =>
    setConfirm({
      title: 'STOP execution',
      body: 'STOP is terminal for this execution. It cannot be resumed; a new execution would be required to send again.',
      label: 'STOP execution',
      destructive: true,
      action: async () => {
        await runCampaign('stop');
      },
    });
  const allowRepeat = () =>
    setConfirm({
      title: 'Authorize repeat sending',
      body: 'WARNING: repeat sending can cause recipients who were already contacted to receive another message. Only enable if you have explicit consent to re-message.',
      label: 'Authorize repeat',
      destructive: true,
      action: async () => {
        await runCampaign('allow-repeat');
      },
    });

  const resolveAmbiguous = (row: AmbiguousRow) => {
    setResolveTarget(row);
    setResolveDecision('DELIVERED');
    setResolveNote('');
  };

  const submitResolve = async () => {
    if (!resolveTarget) return;
    if (!resolveNote.trim()) {
      notify('error', 'An operator note is required.');
      return;
    }
    setResolveBusy(true);
    try {
      await axios.post(
        `/api/safety/ambiguous/${encodeURIComponent(resolveTarget.executionId)}/${encodeURIComponent(
          resolveTarget.recipientId
        )}/resolve`,
        { decision: resolveDecision, note: resolveNote.trim() }
      );
      setResolveTarget(null);
      await loadAdmin();
      notify('ok', 'Ambiguous delivery resolved. No message was resent.');
    } catch (err) {
      notify('error', getApiErrorMessage(err, 'Resolution failed'));
    } finally {
      setResolveBusy(false);
    }
  };

  const addSuppression = () =>
    setConfirm({
      title: 'Suppress recipient',
      body: 'This recipient will be blocked from all sends (campaigns, reruns, manual and repeat). Suppression cannot be removed from this interface.',
      label: 'Suppress recipient',
      destructive: true,
      action: async () => {
        if (!supRecipientId.trim() || !supReason.trim()) {
          notify('error', 'Recipient ID and reason are required.');
          return;
        }
        setSupBusy(true);
        try {
          await axios.post('/api/safety/suppressions', {
            recipientId: supRecipientId.trim(),
            reason: supReason.trim(),
          });
          setSupRecipientId('');
          setSupReason('');
          await loadAdmin();
          notify('ok', 'Recipient suppressed.');
        } finally {
          setSupBusy(false);
        }
      },
    });

  if (authLoading) {
    return (
      <div className="app-shell">
        <Sidebar />
        <main className="app-main">
          <div className="app-content">Loading…</div>
        </main>
      </div>
    );
  }

  const stopState = stopError ? 'ERROR' : stop?.state ?? 'ERROR';
  const inFlight = stop?.inFlight ?? 0;
  const clearDisabled = !stop || stop.inFlight > 0 || !!stopError;

  return (
    <div className="app-shell">
      <Sidebar />
      <main className="app-main">
        <div className="app-content space-y-4">
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-muted">
              <ShieldAlert className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
            </span>
            <div className="flex-1">
              <h1 className="page-title">Safety Controls</h1>
              <p className="page-subtitle">
                Global sending stop, campaign controls, ambiguous delivery reconciliation and recipient suppression.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                void loadStop();
                if (isAdmin) void loadAdmin();
              }}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-3 text-[13px] font-medium hover:bg-muted"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Refresh
            </button>
          </div>

          {banner && (
            <div
              role="status"
              aria-live="polite"
              className={`flex items-center gap-2 rounded-lg border px-4 py-3 ${
                banner.tone === 'ok'
                  ? 'border-success/40 bg-success/10 text-success'
                  : 'border-destructive/40 bg-destructive/10 text-destructive'
              }`}
            >
              {banner.tone === 'ok' ? (
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              ) : (
                <AlertCircle className="h-4 w-4" aria-hidden="true" />
              )}
              <span className="flex-1 text-[13px] font-medium">{banner.text}</span>
            </div>
          )}

          {/* Global safety status */}
          <div className="app-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <StopBadge state={stopState} />
                <span className="meta-text">
                  In-flight requests: <span className="font-semibold text-foreground">{inFlight}</span>
                </span>
              </div>
              {isAdmin && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={activateStop}
                    disabled={stopLoading || stop?.active}
                    className="inline-flex h-10 items-center gap-2 rounded-lg bg-destructive px-4 text-[13px] font-semibold text-destructive-foreground transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <ShieldOff className="h-4 w-4" aria-hidden="true" />
                    Activate STOP
                  </button>
                  <button
                    type="button"
                    onClick={clearStop}
                    disabled={clearDisabled}
                    className="inline-flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-4 text-[13px] font-semibold hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                    Clear STOP
                  </button>
                </div>
              )}
            </div>

            {stopLoading && (
              <p className="mt-3 flex items-center gap-2 text-[13px] text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading stop state…
              </p>
            )}
            {stopError && (
              <div className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                <AlertCircle className="mt-0.5 h-4 w-4" aria-hidden="true" />
                <span className="text-[13px]">
                  Stop state could not be loaded. Failing closed — sending is treated as blocked. {stopError}
                </span>
              </div>
            )}
            {!!stop?.reason && <p className="mt-3 text-[13px] text-muted-foreground">Reason: {stop.reason}</p>}
            {isAdmin && inFlight > 0 && (
              <p className="mt-2 text-[12px] text-amber-600">
                Clear STOP is unavailable while {inFlight} request(s) are still in flight.
              </p>
            )}
            {!isAdmin && (
              <p className="mt-3 text-[12px] text-muted-foreground">
                Only administrators can activate or clear the global STOP.
              </p>
            )}
          </div>

          {/* Campaign execution controls */}
          <div className="app-card p-5">
            <h2 className="card-title">Campaign Execution Controls</h2>
            <p className="mt-1 text-[13px] text-muted-foreground">
              Pause (reversible), STOP (terminal) or resume a specific execution. Resume is only available when the
              execution is PAUSED and the global STOP is inactive.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Campaign ID
                </span>
                <input
                  value={campaignId}
                  onChange={(e) => setCampaignId(e.target.value)}
                  placeholder="campaign id"
                  className="block h-10 w-full rounded-lg border border-input bg-card px-3 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Execution ID
                </span>
                <input
                  value={executionId}
                  onChange={(e) => setExecutionId(e.target.value)}
                  placeholder="execution id"
                  className="block h-10 w-full rounded-lg border border-input bg-card px-3 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </label>
            </div>

            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={pauseExec}
                disabled={execBusy}
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-4 text-[13px] font-semibold hover:bg-muted disabled:opacity-50"
              >
                <Pause className="h-4 w-4" aria-hidden="true" /> Pause
              </button>
              <button
                type="button"
                onClick={resumeExec}
                disabled={execBusy || !!stop?.active}
                className="inline-flex h-10 items-center gap-2 rounded-lg border border-border bg-card px-4 text-[13px] font-semibold hover:bg-muted disabled:opacity-50"
              >
                <Play className="h-4 w-4" aria-hidden="true" /> Resume
              </button>
              <button
                type="button"
                onClick={stopExec}
                disabled={execBusy}
                className="inline-flex h-10 items-center gap-2 rounded-lg bg-destructive px-4 text-[13px] font-semibold text-destructive-foreground hover:opacity-95 disabled:opacity-50"
              >
                <Square className="h-4 w-4" aria-hidden="true" /> STOP
              </button>
              {isAdmin && (
                <button
                  type="button"
                  onClick={allowRepeat}
                  disabled={execBusy}
                  className="inline-flex h-10 items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 text-[13px] font-semibold text-amber-600 hover:opacity-95 disabled:opacity-50"
                >
                  <Repeat className="h-4 w-4" aria-hidden="true" /> Authorize repeat
                </button>
              )}
            </div>

            {execStatus && (
              <p className="mt-3 text-[13px]">
                Execution status: <span className="font-semibold text-foreground">{execStatus}</span>
              </p>
            )}
            {execMessage && <p className="mt-2 text-[13px] text-destructive">{execMessage}</p>}
            {isAdmin && (
              <p className="mt-3 text-[12px] text-amber-600">
                Repeat authorization can cause previously contacted recipients to receive another message.
              </p>
            )}
          </div>

          {/* Ambiguous deliveries (ADMIN) */}
          {isAdmin && (
            <div className="app-card p-5">
              <h2 className="card-title">Ambiguous Deliveries</h2>
              <p className="mt-1 text-[13px] text-muted-foreground">
                These outcomes could not be proven delivered or rejected. They are never auto-retried. Resolution does
                not resend the message.
              </p>

              {ambLoading && (
                <p className="mt-3 flex items-center gap-2 text-[13px] text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
                </p>
              )}
              {ambError && (
                <div className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  <AlertCircle className="mt-0.5 h-4 w-4" aria-hidden="true" />
                  <span className="text-[13px]">{ambError}</span>
                </div>
              )}
              {!ambLoading && !ambError && ambiguous.length === 0 && (
                <p className="mt-3 text-[13px] text-muted-foreground">No ambiguous deliveries.</p>
              )}
              {ambiguous.length > 0 && (
                <div className="mt-3 overflow-x-auto">
                  <table className="min-w-full divide-y divide-border">
                    <thead className="bg-muted">
                      <tr>
                        {['Campaign', 'Recipient', 'Attempts', 'Updated', 'Reason', 'Provider ID', ''].map((h) => (
                          <th
                            key={h}
                            className="px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {ambiguous.map((row) => (
                        <tr key={`${row.executionId}:${row.recipientId}`}>
                          <td className="px-3 py-2 text-[13px]">{row.execution?.messageName || row.execution?.campaignId}</td>
                          <td className="px-3 py-2 text-[13px]">{row.recipientId}</td>
                          <td className="px-3 py-2 text-[13px]">{row.attemptCount}</td>
                          <td className="px-3 py-2 text-[13px] text-muted-foreground">
                            {new Date(row.updatedAt).toLocaleString()}
                          </td>
                          <td className="px-3 py-2 text-[13px] text-muted-foreground">
                            {row.errorMessage || row.errorCode || '—'}
                          </td>
                          <td className="px-3 py-2 text-[13px] text-muted-foreground">{row.providerMessageId || '—'}</td>
                          <td className="px-3 py-2 text-right">
                            <button
                              type="button"
                              onClick={() => resolveAmbiguous(row)}
                              className="inline-flex h-8 items-center rounded-lg border border-border bg-card px-3 text-[12px] font-semibold hover:bg-muted"
                            >
                              Resolve
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Suppression (ADMIN) */}
          {isAdmin && (
            <div className="app-card p-5">
              <h2 className="card-title">Recipient Suppression</h2>
              <p className="mt-1 text-[13px] text-muted-foreground">
                Suppressed recipients are blocked from every send path. Suppression cannot be removed here.
              </p>

              <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                <label className="block">
                  <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Recipient ID
                  </span>
                  <input
                    value={supRecipientId}
                    onChange={(e) => setSupRecipientId(e.target.value)}
                    placeholder="recipient id"
                    className="block h-10 w-full rounded-lg border border-input bg-card px-3 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Reason
                  </span>
                  <input
                    value={supReason}
                    onChange={(e) => setSupReason(e.target.value)}
                    placeholder="opt-out / complaint"
                    className="block h-10 w-full rounded-lg border border-input bg-card px-3 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </label>
                <button
                  type="button"
                  onClick={addSuppression}
                  disabled={supBusy}
                  className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-4 text-[13px] font-semibold text-primary-foreground hover:opacity-95 disabled:opacity-50"
                >
                  <UserX className="h-4 w-4" aria-hidden="true" /> Suppress
                </button>
              </div>

              {supLoading && (
                <p className="mt-3 flex items-center gap-2 text-[13px] text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
                </p>
              )}
              {supError && (
                <div className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  <AlertCircle className="mt-0.5 h-4 w-4" aria-hidden="true" />
                  <span className="text-[13px]">{supError}</span>
                </div>
              )}
              {!supLoading && !supError && suppressions.length === 0 && (
                <p className="mt-3 text-[13px] text-muted-foreground">No suppressed recipients.</p>
              )}
              {suppressions.length > 0 && (
                <div className="mt-3 overflow-x-auto">
                  <table className="min-w-full divide-y divide-border">
                    <thead className="bg-muted">
                      <tr>
                        {['Recipient', 'Reason', 'Source', 'Date'].map((h) => (
                          <th
                            key={h}
                            className="px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {suppressions.map((row) => (
                        <tr key={row.recipientId}>
                          <td className="px-3 py-2 text-[13px]">{row.recipientId}</td>
                          <td className="px-3 py-2 text-[13px] text-muted-foreground">{row.reason}</td>
                          <td className="px-3 py-2 text-[13px] text-muted-foreground">{row.source || '—'}</td>
                          <td className="px-3 py-2 text-[13px] text-muted-foreground">
                            {new Date(row.createdAt).toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </main>

      <ConfirmDialog
        open={!!confirm}
        title={confirm?.title ?? ''}
        body={confirm?.body ?? ''}
        confirmLabel={confirm?.label ?? 'Confirm'}
        destructive={confirm?.destructive ?? true}
        busy={confirmBusy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          void runConfirm();
        }}
      />

      {resolveTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-foreground/50 backdrop-blur-[1px]"
            onClick={() => setResolveTarget(null)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            className="relative w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-card"
          >
            <h3 className="text-sm font-semibold text-foreground">Resolve ambiguous delivery</h3>
            <p className="mt-1 text-[13px] text-muted-foreground">
              Recipient <span className="font-medium text-foreground">{resolveTarget.recipientId}</span> in campaign{' '}
              {resolveTarget.execution?.messageName || resolveTarget.execution?.campaignId}. Resolving does not resend
              the message.
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setResolveDecision('DELIVERED')}
                className={`inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-lg border text-[13px] font-semibold ${
                  resolveDecision === 'DELIVERED'
                    ? 'border-success/40 bg-success/10 text-success'
                    : 'border-border bg-card hover:bg-muted'
                }`}
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Delivered
              </button>
              <button
                type="button"
                onClick={() => setResolveDecision('FAILED')}
                className={`inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-lg border text-[13px] font-semibold ${
                  resolveDecision === 'FAILED'
                    ? 'border-destructive/40 bg-destructive/10 text-destructive'
                    : 'border-border bg-card hover:bg-muted'
                }`}
              >
                <XCircle className="h-4 w-4" aria-hidden="true" /> Failed
              </button>
            </div>
            <label className="mt-4 block">
              <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Operator note (required)
              </span>
              <textarea
                value={resolveNote}
                onChange={(e) => setResolveNote(e.target.value)}
                rows={3}
                placeholder="Why is this the correct outcome?"
                className="block w-full rounded-lg border border-input bg-card px-3 py-2 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setResolveTarget(null)}
                className="inline-flex h-10 items-center rounded-lg border border-border bg-card px-4 text-[13px] font-semibold hover:bg-muted"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  void submitResolve();
                }}
                disabled={resolveBusy}
                className="inline-flex h-10 items-center rounded-lg bg-primary px-4 text-[13px] font-semibold text-primary-foreground hover:opacity-95 disabled:opacity-50"
              >
                {resolveBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                Confirm resolution
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}