import { Request, Response } from 'express';
import { prisma } from '../config/db';
import { denyUnlessAdmin } from '../middleware/auth.middleware';
import { recordAudit } from '../services/audit.service';
import {
  getGlobalStop,
  requestGlobalStop,
  clearGlobalStop,
  countInFlight,
  settleInFlightInTx,
} from '../services/globalStop.service';
import { getProviderHealthSnapshot } from '../services/providerHealth.service';
import { ROLE } from '../utils/roles.util';
import { whatsappProviderRegistry } from '../services/whatsapp';

const successResponse = (res: Response, data: Record<string, unknown>, status = 200) =>
  res.status(status).json({ success: true, data });

const errorResponse = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

const isConfirmed = (value: unknown): boolean => value === true;

/** GET /api/safety/global-stop — current state + in-flight count. */
export const getGlobalStopState = async (req: Request, res: Response) => {
  try {
    const stop = await getGlobalStop();
    const inFlight = await countInFlight();
    return successResponse(res, { ...stop, inFlight });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_STATE_ERROR',
      error instanceof Error ? error.message : 'Failed to read stop state'
    );
  }
};

/** POST /api/safety/global-stop — ADMIN. Requires { confirm: true, reason }. */
export const activateGlobalStop = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  const { reason, confirm } = req.body ?? {};
  if (!isConfirmed(confirm)) {
    return errorResponse(res, 400, 'CONFIRMATION_REQUIRED', 'confirm must be true');
  }
  try {
    // Idempotent: if already active, do not regress STOPPED -> STOPPING.
    const current = await getGlobalStop();
    if (current.active) {
      return successResponse(res, { ...current, inFlight: await countInFlight() });
    }
    await requestGlobalStop(typeof reason === 'string' ? reason : 'Operator request', req.session?.userId);
    await recordAudit('GLOBAL_STOP_ACTIVATED', req, { reason: reason ?? null });
    const stop = await getGlobalStop();
    return successResponse(res, { ...stop, inFlight: await countInFlight() });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to activate stop'
    );
  }
};

/** POST /api/safety/global-stop/clear — ADMIN. Requires { confirm: true }. */
export const clearGlobalStopState = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  const { confirm } = req.body ?? {};
  if (!isConfirmed(confirm)) {
    return errorResponse(res, 400, 'CONFIRMATION_REQUIRED', 'confirm must be true');
  }
  try {
    // Do not lift the stop while provider requests are still in flight: that
    // would allow new sends to overlap unresolved ones.
    const inFlight = await countInFlight();
    if (inFlight > 0) {
      return errorResponse(res, 409, 'IN_FLIGHT', 'Cannot clear stop while requests are in flight');
    }
    await clearGlobalStop(req.session?.userId);
    await recordAudit('GLOBAL_STOP_CLEARED', req, {});
    const stop = await getGlobalStop();
    return successResponse(res, { ...stop, inFlight: await countInFlight() });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to clear stop'
    );
  }
};

