// ─────────────────────────────────────────────────────────────────────────────
//  Comp-off requests — two-stage approval before anything is credited.
//
//  Until now a comp-off credit appeared on its own the moment someone punched in
//  on a holiday or week-off. Nobody sanctioned it, so every disputed balance
//  turned into an argument about whether the system had invented the credit.
//
//  The lifecycle:
//    worked a full shift on a holiday/week-off  → PENDING_MANAGER
//    reporting manager approves                 → PENDING_CONFIRMATION
//    the same manager confirms the day was worked → PENDING_HR
//    HR approves                                → APPROVED + CompOffCredit issued
//    any of them rejects                        → REJECTED (no credit, ever)
//
//  The credit is created ONLY at HR approval, and expires
//  COMP_OFF_VALIDITY_DAYS after the day that was worked — not after approval, so
//  a slow approval cannot silently stretch the entitlement.
// ─────────────────────────────────────────────────────────────────────────────

import { Response } from "express";
import { prisma } from "../../lib/prisma";
import { AuthenticatedRequest } from "../../middleware/authMiddleware";
import { currentEmployeeId } from "../../lib/currentUser";
import { createNotification } from "../notifications/notifications.controller";
import {
  MAX_COMP_OFF_PER_MONTH,
  compOffExpiryFor,
  compOffMonthUsage,
  getShiftMinutes,
  isHoliday,
  isWeeklyOff,
  workedMinutesOf,
} from "../../services/comOff.service";
import { normalizeAttendanceStatus } from "../../lib/attendanceStatus";

/** HR is department 1, matching how the appraisal module routes HR notifications. */
const HR_DEPARTMENT_ID = 1;

const fmt = (d: Date) => new Date(d).toLocaleDateString("en-IN");

