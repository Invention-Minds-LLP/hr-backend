/**
 * Pure-logic check for the My Profile self-edit filter (no DB).
 *   npx ts-node src/scripts/verify-employee-self-edit.ts
 */
import { buildSelfEditPayload, SelfEditPreserved, SELF_EDITABLE_FIELDS } from "../lib/employeeSelfEdit";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
};

const current: SelfEditPreserved = {
  departmentId: 7, branchId: 2, roleId: 6, designationId: null, inchargeId: 44,
  dateOfJoining: new Date("2022-04-01"),
  probationStartDate: new Date("2022-04-01"), probationEndDate: new Date("2022-10-01"),
  probationConfirmedOn: null, preEmploymentCheckDate: new Date("2022-03-20"),
  attendanceMode: null,
};

// What a tampered My Profile save could send.
const body = {
  firstName: "Asha", lastName: "R", phone: "9999999999", email: "a@x.in", dob: "1995-05-17",
  addresses: [{ type: "PERMANENT", line1: "1 Main St" }],
  emergencyContacts: [{ name: "Ravi", phone: "8888", relationship: "Brother" }],
  height: "160", vaccinations: [{ vaccineName: "HepB" }],
  // HR-owned — must not survive
  roleId: 1, departmentId: 1, branchId: 9, designationId: 3, inchargeId: null,
  reportingManager: 5, employmentStatus: "ACTIVE", employmentType: "PERMANENT",
  employeeCode: "HACK", dateOfJoining: "2010-01-01",
  probationStartDate: null, probationEndDate: null, probationStatus: "CONFIRMED",
  overtimeEnabled: true, geoTrackingEnabled: false, attendanceMode: "BOTH",
  shiftMode: "FIXED", fixedShiftId: 3, headedDepartmentIds: [1, 2],
  companyId: 2, accessRevokedAt: null, preEmploymentCheckDate: "2030-01-01",
};

const out = buildSelfEditPayload(body, current);

check("personal fields pass through", out.firstName === "Asha" && out.phone === "9999999999" && out.dob === "1995-05-17");
check("addresses / contacts pass through", Array.isArray(out.addresses) && out.emergencyContacts?.[0]?.name === "Ravi");
check("health fields pass through", out.height === "160" && Array.isArray(out.vaccinations));
check("roleId kept from DB", out.roleId === 6);
check("departmentId kept from DB", out.departmentId === 7);
check("branchId kept from DB", out.branchId === 2);
check("designationId kept from DB (null)", out.designationId === null);
check("inchargeId kept from DB (not cleared)", out.inchargeId === 44);
check("dateOfJoining kept from DB", out.dateOfJoining instanceof Date && out.dateOfJoining.getFullYear() === 2022);
check("probation dates kept from DB", out.probationStartDate instanceof Date && out.probationEndDate instanceof Date);
check("preEmploymentCheckDate kept from DB", out.preEmploymentCheckDate instanceof Date && out.preEmploymentCheckDate.getFullYear() === 2022);
check("attendanceMode kept from DB (null = inherit)", out.attendanceMode === null);
for (const k of ["reportingManager", "employmentStatus", "employmentType", "employeeCode", "probationStatus",
                 "overtimeEnabled", "geoTrackingEnabled", "shiftMode", "fixedShiftId", "headedDepartmentIds",
                 "companyId", "accessRevokedAt"]) {
  check(`${k} dropped`, !(k in out));
}
check("absent personal field stays absent (not nulled)", !("motherName" in out));
check("non-object body is safe", Object.keys(buildSelfEditPayload(null, current)).length === Object.keys(current).length);
check("no HR-owned key in the whitelist",
  !SELF_EDITABLE_FIELDS.some(k => ["roleId", "departmentId", "branchId", "designationId", "inchargeId",
    "reportingManager", "employmentStatus", "attendanceMode", "overtimeEnabled", "companyId"].includes(k)));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