/** GET /api/safety/ambiguous — operator view of ambiguous recipients. */
export const listAmbiguous = async (req: Request, res: Response) => {
  try {
    const rows = await prisma.campaignExecutionRecipient.findMany({
      where: { status: { in: ['UNCERTAIN', 'AMBIGUOUS'] } },
      select: {
        executionId: true,
        recipientId: true,
        status: true,
        attemptCount: true,
        errorCode: true,
        errorMessage: true,
        providerMessageId: true,
        updatedAt: true,
        execution: { select: { campaignId: true, messageName: true, status: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return successResponse(res, { ambiguous: rows });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to list ambiguous deliveries'
    );
  }
};

/**
 * POST /api/safety/ambiguous/:executionId/:recipientId/resolve — ADMIN.
 * Body { decision: 'DELIVERED' | 'FAILED', note }. Deliberate, audited.
 * Never assumes undelivered; the operator records the decision explicitly.
 */
export const resolveAmbiguous = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  const rawExec = Array.isArray(req.params.executionId) ? req.params.executionId[0] : req.params.executionId;
  const rawRecip = Array.isArray(req.params.recipientId) ? req.params.recipientId[0] : req.params.recipientId;
  const executionId = typeof rawExec === 'string' && rawExec.trim() ? rawExec.trim() : null;
  const recipientId = typeof rawRecip === 'string' && rawRecip.trim() ? rawRecip.trim() : null;
  if (!executionId || !recipientId) {
    return errorResponse(res, 400, 'VALIDATION_ERROR', 'Invalid execution or recipient id');
  }
  const { decision, note } = req.body ?? {};
  if (decision !== 'DELIVERED' && decision !== 'FAILED') {
    return errorResponse(res, 400, 'VALIDATION_ERROR', "decision must be 'DELIVERED' or 'FAILED'");
  }
  if (typeof note !== 'string' || !note.trim()) {
    return errorResponse(res, 400, 'VALIDATION_ERROR', 'note is required');
  }
  try {
    const existing = await prisma.campaignExecutionRecipient.findUnique({
      where: { executionId_recipientId: { executionId, recipientId } },
      select: { status: true },
    });
    if (!existing) return errorResponse(res, 404, 'NOT_FOUND', 'Recipient not found');
    if (existing.status !== 'AMBIGUOUS' && existing.status !== 'UNCERTAIN') {
      return errorResponse(res, 409, 'NOT_AMBIGUOUS', 'Recipient is not in AMBIGUOUS/UNCERTAIN state');
    }
    const previousStatus = existing.status;
    const resolved = await prisma.$transaction(async (tx) => {
      const updated = await tx.campaignExecutionRecipient.updateMany({
        where: {
          executionId,
          recipientId,
          status: { in: ['UNCERTAIN', 'AMBIGUOUS'] },
        },
        data:
          decision === 'DELIVERED'
            ? {
                status: 'DELIVERED',
                deliveredAt: new Date(),
                errorCode: null,
                errorMessage: note.trim(),
                nextAttemptAt: null,
              }
            : {
                status: 'FAILED',
                errorCode: 'OPERATOR_RESOLVED_FAILED',
                errorMessage: note.trim(),
                nextAttemptAt: null,
              },
      });
      if (updated.count === 0) {
        return false;
      }
      if (decision === 'DELIVERED') {
        // Positive operator evidence settles the in-flight request; the send
        // claim is retained (it is the permanent proof this recipient was
        // handed to the provider).
        await settleInFlightInTx(tx, executionId, recipientId, 'COMPLETED', ['IN_FLIGHT', 'AMBIGUOUS']);
      } else {
        // FAILED resolution deliberately does NOT settle the in-flight row to
        // FAILED and does NOT release the claim: the recovered AMBIGUOUS state
        // is provisional DB state, not proof the original provider operation
        // finished. A suspended adapter promise could still succeed later;
        // keeping AMBIGUOUS + the claim quarantines this recipient forever
        // for automatic resend. Only the delivery service's late-success
        // guard (providerMessageId present) can reconcile it to SENT.
        await settleInFlightInTx(tx, executionId, recipientId, 'AMBIGUOUS', ['IN_FLIGHT']);
      }
      await recordAudit(
        'AMBIGUOUS_RESOLVED',
        req,
        {
          executionId,
          recipientId,
          decision,
          note: note.trim(),
          previousStatus,
          claimRetained: true,
        },
        tx
      );
      return true;
    });
    if (!resolved) {
      return errorResponse(res, 409, 'NOT_AMBIGUOUS', 'Recipient is not in AMBIGUOUS/UNCERTAIN state');
    }
    return successResponse(res, { executionId, recipientId, decision });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to resolve ambiguous delivery'
    );
  }
};

/** GET /api/safety/suppressions — ADMIN. */
export const listSuppressions = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  try {
    const rows = await prisma.recipientSuppression.findMany({ orderBy: { createdAt: 'desc' } });
    return successResponse(res, { suppressions: rows });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to list suppressions'
    );
  }
};

/** POST /api/safety/suppressions — ADMIN. { recipientId, reason }. */
export const addSuppression = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  const { recipientId, reason } = req.body ?? {};
  if (typeof recipientId !== 'string' || !recipientId.trim() || typeof reason !== 'string' || !reason.trim()) {
    return errorResponse(res, 400, 'VALIDATION_ERROR', 'recipientId and reason are required');
  }
  try {
    const recipient = await prisma.recipient.findUnique({ where: { id: recipientId }, select: { id: true } });
    if (!recipient) return errorResponse(res, 404, 'NOT_FOUND', 'Recipient not found');
    const existing = await prisma.recipientSuppression.findUnique({ where: { recipientId } });
    if (existing) {
      return errorResponse(res, 409, 'ALREADY_SUPPRESSED', 'Recipient is already suppressed');
    }
    const created = await prisma.recipientSuppression.create({
      data: { recipientId, reason: reason.trim(), source: 'operator' },
    });
    await recordAudit('RECIPIENT_SUPPRESSED', req, { recipientId, reason: reason.trim() });
    return successResponse(res, { suppression: created }, 201);
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to add suppression'
    );
  }
};

