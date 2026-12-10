import { Router, Response, NextFunction } from 'express';
import { exportTable } from './export.controller';
import { AuthenticatedRequest, authenticateToken, hasPermission } from '../../middleware/authMiddleware';
import { requireDownloadGrant } from '../../middleware/requireDownloadGrant';

const router = Router();

/**
 * Every export dumps a whole table for the organisation, so it needs the Data
 * Export screen key AND the key of the screen that owns that data — e.g. POSH
 * cases need the Committees key, the employee master needs the Employee key.
 * Previously any employee who passed the download OTP could export any table
 * (the OTP proves identity, not permission).
 *
 * A table missing from this map is refused, so a new export case is denied
 * until someone decides who may run it.
 */
const EMPLOYEE = 'admin.employee.view';
export const TABLE_PERMISSION: Record<string, string | null> = {
  // Reference data — the Data Export key alone is enough.
  'announcements': null, 'holiday-export': null, 'departments': null,
  'branches': null, 'designations': null,

  'employee-master': EMPLOYEE, 'employee-addresses': EMPLOYEE, 'emergency-contacts': EMPLOYEE,
  'qualifications': EMPLOYEE, 'employee-documents': EMPLOYEE, 'consolidated-employee': EMPLOYEE,

  'attendance': 'admin.attendance.view',

  'leave-requests': 'admin.leave.view', 'leave-balance': 'admin.leave.view',
  'leave-monthly-summary': 'admin.leave.view', 'leave-yearly-summary': 'admin.leave.view',
  'leave-accrual-details': 'admin.leave.view', 'leave-ledger': 'admin.leave.view',
  'leave-policy': 'admin.leave.view', 'entitlement-policy': 'admin.leave.view',
  'permission-requests': 'admin.leave.view',

  'shift-templates': 'admin.shifts.view', 'shift-assignments': 'admin.shifts.view',
  'employee-shift-settings': 'admin.shifts.view', 'shift-rotation-patterns': 'admin.shifts.view',

  'jobs': 'recruitment.jobs.view', 'candidates': 'recruitment.jobs.view',
  'applications': 'recruitment.jobs.view',
  'internship': 'recruitment.internships.view',
  'test-details': 'recruitment.interviews.view', 'test-assignments': 'recruitment.interviews.view',
  'test-attempts': 'recruitment.interviews.view', 'candidate-test-assignments': 'recruitment.interviews.view',

  'trainings': 'admin.training.view', 'training-assignments': 'admin.training.view',
  'training-attendance': 'admin.training.view',

  'appraisal-forms': 'admin.appraisal.view', 'performance-appraisal': 'admin.appraisal.view',
  'performance-summary': 'admin.appraisal.view', 'performance-final-review': 'admin.appraisal.view',

  'grievances': 'admin.complaints.view',
  // POSH case files are the committee's, not every complaints viewer's.
  'posh-cases': 'admin.committees.view',
  'incidents': 'admin.incidents.view',
  'resignation-requests': 'admin.resignation.view', 'exit-interviews': 'admin.resignation.view',

  // Who-can-log-in-as-what: access-control data.
  'users': 'masters.permissions.manage', 'roles': 'masters.permissions.manage',
  'permissions': 'masters.permissions.manage',

  // Surveys have no screen key of their own; individual answers are HR's.
  'survey-submission-summary': EMPLOYEE, 'survey-question-master': EMPLOYEE,
  'survey-response-details': EMPLOYEE, 'survey-topic-wise': EMPLOYEE,
  'employee-wise-survey': EMPLOYEE, 'question-wise-survey': EMPLOYEE, 'survey-pending': EMPLOYEE,
};

async function requireExportPermission(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const table = String(req.params.table || '');
  if (!Object.prototype.hasOwnProperty.call(TABLE_PERMISSION, table)) {
    return res.status(403).json({ message: 'Forbidden: this export is not available' });
  }
  try {
    const tableKey = TABLE_PERMISSION[table];
    const ok = (await hasPermission(req, 'admin.reports.view'))
      && (tableKey === null || (await hasPermission(req, tableKey)));
    if (ok) return next();
    return res.status(403).json({ message: 'Forbidden: insufficient permission for this export' });
  } catch (e) {
    console.error('[export] permission check failed:', e);
    return res.status(500).json({ message: 'Permission check failed' });
  }
}

// Permission before the download gate, so a refused export doesn't burn an OTP.
router.get('/:table', authenticateToken, requireExportPermission, requireDownloadGrant, exportTable);

export default router;
