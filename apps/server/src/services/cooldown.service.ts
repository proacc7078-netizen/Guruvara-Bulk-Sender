import { prisma } from '../config/db';
import type { Prisma, PrismaClient } from '@prisma/client';
import { get429FallbackCooldownMs, get409SessionCooldownMs, getCircuitBreakerThreshold, getCircuitBreakerOpenDurationMs, getMaxCooldownMs, getRecoveryProbeIntervalMs } from './whatsapp/config';
import { recordAudit } from './audit.service';
import { isRestoreActive } from './backup/restoreGuard.service';

export type DbClient = PrismaClient | Prisma.TransactionClient;

export interface ProviderCooldownState {
  reason: '429' | '409';
  triggerHttpStatus: number;
  expiresAtMs: number;
  retryAfterSeconds?: number;
  hasRetryAfter: boolean;
}

export interface ProviderCircuitBreakerState {
  state: 'closed' | 'open' | 'halfOpen';
  consecutiveFailures: number;
  openedAtMs: number;
  recoveryProbeAtMs: number;
  openDurationMs: number;
  probeOwner: string | null;
  probeEpoch: number;
}

const PROVIDER_STATE_ID = 'singleton';
const PROVIDER = 'openwa';

async function ensureProviderState(client: DbClient = prisma): Promise<void> {
  await client.providerState.upsert({
    where: { id: PROVIDER_STATE_ID },
    update: {},
    create: {
      id: PROVIDER_STATE_ID,
      provider: PROVIDER,
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      breakerProbeEpoch: 0,
    },
  });
}

async function readProviderState(client: DbClient = prisma): Promise<{
  providerAuthFailed: boolean;
  cooldownReason: string | null;
  cooldownExpiresAt: Date | null;
  cooldownRetryAfterSeconds: number | null;
  breakerState: string;
  breakerConsecutiveFailures: number;
  breakerOpenedAt: Date | null;
  breakerRecoveryProbeAt: Date | null;
  breakerProbeOwner: string | null;
  breakerProbeEpoch: number;
} | null> {
  await ensureProviderState(client);
  return client.providerState.findUnique({
    where: { id: PROVIDER_STATE_ID },
    select: {
      providerAuthFailed: true,
      cooldownReason: true,
      cooldownExpiresAt: true,
      cooldownRetryAfterSeconds: true,
      breakerState: true,
      breakerConsecutiveFailures: true,
      breakerOpenedAt: true,
      breakerRecoveryProbeAt: true,
      breakerProbeOwner: true,
      breakerProbeEpoch: true,
    },
  });
}

export async function resetProviderState(
  client: DbClient = prisma,
  actorUserId?: string,
  reason?: string,
): Promise<void> {
  await client.providerState.update({
    where: { id: PROVIDER_STATE_ID },
    data: {
      cooldownReason: null,
      cooldownExpiresAt: null,
      cooldownRetryAfterSeconds: null,
      breakerState: 'closed',
      breakerConsecutiveFailures: 0,
      breakerOpenedAt: null,
      breakerRecoveryProbeAt: null,
      breakerProbeOwner: null,
      breakerProbeEpoch: 0,
      providerAuthFailed: false,
    },
  });
  await recordAudit('PROVIDER_STATE_RESET', undefined, { actorUserId, reason }, client);
}

export async function setProviderCooldown(
  reason: '429' | '409',
  triggerHttpStatus: number,
  retryAfterSeconds?: number,
  client: DbClient = prisma,
): Promise<void> {
  const now = new Date();
  let cooldownMs: number;

  if (reason === '429') {
    if (retryAfterSeconds !== undefined && retryAfterSeconds >= 0) {
      cooldownMs = Math.min(retryAfterSeconds * 1000, getMaxCooldownMs());
    } else {
      cooldownMs = get429FallbackCooldownMs();
    }
  } else {
    cooldownMs = get409SessionCooldownMs();
  }

  cooldownMs = Math.min(cooldownMs, getMaxCooldownMs());

  await client.providerState.update({
    where: { id: PROVIDER_STATE_ID },
    data: {
      cooldownReason: reason,
      cooldownExpiresAt: new Date(now.getTime() + cooldownMs),
      cooldownRetryAfterSeconds: reason === '429' ? retryAfterSeconds : null,
    },
  });
}

