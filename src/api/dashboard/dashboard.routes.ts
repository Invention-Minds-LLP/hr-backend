import { Router } from 'express';
import { DashboardController } from './dashboard.controller';
import {
    messageUnmarked,
    markUnmarkedException,
    bulkApproveApprovals,
    bulkRejectApprovals,
    requestProbationFeedback,
    extendProbation,
    notifyExpiringDocs,
    createRenewalTickets,
    nudgePanel,
    reassignReviewer,
    escalateClearances,
    assignDelegate,
    getAttendanceByShift,
} from './dashboard.controller';
import { AuthenticatedRequest, authenticateToken, hasPermission, requirePermission } from '../../middleware/authMiddleware';
import { Response, NextFunction } from 'express';
import { requireDownloadGrant } from '../../middleware/requireDownloadGrant';

const router = Router();
const ctrl = new DashboardController();

// The HR dashboard's action buttons (extend probation, mark exceptions,
// reassign reviewers, assign clearance delegates, open backfill vacancies)
// only needed a login. They now need the HR Dashboard key.
const hrDashboard = requirePermission('dashboard.hr.view');
const otHr = requirePermission('admin.otApprovals.view');

// Bulk approve/reject sets requests straight to APPROVED/REJECTED, skipping
// every approval step and the leave-balance debit. The only caller (HR
// dashboard) sends empty lists, so an empty call stays a harmless no-op;
// actually passing ids needs the HR Manager's grant.
async function bulkDecisionGuard(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    const { leaveIds, wfhIds, permissionIds } = req.body || {};
    const any = [leaveIds, wfhIds, permissionIds].some((a) => Array.isArray(a) && a.length > 0);
    if (!any) return next();
    try {
        if (await hasPermission(req, 'masters.permissions.manage')) return next();
        return res.status(403).json({ message: 'Forbidden: insufficient permission' });
    } catch (e) {
        console.error('[dashboard] permission check failed:', e);
        return res.status(500).json({ message: 'Permission check failed' });
    }
}

router.get('', authenticateToken,ctrl.getDashboard);
router.get('/list', authenticateToken,ctrl.getList);
// Shift-wise attendance breakdown (stacked bar card on the management dashboard)
router.get('/attendance/by-shift', authenticateToken, getAttendanceByShift);
router.get('/missing-docs', authenticateToken, requireDownloadGrant, ctrl.downloadMissingDocs);
router.get('/recruiting', authenticateToken,ctrl.getRecruiting);
router.post('/ot/approve-reject', authenticateToken, otHr, ctrl.approveOrRejectOT);
router.get('/ot/manager-pending', authenticateToken, ctrl.getManagerOtPending);
router.get('/ot/hr-pending', authenticateToken, otHr, ctrl.getHROtPending);
router.post('/ot/manager-approve-reject', authenticateToken,ctrl.approveOrRejectOTManager);
router.get('/ot/my-approved', authenticateToken, ctrl.getMyApprovedOT);
// 1. Unmarked attendance
router.post("/unmarked/message", authenticateToken, hrDashboard, messageUnmarked);
router.post("/unmarked/exception", authenticateToken, hrDashboard, markUnmarkedException);

// 2. Pending approvals
router.post("/approvals/approve", authenticateToken, bulkDecisionGuard, bulkApproveApprovals);
router.post("/approvals/reject", authenticateToken, bulkDecisionGuard, bulkRejectApprovals);

// 3. Probation
router.post("/probation/request-feedback", authenticateToken, hrDashboard, requestProbationFeedback);
router.post("/probation/extend", authenticateToken, requirePermission("admin.probation.manage"), extendProbation);

// 4. Documents expiring
router.post("/documents/notify", authenticateToken, hrDashboard, notifyExpiringDocs);
router.post("/documents/renewal", authenticateToken, hrDashboard, createRenewalTickets);

// 5. Interview feedback
router.post("/feedback/nudge", authenticateToken, hrDashboard, nudgePanel);
router.post("/feedback/reassign", authenticateToken, hrDashboard, reassignReviewer);

// 6. Exit clearances
router.post("/clearances/escalate", authenticateToken, hrDashboard, escalateClearances);
router.post("/clearances/assign", authenticateToken, hrDashboard, assignDelegate);

// automation: create vacancy from approved resignation
router.post('/recruiting/backfill-from-resignation', authenticateToken, hrDashboard, ctrl.createBackfillFromResignation);

export default router;
