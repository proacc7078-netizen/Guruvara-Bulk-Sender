import { prisma } from '../config/db';
import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Database-backed global outbound messaging STOP.
 *
 * The state lives in a singleton row so every worker/process and the manual
 * send path observe the same value. Reads are fail-closed: if the stop state
 * cannot be read, sending is treated as blocked.
 *
 * STOPPING -> STOPPED is only reached once no provider request is in flight,
 * so the system never reports "fully stopped" while a send is unresolved.
 */

export type GlobalStopState = 'INACTIVE' | 'STOPPING' | 'STOPPED';
export type InFlightState = 'IN_FLIGHT' | 'COMPLETED' | 'AMBIGUOUS' | 'FAILED';

const SINGLETON_ID = 'singleton';

async function ensureGlobalStop(client: PrismaClient = prisma): Promise<void> {
  await client.globalStop.upsert({
    where: { id: SINGLETON_ID },
    update: {},
    create: { id: SINGLETON_ID, active: false, state: 'INACTIVE' },
  });
}

export async function getGlobalStop(client: PrismaClient = prisma): Promise<{
  active: boolean;
  state: GlobalStopState;
  reason: string | null;
  startedAt: Date | null;
}> {
  await ensureGlobalStop(client);
  const row = await client.globalStop.findUnique({ where: { id: SINGLETON_ID } });
  return {
    active: row?.active ?? false,
    state: (row?.state as GlobalStopState) ?? 'INACTIVE',
    reason: row?.reason ?? null,
    startedAt: row?.startedAt ?? null,
  };
}

/** True when sending must be blocked. Fails closed (true) if state is unreadable. */
export async function isSendingBlocked(client: PrismaClient = prisma): Promise<boolean> {
  try {
    const stop = await getGlobalStop(client);
    return stop.active;
  } catch {
    return true;
  }
}

export async function countInFlight(client: PrismaClient = prisma): Promise<number> {
  return client.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } });
}

/** Request the global stop. Idempotent: never regresses a completed STOP. */
export async function requestGlobalStop(
  reason: string,
  actorUserId?: string | null,
  client: PrismaClient = prisma
): Promise<void> {
  await ensureGlobalStop(client);
  const inFlight = await client.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } });
  // STOPPING only while in-flight work genuinely remains; otherwise STOPPED.
  const state: GlobalStopState = inFlight > 0 ? 'STOPPING' : 'STOPPED';
  await client.globalStop.update({
    where: { id: SINGLETON_ID },
    data: {
      active: true,
      state,
      reason,
      actorUserId: actorUserId ?? null,
      startedAt: new Date(),
      endedAt: null,
    },
  });
  await settleGlobalStopIfComplete(client);
}

/**
 * Clear the global stop (ADMIN). Authoritative in-flight guard: the count and
 * the clear run in one transaction so a concurrent claim cannot slip between
 * them (beginInFlight rechecks STOP inside its own transaction).
 */
export async function clearGlobalStop(
  actorUserId?: string | null,
  client: PrismaClient = prisma
): Promise<void> {
  await ensureGlobalStop(client);
  await client.$transaction(async (tx) => {
    const inFlight = await tx.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } });
    if (inFlight > 0) {
      const err: any = new Error(`Cannot clear global STOP while ${inFlight} request(s) are in flight.`);
      err.code = 'IN_FLIGHT';
      throw err;
    }
    await tx.globalStop.update({
      where: { id: SINGLETON_ID },
      data: {
        active: false,
        state: 'INACTIVE',
        reason: null,
        actorUserId: actorUserId ?? null,
        endedAt: new Date(),
      },
    });
  });
}

/**
 * Transition STOPPING -> STOPPED only when no provider request is in flight.
 * Non-creating: an absent singleton row is reported as INACTIVE without being
 * materialised, so periodic callers (e.g. the worker) never write a row they
 * did not need. Idempotent; never deactivates STOP (active stays true).
 */