export async function updateProviderCircuitBreaker(
  success: boolean,
  httpStatus?: number,
  client: PrismaClient = prisma,
): Promise<void> {
  const now = new Date();

  if (success) {
    await client.providerState.update({
      where: { id: PROVIDER_STATE_ID },
      data: {
        breakerState: 'closed',
        breakerConsecutiveFailures: 0,
        breakerOpenedAt: null,
        breakerRecoveryProbeAt: null,
        breakerProbeOwner: null,
        cooldownReason: null,
        cooldownExpiresAt: null,
        cooldownRetryAfterSeconds: null,
      },
    });
    return;
  }

  if (httpStatus === 401 || httpStatus === 403) {
    await client.providerState.update({
      where: { id: PROVIDER_STATE_ID },
      data: { providerAuthFailed: true },
    });
    return;
  }

  const threshold = getCircuitBreakerThreshold();
  const openDurationMs = getCircuitBreakerOpenDurationMs();

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await client.$transaction(async (tx) => {
        const row = await tx.providerState.findUnique({
          where: { id: PROVIDER_STATE_ID },
        });
        if (!row) return;

        const cbState = (row.breakerState as 'closed' | 'open' | 'halfOpen') ?? 'closed';
        const currentFailures = row.breakerConsecutiveFailures;

        if (cbState === 'closed') {
          const newFailures = currentFailures + 1;

          const updated = await tx.providerState.updateMany({
            where: {
              id: PROVIDER_STATE_ID,
              breakerState: 'closed',
              breakerConsecutiveFailures: currentFailures,
            },
            data: {
              breakerConsecutiveFailures: newFailures,
            },
          });

          if (updated.count === 0) {
            throw new Error('CONCURRENT_MODIFICATION');
          }

          if (newFailures >= threshold) {
            const recoveryProbeAt = new Date(now.getTime() + openDurationMs);
            await tx.providerState.update({
              where: { id: PROVIDER_STATE_ID },
              data: {
                breakerState: 'open',
                breakerConsecutiveFailures: newFailures,
                breakerOpenedAt: now,
                breakerRecoveryProbeAt: recoveryProbeAt,
                breakerProbeOwner: null,
                cooldownReason: '429',
                cooldownExpiresAt: new Date(now.getTime() + Math.min(openDurationMs, getMaxCooldownMs())),
                cooldownRetryAfterSeconds: null,
              },
            });
            await recordAudit('PROVIDER_CIRCUIT_OPENED', undefined, {
              previousState: 'closed',
              newState: 'open',
              consecutiveFailures: newFailures,
              threshold,
              reason: 'failure-threshold-reached',
            }, tx);
          }
          return;
        }

        if (cbState === 'open') {
          await tx.providerState.update({
            where: { id: PROVIDER_STATE_ID },
            data: {
              breakerConsecutiveFailures: { increment: 1 },
            },
          });
          return;
        }

        if (cbState === 'halfOpen') {
          return;
        }
      });
      return;
    } catch (error) {
      if (error instanceof Error && error.message === 'CONCURRENT_MODIFICATION' && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
        continue;
      }
      if (error instanceof Error && /database is locked|SQLITE_BUSY|transaction.*conflict/i.test(error.message) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }

  throw new Error('updateProviderCircuitBreaker: max retries exceeded');
}

export async function getCooldownState(client: DbClient = prisma): Promise<ProviderCooldownState | null> {
  const row = await readProviderState(client);
  if (!row || !row.cooldownExpiresAt) return null;

  const now = new Date();
  const expiresAt = new Date(row.cooldownExpiresAt);
  if (now >= expiresAt) {
    await client.providerState.update({
      where: { id: PROVIDER_STATE_ID },
      data: {
        cooldownReason: null,
        cooldownExpiresAt: null,
        cooldownRetryAfterSeconds: null,
      },
    });
    return null;
  }

  return {
    reason: row.cooldownReason as '429' | '409',
    triggerHttpStatus: 0,
    expiresAtMs: expiresAt.getTime(),
    retryAfterSeconds: row.cooldownRetryAfterSeconds ?? undefined,
    hasRetryAfter: !!row.cooldownRetryAfterSeconds,
  };
}

export async function timeRemainingInCooldown(client: DbClient = prisma): Promise<number> {
  const state = await getCooldownState(client);
  if (!state) return 0;
  return Math.max(0, state.expiresAtMs - Date.now());
}

export interface ClaimProbeResult {
  claimed: boolean;
  probeOwner?: string;
  probeEpoch?: number;
  leaseExpiryMs?: number;
  reason?: string;
}

