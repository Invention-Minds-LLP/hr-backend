import { Request, Response } from "express";
import asyncHandler from "express-async-handler";
// import { PrismaClient, PermissionStatus } from "@prisma/client";
// const prisma = new PrismaClient();
import { prisma } from "../../lib/prisma";
import { createNotification } from "../notifications/notifications.controller";
import { findActiveCommittee, getCommitteeMemberEmpIds } from "../committee/committee.controller";

const NAME_SELECT = { select: { id: true, firstName: true, lastName: true, employeeCode: true } } as const;

const callerId = (req: Request) => Number((req as any).user?.empId ?? 0);

/** HR Manager / Admin / Management see every grievance (same rule as the list). */
function isGrievancePrivileged(req: Request): boolean {
  const user = (req as any).user;
  const role = String(user?.role ?? '').toUpperCase();
  const roleId = Number(user?.roleId);
  return ['HR_MANAGER', 'ADMIN', 'MANAGEMENT'].includes(role) || roleId === 1 || roleId === 4;
}

/**
 * Who handles a case: active members of the committee it is bound to, or —
 * when it has none — the HR department (who got the filing notification).
 */
async function handlesCase(me: number, committeeId: number | null | undefined): Promise<boolean> {
  if (!me) return false;
  if (committeeId) {
    const m = await (prisma as any).committeeMember.findFirst({
      where: { employeeId: me, committeeId, isActive: true },
      select: { id: true },
    });
    return !!m;
  }
  const emp = await prisma.employee.findUnique({ where: { id: me }, select: { departmentId: true } });
  return emp?.departmentId === 1;
}

export async function canHandleGrievance(req: Request, grievanceId: number): Promise<boolean> {
  if (isGrievancePrivileged(req)) return true;
  const g = await prisma.grievance.findUnique({ where: { id: grievanceId }, select: { committeeId: true } });
  return !!g && handlesCase(callerId(req), g.committeeId);
}

async function canHandlePosh(req: Request, poshCaseId: number): Promise<boolean> {
  const c = await prisma.poshCase.findUnique({ where: { id: poshCaseId }, select: { committeeId: true } });
  return !!c && handlesCase(callerId(req), c.committeeId);
}

// --- Create grievance
export const createGrievance = asyncHandler(async (req: Request, res: Response) => {
  const {  title, description, category } = req.body;
  // Raised by the caller — the body's employeeId let anyone file in someone else's name.
  const employeeId = callerId(req);
  if (!employeeId) {
    res.status(403).json({ error: "Only employees can raise a grievance" });
    return;
  }

  // Bind the case to the active Grievance Committee (if one is configured).
  // If no committee is set up, we still create the case and fall back to the
  // legacy "notify all HR" behaviour so this never breaks the existing flow.
  const committee = await findActiveCommittee('GRIEVANCE');

  const grievance = await prisma.grievance.create({
    data: { employeeId, title, description, category, committeeId: committee?.id ?? null }
  });

  // 🔔 Notify the committee members if we have one; else fall back to HR.
  let recipients: number[] = [];
  if (committee) {
    recipients = await getCommitteeMemberEmpIds(committee.id);
  }
  if (recipients.length === 0) {
    const hrEmployees = await prisma.employee.findMany({
      where: { departmentId: 1 },          // HR fallback
      select: { id: true },
    });
    recipients = hrEmployees.map((h) => h.id);
  }
  for (const rid of recipients) {
    await createNotification(rid, 'New grievance submitted — requires acknowledgment');
  }
  res.json(grievance);
});

