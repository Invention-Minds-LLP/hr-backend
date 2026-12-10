import { Router } from 'express';
import multer from 'multer';
import { authenticateToken, requirePermission, requireSelfOrPermission } from '../../middleware/authMiddleware';
import { requireDownloadGrant } from '../../middleware/requireDownloadGrant';
import {
  listSalaryStructures,
  getEmployeeSalaryStructure,
  upsertSalaryStructure,
  listPayrollRuns,
  createPayrollRun,
  getPayrollRun,
  publishPayrollRun,
  deletePayrollRun,
  listPayslips,
  getMyPayslips,
  getPayslip,
  updatePayslipRemarks,
  getPayrollSummary,
  lockPayrollRun,
  unlockPayrollRun,
} from './payroll.controller';
import { exportWorkingSheet, listSheetTemplates } from './payroll.workingsheet';
import {
  downloadStatutoryFile,
  getStatutorySummary,
  listStatutoryFilings,
  markFilingFiled,
} from './statutoryFilings';
import { downloadPayslipPdf, emailPayslipsForRun } from './payslipPdf';
import {
  getDispatchPreview, dispatchPayrollSheet, listDispatches,
} from './payrollDispatch';
import { previewImport, applyImport } from './payroll.import';
import {
  previewArrears, generateArrears, listArrears, applyArrearsToRun, cancelArrear,
} from './arrears';
import {
  getTemplateMeta, listSalaryTemplates, getSalaryTemplate, upsertSalaryTemplate,
  deleteSalaryTemplate, validateSalaryTemplate, previewSalaryTemplate,
  listEligibleEmployees, assignSalaryTemplate, getEmployeeAssignmentHistory,
} from './salaryTemplates.controller';
import {
  getPayslipCalendar, getEmployeeCalendar, getRunExceptions, getRunAdjustments,
} from './payrollCalendar.controller';

const router = Router();

// Payroll is HR-payroll only. Previously every route needed just a login, so
// any employee could read every salary, edit salary structures (their own
// included) and create/publish/delete runs. Self-service is limited to the
// caller's own payslips (ownership checked in the handlers) and own calendar.
const payrollAdmin = requirePermission('admin.payroll.view');
const ownOrPayroll = requireSelfOrPermission('employeeId', 'admin.payroll.view');

// Working-sheet uploads are held in memory, not written to disk: a payroll sheet
// carries every salary in the company and has no business persisting to the
// uploads/ folder just to be parsed and discarded.
const sheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      || file.mimetype === 'application/vnd.ms-excel'
      || /\.xlsx?$/i.test(file.originalname);
    if (ok) return cb(null, true);
    cb(new Error('Upload the .xlsx working sheet exported from this system'));
  },
});

// ── Salary structure templates ───────────────────────────────────────────────
// Literal segments declared before '/templates/:id' so they are matched first.
router.get('/templates/meta',      authenticateToken, payrollAdmin, getTemplateMeta);
router.get('/templates/eligible',  authenticateToken, payrollAdmin, listEligibleEmployees);
router.post('/templates/validate', authenticateToken, payrollAdmin, validateSalaryTemplate);
router.post('/templates/preview',  authenticateToken, payrollAdmin, previewSalaryTemplate);
router.post('/templates/assign',   authenticateToken, payrollAdmin, assignSalaryTemplate);
router.get('/templates/assignments/:employeeId', authenticateToken, payrollAdmin, getEmployeeAssignmentHistory);
router.get('/templates',           authenticateToken, payrollAdmin, listSalaryTemplates);
router.post('/templates',          authenticateToken, payrollAdmin, upsertSalaryTemplate);
router.get('/templates/:id',       authenticateToken, payrollAdmin, getSalaryTemplate);
router.patch('/templates/:id',     authenticateToken, payrollAdmin, upsertSalaryTemplate);
router.delete('/templates/:id',    authenticateToken, payrollAdmin, deleteSalaryTemplate);

// ── Approval calendar & adjustments ──────────────────────────────────────────
router.get('/runs/:id/calendar/:employeeId', authenticateToken, payrollAdmin, getPayslipCalendar);
router.get('/runs/:id/exceptions',           authenticateToken, payrollAdmin, getRunExceptions);
router.get('/runs/:id/adjustments',          authenticateToken, payrollAdmin, getRunAdjustments);
router.get('/calendar/:employeeId',          authenticateToken, ownOrPayroll, getEmployeeCalendar);

