// ─────────────────────────────────────────────────────────────────────────────
//  Employee-raised overtime requests.
//
//  Until now overtime could only appear two ways: derived automatically from a
//  late check-out, or keyed in by HR. An employee could not say "I need to stay
//  back to finish X" and have it sanctioned in advance, and nobody ever
//  confirmed the work the overtime was claimed for actually got done.
//
//  The lifecycle:
//    employee raises (states the task)  → REQUESTED
//    manager approves / rejects         → APPROVED | REJECTED
//    work happens, actual minutes logged
//    manager acknowledges the outcome   → taskCompleted true / false
//
//  Approval sanctions the HOURS. Acknowledgement confirms the WORK. They are
//  deliberately separate: an approved-but-never-acknowledged claim is exactly
//  the pattern an overtime audit looks for.
// ─────────────────────────────────────────────────────────────────────────────

import { Response } from 'express';
import { prisma } from '../../lib/prisma';
import { AuthenticatedRequest } from '../../middleware/authMiddleware';
import { currentEmployeeId } from '../../lib/currentUser';
import { createNotification } from '../notifications/notifications.controller';
import { weekBlockFor, weekOffDateFor, isWeekOff } from '../../lib/workWeek';
import { config } from '../../config';

const p: any = prisma;

/**
 * Midnight of the given day, matching how OvertimeApproval.date is stored.
 *
 * Local midnight, not UTC — biometric.controller and hr-corrections both store
 * the OT day via `setHours(0,0,0,0)`. Building it with Date.UTC off local
 * date components produced a different instant (in IST, 00:00Z vs 18:30Z the
 * day before), so the @@unique([employeeId, date]) key never collided across
 * the two sources and the duplicate check below silently passed.
 */
function dayOf(raw: unknown): Date {
  const d = new Date(String(raw));
  d.setHours(0, 0, 0, 0);
  return d;
}

const MAX_OT_MINUTES_PER_DAY = 8 * 60;

/**
 * Overtime is capped at 4 hours per work week, counting EVERY source — a late
 * punch picked up automatically and an HR manual entry consume the allowance
 * just as a raised request does. It is a cap on hours worked, not on paperwork.
 *
 * The week is the Sunday-anchored Sun..Sat block the attendance calendar and
 * the shift roster already use; see lib/workWeek. The weekly cap binds well
 * before the per-day one, which stays as a sanity bound.
 */
const MAX_OT_MINUTES_PER_WEEK = 4 * 60;

/**
 * What a row has already committed of the week's allowance.
 *
 * For an employee request that has not been acknowledged yet, `minutes` is
 * still 0 and `expectedMinutes` is the figure in play — counting the 0 would
 * let someone stack requests until the first one is confirmed.
 */
function committedMinutes(row: any): number {
  if (row.source === 'EMPLOYEE_REQUEST' && row.taskCompleted !== true) {
    return row.expectedMinutes ?? 0;
  }
  return row.minutes ?? 0;
}

/**
 * Overtime already spoken for in the week containing `date`. Rejected rows and
 * work acknowledged as not completed release their hours back.
 */
async function weeklyOtUsage(employeeId: number, date: Date) {
  const block = weekBlockFor(date);

  const rows = await p.overtimeApproval.findMany({
    where: {
      employeeId,
      date: { gte: block.start, lte: block.end },
      status: { not: 'REJECTED' },
      // Null-safe: NOT(taskCompleted = false) is NULL for every row that has
      // not been acknowledged, so it would exclude the whole week.
      OR: [{ taskCompleted: null }, { taskCompleted: true }],
    },
    select: {
      date: true, minutes: true, expectedMinutes: true,
      source: true, status: true, taskCompleted: true,
    },
    orderBy: { date: 'asc' },
  });

  const usedMinutes = rows.reduce((sum: number, r: any) => sum + committedMinutes(r), 0);
  return { block, rows, usedMinutes };
}