export async function settleGlobalStopIfComplete(client: PrismaClient = prisma): Promise<GlobalStopState> {
  const stop = await client.globalStop.findUnique({ where: { id: SINGLETON_ID } });
  if (!stop) return 'INACTIVE';
  if (stop.active && stop.state === 'STOPPING') {
    const inFlight = await client.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } });
    if (inFlight === 0) {
      // Conditional transition: only STOPPING -> STOPPED, so a concurrent
      // clear/transition can never be overwritten and repeated calls are
      // idempotent. STOP is NOT deactivated here (active stays true until an
      // ADMIN clear).
      const updated = await client.globalStop.updateMany({
        where: { id: SINGLETON_ID, state: 'STOPPING' },
        data: { state: 'STOPPED' },
      });
      if (updated.count === 1) return 'STOPPED';
      return (await client.globalStop.findUnique({ where: { id: SINGLETON_ID } }))?.state as GlobalStopState;
    }
  }
  return (stop.state as GlobalStopState) ?? 'INACTIVE';
}

/* ----------------------------- in-flight tracking ----------------------------- */

export type BeginInFlightResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'GLOBAL_STOP' | 'DUPLICATE' };

/**
 * Atomically (single SQLite transaction):
 *  1. re-read the global STOP — if active, refuse (no send may start after STOP);
 *  2. claim (campaignId, recipientId) for non-repeat executions — a concurrent
 *     execution for the same recipient fails the unique constraint (DUPLICATE);
 *  3. register the in-flight request.
 * The STOP recheck and the in-flight insert are one transaction, so a STOP that
 * lands between the gate check and the provider request cannot be overtaken.
 */