// Salary Structures
router.get('/salary-structures',              authenticateToken, payrollAdmin, listSalaryStructures);
router.get('/salary-structures/:employeeId',  authenticateToken, payrollAdmin, getEmployeeSalaryStructure);
router.post('/salary-structures',             authenticateToken, payrollAdmin, upsertSalaryStructure);

// Payroll Runs
router.get('/runs',          authenticateToken, payrollAdmin, listPayrollRuns);
router.post('/runs',         authenticateToken, payrollAdmin, createPayrollRun);
router.get('/runs/:id',      authenticateToken, payrollAdmin, getPayrollRun);
router.patch('/runs/:id/publish', authenticateToken, payrollAdmin, publishPayrollRun);
router.delete('/runs/:id',   authenticateToken, payrollAdmin, deletePayrollRun);
router.get('/sheet-templates',             authenticateToken, payrollAdmin, listSheetTemplates);
router.get('/runs/:id/working-sheet.xlsx', authenticateToken, payrollAdmin, requireDownloadGrant, exportWorkingSheet);

// Month-end freeze
router.patch('/runs/:id/lock',   authenticateToken, payrollAdmin, lockPayrollRun);
router.patch('/runs/:id/unlock', authenticateToken, payrollAdmin, unlockPayrollRun);

// Working-sheet import. Authenticate BEFORE parsing the upload so an anonymous
// request never gets as far as buffering a salary sheet.
router.post('/runs/:id/import/preview', authenticateToken, payrollAdmin, sheetUpload.single('file'), previewImport);
router.post('/runs/:id/import',         authenticateToken, payrollAdmin, sheetUpload.single('file'), applyImport);

// Payslip distribution
router.post('/runs/:id/email-payslips', authenticateToken, payrollAdmin, emailPayslipsForRun);

// Send the verified workbook to Finance. Preview first — it reports anything
// that would make the figures wrong before they leave the building.
router.get('/runs/:id/dispatch-preview', authenticateToken, payrollAdmin, getDispatchPreview);
router.post('/runs/:id/dispatch',        authenticateToken, payrollAdmin, dispatchPayrollSheet);
router.get('/runs/:id/dispatches',       authenticateToken, payrollAdmin, listDispatches);

// Arrears. `/arrears/preview` is declared before `/arrears/:id/...` so the
// literal path is matched first.
router.get('/arrears',                authenticateToken, payrollAdmin, listArrears);
router.get('/arrears/preview',        authenticateToken, payrollAdmin, previewArrears);
router.post('/arrears/generate',      authenticateToken, payrollAdmin, generateArrears);
router.post('/arrears/apply',         authenticateToken, payrollAdmin, applyArrearsToRun);
router.patch('/arrears/:id/cancel',   authenticateToken, payrollAdmin, cancelArrear);

// Summary (dashboard cards)
router.get('/summary',       authenticateToken, payrollAdmin, getPayrollSummary);

// Statutory returns & challans. `/statutory/filings` is declared before the
// `/statutory/:type` wildcard so it isn't swallowed by it.
router.get('/statutory/summary',  authenticateToken, payrollAdmin, getStatutorySummary);
router.get('/statutory/filings',  authenticateToken, payrollAdmin, listStatutoryFilings);
router.patch('/statutory/filings/:id/filed', authenticateToken, payrollAdmin, markFilingFiled);
router.get('/statutory/:type',    authenticateToken, payrollAdmin, requireDownloadGrant, downloadStatutoryFile);

// Payslips
router.get('/payslips/my',   authenticateToken, getMyPayslips);
router.get('/payslips',      authenticateToken, payrollAdmin, listPayslips);
router.get('/payslips/:id',  authenticateToken, getPayslip);
router.get('/payslips/:id/pdf', authenticateToken, requireDownloadGrant, downloadPayslipPdf);
router.patch('/payslips/:id/remarks', authenticateToken, payrollAdmin, updatePayslipRemarks);

export default router;
