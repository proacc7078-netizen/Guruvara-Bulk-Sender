import type { NextFunction, Request, Response } from 'express';

import { SESSION_COOKIE_NAME, clearSessionCookie, passwordFingerprint } from '../config/session.config';
import { prisma } from '../config/db';
import { recordAuditSafe } from '../services/audit.service';
import { isRole, Role, ROLE } from '../utils/roles.util';

interface AuthenticatedUser {
  id: string;
  role: string;
  password: string;
}

type AuthFailure =
  | 'UNAUTHENTICATED'
  | 'USER_NOT_FOUND'
  | 'MISSING_FINGERPRINT'
  | 'PASSWORD_CHANGED';

type AuthResult =
  | { user: AuthenticatedUser }
  | { reason: AuthFailure };

function unauthorized(res: Response): void {
  res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
}

function forbidden(req: Request, res: Response, actualRole: string): void {
  recordAuditSafe('AUTHORIZATION_DENIED', req, {
    requiredRoles: [ROLE.ADMIN],
    actualRole,
    method: req.method,
    path: req.originalUrl,
  });
  res.status(403).json({
    success: false,
    error: { code: 'FORBIDDEN', message: 'You do not have permission to perform this action' },
  });
}

async function authenticate(req: Request): Promise<AuthResult> {
  const userId = req.session?.userId;
  if (typeof userId !== 'string' || !userId) return { reason: 'UNAUTHENTICATED' };

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, password: true },
  });
  if (!user) return { reason: 'USER_NOT_FOUND' };

  const expectedFingerprint = req.session?.passwordFingerprint;
  if (typeof expectedFingerprint !== 'string') return { reason: 'MISSING_FINGERPRINT' };
  if (expectedFingerprint !== passwordFingerprint(user.password)) {
    return { reason: 'PASSWORD_CHANGED' };
  }

  return { user };
}

async function rejectInvalidSession(req: Request, res: Response, reason: AuthFailure): Promise<void> {
  recordAuditSafe('SESSION_REVOKED', req, {
    reason,
    method: req.method,
    path: req.originalUrl,
  });
  clearSessionCookie(res, {
    isProduction: process.env.NODE_ENV === 'production',
    cookieName: SESSION_COOKIE_NAME,
  });

  await new Promise<void>((resolve) => {
    req.session?.destroy(() => resolve());
  });

  const revoked = reason === 'PASSWORD_CHANGED' || reason === 'MISSING_FINGERPRINT';
  res.status(401).json({
    success: false,
    error: {
      code: revoked ? 'SESSION_REVOKED' : 'UNAUTHORIZED',
      message: revoked
        ? 'Session revoked. Please sign in again.'
        : 'Not authenticated',
    },
  });
}

/**
 * Phase 8.1 — authentication and role authorization.
 *
 * The session carries the user id plus a fingerprint of the stored password
 * hash, createdAt and lastActivityAt. On every guarded request the user is
 * reloaded from the database and the fingerprint is compared. That makes a
 * password change revoke every session issued before it, while role changes
 * take effect immediately because the role is always read from the database.
 * Missing/legacy sessions fail closed.
 *
 * Usage: `router.use(requireAuth, requireRole(ROLE.ADMIN))`
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await authenticate(req);
    if ('reason' in result) {
      if (result.reason === 'UNAUTHENTICATED') {
        unauthorized(res);
        return;
      }
      await rejectInvalidSession(req, res, result.reason);
      return;
    }
    (req as unknown as { authUser?: AuthenticatedUser }).authUser = result.user;
    next();
  } catch (error) {
    next(error as Error);
  }
}

/**
 * Pre-deployment role boundary — permanent/destructive actions.
 *
 * Returns true when the request is allowed to proceed. Otherwise it has already
 * written the standard 401/403 payload and the caller MUST return immediately.
 *
 * This exists because the destructive endpoints live on routers that must stay
 * PRO-accessible overall (the rest of messages/campaigns/recipients is normal
 * operational work), so the ADMIN check is applied per-handler instead of by
 * gating the whole router. It uses exactly the same database-backed role read,
 * fingerprint check and audit semantics as `requireRole`, so there is a single
 * authorization rule in the codebase rather than two.
 *
 * Usage:
 *   if (!(await denyUnlessAdmin(req, res))) return;
 */
export async function denyUnlessAdmin(req: Request, res: Response): Promise<boolean> {
  const result = await authenticate(req);
  if ('reason' in result) {
    if (result.reason === 'UNAUTHENTICATED') {
      unauthorized(res);
      return false;
    }
    await rejectInvalidSession(req, res, result.reason);
    return false;
  }

  if (!isRole(result.user.role) || result.user.role !== ROLE.ADMIN) {
    forbidden(req, res, isRole(result.user.role) ? result.user.role : '[INVALID]');
    return false;
  }
  return true;
}

export function requireRole(...allowedRoles: Role[]) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const injected = (req as unknown as { authUser?: AuthenticatedUser }).authUser;
      const result = injected ? { user: injected } : await authenticate(req);
      if ('reason' in result) {
        if (result.reason === 'UNAUTHENTICATED') {
          unauthorized(res);
          return;
        }
        await rejectInvalidSession(req, res, result.reason);
        return;
      }

      if (!isRole(result.user.role) || !allowedRoles.includes(result.user.role)) {
        recordAuditSafe('AUTHORIZATION_DENIED', req, {
          requiredRoles: allowedRoles,
          actualRole: isRole(result.user.role) ? result.user.role : '[INVALID]',
          method: req.method,
          path: req.originalUrl,
        });
        res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'You do not have permission to perform this action' },
        });
        return;
      }

      next();
    } catch (error) {
      next(error as Error);
    }
  };
}