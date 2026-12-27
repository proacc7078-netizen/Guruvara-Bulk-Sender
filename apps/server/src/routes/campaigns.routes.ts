import { Router } from 'express';
import { getCampaigns, getCampaignById, createCampaign, updateCampaign, deleteCampaign, bulkArchiveCampaigns, bulkDeleteCampaigns } from '../controllers/campaigns.controller';
import { getCampaignAudience, updateCampaignAudience } from '../controllers/campaignAudience.controller';
import { getCampaignReadiness, finalizeCampaign } from '../controllers/campaignFinalize.controller';
import {
  getCampaignSchedule,
  createCampaignSchedule,
  updateCampaignSchedule,
  cancelCampaignSchedule,
  getCampaignScheduleProjection,
} from '../controllers/campaignSchedule.controller';
import {
  getExecution,
  createExecution,
  rerunExecution,
  rerunFailedExecution,
  cancelExecutionRoute,
  sendExecutionRecipient,
} from '../controllers/campaignExecution.controller';
import {
  pauseExecution,
  resumeExecution,
  stopExecution,
  allowRepeatExecution,
} from '../controllers/campaignSafety.controller';
import { requireAuth, requireRole } from '../middleware/auth.middleware';
import { ROLE } from '../utils/roles.util';

const router = Router();

router.use(requireAuth);

router.get('/', getCampaigns);
router.post('/', requireRole(ROLE.ADMIN, ROLE.PRO), createCampaign);
// Bulk actions. Registered before '/:id' so the literal path always wins.
router.post('/bulk-archive', bulkArchiveCampaigns);
router.post('/bulk-delete', bulkDeleteCampaigns);
// Phase 4.2: campaign audience composition (membership only)
router.get('/:id/audience', getCampaignAudience);
router.put('/:id/audience', updateCampaignAudience);
// Phase 4.3: review readiness snapshot + finalization
router.get('/:id/readiness', getCampaignReadiness);
router.post('/:id/finalize', finalizeCampaign);
// Phase 4.4: schedule persistence + management (WHEN, no execution)
router.get('/:id/schedule', getCampaignSchedule);
router.post('/:id/schedule', createCampaignSchedule);
router.patch('/:id/schedule', updateCampaignSchedule);
router.post('/:id/schedule/cancel', cancelCampaignSchedule);
// Phase 5: pre-scheduling ETA projection (planning only, no execution)
router.get('/:id/schedule/projection', getCampaignScheduleProjection);
// Phase 4.5: execution foundation (internal, no sending/dispatching)
router.get('/:id/execution', getExecution);
router.post('/:id/execution', requireRole(ROLE.ADMIN, ROLE.PRO), createExecution);
// Reusable campaigns: create another execution without touching previous ones.
router.post('/:id/execution/rerun', requireRole(ROLE.ADMIN, ROLE.PRO), rerunExecution);
// Execution operational controls
router.post('/:id/execution/:executionId/pause', requireRole(ROLE.ADMIN, ROLE.PRO), pauseExecution);
router.post('/:id/execution/:executionId/resume', requireRole(ROLE.ADMIN), resumeExecution);
router.post('/:id/execution/:executionId/stop', requireRole(ROLE.ADMIN), stopExecution);
router.post('/:id/execution/rerun-failed', requireRole(ROLE.ADMIN, ROLE.PRO), rerunFailedExecution);
router.post('/:id/execution/cancel', requireRole(ROLE.ADMIN), cancelExecutionRoute);
router.post('/:id/execution/:executionId/allow-repeat', requireRole(ROLE.ADMIN), allowRepeatExecution);
router.post('/:id/execution/:executionRecipientId/send', requireRole(ROLE.ADMIN, ROLE.PRO), sendExecutionRecipient);
router.get('/:id', getCampaignById);
router.patch('/:id', updateCampaign);
router.delete('/:id', deleteCampaign);

export default router;
