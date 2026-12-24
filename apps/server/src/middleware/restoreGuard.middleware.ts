import type { NextFunction, Request, Response } from 'express';
import {
  getActiveRestoreId,
  isRestoreActive,
  trackActiveRequest,
} from '../services/backup/restoreGuard.service';

/**
 * Phase 4.4 — HTTP restore guard (single admission point for every API route).
 *
 * Mounted once in index.ts after session middleware and before all route
 * mounts, so no router can be reached around it. Rules:
 *
 * - GET (any method) /api/health: exempt, untracked. It touches no database
 *   and must keep answering while a restore swaps the file (load balancers
 *   and uptime probes depend on it).
 * - While a restore is active (PREPARING/RESTORING/BLOCKED): every request
 *   is refused with retryable 503 RESTORE_IN_PROGRESS — including a second
 *   restore attempt — EXCEPT webhook deliveries under /api/webhooks/. Starts
 *   with that prefix are admitted (and tracked) so the webhook controllers
 *   can verify the signature, spool the event durably, and answer 503
 *   themselves; an unverified payload is never spooled (see
 *   restoreGuard.service.ts, Correction C).
 * - While IDLE: every admitted request (GET and POST alike, Correction B)
 *   is tracked via trackActiveRequest() until its response finishes/closes,
 *   so restore drain can wait for exactly the writers admitted before the
 *   guard flipped. The release is exactly-once across finish/close/abort.
 * - The initiating restore request (POST /api/backups/:id/restore) is the one
 *   untracked exemption while IDLE (Correction A): if it counted itself as
 *   an active writer, waitForDrain() would wait on the very request driving
 *   the restore. The exemption is scoped to that single route pattern only —
 *   the rest of the backup API (create/list/verify/delete) is tracked and
 *   blocked like everything else. While a restore is already active the
 *   initiator pattern gets no exemption: it is refused 503 like any other
 *   request, so concurrent restores cannot race.
 */

const RESTORE_INITIATOR_PATTERN = /^\/api\/backups\/[^/]+\/restore$/;

function trackRequest(req: Request, res: Response): void {
  const done = trackActiveRequest();
  res.once('finish', done);
  res.once('close', done);
  req.once('close', done);
}

export function restoreGuardMiddleware(req: Request, res: Response, next: NextFunction): void {
  const rawUrl = req.originalUrl || req.url || '';
  const pathOnly = rawUrl.split('?')[0];

  if (pathOnly === '/api/health') {
    next();
    return;
  }

  const isWebhook = pathOnly.startsWith('/api/webhooks/');
  const isRestoreInitiator =
    req.method === 'POST' && RESTORE_INITIATOR_PATTERN.test(pathOnly);

  if (isRestoreActive()) {
    if (isWebhook) {
      // Admitted only so the controller can signature-verify + spool + 503.
      // Tracked like any writer: drain must also wait for an admitted
      // webhook handler (it may be mid-settlement when the flip lands).
      trackRequest(req, res);
      next();
      return;
    }

    res.status(503).json({
      success: false,
      error: {
        code: 'RESTORE_IN_PROGRESS',
        message: 'Database restore in progress. Please retry.',
        restoreId: getActiveRestoreId(),
        retryable: true,
      },
    });
    return;
  }

  if (isRestoreInitiator) {
    // Correction A: the request driving the restore must not count itself as
    // a writer the drain has to wait for.
    next();
    return;
  }

  trackRequest(req, res);
  next();
}