export async function claimRecoveryProbe(owner: string, client: PrismaClient = prisma): Promise<ClaimProbeResult> {
  const now = new Date();

  if (isRestoreActive()) {
    return { claimed: false, reason: 'restore-active' };
  }

  const globalStop = await client.globalStop.findUnique({ where: { id: 'singleton' } });
  if (globalStop?.active) {
    return { claimed: false, reason: 'global-stop-active' };
  }

  const authRow = await client.providerState.findUnique({
    where: { id: PROVIDER_STATE_ID },
    select: { providerAuthFailed: true },
  });
  if (authRow?.providerAuthFailed) {
    return { claimed: false, reason: 'provider-auth-failed' };
  }

  return client.$transaction(async (tx) => {
    const row = await tx.providerState.findUnique({
      where: { id: PROVIDER_STATE_ID },
    });
    if (!row) return { claimed: false, reason: 'no-state-row' };

    const cbState = (row.breakerState as 'closed' | 'open' | 'halfOpen') ?? 'closed';
    const currentEpoch = row.breakerProbeEpoch ?? 0;

    if (cbState === 'closed') {
      return { claimed: false, reason: 'circuit-closed' };
    }

    if (cbState === 'open') {
      const probeTime = row.breakerRecoveryProbeAt ? new Date(row.breakerRecoveryProbeAt).getTime() : 0;
      if (now.getTime() < probeTime) {
        return {
          claimed: false,
          reason: 'recovery-time-not-elapsed',
          probeEpoch: currentEpoch,
          leaseExpiryMs: probeTime,
        };
      }

      const newEpoch = currentEpoch + 1;
      const leaseExpiry = new Date(now.getTime() + getRecoveryProbeIntervalMs());

      const updated = await tx.providerState.updateMany({
        where: {
          id: PROVIDER_STATE_ID,
          breakerState: 'open',
          breakerProbeEpoch: currentEpoch,
        },
        data: {
          breakerState: 'halfOpen',
          breakerProbeOwner: owner,
          breakerProbeEpoch: newEpoch,
          breakerRecoveryProbeAt: leaseExpiry,
        },
      });

      if (updated.count === 0) {
        return { claimed: false, reason: 'concurrent-modification' };
      }

      await recordAudit('PROVIDER_CIRCUIT_HALF_OPEN', undefined, {
        previousState: 'open',
        newState: 'halfOpen',
        probeOwner: owner,
        probeEpoch: newEpoch,
        leaseExpiryMs: leaseExpiry.getTime(),
      }, tx);

      return { claimed: true, probeOwner: owner, probeEpoch: newEpoch, leaseExpiryMs: leaseExpiry.getTime() };
    }

    if (cbState === 'halfOpen') {
      const leaseExpiry = row.breakerRecoveryProbeAt ? new Date(row.breakerRecoveryProbeAt).getTime() : 0;
      if (now.getTime() < leaseExpiry) {
        return {
          claimed: false,
          reason: 'lease-active',
          probeEpoch: currentEpoch,
          leaseExpiryMs: leaseExpiry,
        };
      }

      const newEpoch = currentEpoch + 1;
      const newLeaseExpiry = new Date(now.getTime() + getRecoveryProbeIntervalMs());

      const updated = await tx.providerState.updateMany({
        where: {
          id: PROVIDER_STATE_ID,
          breakerState: 'halfOpen',
          breakerProbeEpoch: currentEpoch,
        },
        data: {
          breakerProbeOwner: owner,
          breakerProbeEpoch: newEpoch,
          breakerRecoveryProbeAt: newLeaseExpiry,
        },
      });

      if (updated.count === 0) {
        return { claimed: false, reason: 'concurrent-modification' };
      }

      await recordAudit('PROVIDER_CIRCUIT_HALF_OPEN', undefined, {
        previousState: 'halfOpen',
        newState: 'halfOpen',
        probeOwner: owner,
        probeEpoch: newEpoch,
        leaseExpiryMs: newLeaseExpiry.getTime(),
        reclaimed: true,
      }, tx);

      return { claimed: true, probeOwner: owner, probeEpoch: newEpoch, leaseExpiryMs: newLeaseExpiry.getTime() };
    }

    return { claimed: false, reason: 'unknown-state' };
  });
}

export interface ProbeCompletionResult {
  accepted: boolean;
  newState?: 'closed' | 'open';
  reason?: string;
}