/**
 * Tell HR there is something waiting. The whole department is notified, the
 * same way comp-off does it — the approver is whoever holds the permission,
 * not a named individual, so there is nobody more specific to address.
 */
async function notifyHr(message: string, title: string) {
  const hr = await prisma.employee.findMany({
    where: { departmentId: config.recruiting.hrDepartmentId, employmentStatus: 'ACTIVE' },
    select: { id: true },
  });
  for (const h of hr) {
    await createNotification(h.id, message, title).catch(() => undefined);
  }
}

/**
 * Stage one belongs to the reporting manager. Without this check any signed-in
 * employee can approve their own request — the routes carry no permission gate,
 * by design, because the relationship is what decides here (same shape as
 * managerDecideCompOff in comp-off-request.controller).
 *
 * Returns an error message when the caller may not act, null when they may.
 */
async function managerBlock(request: any, managerId: number | null): Promise<string | null> {
  if (!managerId) return 'Unauthorized';

  // Self-approval stays shut even if the employee is their own reportingManager
  // in the data — that is a directory error, not an authorisation.
  if (request.employeeId === managerId) {
    return 'You cannot decide your own overtime request.';
  }

  const employee = await prisma.employee.findUnique({
    where: { id: request.employeeId },
    select: { reportingManager: true },
  });

  if (request.managerId === managerId || employee?.reportingManager === managerId) return null;

  return employee?.reportingManager || request.managerId
    ? "Only this employee's reporting manager can act on their overtime."
    : 'This employee has no reporting manager set — HR must assign one before the overtime can be approved.';
}

/**
 * POST /api/overtime/requests
 * Employee raises a request. The task description is mandatory — overtime with
 * no stated purpose is what makes an OT budget unauditable.
 */
