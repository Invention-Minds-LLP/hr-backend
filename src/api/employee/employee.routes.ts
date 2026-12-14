import { Router } from "express";
import {
  createEmployee,
  getEmployees,
  getEmployeeById,
  updateEmployee,
  deleteEmployee,
  uploadEmployeeDocuments,
  getSpecificRoles,
  getActiveEmployees,
  getEmployeeAccrualsController,
  getEmployeeRequests,
  getTodayCelebrants,
  listMentors,
  uploadEmployeePhoto,
  uploadVaccineProof,
  uploadEmployeeDisabilityProof,
  getEmployeesByDepartments,
  getUnreportedAbsentees,
  bulkUploadEmployees,
  bulkUpdateReportingManager,
  getInchargeEmployees,
  deleteEmployeeDocument,
  updateEmployeeProfile,
  getEmployeeProfile,
  terminateFromSabbatical,
  endSabbatical,
  extendSabbatical,
  startSabbatical,
  getEmployeesByRole,
  getEmployeesByManager,
  bulkUpdateEmployeeExtras,
  bulkUploadLeaveBalance,
  extendProbation,
  confirmProbation,
  terminateProbation,
  getProbationHistory,
  getEmployeeAuditLog,
  queryAuditLog,
  downloadEmployeeTemplate,
} from "./employee.controller";
import { authenticateToken, requirePermission, requireSelfOrPermission } from "../../middleware/authMiddleware";
import { bulkUploadLeaveBalancesExcel } from "../leave/leave.controller";

const router = Router();

// HR's employee screen. Creating, editing, deleting and importing employees
// was open to every logged-in user — including PUT /:id, which writes roleId
// and departmentId straight from the body (an employee could make themselves HR).
const canManageEmployees = requirePermission("admin.employee.view");
// Per-employee routes: your own record, or HR. Reads also allow managers
// (they open their reports' profiles from the manager dashboard).
const selfOrHr = (param: string) => requireSelfOrPermission(param, "admin.employee.view");
const selfOrHrOrManager = (param: string) =>
  requireSelfOrPermission(param, "admin.employee.view", "dashboard.manager.view");

router.post("/", authenticateToken, canManageEmployees, createEmployee);
router.get("/", authenticateToken,getEmployees);
router.get('/incharge', authenticateToken, getInchargeEmployees);
router.get("/by-departments", authenticateToken, getEmployeesByDepartments);
router.get("/absent-without-leave", authenticateToken, getUnreportedAbsentees);
router.get("/by-manager/:managerId", authenticateToken, getEmployeesByManager);
router.get('/by-role', authenticateToken, getEmployeesByRole);
router.post('/bulk-upload',authenticateToken, canManageEmployees, bulkUploadLeaveBalancesExcel);
// Employee bulk import (kept above the /:id routes so "bulk-import" isn't read as an id)
router.get('/bulk-import/template', authenticateToken, canManageEmployees, downloadEmployeeTemplate);
router.post('/bulk-import', authenticateToken, canManageEmployees, bulkUploadEmployees);
router.get("/specific-roles",authenticateToken, getSpecificRoles);
router.get("/active",authenticateToken, getActiveEmployees);
router.get('/dept',authenticateToken, listMentors)
router.get("/today",authenticateToken, getTodayCelebrants);
router.delete('/documents/:documentId', authenticateToken, deleteEmployeeDocument);
// router.post("/bulk-update-extras", bulkUpdateEmployeeExtras);
router.post('/:employeeId/documents/upload',authenticateToken, selfOrHr("employeeId"), uploadEmployeeDocuments);
router.post('/:employeeId/photo',authenticateToken, selfOrHr("employeeId"), uploadEmployeePhoto)
router.get("/:employeeId/requests",authenticateToken, selfOrHrOrManager("employeeId"), getEmployeeRequests);
router.get('/:id/accruals',authenticateToken, selfOrHrOrManager("id"), getEmployeeAccrualsController);
router.get('/:id/profile', authenticateToken, selfOrHrOrManager("id"), getEmployeeProfile);
router.put('/:id/profile', authenticateToken, selfOrHr("id"), updateEmployeeProfile);
router.get("/:id",authenticateToken, selfOrHrOrManager("id"), getEmployeeById);
// My Profile saves here too: self or HR. A self-edit is cut down to personal
// fields inside updateEmployee (lib/employeeSelfEdit.ts).
router.put("/:id",authenticateToken, selfOrHr("id"), updateEmployee);
router.delete("/:id",authenticateToken, canManageEmployees, deleteEmployee);
router.post('/:employeeId/vaccinations/:vaccineIndex/proof',authenticateToken, selfOrHr("employeeId"), uploadVaccineProof);
router.post('/:employeeId/disability',authenticateToken, selfOrHr("employeeId"), uploadEmployeeDisabilityProof);
// Sabbatical changes alter employment status (terminate revokes access), so
// they are HR-only, not just login-only.
router.post("/employees/:employeeId/sabbatical", authenticateToken, canManageEmployees, startSabbatical);
router.put("/sabbaticals/:id/extend", authenticateToken, canManageEmployees, extendSabbatical);
router.put("/sabbaticals/:id/end", authenticateToken, canManageEmployees, endSabbatical);
router.put("/sabbaticals/:id/terminate", authenticateToken, canManageEmployees, terminateFromSabbatical);

router.get("/:id/probation/history", authenticateToken, selfOrHrOrManager("id"), getProbationHistory);

// Employee audit log — per-employee history of every change made to their record.
router.get("/:id/audit-log", authenticateToken, selfOrHr("id"), getEmployeeAuditLog);
// Org-wide audit query (e.g. all salary changes last month).
router.get("/audit/query", authenticateToken, canManageEmployees, queryAuditLog);
// Confirming, extending or terminating probation changes employment type and
// can revoke access, so these carry the same key as the final decision in the
// probation module. They were previously open to any authenticated user.
const canDecideProbation = requirePermission("admin.probation.manage");
router.post("/:id/probation/extend", authenticateToken, canDecideProbation, extendProbation);
router.post("/:id/probation/confirm", authenticateToken, canDecideProbation, confirmProbation);
router.post("/:id/probation/terminate", authenticateToken, canDecideProbation, terminateProbation);





export default router;