export async function registerInFlightClaim(
  tx: Prisma.TransactionClient,
  params: {
    executionId: string;
    recipientId: string;
    campaignId: string;
    workerId: string;
    allowRepeat: boolean;
  }
): Promise<BeginInFlightResult> {
  const stop = await tx.globalStop.findUnique({
    where: { id: SINGLETON_ID },
    select: { active: true },
  });
  if (stop?.active) {
    return { ok: false, reason: 'GLOBAL_STOP' } as const;
  }

  const existingClaim = await tx.recipientSendClaim.findUnique({
    where: {
      campaignId_recipientId: {
        campaignId: params.campaignId,
        recipientId: params.recipientId,
      },
    },
  });
  const latestInFlightAny = await tx.inFlightRequest.findFirst({
    where: { recipientId: params.recipientId },
    orderBy: { startedAt: 'desc' },
  });
  const unresolvedAny =
    latestInFlightAny?.state === 'IN_FLIGHT' || latestInFlightAny?.state === 'AMBIGUOUS';

  if (existingClaim && existingClaim.executionId === params.executionId) {
    const recipientRow = await tx.campaignExecutionRecipient.findUnique({
      where: {
        executionId_recipientId: {
          executionId: params.executionId,
          recipientId: params.recipientId,
        },
      },
      select: { status: true, providerMessageId: true, errorCode: true },
    });
    const latestOwn = await tx.inFlightRequest.findFirst({
      where: { executionId: params.executionId, recipientId: params.recipientId },
      orderBy: { startedAt: 'desc' },
    });
    const reuseOk =
      recipientRow !== null &&
      (recipientRow.status === 'PENDING' || recipientRow.status === 'FAILED') &&
      !recipientRow.providerMessageId &&
      recipientRow.errorCode !== 'OPERATOR_RESOLVED_FAILED' &&
      (latestOwn === null || latestOwn.state === 'FAILED');
    if (!reuseOk) {
      return { ok: false, reason: 'DUPLICATE' } as const;
    }
  } else if (existingClaim) {
    if (!(params.allowRepeat && !unresolvedAny)) {
      return { ok: false, reason: 'DUPLICATE' } as const;
    }
  } else {
    if (unresolvedAny) {
      return { ok: false, reason: 'DUPLICATE' } as const;
    }
    if (!params.allowRepeat) {
      try {
        await tx.recipientSendClaim.create({
          data: {
            campaignId: params.campaignId,
            recipientId: params.recipientId,
            executionId: params.executionId,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          return { ok: false, reason: 'DUPLICATE' } as const;
        }
        throw e;
      }
    }
  }

  const row = await tx.inFlightRequest.create({
    data: {
      executionId: params.executionId,
      recipientId: params.recipientId,
      workerId: params.workerId,
      state: 'IN_FLIGHT',
      startedAt: new Date(),
    },
  });
  return { ok: true, id: row.id } as const;
}

export async function settleInFlightInTx(
  tx: Prisma.TransactionClient,
  executionId: string,
  recipientId: string,
  state: Exclude<InFlightState, 'IN_FLIGHT'>,
  fromStates: InFlightState[] = ['IN_FLIGHT']
): Promise<number> {
  const result = await tx.inFlightRequest.updateMany({
    where: { executionId, recipientId, state: { in: fromStates } },
    data: { state, settledAt: new Date() },
  });
  // Global STOP lifecycle (Phase 4.3): every in-flight settlement path in
  // the codebase funnels through this helper, so the STOPPING -> STOPPED
  // transition is decided here, atomically in the same transaction as the
  // settlement itself. The count is read after this tx's own update; a
  // concurrent settlement transaction serializes behind this one (SQLite
  // single-writer) and re-counts after commit, so the last settler is the
  // one that observes zero. The conditional updateMany only transitions
  // out of STOPPING, making repeated/concurrent calls idempotent, and it
  // never deactivates STOP (active stays true until an ADMIN clears it).
  const remainingInFlight = await tx.inFlightRequest.count({ where: { state: 'IN_FLIGHT' } });
  if (remainingInFlight === 0) {
    await tx.globalStop.updateMany({
      where: { id: SINGLETON_ID, state: 'STOPPING' },
      data: { state: 'STOPPED' },
    });
  }
  return result.count;
}

export async function beginInFlight(
  params: {
    executionId: string;
    recipientId: string;
    campaignId: string;
    workerId: string;
    allowRepeat: boolean;
  },
  client: PrismaClient = prisma
): Promise<BeginInFlightResult> {
  return client.$transaction((tx) => registerInFlightClaim(tx, params));
}

export async function settleInFlight(
  id: string,
  state: Exclude<InFlightState, 'IN_FLIGHT'>,
  client: PrismaClient = prisma
): Promise<void> {
  await client.inFlightRequest.update({
    where: { id },
    data: { state, settledAt: new Date() },
  });
  try {
    await settleGlobalStopIfComplete(client);
  } catch (error) {
    console.error('Failed to settle global STOP after in-flight settlement:', error);
  }
}

/**
 * Recover crashed in-flight requests that have been stuck for longer than
 * the given threshold. Marks them as AMBIGUOUS and updates the corresponding
 * recipients to AMBIGUOUS status. Returns the number of recovered requests.
 */
export async function recoverCrashedInFlight(
  thresholdMs: number,
  client: PrismaClient = prisma
): Promise<number> {
  const cutoff = new Date(Date.now() - thresholdMs);
  const staleInFlight = await client.inFlightRequest.findMany({
    where: {
      state: 'IN_FLIGHT',
      startedAt: { lt: cutoff },
    },
    select: { id: true, executionId: true, recipientId: true },
  });

  if (staleInFlight.length === 0) {
    return 0;
  }

  const ids = staleInFlight.map((r) => r.id);
  const recipientPairs = staleInFlight.map((r) => ({
    executionId: r.executionId,
    recipientId: r.recipientId,
  }));

  await client.$transaction(async (tx) => {
    await tx.inFlightRequest.updateMany({
      where: { id: { in: ids } },
      data: { state: 'AMBIGUOUS', settledAt: new Date() },
    });

    for (const pair of recipientPairs) {
      await tx.campaignExecutionRecipient.updateMany({
        where: {
          executionId: pair.executionId,
          recipientId: pair.recipientId,
          status: { in: ['SENDING', 'RUNNING', 'PENDING'] },
        },
        data: {
          status: 'AMBIGUOUS',
          errorCode: 'IN_FLIGHT_RECOVERED',
          errorMessage: 'In-flight request recovered after worker crash',
          nextAttemptAt: null,
        },
      });
    }
  });

  return staleInFlight.length;
}