export const createOvertimeRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = currentEmployeeId(req);
    if (!employeeId) return res.status(401).json({ message: 'Unauthorized' });

    const { date, expectedMinutes, taskDescription } = req.body;

    if (!date) return res.status(400).json({ message: 'date is required' });
    if (!taskDescription?.trim()) {
      return res.status(400).json({
        message: 'Describe the task the overtime is for — it is what your manager approves against.',
      });
    }

    const minutes = Number(expectedMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      return res.status(400).json({ message: 'Enter the expected overtime in minutes' });
    }
    if (minutes > MAX_OT_MINUTES_PER_DAY) {
      return res.status(400).json({
        message: `Overtime cannot exceed ${MAX_OT_MINUTES_PER_DAY / 60} hours in a day. ` +
                 `Raise a second request for another day if the work spans one.`,
      });
    }

    const otDate = dayOf(date);

    // One row per employee per day is a hard constraint on the table, and it is
    // the right one — two competing claims for the same day is an argument, not
    // data.
    const existing = await p.overtimeApproval.findFirst({
      where: { employeeId, date: otDate },
    });
    if (existing) {
      return res.status(409).json({
        message: existing.source === 'EMPLOYEE_REQUEST'
          ? `You already have an overtime request for this date (status: ${existing.status}).`
          : 'Overtime is already recorded for this date, either automatically or by HR.',
        existing,
      });
    }

    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      select: { firstName: true, lastName: true, reportingManager: true, overtimeEnabled: true } as any,
    });

    // Respect the per-employee eligibility flag rather than letting anyone claim.
    // The column is nullable and defaults to false, so anything but an explicit
    // true is ineligible — `=== false` would have let every null row through.
    if ((employee as any)?.overtimeEnabled !== true) {
      return res.status(403).json({
        message: 'Overtime is not enabled for you. Speak to HR if that is wrong.',
      });
    }

    // Weekly ceiling, counting every source. Naming the days that consumed the
    // allowance matters: most of the time the culprit is an automatic late
    // punch the employee never filed anything for, and "you have 30 minutes
    // left" with no explanation is what generates the call to HR.
    const { usedMinutes, rows } = await weeklyOtUsage(employeeId, otDate);
    if (usedMinutes + minutes > MAX_OT_MINUTES_PER_WEEK) {
      const remaining = Math.max(0, MAX_OT_MINUTES_PER_WEEK - usedMinutes);
      const breakdown = rows
        .map((r: any) => {
          const label = new Date(r.date).toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short' });
          const mins = committedMinutes(r);
          const how = r.source === 'EMPLOYEE_REQUEST' ? 'requested'
            : r.source === 'MANUAL' ? 'entered by HR'
            : 'from your check-out';
          return `${label} ${(mins / 60).toFixed(1)}h (${how})`;
        })
        .join(', ');

      return res.status(400).json({
        message:
          `Overtime is capped at ${MAX_OT_MINUTES_PER_WEEK / 60} hours a week and you have ` +
          `${(remaining / 60).toFixed(1)}h left for this one. ` +
          (breakdown ? `Already counted: ${breakdown}.` : ''),
        weeklyCapMinutes: MAX_OT_MINUTES_PER_WEEK,
        usedMinutes,
        remainingMinutes: remaining,
      });
    }

    const created = await p.overtimeApproval.create({
      data: {
        employeeId,
        date: otDate,
        minutes: 0,                 // actual, filled once the work is done
        expectedMinutes: minutes,
        taskDescription: taskDescription.trim(),
        source: 'EMPLOYEE_REQUEST',
        status: 'REQUESTED',
        managerStatus: 'PENDING',
        managerId: (employee as any)?.reportingManager ?? null,
        requestedAt: new Date(),
      },
    });

    if ((employee as any)?.reportingManager) {
      await createNotification(
        (employee as any).reportingManager,
        `${employee?.firstName} ${employee?.lastName} requested ${(minutes / 60).toFixed(1)}h overtime ` +
        `on ${otDate.toISOString().slice(0, 10)} for: ${taskDescription.trim().slice(0, 80)}`,
        'Overtime request',
      ).catch(() => undefined);
    }

    res.status(201).json(created);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * GET /api/overtime/requests/my
 *
 * The employee's own requests, wrapped in everything the UI needs to decide
 * whether to offer the form at all and what is left to spend. Returning it here
 * rather than making the client stitch together an eligibility flag, a cap and
 * a usage count keeps the rules server-side, where they are enforced.
 *
 * `weekQuery` optionally moves the usage window (any date inside the wanted
 * week); it defaults to the current one.
 */