// --- List grievances
export const listGrievances = asyncHandler(async (req: Request, res: Response) => {
  // View gating (less strict than POSH — HR Manager / Admin keep full visibility):
  //   • HR Manager / Admin / Management → all grievances
  //   • The complainant (employee who raised it) → their own
  //   • Active members of the Grievance Committee handling the case → that case
  //   • Anyone else → nothing
  const user = (req as any).user;
  const me = Number(user?.empId ?? user?.userId);
  const role = String(user?.role ?? '').toUpperCase();
  const roleId = Number(user?.roleId);
  const isPrivileged = ['HR_MANAGER', 'ADMIN', 'MANAGEMENT'].includes(role) || roleId === 1 || roleId === 4;

  let where: any = {};
  if (!isPrivileged) {
    let memberOfCommitteeIds: number[] = [];
    if (me) {
      const memberships = await (prisma as any).committeeMember.findMany({
        where: { employeeId: me, isActive: true, committee: { type: 'GRIEVANCE' } },
        select: { committeeId: true },
      });
      memberOfCommitteeIds = memberships.map((m: any) => Number(m.committeeId));
    }
    where = {
      OR: [
        { employeeId: me },
        ...(memberOfCommitteeIds.length > 0
          ? [{ committeeId: { in: memberOfCommitteeIds } }]
          : []),
      ],
    };
  }

  const grievances = await prisma.grievance.findMany({
    where,
    include: {
      employee: NAME_SELECT,
      comments: { include: { employee: NAME_SELECT } },
      // Committee handling this grievance (with the active member list) so the
      // UI can show "Handled by: Grievance Committee 2026" + roster.
      committee: {
        include: {
          members: {
            where: { isActive: true },
            include: {
              employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, gender: true, email: true, phone: true } },
            },
          },
        },
      },
    } as any,
  });
  res.json(grievances);
});

// --- Add comment
export const addGrievanceComment = asyncHandler(async (req: Request, res: Response) => {
  const grievanceId = Number(req.params.id);
  const { comment } = req.body;
  // Comment as yourself, on a grievance you raised or handle.
  const employeeId = callerId(req);
  const owner = await prisma.grievance.findUnique({ where: { id: grievanceId }, select: { employeeId: true } });
  if (!owner) {
    res.status(404).json({ error: "Grievance not found" });
    return;
  }
  if (owner.employeeId !== employeeId && !(await canHandleGrievance(req, grievanceId))) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const c = await prisma.grievanceComment.create({
    data: { grievanceId, employeeId, comment }
  });

  // 🔔 Notify the grievance owner (not the commenter)
  const grievance = await prisma.grievance.findUnique({ where: { id: grievanceId }, select: { employeeId: true } });
  if (grievance && grievance.employeeId !== employeeId) {
    await createNotification(grievance.employeeId, `A new comment has been added to your grievance.`);
  }

  res.json(c);
});

