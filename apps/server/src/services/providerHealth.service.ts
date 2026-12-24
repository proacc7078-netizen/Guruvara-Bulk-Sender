import { prisma } from '../config/db';
import { whatsappProviderRegistry } from './whatsapp';
import type { ConnectionStatus } from './whatsapp/types';
import { loadWhatsAppConfig } from './whatsapp/config';

export interface ProviderHealthSnapshot {
  /** Effective provider name ('official' | 'openwa' | 'none'). */
  provider: string;
  providerAuthFailed: boolean;
  cooldown: {
    active: boolean;
    reason: '429' | '409' | null;
    expiresAt: string | null;
    remainingMs: number;
    retryAfterSeconds: number | null;
  };
  circuitBreaker: {
    state: 'closed' | 'open' | 'halfOpen';
    consecutiveFailures: number;
    openedAt: string | null;
    recoveryProbeAt: string | null;
  };
  /** Purely derived (no claim/execute) — whether a recovery probe could run now. */
  recoveryProbe: {
    available: boolean;
  };
  connection: {
    status: ConnectionStatus | 'UNAVAILABLE';
    note: string;
  };
  blocked: {
    blocked: boolean;
    reason: string;
  };
  /**
   * Last verification outcome. NOT persisted by the system, so this is
   * deliberately unavailable — the API never invents a timestamp.
   */
  lastVerified: {
    successAt: string | null;
    failure: null;
    available: boolean;
    note: string;
  };
  /** Sensitive internal probe ownership/epoch — ADMIN-only in the API. */
  breakerProbeOwner: string | null;
  breakerProbeEpoch: number;
}

const PROVIDER_STATE_ID = 'singleton';
const CONNECTION_STATUSES = new Set<ConnectionStatus>(['CONNECTED', 'DISCONNECTED', 'CONNECTING']);

function deriveBlockedReason(
  providerAuthFailed: boolean,
  breakerState: string,
  cooldownActive: boolean,
  connectionStatus: ConnectionStatus | 'UNAVAILABLE',
): { blocked: boolean; reason: string } {
  if (providerAuthFailed) {
    return {
      blocked: true,
      reason: 'Provider authentication is blocked (persistent 401/403). Sending is suspended until an authorised operator verifies the session and clears the auth block.',
    };
  }
  if (breakerState === 'open') {
    return {
      blocked: true,
      reason: 'Circuit breaker is OPEN. Sending is paused until the recovery-probe window elapses and a probe is attempted.',
    };
  }
  if (breakerState === 'halfOpen') {
    return {
      blocked: true,
      reason: 'Circuit breaker is HALF_OPEN. A recovery probe is in flight or required; sending is restricted pending its outcome.',
    };
  }
  if (cooldownActive) {
    return {
      blocked: true,
      reason: 'Provider is in a cooldown (rate-limit/429 or session/409). Sending is paused until the cooldown expires.',
    };
  }
  if (connectionStatus === 'UNAVAILABLE') {
    return {
      blocked: false,
      reason: 'Provider connection status could not be determined (adapter unavailable). Provider-side sending controls are unchanged.',
    };
  }
  if (connectionStatus === 'DISCONNECTED') {
    return {
      blocked: false,
      reason: 'Provider adapter is not currently connected, but no provider-side block (auth/circuit-breaker/cooldown) is active.',
    };
  }
  return { blocked: false, reason: 'No provider-side block is active; sending eligibility is governed by the normal cooldown/circuit-breaker/eligibility checks.' };
}

/**
 * Read-only provider health snapshot.
 *
 * SAFETY: This function never mutates provider state and never initiates a
 * recovery probe. It does NOT call claimRecoveryProbe/executeRecoveryProbe/
 * probeCompleted, verifyConnection, resetProviderState, setProviderCooldown,
 * updateProviderCircuitBreaker, or the mutating getCooldownState (which would
 * clear an expired cooldown as a side effect). Connection status is read via
 * adapter.getStatus() (local, side-effect-free) only.
 */
