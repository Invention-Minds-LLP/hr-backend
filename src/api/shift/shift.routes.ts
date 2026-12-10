import { Router } from "express";
import {
  createShiftTemplate,
  getShiftTemplates,
  getShiftTemplateById,
  updateShiftTemplate,
  deleteShiftTemplate,
  assignShift,
  getShiftAssignments,
  getShiftAssignmentsByEmployee,
  updateShiftAssignment,
  deleteShiftAssignment,
  listRotationPatterns,
  createRotationPattern,
  addRotationItem,
  addRotationItemsBulk,
  assignRotational,
  listEmployeeShifts,
  updateEmployeeShift,
  assignFixed,
  getManagerEmployees,
  listManagerPatterns,
  getManagerShiftTemplates,
  requestShiftChange,
  approveShiftChange,
  listApprovalsInbox,
  listMyShiftRequests,
  listEmployeeShiftRequests,
  requestMonthlyShift,
  getMonthlyShiftStatus,
  getEmployeeDailyShiftsForRange,
  getApprovedWeekOffs,
  getEmployeeWeeklyShiftsForMonth,
  generateFixedShiftsForMonthHandler,
  getMonthlyRequestEditability,
  editMonthlyShiftRequest,
  requestShiftEdit,
  decideShiftEditRequest,
  closeShiftMonth,
  reopenShiftMonth,
  getShiftMonthLock,
  getMonthlyShiftAttendanceReport,
  exportMonthlyShiftAttendanceReport,
  getShiftAdherenceReport,
  exportShiftAdherenceReport,
  getTimingDeviationReport,
  exportTimingDeviationReport,
} from "./shift.controller";
import { authenticateToken, requirePermission, requireSelfOrPermission } from "../../middleware/authMiddleware";
import { requireDownloadGrant } from "../../middleware/requireDownloadGrant";

const router = Router();

// Writes to templates are the Shift Templates master; assigning shifts and the
// org-wide reports are the Shifts screen (HR, managers, incharges). Requests,
// own-schedule reads and the approval inbox stay open — their handlers act on
// the caller.
const shiftTemplatesAdmin = requirePermission("masters.shiftTemplates.view");
const shiftsAdmin = requirePermission("admin.shifts.view");

/* Shift Template Routes */
router.post("/templates", authenticateToken, shiftTemplatesAdmin, createShiftTemplate);
router.get("/templates", authenticateToken, getShiftTemplates);
router.get("/templates/:id", authenticateToken, getShiftTemplateById);
router.put("/templates/:id", authenticateToken, shiftTemplatesAdmin, updateShiftTemplate);
router.delete("/templates/:id", authenticateToken, shiftTemplatesAdmin, deleteShiftTemplate);

router.get("/weekoffs", authenticateToken, getApprovedWeekOffs);

router.get("/employee-shifts", authenticateToken, shiftsAdmin, listEmployeeShifts);
router.put("/employee-shifts/:assignmentId", authenticateToken, shiftsAdmin, updateEmployeeShift);

router.post('/assign-fixed', authenticateToken, shiftsAdmin, assignFixed);
router.get("/employees", authenticateToken, getManagerEmployees);

router.get(
  "/manager/shift-templates",
  authenticateToken,
  getManagerShiftTemplates
);

router.get(
  "/manager/rotation-patterns",
  authenticateToken,
  listManagerPatterns
);


/* Shift Assignment Routes */
router.post("/assignments", authenticateToken, shiftsAdmin, assignShift);
router.get("/assignments", authenticateToken, shiftsAdmin, getShiftAssignments);
router.get("/assignments/employee/:employeeId", authenticateToken, requireSelfOrPermission("employeeId", "admin.shifts.view"), getShiftAssignmentsByEmployee);
router.put("/assignments/:id", authenticateToken, shiftsAdmin, updateShiftAssignment);
router.delete("/assignments/:id", authenticateToken, shiftsAdmin, deleteShiftAssignment);

router.get('/rotation-patterns', authenticateToken, listRotationPatterns);
router.post('/rotation-patterns', authenticateToken, shiftsAdmin, createRotationPattern);
router.post('/rotation-patterns/:patternId/items', authenticateToken, shiftsAdmin, addRotationItem);
router.post('/rotation-patterns/:patternId/items/bulk', authenticateToken, shiftsAdmin, addRotationItemsBulk);

// Assign rotational to employee
router.post('/assign-rotational', authenticateToken, shiftsAdmin, assignRotational);
// router.patch("  /approve/:id", updateShiftApproval);
router.post('/request', authenticateToken, requestShiftChange);
router.post('/monthly-request', authenticateToken, requestMonthlyShift);
router.post('/monthly/status', authenticateToken, getMonthlyShiftStatus);
router.get(
  '/daily-range',
  authenticateToken,
  getEmployeeDailyShiftsForRange
);
router.post(
  '/generate-fixed-month',
  authenticateToken,
  shiftsAdmin,
  generateFixedShiftsForMonthHandler
);
router.post('/approve/:id', authenticateToken, approveShiftChange);

router.get('/approvals/inbox', authenticateToken, listApprovalsInbox);
router.get('/approvals/mine', authenticateToken, listMyShiftRequests);
router.get('/approvals/employee/:employeeId', authenticateToken, listEmployeeShiftRequests);
router.get(
  '/weekly-month',
  authenticateToken,
  getEmployeeWeeklyShiftsForMonth
);

/* Monthly-shift edit workflow */
router.get('/monthly-request/:id/editability', authenticateToken, getMonthlyRequestEditability);
router.put('/monthly-request/:id', authenticateToken, editMonthlyShiftRequest);
router.post('/monthly-request/:id/edit-request', authenticateToken, requestShiftEdit);
router.post('/monthly-request/:id/edit-request/decide', authenticateToken, decideShiftEditRequest);

/* HR month lock (org-wide) */
router.get('/month-lock', authenticateToken, getShiftMonthLock);
router.post('/month-lock', authenticateToken, closeShiftMonth);
router.delete('/month-lock', authenticateToken, reopenShiftMonth);

/* HR monthly shift + attendance report */
router.get('/attendance-report', authenticateToken, shiftsAdmin, getMonthlyShiftAttendanceReport);
router.get('/attendance-report/export', authenticateToken, shiftsAdmin, requireDownloadGrant, exportMonthlyShiftAttendanceReport);

/* HR shift adherence report (allotted vs actual shift) */
router.get('/adherence-report', authenticateToken, shiftsAdmin, getShiftAdherenceReport);
router.get('/adherence-report/export', authenticateToken, shiftsAdmin, requireDownloadGrant, exportShiftAdherenceReport);

/* HR shift timing deviation report (repeated late arrival / early leaving) */
router.get('/timing-deviation-report', authenticateToken, shiftsAdmin, getTimingDeviationReport);
router.get('/timing-deviation-report/export', authenticateToken, shiftsAdmin, requireDownloadGrant, exportTimingDeviationReport);


export default router;
