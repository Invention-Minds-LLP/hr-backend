// ─────────────────────────────────────────────────────────────────────────────
//  Employee self-edit (My Profile).
//
//  My Profile reuses HR's employee form and saves through PUT /employees/:id,
//  whose controller writes the request body straight onto the Employee row.
//  An employee editing their own record may change personal details only —
//  anything that decides access, pay, reporting or attendance stays as HR set
//  it, whatever the browser sends. The form greying those fields out is
//  cosmetic; this is the enforcement.
//
//  Whitelist, not blocklist: a column added to Employee later is HR-only until
//  someone deliberately lists it here.
// ─────────────────────────────────────────────────────────────────────────────

/** Body keys an employee may change on their own record. */
export const SELF_EDITABLE_FIELDS = [
  // identity & contact
  "firstName", "lastName", "gender", "dob", "age", "phone", "alternatePhone", "email",
  "bloodGroup", "fatherName", "motherName", "marital",
  // statutory ids the employee supplies (the form has always let them edit these)
  "uanNumber", "panNumber", "aadharNumber",
  "licenseNumber", "licenseRegDate", "licenseExpiryDate",
  // experience
  "experience", "experienceType", "totalYearsOfExperience",
  // health & wellness
  "height", "weight", "bmi", "bloodPressure", "bloodSugar", "cholesterol",
  "allergies", "chronicConditions", "pastSurgeries", "exerciseFrequency",
  "smoking", "alcohol", "healthIssues", "vaccinations",
  "visionType", "usesGlasses", "visionRemarks",
  "hasDisability", "disabilityType", "disabilityDescription",
  "disabilityProofFile", "disabilityProofFileName", "disabilityProofUrl",
  "preferredHospital", "primaryPhysician", "emergencyNotes",
  // addresses / contacts / education (relations, replaced wholesale)
  "sameAsPermanent", "addresses", "emergencyContacts", "qualifications",
] as const;

/**
 * HR-owned values the update writes unconditionally (connect / disconnect /
 * date → null), so they must be supplied from the current row or the save
 * would clear them. Everything else HR-owned is simply absent from the body,
 * and Prisma leaves an absent field untouched.
 */
export const SELF_EDIT_PRESERVED_SELECT = {
  departmentId: true,
  branchId: true,
  roleId: true,
  designationId: true,
  inchargeId: true,
  dateOfJoining: true,
  probationStartDate: true,
  probationEndDate: true,
  probationConfirmedOn: true,
  preEmploymentCheckDate: true,
  attendanceMode: true,
} as const;

export type SelfEditPreserved = {
  departmentId: number;
  branchId: number;
  roleId: number;
  designationId: number | null;
  inchargeId: number | null;
  dateOfJoining: Date;
  probationStartDate: Date | null;
  probationEndDate: Date | null;
  probationConfirmedOn: Date | null;
  preEmploymentCheckDate: Date | null;
  attendanceMode: string | null;
};

/**
 * The body updateEmployee should act on for a self-edit: the whitelisted
 * personal keys from the request, plus the HR-owned values from the DB.
 * Shift, headed departments, reporting manager, employment status/type,
 * overtime, geo-tracking, probation status — all dropped, so untouched.
 */
export function buildSelfEditPayload(body: any, current: SelfEditPreserved): Record<string, any> {
  const out: Record<string, any> = {};
  const src = body && typeof body === "object" ? body : {};
  for (const key of SELF_EDITABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(src, key)) out[key] = src[key];
  }
  return { ...out, ...current };
}
