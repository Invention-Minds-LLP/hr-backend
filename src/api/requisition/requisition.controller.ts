import { Request, Response } from "express";
// import { PrismaClient } from "@prisma/client";

// const prisma = new PrismaClient();
import { prisma } from "../../lib/prisma";
import type { AuthenticatedRequest } from "../../middleware/authMiddleware";
import { createNotification } from "../notifications/notifications.controller";
import { headedDepartmentIds, headsOfDepartment, isDepartmentHead } from "../../lib/departmentHeads";
import { MGMT_DASHBOARD_EMPID_ALLOWLIST } from "../../lib/permissions";

// HR department id. The HR Use Only closure block is theirs alone — same gate
// the frontend uses to decide whether to render that panel.
const HR_DEPT_ID = 1;

// Clients have historically sent locale-formatted stamps ("23/9/2026, 11:04:12 am")
// for the approval date fields; `new Date()` turns those into an Invalid Date and
// Prisma then rejects the whole create. Treat anything unparseable as "no date".
const toDate = (value: unknown): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return isNaN(date.getTime()) ? null : date;
};

export const createRequisition = async (req: Request, res: Response) => {
  try {
    console.log("Request Body:", req.body); // Debugging line
    const {
      title,
      departmentId,
      location,
      createdBy,
      designation,
      reasonBreakdown,
      skills,
      education,
      training,
      eduSSC,
      eduDiploma,
      eduBachelor,
      eduMaster,
      eduOther,
      eduOtherDetail,
      urgent,
      duration,
      reportingTo,
      reasonType, // ✅ add this
      reasonDetails,

      eduBachelorDetail,
      eduMasterDetail,
      eduDiplomaDetail,
      eduSSCDetail,


      // Approvals
      raisedBy, raisedBySign, raisedByDate, raisedByComments,
      approvedByHoD, hodSign, approvedByHoDDate, approvedByHoDComments,
      approvedBySMO, smoSign, approvedBySMODate, approvedBySMOComments,
      receivedByHR, hrSign, receivedByHRDate, receivedByHRComments,

      hrReferenceNo,
      salaryRange,
      source,
      actionTaken,
      closedOn
    } = req.body;

    // ── Look up the raiser's role BEFORE creating ───────────────
    // The raiser's seniority decides:
    //   1. Initial status (RAISED / HOD_APPROVED / COO_APPROVED)
    //   2. Which approval fields to auto-fill (so the workflow doesn't
    //      get stuck waiting on a self-approval that nobody will do)
    //   3. Who the next-level notification goes to (block below)
    const raiserId = Number(createdBy ?? raisedBy);
    const raiser = Number.isFinite(raiserId)
      ? await prisma.employee.findUnique({
          where: { id: raiserId },
          select: { id: true, roleId: true, firstName: true, lastName: true },
        })
      : null;
    const raiserRoleId = raiser?.roleId ?? null;
    const now = new Date();

    // Auto-approval block — only populated when the raiser is HOD (3) or
    // Management (4), in which case the steps they OUTRANK are pre-stamped
    // as approved by them. Fields not in this object fall back to whatever
    // the request body sent (so HR / a frontend that already pre-fills them
    // still wins).
    let initialStatus: string = 'RAISED';
    const autoApproval: Record<string, any> = {};

    // Display name derived from the looked-up Employee row — never trust the
    // request body's `raisedBy` field alone, since it can be missing or empty
    // string. Empty string isn't caught by `??` (only null/undefined are), so
    // we use a `firstNonEmpty` helper to skip blank values too.
    const raiserDisplayName = raiser ? `${raiser.firstName} ${raiser.lastName}`.trim() : null;
    const firstNonEmpty = (...vals: (string | null | undefined)[]): string | null => {
      for (const v of vals) {
        if (v !== null && v !== undefined && String(v).trim() !== '') return String(v);
      }
      return null;
    };
    const autoNote = `Auto-approved on creation (raised by ${raiserDisplayName ?? 'sender'} at this level)`;

    if (raiserRoleId === 3) {
      // HOD raising → skip the HOD step.
      initialStatus = 'HOD_APPROVED';
      autoApproval.approvedByHoD        = firstNonEmpty(approvedByHoD, raiserDisplayName, raisedBy);
      autoApproval.hodSign              = firstNonEmpty(hodSign, raisedBySign);
      autoApproval.approvedByHoDDate    = approvedByHoDDate    ? new Date(approvedByHoDDate) : now;
      autoApproval.approvedByHoDComments = firstNonEmpty(approvedByHoDComments, autoNote);
      autoApproval.approvedByHoDEmpId   = raiser?.id ?? null;
    } else if (raiserRoleId === 4) {
      // Management/COO raising → skip the HOD step only. HR must still review
      // (mandatory per policy) and the FINAL COO approval — which generates the
      // job openings — stays a human action, so it is NOT auto-stamped here.
      initialStatus = 'HOD_APPROVED';
      autoApproval.approvedByHoD        = firstNonEmpty(approvedByHoD, raiserDisplayName, raisedBy);
      autoApproval.hodSign              = firstNonEmpty(hodSign, raisedBySign);
      autoApproval.approvedByHoDDate    = approvedByHoDDate    ? new Date(approvedByHoDDate) : now;
      autoApproval.approvedByHoDComments = firstNonEmpty(approvedByHoDComments, autoNote);
      autoApproval.approvedByHoDEmpId   = raiser?.id ?? null;
    }

    // Step 2: Create Requisition
    const requisition = await prisma.manpowerRequisition.create({
      data: {
        requestDate: new Date(),
        designation,
        departmentId,
        reasonBreakdown,
        reasonType, // ✅ add this
        reasonDetails,
        skills,
        education,
        training,
        eduSSC,
        eduDiploma,
        eduBachelor,
        eduMaster,
        eduOther,
        eduOtherDetail,
        urgent,
        duration,
        reportingTo,
        title,
        eduBachelorDetail,
        eduMasterDetail,
        eduDiplomaDetail,
        eduSSCDetail,

        raisedBy, raisedBySign, raisedByDate: toDate(raisedByDate), raisedByComments,
        // Strong FK to the raising employee — see schema comment.
        raisedByEmployeeId:    raiser?.id ?? null,
        // HOD/COO/HR fields — sent values win, otherwise auto-filled when
        // the raiser is senior enough to skip those steps.
        approvedByHoD:         autoApproval.approvedByHoD         ?? approvedByHoD,
        hodSign:               autoApproval.hodSign               ?? hodSign,
        approvedByHoDDate:     autoApproval.approvedByHoDDate     ?? toDate(approvedByHoDDate),
        approvedByHoDComments: autoApproval.approvedByHoDComments ?? approvedByHoDComments,
        approvedByHoDEmpId:    autoApproval.approvedByHoDEmpId    ?? null,
        approvedBySMO:         autoApproval.approvedBySMO         ?? approvedBySMO,
        smoSign:               autoApproval.smoSign               ?? smoSign,
        approvedBySMODate:     autoApproval.approvedBySMODate     ?? toDate(approvedBySMODate),
        approvedBySMOComments: autoApproval.approvedBySMOComments ?? approvedBySMOComments,
        approvedBySMOEmpId:    autoApproval.approvedBySMOEmpId    ?? null,
        receivedByHR, hrSign, receivedByHRDate: toDate(receivedByHRDate), receivedByHRComments,

        hrReferenceNo,
        salaryRange,
        source,
        actionTaken,
        closedOn: toDate(closedOn),

        // Initial status reflects the auto-approvals above
        status: initialStatus,
      },
      include: { job: true },
    });
    console.log(
      `[manpower] requisition #${requisition.id} created by role=${raiserRoleId ?? '?'} → status=${initialStatus}`,
    );
    // ── Notify the NEXT approver ─────────────────────────────────
    // Approval ladder (low → high):
    //   Incharge (role 5) → HOD (role 3) → HR (role 1) → COO/Management (role 4)
    // Reuse the `raiser` lookup performed above. Decision matrix matches
    // the auto-approval block — whichever steps were pre-stamped, the
    // notification jumps to the FIRST step that still needs human action.
    try {
      const reqLabel = title || designation || 'a position';
      const raiserName = raiser ? `${raiser.firstName} ${raiser.lastName}`.trim() : 'an employee';

      let nextLevelEmployees: { id: number }[] = [];

      if (raiserRoleId === 3 || raiserRoleId === 4) {
        // HOD or Management raised → HOD step auto-approved → next is HR review.
        nextLevelEmployees = await prisma.employee.findMany({
          where: { roleId: 1, employmentStatus: 'ACTIVE' },
          select: { id: true },
        });
      } else {
        // Default — Incharge or any other role: ping whoever heads that
        // department, including heads who sit elsewhere.
        const headIds = await headsOfDepartment(Number(departmentId));
        nextLevelEmployees = headIds.map((id) => ({ id }));
      }

      // De-dup — never notify the raiser themselves.
      const targets = nextLevelEmployees.filter((e) => e.id !== raiser?.id);
      const message = `New manpower requisition raised by ${raiserName} for ${reqLabel}. Kindly review and take appropriate action.`;
      for (const t of targets) {
        await createNotification(t.id, message);
      }

      console.log(
        `[manpower] requisition #${requisition.id} → notified ${targets.length} next-level approver(s)`,
      );
    } catch (notifyErr) {
      // Notification failures must NEVER block requisition creation.
      console.error('[manpower] notification on create failed:', notifyErr);
    }

    return res.status(201).json(requisition);
  } catch (error) {
    console.error("Error creating requisition:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
// departmentName is part of the title because the client's career website
// shows only the title — "Executive – Replacement" was ambiguous across
// Billing / Front Office / etc.
function buildJobTitle(item: any, fallbackTitle?: string, departmentName?: string | null) {
  const designation = item.designation || fallbackTitle || "Untitled";
  const deptPart = departmentName ? ` – ${departmentName}` : "";

  let expPart = "";

  // 🔹 Fresher case
  if (item.minExperience === 0 && item.maxExperience === 0) {
    expPart = " (Fresher)";
  }
  // 🔹 Range case
  else if (item.minExperience && item.maxExperience) {
    expPart = ` (${item.minExperience}-${item.maxExperience} yrs)`;
  }
  // 🔹 Only minimum provided
  else if (item.minExperience) {
    expPart = ` (${item.minExperience}+ yrs)`;
  }

  const typeMap: Record<string, string> = {
    NEW_OPENING: "New Opening",
    REPLACEMENT: "Replacement",
    PLANNED_ADDITION: "Planned Addition"
  };

  const typeLabel = typeMap[item.type] || item.type || "";

  return `${designation}${expPart}${deptPart}${typeLabel ? " – " + typeLabel : ""}`;
}

// Build a human-readable education requirement from the requisition's edu flags
// (with their detail text), falling back to the free-text `education` field.
// Snapshotted onto each Job so the public career form can show it.
function composeEducation(r: any): string | null {
  const parts: string[] = [];
  if (r.eduSSC) parts.push(r.eduSSCDetail ? `SSC (${r.eduSSCDetail})` : "SSC");
  if (r.eduDiploma) parts.push(r.eduDiplomaDetail ? `Diploma (${r.eduDiplomaDetail})` : "Diploma");
  if (r.eduBachelor) parts.push(r.eduBachelorDetail ? `Bachelor's (${r.eduBachelorDetail})` : "Bachelor's");
  if (r.eduMaster) parts.push(r.eduMasterDetail ? `Master's (${r.eduMasterDetail})` : "Master's");
  if (r.eduOther && typeof r.eduOther === "string" && r.eduOther.trim()) parts.push(r.eduOther.trim());
  if (parts.length) return parts.join(", ");
  return r.education && String(r.education).trim() ? String(r.education).trim() : null;
}

export const updateRequisitionStatus = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { id } = req.params;
    const {
      step, approverName, signature, comments, reject,
      createdBy, location, title,
      // approverEmpId is the employee ID of whoever clicked the approve button.
      // Frontend should send `auth.user.id` here. Optional for backward compat
      // (legacy clients that don't send it just skip the FK stamp).
    } = req.body;

    // The approver is whoever holds the token. The body's approverEmpId was
    // trusted before, so anyone could stamp any step as anyone.
    const approverIdNum = Number(req.user?.empId ?? 0);
    const approverEmpIdSafe = Number.isFinite(approverIdNum) && approverIdNum > 0 ? approverIdNum : null;
    if (!approverEmpIdSafe) {
      return res.status(403).json({ message: "Only employees can act on requisitions" });
    }

    const current = await prisma.manpowerRequisition.findUnique({
      where: { id: Number(id) },
      select: { departmentId: true, raisedByEmployeeId: true },
    });
    if (!current) return res.status(404).json({ message: "Requisition not found" });

    const caller = await prisma.employee.findUnique({
      where: { id: approverEmpIdSafe },
      select: { roleId: true, departmentId: true },
    });
    const callerIsHr = caller?.roleId === 1 || caller?.departmentId === HR_DEPT_ID;
    const callerIsMgmt = caller?.roleId === 4 || MGMT_DASHBOARD_EMPID_ALLOWLIST.includes(approverEmpIdSafe);
    let stepAllowed = true;
    if (step === "RAISED") {
      stepAllowed = !current.raisedByEmployeeId || current.raisedByEmployeeId === approverEmpIdSafe;
    } else if (step === "HOD") {
      stepAllowed = callerIsMgmt || (await isDepartmentHead(approverEmpIdSafe, current.departmentId));
    } else if (step === "HR") {
      stepAllowed = callerIsHr;
    } else if (step === "COO") {
      stepAllowed = callerIsMgmt;
    }
    if (!stepAllowed) {
      return res.status(403).json({ message: "You are not the approver for this step" });
    }

    const now = new Date();
    let updateData: any = {};

    switch (step) {
      case "RAISED":
        updateData = {
          raisedBy: approverName,
          raisedBySign: signature,
          raisedByDate: now,
          raisedByComments: comments,
          status: "RAISED",
          ...(approverEmpIdSafe ? { raisedByEmployeeId: approverEmpIdSafe } : {}),
        };
        break;

      case "HOD":
        updateData = reject
          ? {
            hodRejectedBy: approverName,
            hodRejectedDate: now,
            hodRejectedComments: comments,
            status: "REJECTED",
          }
          : {
            approvedByHoD: approverName,
            hodSign: signature,
            approvedByHoDDate: now,
            approvedByHoDComments: comments,
            status: "HOD_APPROVED",
            ...(approverEmpIdSafe ? { approvedByHoDEmpId: approverEmpIdSafe } : {}),
          };
        break;

      case "COO":
        if (reject) {
          updateData = {
            smoRejectedBy: approverName,
            smoRejectedDate: now,
            smoRejectedComments: comments,
            status: "REJECTED",
          };
        } else {
          // COO is the FINAL approval. On approval the system generates the
          // formal requisition output: one Job opening per breakdown row (or a
          // single job when there is no breakdown). Moved here from the HR step.
          const requisition = await prisma.manpowerRequisition.findUnique({
            where: { id: Number(id) },
          });

          if (!requisition) {
            return res.status(404).json({ message: "Requisition not found" });
          }

          // ✅ Parse reasonBreakdown JSON safely
          let breakdown: any[] = [];
          try {
            breakdown = requisition.reasonBreakdown
              ? typeof requisition.reasonBreakdown === "string"
                ? JSON.parse(requisition.reasonBreakdown)
                : requisition.reasonBreakdown
              : [];
          } catch (err) {
            console.error("Invalid reasonBreakdown JSON:", err);
            breakdown = [];
          }

          // Requirements snapshotted onto every job created from this requisition
          // (skills are requisition-level; education composed from the edu flags).
          const jobSkills = requisition.skills ?? null;
          const jobEducation = composeEducation(requisition);

          // ✅ If no breakdown, still create one job (fallback to old logic)
          if (!breakdown.length) {
            await prisma.job.create({
              data: {
                title: title || requisition.title || "Untitled",
                departmentId: requisition.departmentId ?? 0,
                location,
                headcount: requisition.vacancies || 1,
                createdBy: createdBy || 1,
                skills: jobSkills,
                education: jobEducation,
              },
            });
          } else {
            // ✅ Create multiple jobs from breakdown
            const reqDept = requisition.departmentId
              ? await prisma.department.findUnique({ where: { id: requisition.departmentId }, select: { name: true } })
              : null;
            for (const item of breakdown) {
              const jobTitle = buildJobTitle(item, requisition.title ?? undefined, reqDept?.name);
              await prisma.job.create({
                data: {
                  title: jobTitle,
                  departmentId: requisition.departmentId ?? 0,
                  location: location || "Not Specified",
                  headcount: item.count || 1,
                  createdBy: createdBy || 1,
                  backfillForEmployeeId: null, // optional if you have that field
                  skills: jobSkills,
                  education: jobEducation,
                },
              });
            }
          }

          updateData = {
            approvedBySMO: approverName,
            smoSign: signature,
            approvedBySMODate: now,
            approvedBySMOComments: comments,
            status: "COO_APPROVED",
            ...(approverEmpIdSafe ? { approvedBySMOEmpId: approverEmpIdSafe } : {}),
          };
        }
        break;

      // case "HR":
      //   if (reject) {
      //     updateData = {
      //       hrRejectedBy: approverName,
      //       hrRejectedDate: now,
      //       hrRejectedComments: comments,
      //       status: "REJECTED",
      //     };
      //   } else {
      //     const requisition = await prisma.manpowerRequisition.findUnique({ where: { id: Number(id) } });
      //     if (!requisition) return res.status(404).json({ message: "Requisition not found" });

      //     await prisma.job.create({
      //       data: {
      //         title: title || requisition.title || "Untitled",
      //         departmentId: requisition.departmentId ?? 0, // coerce null to undefined
      //         location,
      //         headcount: requisition.vacancies || 0,
      //         createdBy: 1,
      //       },
      //     });




      //     updateData = {
      //       receivedByHR: approverName,
      //       hrSign: signature,
      //       receivedByHRDate: now,
      //       receivedByHRComments: comments,
      //       status: "HR_RECEIVED",
      //     };
      //   }
      //   break;
      case "HR":
        // HR review/verification step — now BEFORE the COO. HR confirms the
        // requirement; no job is created here (that happens on COO approval).
        updateData = reject
          ? {
            hrRejectedBy: approverName,
            hrRejectedDate: now,
            hrRejectedComments: comments,
            status: "REJECTED",
          }
          : {
            receivedByHR: approverName,
            hrSign: signature,
            receivedByHRDate: now,
            receivedByHRComments: comments,
            status: "HR_APPROVED",
            ...(approverEmpIdSafe ? { receivedByHREmpId: approverEmpIdSafe } : {}),
          };
        break;

      case "HR_USE_ONLY": // 👈 new step for final closure
        // Only HR closes a requisition. Every other step is gated by the
        // requisition's own status, but this one stays open on completed rows,
        // so without this check any authenticated user (e.g. the COO viewing an
        // already-approved requisition) could write the closure fields.
        if (Number(req.user?.deptId ?? 0) !== HR_DEPT_ID) {
          return res.status(403).json({ message: "Forbidden: HR only" });
        }
        updateData = {
          hrReferenceNo: req.body.hrReferenceNo,
          salaryRange: req.body.salaryRange,
          source: req.body.source,
          actionTaken: req.body.actionTaken,
          closedOn: req.body.closedOn ? new Date(req.body.closedOn) : now, // 👈 Closed On set here
        };
        break;

      default:
        return res.status(400).json({ message: "Invalid approval step" });
    }

    const updated = await prisma.manpowerRequisition.update({
      where: { id: Number(id) },
      data: updateData,
    });

    // ----------------- NOTIFICATIONS -----------------
    try {
      // fetch requisition creator if not passed
      const requisition = await prisma.manpowerRequisition.findUnique({
        where: { id: Number(id) },
        select: {
          departmentId: true,
          raisedBy: true
        }
      });

      // HOD approved → notify HR (HR now reviews before the COO)
      if (step === "HOD" && !reject) {
        const hrs = await prisma.employee.findMany({
          where: { role: { id: 1 } },
          select: { id: true }
        });
        for (const hr of hrs) {
          await createNotification(hr.id, "A manpower requisition has been approved by HOD and needs HR review.");
        }
      }

      // HR reviewed → notify COO for final approval
      if (step === "HR" && !reject) {
        const coo = await prisma.employee.findFirst({
          where: { role: { id: 4 } },
          select: { id: true }
        });
        if (coo) {
          await createNotification(coo.id, "A manpower requisition has been reviewed by HR and needs your final approval.");
        }
      }

      // Rejected at any step → notify creator
      if (reject && createdBy) {
        await createNotification(Number(createdBy), "Your manpower requisition has been rejected.");
      }

      // COO gave final approval → notify creator (job opening generated)
      if (step === "COO" && !reject && createdBy) {
        await createNotification(Number(createdBy), "Your manpower requisition has received final COO approval and a job opening has been created.");
      }

    } catch (notifyErr) {
      console.error("Notification error:", notifyErr);
    }

    return res.status(200).json(updated);
  } catch (error) {
    console.error("Error updating requisition:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export const listRequisitions = async (req: Request, res: Response) => {
  try {
    // Scope by the caller's own identity and role, not ?roleId=&empId= (which
    // let anyone list every requisition by sending roleId=1).
    const empId = Number((req as any).user?.empId ?? 0);
    if (!empId) return res.status(403).json({ message: "Forbidden" });
    const meRow = await prisma.employee.findUnique({ where: { id: empId }, select: { roleId: true, departmentId: true } });
    const roleId = MGMT_DASHBOARD_EMPID_ALLOWLIST.includes(empId)
      ? 4
      : meRow?.departmentId === HR_DEPT_ID ? 1 : Number(meRow?.roleId ?? 0);

    // Anyone else sees only what they raised (same as role 5 below).
    let whereCondition: any = { raisedByEmployeeId: empId };

    // Role 5 → Incharge → only their own requisitions
    // Filter on the strong FK column. Old rows that haven't been backfilled
    // yet fall back to a name match — the backfill script (prisma/
    // backfillRequisitionRaisers.ts) populates the FK retroactively.
    if (roleId === 5) {
      const me = await prisma.employee.findUnique({
        where: { id: empId },
        select: { firstName: true, lastName: true },
      });
      const myName = me ? `${me.firstName} ${me.lastName}`.trim() : '';
      whereCondition = {
        OR: [
          { raisedByEmployeeId: empId },
          // Fallback for legacy rows where raisedByEmployeeId is still null.
          ...(myName ? [{ AND: [{ raisedByEmployeeId: null }, { raisedBy: myName }] }] : []),
        ],
      };
    }

    // Role 3 → HOD / Reporting Manager → requisitions of every department they
    // head, not just the one they sit in.
    if (roleId === 3) {
      const deptIds = await headedDepartmentIds(empId);
      if (deptIds.length) {
        whereCondition = { departmentId: { in: deptIds } };
      }
    }

    // HR / Management → no filter (see all)
    if (roleId === 1 || roleId === 4) {
      whereCondition = {};
    }
    // const requisitions = await prisma.manpowerRequisition.findMany({
    //   where: whereCondition,
    //   include: { job: true },
    //   orderBy: { requestDate: "desc" }
    // });
    const requisitions = await prisma.manpowerRequisition.findMany({
      where: whereCondition,
      include: { job: true },
      orderBy: { requestDate: 'desc' }
    });

    // get all unique departmentIds
    const deptIds = [...new Set(
      requisitions
        .map(r => r.departmentId)
        .filter((id): id is number => id !== null)  // type guard: only numbers
    )];


    // fetch departments
    const departments = await prisma.department.findMany({
      where: { id: { in: deptIds } },
      select: { id: true, name: true },
    });

    // map deptId → deptName
    const deptMap = Object.fromEntries(departments.map(d => [d.id, d.name]));

    // attach dept name to requisitions
    const withDept = requisitions.map(r => ({
      ...r,
      departmentName: deptMap[r.departmentId!] || null,
    }));

    return res.status(200).json(withDept);
  } catch (error) {
    console.error("Error fetching requisitions:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

/* ════════════════════════════════════════════════════════════════════
   WITHDRAW — raiser pulls back their own requisition.
   ────────────────────────────────────────────────────────────────────
   Distinct from REJECTED (an approver said no). Withdrawn means "the
   raiser changed their mind / no longer needs the role." Critical for
   accurate HR analytics — a withdrawn req should NOT be counted against
   HOD/SMO rejection rates.

   Permission rules:
     • Raiser themselves                 → status must be RAISED
     • HOD / Mgmt who auto-approved      → status can be HOD_APPROVED
       (their own auto-approval, before SMO/HR has acted)
     • HR / Admin (force-withdraw)       → any status before HR_APPROVED
                                            (used to clean up orphans)

   After HR_APPROVED (pending COO final) or COO_APPROVED, withdraw is no
   longer allowed — only an approver can REJECT from there.
   ════════════════════════════════════════════════════════════════════ */
export const withdrawRequisition = async (req: any, res: Response) => {
  try {
    const id = Number(req.params.id);
    const me = Number(req.user?.empId ?? req.user?.userId);
    const { reason } = req.body || {};

    if (!me) return res.status(401).json({ message: "Authentication required" });
    if (!id) return res.status(400).json({ message: "Invalid id" });

    const existing = await prisma.manpowerRequisition.findUnique({
      where: { id },
      select: {
        id: true, status: true,
        raisedByEmployeeId: true, raisedBy: true,
        title: true, designation: true,
        departmentId: true,
      },
    });
    if (!existing) return res.status(404).json({ message: "Requisition not found" });

    // Already terminal — nothing to do
    const TERMINAL = ['REJECTED', 'WITHDRAWN'];
    if (TERMINAL.includes(existing.status)) {
      return res.status(400).json({ message: `Already ${existing.status}` });
    }

    // Once HR has reviewed (pending COO final) or COO has approved, raiser can
    // no longer pull back — only the appropriate approver can REJECT from there.
    const NON_WITHDRAWABLE = ['HR_APPROVED', 'COO_APPROVED', 'RECEIVED_BY_HR', 'CLOSED'];
    if (NON_WITHDRAWABLE.includes(existing.status)) {
      return res.status(400).json({
        message: `Cannot withdraw at status "${existing.status}" — request the appropriate approver to reject if it should not proceed.`,
      });
    }

    // ── Permission check ────────────────────────────────────────────
    const role = String(req.user?.role ?? '').toUpperCase();
    const roleId = Number(req.user?.roleId);
    const isHR    = ['HR', 'HR_MANAGER', 'ADMIN'].includes(role) || roleId === 1;
    const isMgmt  = ['MANAGEMENT', 'ADMIN'].includes(role)       || roleId === 4;
    const isOwner = existing.raisedByEmployeeId === me;

    let allowed = false;
    if (isHR || isMgmt) {
      allowed = true;                             // HR / Mgmt force-withdraw
    } else if (isOwner) {
      // Raiser can withdraw at RAISED, or at HOD_APPROVED if it's their own
      // auto-approval (HODs/managers who raised about themselves).
      if (existing.status === 'RAISED') allowed = true;
      if (existing.status === 'HOD_APPROVED' && roleId === 3) allowed = true;
      if (existing.status === 'HOD_APPROVED' && roleId === 4) allowed = true;
    }

    if (!allowed) {
      return res.status(403).json({
        message: "You don't have permission to withdraw this requisition.",
      });
    }

    // ── Fetch the raiser's display name (for stamping) ──────────────
    let withdrawerName: string | null = null;
    try {
      const me_emp = await prisma.employee.findUnique({
        where: { id: me },
        select: { firstName: true, lastName: true },
      });
      if (me_emp) withdrawerName = `${me_emp.firstName} ${me_emp.lastName}`.trim();
    } catch { /* non-fatal */ }

    // ── Apply ───────────────────────────────────────────────────────
    const updated = await prisma.manpowerRequisition.update({
      where: { id },
      data: {
        status: 'WITHDRAWN',
        withdrawnBy: withdrawerName ?? `Employee #${me}`,
        withdrawnByEmpId: me,
        withdrawnDate: new Date(),
        withdrawnReason: reason?.trim() || null,
      },
    });

    // ── Notifications ──────────────────────────────────────────────
    // Tell whoever currently has the request in their queue so they can clear it.
    try {
      const subject = existing.title || existing.designation || `requisition #${id}`;
      const note = reason?.trim() ? ` (Reason: ${reason.trim()})` : '';

      // Who would have seen it next?
      let toNotify: number[] = [];
      if (existing.status === 'RAISED' || existing.status === 'HOD_APPROVED') {
        // Was sitting with HOD or SMO. Notify all HODs of that dept + SMO + HR.
        const next = await prisma.employee.findMany({
          where: {
            employmentStatus: 'ACTIVE',
            OR: [
              { roleId: 3, departmentId: existing.departmentId ?? undefined },  // HODs
              { roleId: 4 },                                                    // SMO/Mgmt
              { roleId: 1 },                                                    // HR
            ],
          },
          select: { id: true },
        });
        toNotify = next.map((e) => e.id);
      }
      // Always notify the raiser too, if it wasn't them
      if (existing.raisedByEmployeeId && existing.raisedByEmployeeId !== me) {
        toNotify.push(existing.raisedByEmployeeId);
      }
      const seen = new Set<number>();
      for (const empId of toNotify) {
        if (seen.has(empId) || empId === me) continue;
        seen.add(empId);
        await createNotification(
          empId,
          `🔻 The manpower requisition for "${subject}" was withdrawn by ${withdrawerName ?? 'the raiser'}${note}.`,
        );
      }
    } catch (notifyErr) {
      console.error("[requisition withdraw notify] failed:", notifyErr);
    }

    return res.status(200).json({ message: "Requisition withdrawn", data: updated });
  } catch (err: any) {
    console.error("withdrawRequisition error:", err);
    return res.status(500).json({ message: err?.message || "Failed to withdraw" });
  }
};
