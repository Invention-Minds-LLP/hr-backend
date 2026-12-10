import { Router } from "express";
import { createLeaveBalances, createLeaveRequest, createLeaveType, getBlockedDates, getCompOffCredits, getLeaveBalance, getLeaveDashboard, getLeaveRequests, getLeaveTypes, getMonthlyCasualUsage, getWhoIsOnLeaveBuckets, getWhoIsOnLeaveToday, updateLeaveStatus, updateLeaveType, uploadPrescription, triggerFYRollover, purgeAndRerunFYRollover, triggerELAccrual, updateLeaveRequest, cancelLeaveRequest } from "./leave.controller";
import { authenticateToken, requirePermission } from "../../middleware/authMiddleware";

const router = Router();

import { precheckLeave } from "./leavePrecheck.controller";

// Read-only pre-flight: tells the employee what will be unpaid and whether
// payroll for those dates has already been run, BEFORE they submit.
router.post("/precheck", authenticateToken, precheckLeave);

router.post("/",authenticateToken, createLeaveRequest);
router.get("/",authenticateToken, getLeaveRequests);
router.post("/types",authenticateToken, createLeaveType);
router.get("/types",authenticateToken, getLeaveTypes);
router.post("/leave-balances", authenticateToken, createLeaveBalances);
router.post(
  "/:leaveId/prescription",
  authenticateToken,
  uploadPrescription
);
router.get(
  '/casual/monthly-usage',
  authenticateToken,
  getMonthlyCasualUsage
);
router.get("/comp-off/credits", authenticateToken, getCompOffCredits);
router.put("/update-leave-type/:id", authenticateToken, updateLeaveType);
router.patch("/:id/status",authenticateToken, updateLeaveStatus);
// Edit / cancel a pending leave (only allowed when no approver has acted)
router.put("/:id", authenticateToken, updateLeaveRequest);
router.patch("/:id/cancel", authenticateToken, cancelLeaveRequest);
router.get('/:id/dashboard',authenticateToken, getLeaveDashboard);
router.get('/leave-today',authenticateToken, getWhoIsOnLeaveBuckets);
router.get('/blocked/:employeeId', authenticateToken, getBlockedDates);
router.get('/balance/:employeeId', authenticateToken, getLeaveBalance);


// Year-end leave jobs. Destructive (the purge deletes ledger rows), so they
// are limited to leave administrators. Not called by any client — ops use only.
const leaveAdmin = [authenticateToken, requirePermission("admin.leave.view")];
router.post("/admin/fy-rollover", ...leaveAdmin, triggerFYRollover);
router.post("/admin/fy-rollover-purge", ...leaveAdmin, purgeAndRerunFYRollover);
router.post("/admin/el-accrual", ...leaveAdmin, triggerELAccrual);

export default router;
