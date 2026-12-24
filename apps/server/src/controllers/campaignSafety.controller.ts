import { Request, Response } from 'express';
import { prisma } from '../config/db';
import { denyUnlessAdmin } from '../middleware/auth.middleware';
import { recordAudit } from '../services/audit.service';
import { markExecutionPaused, markExecutionStopped, markExecutionRunning } from '../utils/campaignExecution.util';
import { isSendingBlocked } from '../services/globalStop.service';
import { isRestoreActive } from '../services/backup/restoreGuard.service';
import { CampaignProtectionService } from '../services/campaignProtection.service';
import { isRole, ROLE } from '../utils/roles.util';

const successResponse = (res: Response, data: Record<string, unknown>, status = 200) =>
  res.status(status).json({ success: true, data });

const errorResponse = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

const param = (value: string | string[] | undefined): string | null => {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

async function requireAdminOrPro(req: Request, res: Response): Promise<boolean> {
  const userId = req.session?.userId;
  if (typeof userId !== 'string' || !userId) {
    errorResponse(res, 401, 'UNAUTHORIZED', 'Not authenticated');
    return false;
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!user || !isRole(user.role) || (user.role !== ROLE.ADMIN && user.role !== ROLE.PRO)) {
    errorResponse(res, 403, 'FORBIDDEN', 'You do not have permission to perform this action');
    return false;
  }
  return true;
}

async function loadOwnedExecution(campaignId: string, executionId: string) {
  return prisma.campaignExecution.findFirst({
    where: { id: executionId, campaignId },
    select: { id: true, status: true, campaignId: true },
  });
}

/** POST /api/campaigns/:id/execution/:executionId/pause — reversible. ADMIN or PRO. */
export const pauseExecution = async (req: Request, res: Response) => {
  if (!(await requireAdminOrPro(req, res))) return;
  try {
    const campaignId = param(req.params.id);
    const executionId = param(req.params.executionId);
    if (!campaignId || !executionId) return errorResponse(res, 400, 'VALIDATION_ERROR', 'Invalid ids');
    const execution = await loadOwnedExecution(campaignId, executionId);
    if (!execution) return errorResponse(res, 404, 'NOT_FOUND', 'Execution not found for campaign');
    const updated = await markExecutionPaused(prisma, executionId);
    await recordAudit('EXECUTION_PAUSED', req, { campaignId, executionId });
    return successResponse(res, { id: updated.id, status: updated.status, errorMessage: updated.errorMessage });
  } catch (error) {
    return errorResponse(res, 409, 'PAUSE_ERROR', error instanceof Error ? error.message : 'Cannot pause');
  }
};

/** POST /api/campaigns/:id/execution/:executionId/stop — terminal. ADMIN only. Requires confirm. */
export const stopExecution = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  try {
    const campaignId = param(req.params.id);
    const executionId = param(req.params.executionId);
    if (!campaignId || !executionId) return errorResponse(res, 400, 'VALIDATION_ERROR', 'Invalid ids');
    if (req.body?.confirm !== true) {
      return errorResponse(res, 400, 'CONFIRMATION_REQUIRED', 'confirm must be true');
    }
    const execution = await loadOwnedExecution(campaignId, executionId);
    if (!execution) return errorResponse(res, 404, 'NOT_FOUND', 'Execution not found for campaign');
    const updated = await markExecutionStopped(prisma, executionId);
    await recordAudit('EXECUTION_STOPPED', req, { campaignId, executionId });
    return successResponse(res, { id: updated.id, status: updated.status, errorMessage: updated.errorMessage });
  } catch (error) {
    return errorResponse(res, 409, 'STOP_ERROR', error instanceof Error ? error.message : 'Cannot stop');
  }
};

/** POST /api/campaigns/:id/execution/:executionId/resume — only when eligible and session healthy. ADMIN only. */
export const resumeExecution = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  try {
    const campaignId = param(req.params.id);
    const executionId = param(req.params.executionId);
    if (!campaignId || !executionId) return errorResponse(res, 400, 'VALIDATION_ERROR', 'Invalid ids');
    // Resume is refused while the global stop is active (fail closed).
    if (await isSendingBlocked()) {
      return errorResponse(res, 409, 'GLOBAL_STOP_ACTIVE', 'Cannot resume while global sending stop is active');
    }
    // Defense in depth: refuse resume while a database restore is active.
    if (isRestoreActive()) {
      return errorResponse(res, 503, 'RESTORE_IN_PROGRESS', 'Cannot resume while a database restore is in progress');
    }
    const execution = await loadOwnedExecution(campaignId, executionId);
    if (!execution) return errorResponse(res, 404, 'NOT_FOUND', 'Execution not found for campaign');
    if (execution.status !== 'PAUSED') {
      return errorResponse(res, 409, 'NOT_PAUSED', 'Only a PAUSED execution can be resumed');
    }

    // Phase 8B — refuse resume unless the provider session independently
    // verifies healthy. Never clear providerAuthFailed, cooldown or breaker
    // state here; verification only gates the transition.
    const health = await CampaignProtectionService.checkSessionBeforeStart(executionId, prisma);
    if (!health.healthy) {
      await recordAudit('EXECUTION_RESUME_REJECTED_UNHEALTHY_SESSION', req, {
        campaignId,
        executionId,
        reason: health.reason,
        message: health.message,
      });
      return errorResponse(res, 409, 'SESSION_UNHEALTHY', `Cannot resume: provider session not healthy (${health.reason})`);
    }

    const updated = await markExecutionRunning(prisma, executionId);
    await recordAudit('EXECUTION_RESUMED', req, { campaignId, executionId, sessionVerified: true });
    return successResponse(res, { id: updated.id, status: updated.status });
  } catch (error) {
    return errorResponse(res, 409, 'RESUME_ERROR', error instanceof Error ? error.message : 'Cannot resume');
  }
};

/** POST /api/campaigns/:id/execution/:executionId/allow-repeat — ADMIN. Requires confirm. */
export const allowRepeatExecution = async (req: Request, res: Response) => {
  if (!(await denyUnlessAdmin(req, res))) return;
  try {
    const campaignId = param(req.params.id);
    const executionId = param(req.params.executionId);
    if (!campaignId || !executionId) return errorResponse(res, 400, 'VALIDATION_ERROR', 'Invalid ids');
    if (req.body?.confirm !== true) {
      return errorResponse(res, 400, 'CONFIRMATION_REQUIRED', 'confirm must be true');
    }
    const execution = await loadOwnedExecution(campaignId, executionId);
    if (!execution) return errorResponse(res, 404, 'NOT_FOUND', 'Execution not found for campaign');
    const updated = await prisma.campaignExecution.update({
      where: { id: executionId },
      data: { allowRepeat: true },
      select: { id: true, allowRepeat: true },
    });
    await recordAudit('REPEAT_AUTHORIZED', req, { campaignId, executionId, allowRepeat: true });
    return successResponse(res, updated);
  } catch (error) {
    return errorResponse(res, 500, 'REPEAT_ERROR', error instanceof Error ? error.message : 'Cannot authorize repeat');
  }
};