export async function probeCompleted(success: boolean, owner: string, epoch: number, client: PrismaClient = prisma): Promise<ProbeCompletionResult> {
  const now = new Date();
  const openDurationMs = getCircuitBreakerOpenDurationMs();

  return client.$transaction(async (tx) => {
    const row = await tx.providerState.findUnique({
      where: { id: PROVIDER_STATE_ID },
    });
    if (!row) return { accepted: false, reason: 'no-state-row' };

    const cbState = (row.breakerState as 'closed' | 'open' | 'halfOpen') ?? 'closed';
    const currentOwner = row.breakerProbeOwner;
    const currentEpoch = row.breakerProbeEpoch ?? 0;

    if (cbState !== 'halfOpen' || currentOwner !== owner || currentEpoch !== epoch) {
      return { accepted: false, reason: 'ownership-mismatch' };
    }

    if (success) {
      await tx.providerState.update({
        where: { id: PROVIDER_STATE_ID },
        data: {
          breakerState: 'closed',
          breakerConsecutiveFailures: 0,
          breakerOpenedAt: null,
          breakerRecoveryProbeAt: null,
          breakerProbeOwner: null,
        },
      });

      await recordAudit('PROVIDER_CIRCUIT_CLOSED', undefined, {
        previousState: 'halfOpen',
        newState: 'closed',
        probeOwner: owner,
        probeEpoch: epoch,
        result: 'success',
      }, tx);

      return { accepted: true, newState: 'closed' };
    }

    const recoveryProbeAt = new Date(now.getTime() + openDurationMs);
    await tx.providerState.update({
      where: { id: PROVIDER_STATE_ID },
      data: {
        breakerState: 'open',
        breakerConsecutiveFailures: { increment: 1 },
        breakerOpenedAt: now,
        breakerRecoveryProbeAt: recoveryProbeAt,
        breakerProbeOwner: null,
        cooldownReason: '429',
        cooldownExpiresAt: new Date(now.getTime() + Math.min(openDurationMs, getMaxCooldownMs())),
        cooldownRetryAfterSeconds: null,
      },
    });

    await recordAudit('PROVIDER_CIRCUIT_REOPENED', undefined, {
      previousState: 'halfOpen',
      newState: 'open',
      probeOwner: owner,
      probeEpoch: epoch,
      result: 'failure',
      consecutiveFailures: row.breakerConsecutiveFailures + 1,
    }, tx);

    return { accepted: true, newState: 'open' };
  });
}

export async function checkProviderEligibility(client: DbClient = prisma): Promise<{
  eligible: boolean;
  reason?: string;
  timeUntilEligibleMs?: number;
}> {
  const row = await readProviderState(client);
  if (!row) return { eligible: true };

  if (row.providerAuthFailed) {
    return { eligible: false, reason: 'provider-auth-failed' };
  }

  const now = new Date();
  const breakerState = row.breakerState as 'closed' | 'open' | 'halfOpen';

  if (breakerState === 'open') {
    const probeTime = row.breakerRecoveryProbeAt ? new Date(row.breakerRecoveryProbeAt).getTime() : 0;
    return {
      eligible: false,
      reason: 'circuit-breaker-open',
      timeUntilEligibleMs: probeTime ? Math.max(0, probeTime - now.getTime()) : 0,
    };
  }

  if (breakerState === 'halfOpen') {
    const leaseExpiry = row.breakerRecoveryProbeAt ? new Date(row.breakerRecoveryProbeAt).getTime() : 0;
    return {
      eligible: false,
      reason: 'circuit-breaker-halfOpen',
      timeUntilEligibleMs: leaseExpiry ? Math.max(0, leaseExpiry - now.getTime()) : 0,
    };
  }

  if (await timeRemainingInCooldown(client) > 0) {
    return {
      eligible: false,
      reason: 'provider-cooldown',
      timeUntilEligibleMs: await timeRemainingInCooldown(client),
    };
  }

  return { eligible: true };
}

export async function executeRecoveryProbe(owner: string, epoch: number, client: PrismaClient = prisma): Promise<{ success: boolean; result: ProbeCompletionResult; verificationResult?: { verified: boolean; reason: string; httpStatus?: number } }> {
  const { whatsappProviderRegistry } = await import('./whatsapp');

  if (isRestoreActive()) {
    return { success: false, result: { accepted: false, reason: 'restore-active' } };
  }

  const globalStop = await client.globalStop.findUnique({ where: { id: 'singleton' } });
  if (globalStop?.active) {
    return { success: false, result: { accepted: false, reason: 'global-stop-active' } };
  }

  const authRow = await client.providerState.findUnique({
    where: { id: PROVIDER_STATE_ID },
    select: { providerAuthFailed: true },
  });
  if (authRow?.providerAuthFailed) {
    return { success: false, result: { accepted: false, reason: 'provider-auth-failed' } };
  }

  const row = await client.providerState.findUnique({
    where: { id: PROVIDER_STATE_ID },
    select: { breakerState: true, breakerProbeOwner: true, breakerProbeEpoch: true },
  });
  if (!row || row.breakerState !== 'halfOpen' || row.breakerProbeOwner !== owner || row.breakerProbeEpoch !== epoch) {
    return { success: false, result: { accepted: false, reason: 'ownership-lost' } };
  }

  const adapter = whatsappProviderRegistry.getAdapter();
  if (!adapter.verifyConnection) {
    return { success: false, result: { accepted: false, reason: 'verify-connection-not-supported' } };
  }

  const verificationResult = await adapter.verifyConnection();
  const success = verificationResult.verified;

  const completionResult = await probeCompleted(success, owner, epoch, client);

  return { success, result: completionResult, verificationResult };
}