// --- Update status
export const updateGrievanceStatus = asyncHandler(async (req: Request, res: Response) => {
  const grievanceId = Number(req.params.id);
  const { status } = req.body;
  if (!(await canHandleGrievance(req, grievanceId))) {
    res.status(403).json({ error: "Only the committee handling this grievance can change its status" });
    return;
  }
  const g = await prisma.grievance.update({
    where: { id: grievanceId },
    data: { status }
  });

  // 🔔 Notify the grievance owner
  await createNotification(g.employeeId, `Your grievance status has been updated to: ${status}.`);

  res.json(g);
});
export const createAcknowledgement = async (req: Request, res: Response) => {
  try {
    const { grievanceId, poshCaseId } = req.body;
    // Acknowledge as yourself, and only a case you handle.
    const employeeId = callerId(req);

    if (!employeeId) {
      return res.status(403).json({ message: "Forbidden" });
    }

    if (!grievanceId && !poshCaseId) {
      return res
        .status(400)
        .json({ message: "Either grievanceId or poshCaseId must be provided" });
    }
    const allowed = grievanceId
      ? await canHandleGrievance(req, Number(grievanceId))
      : await canHandlePosh(req, Number(poshCaseId));
    if (!allowed) {
      return res.status(403).json({ message: "Forbidden" });
    }

    // Prevent duplicate acknowledgment
    const existingAck = await prisma.complaintAcknowledgement.findFirst({
      where: {
        employeeId,
        ...(grievanceId ? { grievanceId } : {}),
        ...(poshCaseId ? { poshCaseId } : {}),
      },
    });

    if (existingAck) {
      return res.status(409).json({ message: "Already acknowledged" });
    }

    const acknowledgement = await prisma.complaintAcknowledgement.create({
      data: {
        employeeId,
        grievanceId: grievanceId || null,
        poshCaseId: poshCaseId || null,
      },
    });

    return res.status(201).json({
      message: "Acknowledgement recorded successfully",
      data: acknowledgement,
    });
  } catch (error: any) {
    console.error("Error creating acknowledgement:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

/**
 * Get all acknowledgements for a specific employee
 */
export const getAcknowledgementsByEmployee = async (
  req: Request,
  res: Response
) => {
  try {
    const { employeeId } = req.params;

    const acknowledgements = await prisma.complaintAcknowledgement.findMany({
      where: { employeeId: Number(employeeId) },
      include: {
        grievance: { select: { id: true, title: true, status: true, createdAt: true } },
        poshCase: { select: { id: true, status: true, createdAt: true } },
      },
      orderBy: { acknowledgedAt: "desc" },
    });

    res.json({ data: acknowledgements });
  } catch (error: any) {
    console.error("Error fetching acknowledgements:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

/**
 * Check if an employee has already acknowledged a specific complaint
 */
export const checkAcknowledgement = async (req: Request, res: Response) => {
  try {
    const { grievanceId, poshCaseId } = req.query;
    const employeeId = callerId(req);

    if (!employeeId) {
      return res.status(403).json({ message: "Forbidden" });
    }

    const ack = await prisma.complaintAcknowledgement.findFirst({
      where: {
        employeeId: Number(employeeId),
        ...(grievanceId ? { grievanceId: Number(grievanceId) } : {}),
        ...(poshCaseId ? { poshCaseId: Number(poshCaseId) } : {}),
      },
    });

    res.json({ acknowledged: !!ack });
  } catch (error: any) {
    console.error("Error checking acknowledgement:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

export const getUnacknowledgedComplaints = async (req: Request, res: Response) => {
  try {
    // Always the caller's own queue; the :employeeId in the path is ignored
    // (it let anyone pull every open case by passing an HR employee's id).
    const employeeId = callerId(req);
    if (!employeeId) return res.status(403).json({ message: "Forbidden" });

    // Cases this caller handles: those bound to a committee they actively sit
    // on, plus — for HR department staff — cases with no committee. Before,
    // every HR employee was shown every grievance and every POSH case.
    const me = await prisma.employee.findUnique({ where: { id: employeeId }, select: { departmentId: true } });
    const memberships = await (prisma as any).committeeMember.findMany({
      where: { employeeId, isActive: true },
      select: { committeeId: true },
    });
    const myCommitteeIds: number[] = memberships.map((m: any) => Number(m.committeeId));
    const isHrDept = me?.departmentId === 1;
    if (!isHrDept && myCommitteeIds.length === 0) {
      return res.json({ grievances: [], poshCases: [] });
    }
    const handledScope: any[] = [
      ...(myCommitteeIds.length ? [{ committeeId: { in: myCommitteeIds } }] : []),
      ...(isHrDept ? [{ committeeId: null }] : []),
    ];

    // Step 2️⃣: Fetch already acknowledged complaint IDs
    const acknowledgements = await prisma.complaintAcknowledgement.findMany({
      where: { employeeId },
      select: { grievanceId: true, poshCaseId: true },
    });

    const acknowledgedGrievanceIds = acknowledgements
      .filter(a => a.grievanceId)
      .map(a => a.grievanceId!);

    const acknowledgedPoshIds = acknowledgements
      .filter(a => a.poshCaseId)
      .map(a => a.poshCaseId!);

    // Step 3️⃣: Find all grievances and POSH cases not yet acknowledged
    const grievances = await prisma.grievance.findMany({
      where: {
        NOT: { id: { in: acknowledgedGrievanceIds } },
        OR: handledScope,
      },
      include: { employee: NAME_SELECT },
      orderBy: { createdAt: "desc" },
    });

    const poshCases = await prisma.poshCase.findMany({
      where: {
        NOT: { id: { in: acknowledgedPoshIds } },
        OR: handledScope,
        // A party to a case never acknowledges it as a handler.
        complainantId: { not: employeeId },
        accusedId: { not: employeeId },
      },
      include: {
        complainant: NAME_SELECT,
        accused: NAME_SELECT,
      },
      orderBy: { createdAt: "desc" },
    });

    return res.json({ grievances, poshCases });
  } catch (err: any) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
};

/**
 * GET /api/grievance/:id/committee-acks — committee acknowledgement progress.
 * Returns: { committee, members:[{ member, acknowledged, acknowledgedAt }],
 *           acknowledgedCount, totalMembers, allAcknowledged }
 * Used by the case-detail UI to show "3 of 5 members have acknowledged" + the
 * roster with a per-row checkmark. Only INTERNAL members (linked to an
 * Employee) are tracked — externals acknowledge out-of-band today.
 */
export const getGrievanceCommitteeAcks = async (req: Request, res: Response) => {
  if (!(await canHandleGrievance(req, Number(req.params.id)))) {
    return res.status(403).json({ message: "Forbidden" });
  }
  return getCaseCommitteeAcks(res, { grievanceId: Number(req.params.id) });
};
export const getPoshCommitteeAcks = async (req: Request, res: Response) => {
  return getCaseCommitteeAcks(res, { poshCaseId: Number(req.params.id) });
};

async function getCaseCommitteeAcks(
  res: Response,
  caseRef: { grievanceId?: number; poshCaseId?: number },
) {
  try {
    // Resolve the case → its committee
    let committeeId: number | null = null;
    if (caseRef.grievanceId) {
      const g = await prisma.grievance.findUnique({ where: { id: caseRef.grievanceId }, select: { committeeId: true } });
      if (!g) return res.status(404).json({ error: "Grievance not found" });
      committeeId = g.committeeId;
    } else if (caseRef.poshCaseId) {
      const p = await prisma.poshCase.findUnique({ where: { id: caseRef.poshCaseId }, select: { committeeId: true } });
      if (!p) return res.status(404).json({ error: "POSH case not found" });
      committeeId = p.committeeId;
    }

    if (!committeeId) {
      return res.json({
        committee: null,
        members: [],
        acknowledgedCount: 0,
        totalMembers: 0,
        allAcknowledged: false,
      });
    }

    const [committee, acks] = await Promise.all([
      (prisma as any).committee.findUnique({
        where: { id: committeeId },
        include: {
          members: {
            where: { isActive: true },
            include: {
              employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, gender: true } },
            },
          },
        },
      }),
      prisma.complaintAcknowledgement.findMany({
        where: {
          ...(caseRef.grievanceId ? { grievanceId: caseRef.grievanceId } : {}),
          ...(caseRef.poshCaseId  ? { poshCaseId:  caseRef.poshCaseId  } : {}),
        },
        select: { employeeId: true, acknowledgedAt: true },
      }),
    ]);

    const ackMap = new Map<number, Date>();
    for (const a of acks) ackMap.set(a.employeeId, a.acknowledgedAt);

    // We track ack status only for internal members (externals don't have
    // employee accounts to record acks against).
    const internal = (committee?.members ?? []).filter((m: any) => m.employeeId);
    const memberStatuses = internal.map((m: any) => ({
      memberId: m.id,
      employeeId: m.employeeId,
      role: m.role,
      name: m.employee ? `${m.employee.firstName} ${m.employee.lastName}` : null,
      employeeCode: m.employee?.employeeCode ?? null,
      gender: m.employee?.gender ?? null,
      acknowledged: ackMap.has(m.employeeId),
      acknowledgedAt: ackMap.get(m.employeeId) ?? null,
    }));

    const acknowledgedCount = memberStatuses.filter((x: any) => x.acknowledged).length;

    return res.json({
      committee: committee ? {
        id: committee.id, name: committee.name, type: committee.type,
        termStart: committee.termStart, termEnd: committee.termEnd,
      } : null,
      members: memberStatuses,
      externalMemberCount: (committee?.members ?? []).filter((m: any) => !m.employeeId).length,
      acknowledgedCount,
      totalMembers: memberStatuses.length,
      allAcknowledged: memberStatuses.length > 0 && acknowledgedCount === memberStatuses.length,
    });
  } catch (err: any) {
    console.error("getCaseCommitteeAcks error:", err);
    return res.status(500).json({ error: err?.message || "Failed" });
  }
}