export const listMyOvertimeRequests = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = currentEmployeeId(req);
    if (!employeeId) return res.status(401).json({ message: 'Unauthorized' });

    const anchor = req.query.week ? dayOf(req.query.week) : new Date();

    const [rows, employee, usage] = await Promise.all([
      p.overtimeApproval.findMany({
        where: { employeeId },
        orderBy: { date: 'desc' },
        take: 100,
      }),
      prisma.employee.findUnique({
        where: { id: employeeId },
        select: { overtimeEnabled: true, reportingManager: true } as any,
      }),
      weeklyOtUsage(employeeId, anchor),
    ]);

    const weekOff = await weekOffDateFor(employeeId, usage.block);

    res.json({
      overtimeEnabled: (employee as any)?.overtimeEnabled === true,
      // Without one, a request has nobody to go to — the UI says so up front
      // rather than letting someone fill the form and fail on submit.
      hasReportingManager: !!(employee as any)?.reportingManager,
      maxMinutesPerDay: MAX_OT_MINUTES_PER_DAY,
      weeklyCapMinutes: MAX_OT_MINUTES_PER_WEEK,
      week: {
        start: usage.block.start,
        end: usage.block.end,
        weekOffDate: weekOff,
        usedMinutes: usage.usedMinutes,
        remainingMinutes: Math.max(0, MAX_OT_MINUTES_PER_WEEK - usage.usedMinutes),
      },
      requests: rows,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * GET /api/overtime/requests/pending
 * The manager's queue: requests awaiting approval, plus approved ones still
 * waiting for a completion acknowledgement.
 */
export const listPendingForManager = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const managerId = currentEmployeeId(req);
    if (!managerId) return res.status(401).json({ message: 'Unauthorized' });

    // Direct reports, plus anything explicitly routed to this manager.
    const reports = await prisma.employee.findMany({
      where: { reportingManager: managerId } as any,
      select: { id: true },
    });
    const reportIds = reports.map((r) => r.id);

    const scope = {
      OR: [
        { managerId },
        ...(reportIds.length ? [{ employeeId: { in: reportIds } }] : []),
      ],
    };

    // Both stages now sit at status REQUESTED, so managerStatus is what tells
    // them apart: PENDING is still the manager's to decide, APPROVED has moved
    // on to confirmation and then HR.
    const [awaitingApproval, awaitingAck] = await Promise.all([
      p.overtimeApproval.findMany({
        where: { ...scope, status: 'REQUESTED', managerStatus: 'PENDING' },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        },
        orderBy: { date: 'asc' },
      }),
      p.overtimeApproval.findMany({
        where: {
          ...scope,
          status: 'REQUESTED',
          managerStatus: 'APPROVED',
          source: 'EMPLOYEE_REQUEST',
          taskCompleted: null,
          // Only ask about days that have actually passed.
          date: { lte: new Date() },
        },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        },
        orderBy: { date: 'asc' },
      }),
    ]);

    // Overtime on a week-off is allowed, but the manager should be told: a
    // request to work a rest day is a different decision from a request to
    // stay late, and for a whole day worked the comp-off module is usually the
    // right instrument. Derived per row rather than stored — the shift roster
    // already knows, and a column here would just be a second copy that drifts
    // when the roster is edited.
    const withWeekOff = async (rows: any[]) =>
      Promise.all(rows.map(async (r) => ({
        ...r,
        onWeekOff: await isWeekOff(r.employeeId, new Date(r.date)),
      })));

    const [approvalRows, ackRows] = await Promise.all([
      withWeekOff(awaitingApproval),
      withWeekOff(awaitingAck),
    ]);

    res.json({
      awaitingApproval: approvalRows,
      awaitingAcknowledgement: ackRows,
      counts: {
        awaitingApproval: approvalRows.length,
        awaitingAcknowledgement: ackRows.length,
      },
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

/** PATCH /api/overtime/requests/:id/decide — manager approves or rejects. */
export const decideOvertimeRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const managerId = currentEmployeeId(req);
    const id = Number(req.params.id);
    const approve = req.body?.approve !== false;
    const reason = req.body?.reason ? String(req.body.reason) : null;

    const request = await p.overtimeApproval.findUnique({
      where: { id },
      include: { employee: { select: { firstName: true, lastName: true } } },
    });
    if (!request) return res.status(404).json({ message: 'Overtime request not found' });

    if (request.status !== 'REQUESTED') {
      return res.status(409).json({
        message: `This request is already ${request.status.toLowerCase()} and cannot be decided again.`,
      });
    }
    if (!approve && !reason) {
      return res.status(400).json({ message: 'Give a reason when rejecting a request' });
    }

    const blocked = await managerBlock(request, managerId);
    if (blocked) {
      return res.status(blocked === 'Unauthorized' ? 401 : 403).json({ message: blocked });
    }

    // Approving sanctions the hours the employee asked for, and nothing more:
    // `status` stays REQUESTED because it belongs to HR, who sign off last.
    // That is the same split the automatic flow uses — managerStatus is stage
    // one, status is stage two — so one row cannot be payable on a manager's
    // say-so alone. Actual minutes are set at acknowledgement.
    const updated = await p.overtimeApproval.update({
      where: { id },
      data: {
        status: approve ? 'REQUESTED' : 'REJECTED',
        managerStatus: approve ? 'APPROVED' : 'REJECTED',
        managerId: managerId ?? request.managerId,
        managerApprovedAt: new Date(),
        rejectionReason: approve ? null : reason,
      },
    });

    await createNotification(
      request.employeeId,
      approve
        ? `Your manager approved your overtime for ${new Date(request.date).toISOString().slice(0, 10)}. ` +
          `They will confirm the work afterwards, then HR signs off before it is paid.`
        : `Your overtime request for ${new Date(request.date).toISOString().slice(0, 10)} was rejected: ${reason}`,
      approve ? 'Overtime approved' : 'Overtime rejected',
    ).catch(() => undefined);

    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * PATCH /api/overtime/requests/:id/acknowledge
 * Manager confirms whether the work the overtime was claimed for actually got
 * done, and sets the actual minutes worked.
 *
 * Marking it not completed zeroes the payable minutes — the hours were
 * sanctioned for a task that did not land, so they are not paid.
 */
export const acknowledgeOvertimeTask = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const managerId = currentEmployeeId(req);
    const id = Number(req.params.id);
    const completed = req.body?.completed !== false;
    const note = req.body?.note ? String(req.body.note) : null;

    const request = await p.overtimeApproval.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Overtime request not found' });
    // Manager-approved and not yet at HR. `status` is no longer APPROVED at
    // this point — that is HR's word, and it comes after this step.
    if (request.managerStatus !== 'APPROVED' || request.status !== 'REQUESTED') {
      return res.status(409).json({
        message: request.status === 'REJECTED'
          ? 'This request was rejected and cannot be acknowledged.'
          : 'Only a manager-approved overtime request awaiting confirmation can be acknowledged.',
      });
    }
    if (!completed && !note) {
      return res.status(400).json({
        message: 'Explain why the task was not completed — this removes the overtime from payroll.',
      });
    }

    const blocked = await managerBlock(request, managerId);
    if (blocked) {
      return res.status(blocked === 'Unauthorized' ? 401 : 403).json({ message: blocked });
    }

    // Actual minutes: what the manager confirms, else what was asked for.
    // Capped like the request itself — acknowledgement is the point where the
    // payable figure is set, so an uncapped value here would walk straight past
    // the ceiling enforced at creation.
    const actual = Number(req.body?.actualMinutes);
    if (Number.isFinite(actual) && actual > MAX_OT_MINUTES_PER_DAY) {
      return res.status(400).json({
        message: `Overtime cannot exceed ${MAX_OT_MINUTES_PER_DAY / 60} hours in a day.`,
      });
    }
    const payableMinutes = completed
      ? (Number.isFinite(actual) && actual >= 0 ? Math.round(actual) : request.expectedMinutes ?? 0)
      : 0;

    const updated = await p.overtimeApproval.update({
      where: { id },
      data: {
        taskCompleted: completed,
        taskAckBy: managerId,
        taskAckAt: new Date(),
        taskAckNote: note,
        minutes: payableMinutes,
      },
    });

    const day = new Date(request.date).toISOString().slice(0, 10);

    await createNotification(
      request.employeeId,
      completed
        ? `Your manager confirmed your overtime on ${day} ` +
          `(${(payableMinutes / 60).toFixed(1)}h). It is now with HR for final approval.`
        : `Your overtime on ${day} was marked not completed and will not be paid: ${note}`,
      'Overtime acknowledgement',
    ).catch(() => undefined);

    // Work that did not land is dead here — there is nothing for HR to approve,
    // so they are only told about confirmed overtime.
    if (completed) {
      const employee = await prisma.employee.findUnique({
        where: { id: request.employeeId },
        select: { firstName: true, lastName: true, employeeCode: true },
      });
      await notifyHr(
        `${employee?.firstName} ${employee?.lastName} (${employee?.employeeCode ?? '—'}) has ` +
        `${(payableMinutes / 60).toFixed(1)}h overtime on ${day} confirmed by their manager — ` +
        `awaiting HR approval before it is paid.`,
        'Overtime awaiting HR approval',
      ).catch(() => undefined);
    }

    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * GET /api/overtime/requests/hr-pending
 * HR's queue: manager-approved, work confirmed, waiting on the final sign-off
 * that makes it payable.
 *
 * Not scoped to a reporting line — HR approves for the whole company, and the
 * route's permission is what decides who may see it. That means an HR employee
 * whose own manager IS the HR approver has one person clearing both stages,
 * which is accepted here the same way comp-off accepts it.
 */
export const listPendingForHr = async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const rows = await p.overtimeApproval.findMany({
      where: {
        source: 'EMPLOYEE_REQUEST',
        managerStatus: 'APPROVED',
        status: 'REQUESTED',
        taskCompleted: true,
      },
      include: {
        employee: {
          select: {
            id: true, firstName: true, lastName: true, employeeCode: true,
            Department: { select: { name: true } },
          },
        },
      },
      orderBy: { date: 'asc' },
    });

    const withWeekOff = await Promise.all(rows.map(async (r: any) => ({
      ...r,
      onWeekOff: await isWeekOff(r.employeeId, new Date(r.date)),
    })));

    res.json(withWeekOff);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

/**
 * PATCH /api/overtime/requests/:id/hr-decide
 * The last gate. Approving sets `status` to APPROVED, which is what payroll
 * reads — nothing an employee raised is payable before this point.
 */
export const hrDecideOvertimeRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const hrId = currentEmployeeId(req);
    if (!hrId) return res.status(401).json({ message: 'Unauthorized' });

    const id = Number(req.params.id);
    const approve = req.body?.approve !== false;
    const reason = req.body?.reason ? String(req.body.reason) : null;

    const request = await p.overtimeApproval.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Overtime request not found' });

    if (request.status !== 'REQUESTED' || request.managerStatus !== 'APPROVED') {
      return res.status(409).json({
        message: request.status === 'APPROVED'
          ? 'This overtime has already been approved by HR.'
          : request.status === 'REJECTED'
            ? 'This request was rejected and cannot be approved.'
            : 'The reporting manager has not approved this request yet.',
      });
    }
    if (request.taskCompleted !== true) {
      return res.status(409).json({
        message: 'The manager has not confirmed the work for this overtime yet.',
      });
    }
    if (!approve && !reason) {
      return res.status(400).json({ message: 'Give a reason when rejecting overtime' });
    }

    const now = new Date();
    const updated = await p.overtimeApproval.update({
      where: { id },
      data: {
        status: approve ? 'APPROVED' : 'REJECTED',
        approvedAt: approve ? now : null,
        hrDecidedBy: hrId,
        hrDecidedAt: now,
        rejectionReason: approve ? null : reason,
      },
    });

    const day = new Date(request.date).toISOString().slice(0, 10);
    await createNotification(
      request.employeeId,
      approve
        ? `HR approved your overtime on ${day} — ${((request.minutes ?? 0) / 60).toFixed(1)}h will be paid.`
        : `HR rejected your overtime on ${day}: ${reason}`,
      approve ? 'Overtime approved by HR' : 'Overtime rejected by HR',
    ).catch(() => undefined);

    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

/** DELETE /api/overtime/requests/:id — employee withdraws a pending request. */
export const withdrawOvertimeRequest = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const employeeId = currentEmployeeId(req);
    const id = Number(req.params.id);

    const request = await p.overtimeApproval.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Overtime request not found' });
    if (request.employeeId !== employeeId) {
      return res.status(403).json({ message: 'You can only withdraw your own requests' });
    }
    // status REQUESTED alone no longer means "untouched" — a manager-approved
    // request sits there too, waiting on confirmation and HR. Withdrawing one
    // of those would erase a decision that has already been made.
    if (request.status !== 'REQUESTED' || request.managerStatus !== 'PENDING') {
      return res.status(409).json({
        message: 'Only a request still awaiting your manager can be withdrawn.',
      });
    }

    await p.overtimeApproval.delete({ where: { id } });
    res.json({ message: 'Overtime request withdrawn' });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};