function dayOf(raw: unknown): Date {
  const d = new Date(String(raw));
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Re-exported so existing callers keep working; the rule lives in the service. */
export const expiryFor = compOffExpiryFor;

async function notifyHr(message: string, title: string) {
  const hr = await prisma.employee.findMany({
    where: { departmentId: HR_DEPARTMENT_ID, employmentStatus: "ACTIVE" },
    select: { id: true },
  });
  for (const h of hr) {
    await createNotification(h.id, message, title).catch(() => undefined);
  }
}

const employeeCard = {
  select: { id: true, firstName: true, lastName: true, employeeCode: true, Department: { select: { name: true } } },
};

/**
 * Stages one and two belong to the reporting manager. Without this check they
 * collapse into one and the module is decoration.
 *
 * Returns an error message when the caller may not act, null when they may.
 */
async function managerBlock(request: { employeeId: number; managerId: number | null }, managerId: number | null) {
  if (!managerId) return "Unauthorized";

  // Self-approval stays shut even where someone is their own reportingManager
  // in the directory — that is a data error, not an authorisation.
  if (request.employeeId === managerId) {
    return "You cannot decide your own comp-off claim.";
  }

  const employee = await prisma.employee.findUnique({
    where: { id: request.employeeId },
    select: { reportingManager: true },
  });

  if (request.managerId === managerId || employee?.reportingManager === managerId) return null;

  return employee?.reportingManager || request.managerId
    ? "Only this employee's reporting manager can act on their comp-off."
    : "This employee has no reporting manager set — HR must assign one before the comp-off can be approved.";
}

/**
 * GET /api/comp-off/requests/my
 * The employee's own claims, whatever their state.
 */
export const listMyCompOffRequests = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = currentEmployeeId(req);
    if (!employeeId) return res.status(401).json({ error: "Unauthorized" });

    // The month's allowance travels with the claims so the page never has to
    // reconstruct a rule the server enforces — and because credits granted
    // directly by HR count toward it, which the client cannot see on its own.
    const anchor = req.query.month ? dayOf(String(req.query.month)) : new Date();
    const [rows, usage] = await Promise.all([
      prisma.compOffRequest.findMany({
        where: { employeeId },
        orderBy: { workDate: "desc" },
        take: 100,
      }),
      compOffMonthUsage(employeeId, anchor),
    ]);

    return res.json({
      maxPerMonth: MAX_COMP_OFF_PER_MONTH,
      month: {
        start: usage.monthStart,
        end: usage.monthEnd,
        used: usage.used,
        remaining: usage.remaining,
      },
      requests: rows,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/comp-off/requests/pending
 * The reporting manager's queue.
 */
export const listPendingForManager = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const managerId = currentEmployeeId(req);
    if (!managerId) return res.status(401).json({ error: "Unauthorized" });

    // Direct reports, plus anything explicitly routed to this manager — an
    // employee's reportingManager can change after the request was raised.
    const reports = await prisma.employee.findMany({
      where: { reportingManager: managerId },
      select: { id: true },
    });
    const reportIds = reports.map(r => r.id);

    const scope = {
      OR: [
        { managerId },
        ...(reportIds.length ? [{ employeeId: { in: reportIds } }] : []),
      ],
    };

    // Two questions, two lists: may this claim stand, and was the day actually
    // worked. Returned together so the page can render both without a second
    // round trip; the array stays first for callers that only want stage one.
    const [awaitingApproval, awaitingConfirmation] = await Promise.all([
      prisma.compOffRequest.findMany({
        where: { ...scope, status: "PENDING_MANAGER" },
        include: { employee: employeeCard },
        orderBy: { workDate: "asc" },
      }),
      prisma.compOffRequest.findMany({
        where: { ...scope, status: "PENDING_CONFIRMATION" },
        include: { employee: employeeCard },
        orderBy: { workDate: "asc" },
      }),
    ]);

    return res.json({
      awaitingApproval,
      awaitingConfirmation,
      counts: {
        awaitingApproval: awaitingApproval.length,
        awaitingConfirmation: awaitingConfirmation.length,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/comp-off/requests/hr-pending
 * HR's queue — only what a manager has already sanctioned.
 */
export const listPendingForHr = async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const rows = await prisma.compOffRequest.findMany({
      where: { status: "PENDING_HR" },
      include: { employee: employeeCard },
      orderBy: { workDate: "asc" },
    });
    return res.json(rows);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/comp-off/requests
 * Everything, for the HR overview grid. ?status= filters to one state.
 */
export const listAllCompOffRequests = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { status, employeeId } = req.query;
    const where: any = {};
    if (status) where.status = String(status);
    if (employeeId) where.employeeId = Number(employeeId);

    const rows = await prisma.compOffRequest.findMany({
      where,
      include: { employee: employeeCard },
      orderBy: { workDate: "desc" },
      take: 500,
    });
    return res.json(rows);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * POST /api/comp-off/requests
 * HR raises a claim the punch data missed (biometric outage, field work).
 * Detection normally does this by itself.
 */
export const createCompOffRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const raisedBy = currentEmployeeId(req);
    const { employeeId, workDate, reason } = req.body;

    if (!employeeId || !workDate) {
      return res.status(400).json({ error: "employeeId and workDate are required" });
    }

    const date = dayOf(workDate);

    const [dupRequest, dupCredit] = await Promise.all([
      prisma.compOffRequest.findFirst({ where: { employeeId: Number(employeeId), workDate: date } }),
      prisma.compOffCredit.findFirst({ where: { employeeId: Number(employeeId), workDate: date } }),
    ]);
    if (dupRequest) {
      return res.status(409).json({
        error: `A comp-off request for ${fmt(date)} already exists (status: ${dupRequest.status}).`,
      });
    }
    if (dupCredit) {
      return res.status(409).json({ error: `A comp-off credit for ${fmt(date)} already exists.` });
    }

    const employee = await prisma.employee.findUnique({
      where: { id: Number(employeeId) },
      select: { firstName: true, lastName: true, reportingManager: true },
    });
    if (!employee) return res.status(404).json({ error: "Employee not found" });

    // Record what was worked when the punches are there; HR-raised claims are
    // allowed without them, since the usual reason for raising one by hand is
    // that the punch never landed.
    const attendance = await prisma.attendance.findFirst({
      where: { employeeId: Number(employeeId), date },
      select: { checkIn: true, checkOut: true },
    });
    const worked = attendance?.checkIn && attendance?.checkOut
      ? Math.round((attendance.checkOut.getTime() - attendance.checkIn.getTime()) / 60000)
      : null;

    const created = await prisma.compOffRequest.create({
      data: {
        employeeId: Number(employeeId),
        workDate: date,
        source: "HR",
        workedMinutes: worked,
        shiftMinutes: await getShiftMinutes(Number(employeeId), date),
        reason: reason ? String(reason) : null,
        status: "PENDING_MANAGER",
        managerId: employee.reportingManager ?? null,
      },
    });

    if (employee.reportingManager) {
      await createNotification(
        employee.reportingManager,
        `HR raised a comp-off request for ${employee.firstName} ${employee.lastName} for ${fmt(date)}. ` +
        `It needs your approval.`,
        "Comp-off request",
      ).catch(() => undefined);
    }

    console.log(`[comp-off] request #${created.id} raised by employee ${raisedBy ?? "?"} for ${employeeId}`);
    return res.status(201).json(created);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * POST /api/comp-off/requests/mine
 * Body: { workDate, reason }
 *
 * The employee's own claim, held to exactly the same eligibility rule as the
 * automatic detector.
 *
 * Detection runs on every biometric sync and mobile punch, so a day that passes
 * the rule usually already has a request and this will refuse it as a duplicate.
 * What it catches is the days detection never ran for: attendance written by the
 * HR-correction or force-present paths, a holiday added to the calendar after
 * the fact, a rotational roster approved late, or a detector run that threw and
 * was swallowed.
 */
export const createMyCompOffRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = currentEmployeeId(req);
    if (!employeeId) return res.status(401).json({ error: "Unauthorized" });

    const { workDate, reason } = req.body;
    if (!workDate) return res.status(400).json({ error: "workDate is required" });
    if (!reason?.trim()) {
      return res.status(400).json({
        error: "Say what you worked on — it is what your manager approves against.",
      });
    }

    const date = dayOf(workDate);
    if (date.getTime() > Date.now()) {
      return res.status(400).json({
        error: "Comp-off is claimed for a day you have already worked, not a future one.",
      });
    }

    const [dupRequest, dupCredit] = await Promise.all([
      prisma.compOffRequest.findFirst({ where: { employeeId, workDate: date } }),
      prisma.compOffCredit.findFirst({ where: { employeeId, workDate: date } }),
    ]);
    if (dupRequest) {
      return res.status(409).json({
        error: `You already have a comp-off request for ${fmt(date)} (status: ${dupRequest.status}).`,
      });
    }
    if (dupCredit) {
      return res.status(409).json({ error: `A comp-off credit for ${fmt(date)} already exists.` });
    }

    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { firstName: true, lastName: true, reportingManager: true },
    });
    if (!employee) return res.status(404).json({ error: "Employee not found" });
    if (!employee.reportingManager) {
      return res.status(400).json({
        error: "You have no reporting manager set, so there is nobody to approve this. Ask HR to assign one.",
      });
    }

    // ── Eligibility ─────────────────────────────────────────────────────────
    // The same rule the automatic detector applies, imported rather than
    // restated so the two can never drift: present on the day, the day was a
    // mandatory holiday or your week-off, the day is closed, and you worked the
    // shift. A self-claim exists for days detection never saw — attendance
    // written by the HR-correction path, a holiday added to the calendar after
    // the fact, a roster approved late — not to lower the bar.
    //
    // Each refusal says which check failed. One flat "not eligible" is what
    // turns this into a phone call to HR.
    const attendance = await prisma.attendance.findFirst({
      where: { employeeId, date },
      select: { status: true, checkIn: true, checkOut: true },
    });
    if (!attendance) {
      return res.status(400).json({
        error: `No attendance is recorded for you on ${fmt(date)}, so there is nothing to compensate. ` +
               `If you worked and the punch never landed, ask HR to raise it for you.`,
      });
    }

    const status = normalizeAttendanceStatus(attendance.status);
    if (status !== "PRESENT") {
      return res.status(400).json({
        error: `You are marked ${status ? status.toLowerCase().replace(/_/g, " ") : "not present"} on ${fmt(date)}. ` +
               `A comp-off is earned by working the day.`,
      });
    }

    const [holiday, weeklyOff] = await Promise.all([
      isHoliday(date),
      isWeeklyOff(employeeId, date),
    ]);
    if (!holiday && !weeklyOff) {
      return res.status(400).json({
        error: `${fmt(date)} was a normal working day for you, not a holiday or your week-off, ` +
               `so it does not earn a comp-off.`,
      });
    }

    const worked = workedMinutesOf(attendance);
    if (worked === null) {
      return res.status(400).json({
        error: `Your ${fmt(date)} has no check-out recorded, so the hours worked cannot be measured. ` +
               `Ask HR to correct the punch first.`,
      });
    }

    const shiftMinutes = await getShiftMinutes(employeeId, date);
    if (shiftMinutes === null) {
      return res.status(400).json({
        error: `No shift is assigned to you for ${fmt(date)}, so there is nothing to measure the day against. ` +
               `Ask HR to set one.`,
      });
    }

    if (worked < shiftMinutes) {
      return res.status(400).json({
        error: `You worked ${(worked / 60).toFixed(1)}h of your ${(shiftMinutes / 60).toFixed(1)}h shift on ` +
               `${fmt(date)}. A comp-off is earned by working the full shift.`,
      });
    }

    // Monthly entitlement. Naming the days that consumed it matters — most of
    // the time the culprit is a claim detection raised automatically, which the
    // employee never filed and may not know about.
    const usage = await compOffMonthUsage(employeeId, date);
    if (usage.remaining <= 0) {
      const spent = [
        ...usage.requests.map(r => `${fmt(r.workDate)} (${r.status === "APPROVED" ? "credited" : "in progress"})`),
        ...usage.standaloneCredits.map(c => `${fmt(c.workDate)} (credited${c.isManualGrant ? " by HR" : ""})`),
      ].join(", ");

      return res.status(400).json({
        error:
          `You have already used ${usage.used} of your ${MAX_COMP_OFF_PER_MONTH} comp-offs for ` +
          `${usage.monthStart.toLocaleDateString("en-IN", { month: "long", year: "numeric" })}` +
          (spent ? `: ${spent}. ` : ". ") +
          `If this was an emergency, ask HR to grant it directly.`,
        usedThisMonth: usage.used,
        maxPerMonth: MAX_COMP_OFF_PER_MONTH,
      });
    }

    const created = await prisma.compOffRequest.create({
      data: {
        employeeId,
        workDate: date,
        source: "EMPLOYEE_REQUEST",
        // Same label a detected claim carries, so an approver reads one
        // vocabulary rather than guessing what "self-claimed" qualified as.
        qualifier: holiday ? "HOLIDAY" : "WEEK_OFF",
        workedMinutes: worked,
        shiftMinutes,
        reason: String(reason).trim(),
        status: "PENDING_MANAGER",
        managerId: employee.reportingManager,
      },
    });

    await createNotification(
      employee.reportingManager,
      `${employee.firstName} ${employee.lastName} claimed a comp-off for ${fmt(date)}: ` +
      `${String(reason).trim().slice(0, 80)}`,
      "Comp-off request",
    ).catch(() => undefined);

    return res.status(201).json(created);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * PATCH /api/comp-off/requests/:id/manager-decide
 * Body: { approve: boolean, note?: string }
 */
export const managerDecideCompOff = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const managerId = currentEmployeeId(req);
    if (!managerId) return res.status(401).json({ error: "Unauthorized" });

    const id = Number(req.params.id);
    const approve = req.body?.approve !== false;
    const note = req.body?.note ? String(req.body.note) : null;

    const request = await prisma.compOffRequest.findUnique({
      where: { id },
      include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
    });
    if (!request) return res.status(404).json({ error: "Comp-off request not found" });

    if (request.status !== "PENDING_MANAGER") {
      return res.status(409).json({
        error: `This request is already at ${request.status} and cannot be decided by a manager again.`,
      });
    }
    if (!approve && !note) {
      return res.status(400).json({ error: "Give a reason when rejecting a comp-off request" });
    }

    const blocked = await managerBlock(request, managerId);
    if (blocked) return res.status(403).json({ error: blocked });

    // Approval no longer hands straight to HR: the manager still has to confirm
    // the day was actually worked. Approving the claim and confirming the work
    // are two different statements, and only the second one should be able to
    // put a credit into someone's balance.
    const updated = await prisma.compOffRequest.update({
      where: { id },
      data: {
        status: approve ? "PENDING_CONFIRMATION" : "REJECTED",
        managerStatus: approve ? "APPROVED" : "REJECTED",
        managerId,
        managerDecidedAt: new Date(),
        managerNote: note,
      },
    });

    if (approve) {
      await createNotification(
        request.employeeId,
        `Your manager approved your comp-off claim for ${fmt(request.workDate)}. ` +
        `They will confirm the day was worked, then HR issues the credit.`,
        "Comp-off approved by manager",
      ).catch(() => undefined);
    } else {
      await createNotification(
        request.employeeId,
        `Your manager rejected your comp-off for ${fmt(request.workDate)}: ${note}`,
        "Comp-off rejected",
      ).catch(() => undefined);
    }

    return res.json(updated);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * PATCH /api/comp-off/requests/:id/confirm
 * Body: { worked: boolean, workedMinutes?: number, qualifier?: string, note?: string }
 *
 * Stage two. Approval said the claim was reasonable; this says the day was
 * actually worked, and on what basis. Only a confirmed claim reaches HR, so a
 * credit can never be issued off an approval nobody ever checked.
 *
 * Confirming "not worked" rejects the claim outright — there is no half state
 * to keep, unlike overtime where the row still has to carry a zeroed figure.
 */
export const confirmCompOff = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const managerId = currentEmployeeId(req);
    if (!managerId) return res.status(401).json({ error: "Unauthorized" });

    const id = Number(req.params.id);
    const worked = req.body?.worked !== false;
    const note = req.body?.note ? String(req.body.note) : null;

    const request = await prisma.compOffRequest.findUnique({
      where: { id },
      include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
    });
    if (!request) return res.status(404).json({ error: "Comp-off request not found" });

    if (request.status !== "PENDING_CONFIRMATION") {
      return res.status(409).json({
        error: request.status === "PENDING_MANAGER"
          ? "Approve the claim before confirming it."
          : `This request is already at ${request.status} and cannot be confirmed.`,
      });
    }
    if (!worked && !note) {
      return res.status(400).json({
        error: "Explain why the day was not worked — this rejects the claim.",
      });
    }

    const blocked = await managerBlock(request, managerId);
    if (blocked) return res.status(403).json({ error: blocked });

    const now = new Date();
    const who = `${request.employee.firstName} ${request.employee.lastName} (${request.employee.employeeCode})`;

    if (!worked) {
      const rejected = await prisma.compOffRequest.update({
        where: { id },
        data: {
          status: "REJECTED",
          confirmedBy: managerId,
          confirmedAt: now,
          confirmNote: note,
        },
      });
      await createNotification(
        request.employeeId,
        `Your comp-off for ${fmt(request.workDate)} was not confirmed and will not be credited: ${note}`,
        "Comp-off not confirmed",
      ).catch(() => undefined);
      return res.json(rejected);
    }

    // The manager may correct what was worked — the punch is evidence, not the
    // last word, and an HR-raised claim often has no punch at all.
    const minutes = Number(req.body?.workedMinutes);
    const workedMinutes = Number.isFinite(minutes) && minutes > 0
      ? Math.round(minutes)
      : request.workedMinutes;

    const updated = await prisma.compOffRequest.update({
      where: { id },
      data: {
        status: "PENDING_HR",
        workedMinutes,
        qualifier: req.body?.qualifier ? String(req.body.qualifier) : request.qualifier,
        confirmedBy: managerId,
        confirmedAt: now,
        confirmNote: note,
      },
    });

    await notifyHr(
      `${who} has a confirmed comp-off for ${fmt(request.workDate)} awaiting HR approval.`,
      "Comp-off request",
    );
    await createNotification(
      request.employeeId,
      `Your manager confirmed you worked ${fmt(request.workDate)}. It is now with HR for the credit.`,
      "Comp-off confirmed",
    ).catch(() => undefined);

    return res.json(updated);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * PATCH /api/comp-off/requests/:id/hr-decide
 * Body: { approve: boolean, note?: string }
 * The only path that issues a CompOffCredit.
 */
export const hrDecideCompOff = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const hrId = currentEmployeeId(req);
    if (!hrId) return res.status(401).json({ error: "Unauthorized" });

    const id = Number(req.params.id);
    const approve = req.body?.approve !== false;
    const note = req.body?.note ? String(req.body.note) : null;

    const request = await prisma.compOffRequest.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ error: "Comp-off request not found" });

    if (request.status !== "PENDING_HR") {
      return res.status(409).json({
        error: request.status === "PENDING_MANAGER"
          ? "The reporting manager has not approved this request yet."
          : request.status === "PENDING_CONFIRMATION"
            ? "The manager has not confirmed the day was worked yet."
            : `This request is already ${request.status} and cannot be decided again.`,
      });
    }
    if (!approve && !note) {
      return res.status(400).json({ error: "Give a reason when rejecting a comp-off request" });
    }

    // Re-check the entitlement at the moment the credit is issued. Two claims
    // can each be under the cap when raised and still breach it together if
    // both are approved, and this is the only place a credit appears.
    if (approve) {
      const usage = await compOffMonthUsage(request.employeeId, request.workDate);
      // This request is itself inside `used`, so the breach is anything beyond.
      if (usage.used > MAX_COMP_OFF_PER_MONTH) {
        return res.status(409).json({
          error:
            `This would be comp-off ${usage.used} of ${MAX_COMP_OFF_PER_MONTH} allowed for ` +
            `${usage.monthStart.toLocaleDateString("en-IN", { month: "long", year: "numeric" })}. ` +
            `Reject it, or grant it directly under HR Manual Entries if it is an emergency.`,
          usedThisMonth: usage.used,
          maxPerMonth: MAX_COMP_OFF_PER_MONTH,
        });
      }
    }

    if (!approve) {
      const rejected = await prisma.compOffRequest.update({
        where: { id },
        data: { status: "REJECTED", hrStatus: "REJECTED", hrId, hrDecidedAt: new Date(), hrNote: note },
      });
      await createNotification(
        request.employeeId,
        `HR rejected your comp-off for ${fmt(request.workDate)}: ${note}`,
        "Comp-off rejected",
      ).catch(() => undefined);
      return res.json(rejected);
    }

    const expiryDate = expiryFor(request.workDate);

    // Credit and approval land together — a request marked APPROVED with no
    // credit behind it is exactly the inconsistency this module exists to stop.
    const { updated, credit } = await prisma.$transaction(async tx => {
      const credit = await tx.compOffCredit.create({
        data: {
          employeeId: request.employeeId,
          workDate: request.workDate,
          expiryDate,
          requestId: request.id,
          grantedBy: hrId,
          grantReason: note ?? `Approved comp-off for ${fmt(request.workDate)}`,
        },
      });

      const updated = await tx.compOffRequest.update({
        where: { id },
        data: {
          status: "APPROVED",
          hrStatus: "APPROVED",
          hrId,
          hrDecidedAt: new Date(),
          hrNote: note,
          creditId: credit.id,
        },
      });

      return { updated, credit };
    }, { maxWait: 10000, timeout: 20000 });

    await createNotification(
      request.employeeId,
      `Your comp-off for ${fmt(request.workDate)} is approved and credited. ` +
      `Use it on or before ${fmt(expiryDate)} — it expires after that.`,
      "Comp-off credited",
    ).catch(() => undefined);

    return res.json({ ...updated, credit });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};

/**
 * DELETE /api/comp-off/requests/:id
 * The employee withdraws their own claim, before anyone has acted on it.
 */
export const withdrawCompOffRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = currentEmployeeId(req);
    const id = Number(req.params.id);

    const request = await prisma.compOffRequest.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ error: "Comp-off request not found" });
    if (request.employeeId !== employeeId) {
      return res.status(403).json({ error: "You can only withdraw your own comp-off request" });
    }
    if (request.status !== "PENDING_MANAGER") {
      return res.status(409).json({ error: `This request is already ${request.status} and cannot be withdrawn.` });
    }

    const updated = await prisma.compOffRequest.update({
      where: { id },
      data: { status: "WITHDRAWN" },
    });
    return res.json(updated);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
};
