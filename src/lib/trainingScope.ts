// Training / evaluation access scope. Shared by the training module and the
// test evaluation endpoints so "who may act on whose training" has one rule.

import { prisma } from "./prisma";
import { AuthenticatedRequest } from "../middleware/authMiddleware";

export type TrainingScope =
  | { allowed: false; reason: string }
  | { allowed: true; mode: 'ALL' }                               // HR Manager
  | { allowed: true; mode: 'OWN_REPORTS'; managerEmpId: number } // Reporting Manager
  | { allowed: true; mode: 'DEPT'; departmentId: number };       // Nursing Incharge / Nursing Educator

const NURSING_DEPT_NAME = 'Nursing';
// Accept the two common spellings — confirm with HR which one your DB uses.
const NURSING_EDUCATOR_DESIGNATIONS = ['nurse educator', 'nursing educator'];

/**
 * Resolves what the logged-in user is allowed to do in the training module.
 *  - HR Manager (roleId 1)                                     → manage everyone
 *  - Reporting Manager (roleId 3)                              → only their direct reports
 *  - Incharge (roleId 5) of the Nursing department             → all Nursing dept employees
 *  - Executive whose designation is "Nursing Educator"         → all Nursing dept employees
 *  - Anyone else                                               → not allowed
 */
export async function getTrainingScope(req: AuthenticatedRequest): Promise<TrainingScope> {
  const user = req.user;
  if (!user) return { allowed: false, reason: 'Unauthorized' };

  const roleId = Number(user.roleId);
  const empId = Number(user.empId);
  const deptId = Number(user.deptId);

  // 1. HR Manager — full scope
  if (roleId === 1) return { allowed: true, mode: 'ALL' };

  // 2. Reporting Manager — only their reports
  if (roleId === 3) return { allowed: true, mode: 'OWN_REPORTS', managerEmpId: empId };

  // 3. Look up Nursing dept once (required for the next two checks)
  const nursingDept = await prisma.department.findFirst({
    where: { name: NURSING_DEPT_NAME },
    select: { id: true },
  });

  // 4. Nursing Incharge
  if (nursingDept && roleId === 5 && deptId === nursingDept.id) {
    return { allowed: true, mode: 'DEPT', departmentId: nursingDept.id };
  }

  // 5. Nursing Educator (designation-based) — fetch the employee's designation since it isn't in JWT
  if (nursingDept && empId) {
    const me = await prisma.employee.findUnique({
      where: { id: empId },
      select: { departmentId: true, designation: { select: { name: true } } },
    });
    const designationName = me?.designation?.name?.trim().toLowerCase();
    if (
      me?.departmentId === nursingDept.id &&
      designationName &&
      NURSING_EDUCATOR_DESIGNATIONS.includes(designationName)
    ) {
      return { allowed: true, mode: 'DEPT', departmentId: nursingDept.id };
    }
  }

  return { allowed: false, reason: 'You do not have permission to manage trainings' };
}

/** True when the caller's training scope covers this employee. */
export async function canActOnEmployee(req: AuthenticatedRequest, employeeId: number): Promise<boolean> {
  const scope = await getTrainingScope(req);
  if (!scope.allowed) return false;
  if (scope.mode === 'ALL') return true;
  const emp = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { reportingManager: true, departmentId: true },
  });
  if (!emp) return false;
  if (scope.mode === 'OWN_REPORTS') return emp.reportingManager === scope.managerEmpId;
  return emp.departmentId === scope.departmentId;
}