export async function getProviderHealthSnapshot(): Promise<ProviderHealthSnapshot> {
  const row = await prisma.providerState.findUnique({ where: { id: PROVIDER_STATE_ID } });

  const now = Date.now();
  const providerAuthFailed = row?.providerAuthFailed ?? false;
  const breakerState = (row?.breakerState ?? 'closed') as 'closed' | 'open' | 'halfOpen';
  const consecutiveFailures = row?.breakerConsecutiveFailures ?? 0;
  const openedAt = row?.breakerOpenedAt ? row.breakerOpenedAt.toISOString() : null;
  const recoveryProbeAt = row?.breakerRecoveryProbeAt ? row.breakerRecoveryProbeAt.toISOString() : null;

  // Cooldown computed purely from timestamps — no mutation.
  let cooldownActive = false;
  let cooldownReason: '429' | '409' | null = null;
  let cooldownExpiresAt: string | null = null;
  let cooldownRemainingMs = 0;
  let retryAfterSeconds: number | null = null;
  if (row?.cooldownExpiresAt) {
    const expiresMs = row.cooldownExpiresAt.getTime();
    cooldownRemainingMs = Math.max(0, expiresMs - now);
    cooldownActive = cooldownRemainingMs > 0;
    if (cooldownActive) {
      cooldownReason = (row.cooldownReason as '429' | '409') ?? null;
      cooldownExpiresAt = row.cooldownExpiresAt.toISOString();
      retryAfterSeconds = row.cooldownRetryAfterSeconds ?? null;
    }
  }

  // Probe availability (pure): OPEN with elapsed window, or HALF_OPEN with
  // expired lease. CLOSED does not need a probe.
  let probeAvailable = false;
  if (breakerState === 'open' && row?.breakerRecoveryProbeAt) {
    probeAvailable = row.breakerRecoveryProbeAt.getTime() <= now;
  } else if (breakerState === 'halfOpen' && row?.breakerRecoveryProbeAt) {
    probeAvailable = row.breakerRecoveryProbeAt.getTime() <= now;
  }

  // Provider name from effective config (read-only, no credentials). Fall back
  // to the persisted label if config cannot be resolved.
  let provider = row?.provider ?? 'unknown';
  try {
    const config = loadWhatsAppConfig();
    if (config && config.provider) provider = config.provider;
  } catch {
    /* keep persisted provider label */
  }

  // Connection status via the adapter's read-only local status. No verifyConnection,
  // no network probe in this path.
  let connectionStatus: ConnectionStatus | 'UNAVAILABLE' = 'UNAVAILABLE';
  try {
    const adapter = whatsappProviderRegistry.getAdapter();
    if (typeof adapter.getStatus === 'function') {
      const status = await adapter.getStatus();
      connectionStatus = CONNECTION_STATUSES.has(status) ? status : 'UNAVAILABLE';
    }
  } catch {
    connectionStatus = 'UNAVAILABLE';
  }

  const { blocked, reason } = deriveBlockedReason(
    providerAuthFailed,
    breakerState,
    cooldownActive,
    connectionStatus,
  );

  return {
    provider,
    providerAuthFailed,
    cooldown: {
      active: cooldownActive,
      reason: cooldownReason,
      expiresAt: cooldownExpiresAt,
      remainingMs: cooldownRemainingMs,
      retryAfterSeconds,
    },
    circuitBreaker: {
      state: breakerState,
      consecutiveFailures,
      openedAt,
      recoveryProbeAt,
    },
    recoveryProbe: { available: probeAvailable },
    connection: {
      status: connectionStatus,
      note: 'Adapter-local connection state (getStatus). Live reachability verification is not performed on read; use the explicit verification/status endpoint when a live check is required.',
    },
    blocked: { blocked, reason },
    lastVerified: {
      successAt: null,
      failure: null,
      available: false,
      note: 'Last successful/failed verification timestamps are not persisted by the system; not reported to avoid inventing data.',
    },
    breakerProbeOwner: row?.breakerProbeOwner ?? null,
    breakerProbeEpoch: row?.breakerProbeEpoch ?? 0,
  };
}
