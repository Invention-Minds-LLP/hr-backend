import { prisma } from "./prisma";
import { MGMT_DASHBOARD_EMPID_ALLOWLIST } from "./permissions";
import { isDepartmentHead } from "./departmentHeads";

export type ApproverStep = "INCHARGE" | "REPORTING_MANAGER" | "HR_MANAGER" | "MANAGEMENT";

export interface ApprovalSubject {
  id: number;
  reportingManager?: number | null;
  inchargeId?: number | null;
  departmentId?: number | null;
}

/**
 * Checks that `approverId` (always taken from the token, never from the body)
 * may act at `step` for `subject`. Returns an error message, or null if allowed.
 *
 * - Nobody approves their own request.
 * - HR_MANAGER: roleId 1 or a role named HR / HR Manager.
 * - MANAGEMENT: roleId 4 or the management allow-list.
 * - INCHARGE / REPORTING_MANAGER: the subject's incharge or reporting manager,
 *   a head of the subject's department, HR or Management (who can act on any line).
 */
export async function checkApprover(
  approverId: number,
  step: ApproverStep,
  subject: ApprovalSubject,
): Promise<string | null> {
  if (!approverId) return "Not authenticated";
  if (subject.id === approverId) return "You cannot approve your own request";

  const row = await prisma.employee.findUnique({
    where: { id: approverId },
    select: { roleId: true, role: { select: { name: true } } },
  });
  const roleName = String(row?.role?.name ?? "").trim().toUpperCase();
  const isHr = row?.roleId === 1 || ["HR", "HR MANAGER", "HR_MANAGER"].includes(roleName);
  const isMgmt = row?.roleId === 4 || MGMT_DASHBOARD_EMPID_ALLOWLIST.includes(approverId);

  if (step === "HR_MANAGER") return isHr ? null : "Only HR can give the HR approval";
  if (step === "MANAGEMENT") return isMgmt ? null : "Only Management can give the Management approval";

  if (isHr || isMgmt) return null;
  if (subject.inchargeId === approverId || subject.reportingManager === approverId) return null;
  if (await isDepartmentHead(approverId, subject.departmentId ?? null)) return null;
  return "You are not an approver for this employee";
}