const BREAKER_UPPER: Record<string, string> = {
  closed: 'CLOSED',
  open: 'OPEN',
  halfOpen: 'HALF_OPEN',
};

/**
 * GET /api/safety/provider-state — READ-ONLY provider health visibility.
 *
 * Never mutates provider state and never initiates a recovery probe (no
 * claim/execute/complete, no verifyConnection, no cooldown/breaker writes).
 * ADMIN receives the full operational view including sensitive recovery-probe
 * ownership/epoch; PRO receives operational read-only visibility without those
 * internals; EDITOR (and any other non-PRO/ADMIN role) receives a redacted
 * summary only. Unauthenticated → 401; invalid role → 403 (fail closed).
 */
export const getProviderState = async (req: Request, res: Response) => {
  try {
    const userId = req.session?.userId;
    if (typeof userId !== 'string' || !userId) {
      return errorResponse(res, 401, 'UNAUTHORIZED', 'Not authenticated');
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (!user) return errorResponse(res, 401, 'UNAUTHORIZED', 'Not authenticated');
    // ADMIN full / PRO operational / EDITOR redacted; anything else → 403 (fail closed).
    // (EDITOR is read-only-redacted here; the DB role constraint stores ADMIN/PRO, but
    // this endpoint explicitly redacts EDITOR per the Phase 8C permission model.)
    const role = user.role;
    if (role !== ROLE.ADMIN && role !== ROLE.PRO && role !== 'EDITOR') {
      return errorResponse(res, 403, 'FORBIDDEN', 'Invalid role');
    }

    const snapshot = await getProviderHealthSnapshot();
    const breakerStateUpper = BREAKER_UPPER[snapshot.circuitBreaker.state] ?? 'CLOSED';
    const eligible =
      !snapshot.blocked.blocked && snapshot.circuitBreaker.state === 'closed' && !snapshot.cooldown.active;

    const base = {
      provider: snapshot.provider,
      providerAuthFailed: snapshot.providerAuthFailed,
      circuitBreaker: {
        state: breakerStateUpper,
        consecutiveFailures: snapshot.circuitBreaker.consecutiveFailures,
        openedAt: snapshot.circuitBreaker.openedAt,
        recoveryProbeAt: snapshot.circuitBreaker.recoveryProbeAt,
      },
      cooldown: snapshot.cooldown,
      connection: snapshot.connection,
      blocked: snapshot.blocked,
      lastVerified: snapshot.lastVerified,
      eligibility: { eligible, reason: snapshot.blocked.reason },
    };

    if (user.role === ROLE.ADMIN) {
      return successResponse(res, {
        ...base,
        recoveryProbe: {
          available: snapshot.recoveryProbe.available,
          owner: snapshot.breakerProbeOwner,
          epoch: snapshot.breakerProbeEpoch,
        },
        breakerProbeOwner: snapshot.breakerProbeOwner,
        breakerProbeEpoch: snapshot.breakerProbeEpoch,
      });
    }

    if (user.role === ROLE.PRO) {
      // Operational read-only visibility; sensitive probe ownership/epoch excluded.
      return successResponse(res, {
        ...base,
        recoveryProbe: { available: snapshot.recoveryProbe.available },
      });
    }

    // EDITOR (or any other non-PRO/ADMIN role): redacted read-only summary only.
    return successResponse(res, {
      provider: snapshot.provider,
      providerAuthFailed: snapshot.providerAuthFailed,
      blocked: snapshot.blocked,
      connection: { status: snapshot.connection.status },
    });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to read provider state'
    );
  }
};

