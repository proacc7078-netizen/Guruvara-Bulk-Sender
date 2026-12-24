import { Router } from 'express';
import { requireAuth } from '../middleware/auth.middleware';
import {
  getGlobalStopState,
  activateGlobalStop,
  clearGlobalStopState,
  listAmbiguous,
  resolveAmbiguous,
  listSuppressions,
  addSuppression,
  getProviderState,
  clearProviderAuthBlock,
  listExecutionHolds,
  clearExecutionHold,
} from '../controllers/safety.controller';

const router = Router();

router.use(requireAuth);

// Global STOP (view: any authenticated; change/clear: ADMIN inside handler).
router.get('/global-stop', getGlobalStopState);
router.post('/global-stop', activateGlobalStop);
router.post('/global-stop/clear', clearGlobalStopState);

// Ambiguous delivery reconciliation.
router.get('/ambiguous', listAmbiguous);
router.post('/ambiguous/:executionId/:recipientId/resolve', resolveAmbiguous);

// Suppression management (ADMIN inside handler).
router.get('/suppressions', listSuppressions);
router.post('/suppressions', addSuppression);

// Provider state (auth block, cooldown, circuit breaker).
router.get('/provider-state', getProviderState);
router.post('/provider-state/clear-auth-block', clearProviderAuthBlock);

// Execution holds.
router.get('/execution-holds', listExecutionHolds);
router.post('/execution-holds/:executionId/clear', clearExecutionHold);

export default router;