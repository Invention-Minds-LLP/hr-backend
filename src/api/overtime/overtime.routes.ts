import { Router } from 'express';
import { authenticateToken, requirePermission } from '../../middleware/authMiddleware';
import {
  createOvertimeRequest,
  listMyOvertimeRequests,
  listPendingForManager,
  listPendingForHr,
  decideOvertimeRequest,
  acknowledgeOvertimeTask,
  hrDecideOvertimeRequest,
  withdrawOvertimeRequest,
} from './overtimeRequest.controller';

const router = Router();

// Stage two is gated by the permission key; stage one is gated by the reporting
// relationship instead, inside the handler — same split as comp-off.
const canApprove = requirePermission('admin.otApprovals.view');

// Literal paths before '/requests/:id' so they are matched first.
router.get('/requests/my',         authenticateToken, listMyOvertimeRequests);
router.get('/requests/pending',    authenticateToken, listPendingForManager);
router.get('/requests/hr-pending', authenticateToken, canApprove, listPendingForHr);

router.post('/requests',        authenticateToken, createOvertimeRequest);
router.patch('/requests/:id/decide',      authenticateToken, decideOvertimeRequest);
router.patch('/requests/:id/acknowledge', authenticateToken, acknowledgeOvertimeTask);
router.patch('/requests/:id/hr-decide',   authenticateToken, canApprove, hrDecideOvertimeRequest);
router.delete('/requests/:id',  authenticateToken, withdrawOvertimeRequest);

export default router;