/** POST /api/safety/provider-state/clear-auth-block — ADMIN. Requires { confirm: true }. */
export const clearProviderAuthBlock = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  const { confirm } = req.body ?? {};
  if (!isConfirmed(confirm)) {
    return errorResponse(res, 400, 'CONFIRMATION_REQUIRED', 'confirm must be true');
  }
  try {
    const before = await prisma.providerState.findUnique({ where: { id: 'singleton' } });
    if (!before?.providerAuthFailed) {
      return successResponse(res, { message: 'No auth block to clear' });
    }

    // Phase 8A — verify-before-clear: never clear the auth-block latch
    // unless the provider connection is independently verified as authenticated.
    const adapter = whatsappProviderRegistry.getAdapter();
    if (typeof adapter.verifyConnection !== 'function') {
      await recordAudit('PROVIDER_AUTH_BLOCK_CLEAR_REJECTED', req, {
        previousState: before.providerAuthFailed,
        reason: 'verify-connection-not-supported',
      });
      return errorResponse(
        res,
        409,
        'VERIFY_NOT_SUPPORTED',
        'Provider adapter does not support connection verification',
      );
    }

    const verificationResult = await adapter.verifyConnection();
    if (!verificationResult.verified) {
      await recordAudit('PROVIDER_AUTH_BLOCK_CLEAR_REJECTED', req, {
        previousState: before.providerAuthFailed,
        reason: verificationResult.reason,
        httpStatus: verificationResult.httpStatus,
      });
      return errorResponse(
        res,
        409,
        'PROVIDER_AUTH_NOT_VERIFIED',
        `Provider authentication could not be verified: ${verificationResult.reason}`,
      );
    }

    // Clear only the auth-block latch. Cooldown, circuit breaker, claims and
    // recipient statuses are deliberately untouched.
    await prisma.providerState.update({
      where: { id: 'singleton' },
      data: { providerAuthFailed: false },
    });
    await recordAudit('PROVIDER_AUTH_BLOCK_CLEARED', req, {
      previousState: before.providerAuthFailed,
      verificationReason: verificationResult.reason,
      httpStatus: verificationResult.httpStatus,
    });
    return successResponse(res, { cleared: true });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to clear provider auth block'
    );
  }
};

/** GET /api/safety/execution-holds — list executions with holds. */
export const listExecutionHolds = async (req: Request, res: Response) => {
  try {
    const holds = await prisma.campaignExecution.findMany({
      where: { holdReason: { not: null } },
      select: {
        id: true,
        campaignId: true,
        status: true,
        holdReason: true,
        holdAt: true,
        holdActorId: true,
        createdAt: true,
      },
      orderBy: { holdAt: 'desc' },
    });
    return successResponse(res, { holds });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to list execution holds'
    );
  }
};

/** POST /api/safety/execution-holds/:executionId/clear — ADMIN. Requires { confirm: true, note }. */
export const clearExecutionHold = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  const rawExec = Array.isArray(req.params.executionId) ? req.params.executionId[0] : req.params.executionId;
  const executionId = typeof rawExec === 'string' && rawExec.trim() ? rawExec.trim() : null;
  if (!executionId) {
    return errorResponse(res, 400, 'VALIDATION_ERROR', 'Invalid execution id');
  }
  const { confirm, note } = req.body ?? {};
  if (!isConfirmed(confirm)) {
    return errorResponse(res, 400, 'CONFIRMATION_REQUIRED', 'confirm must be true');
  }
  if (typeof note !== 'string' || !note.trim()) {
    return errorResponse(res, 400, 'VALIDATION_ERROR', 'note is required');
  }
  try {
    const execution = await prisma.campaignExecution.findUnique({
      where: { id: executionId },
      select: { holdReason: true, holdAt: true, holdActorId: true, status: true },
    });
    if (!execution) {
      return errorResponse(res, 404, 'NOT_FOUND', 'Execution not found');
    }
    if (!execution.holdReason) {
      return successResponse(res, { message: 'No hold to clear' });
    }
    await prisma.campaignExecution.update({
      where: { id: executionId },
      data: { holdReason: null, holdAt: null, holdActorId: req.session?.userId ?? null },
    });
    await recordAudit('EXECUTION_HOLD_CLEARED', req, {
      executionId,
      previousHoldReason: execution.holdReason,
      previousHoldAt: execution.holdAt,
      note: note.trim(),
    });
    return successResponse(res, { cleared: true, executionId });
  } catch (error) {
    return errorResponse(
      res,
      500,
      'SAFETY_ERROR',
      error instanceof Error ? error.message : 'Failed to clear execution hold'
    );
  }
};