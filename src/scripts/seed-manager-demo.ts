/**
 * Demo seed — fill the Manager / HOD dashboard with realistic data.
 *
 * Every panel on /manager-dashboard reads only rows belonging to the signed-in
 * manager's direct reports. A fresh database has none, so the screen renders
 * correctly but entirely empty. This writes a coherent month for ONE manager's
 * team so the dashboard can actually be shown.
 *
 * The team is resolved through lib/team.ts — the same helper the dashboard uses
 * — so whatever this seeds is exactly what the screen will read back.
 *
 * WHAT IT DEMONSTRATES
 *   • the two-tier approval hand-off: a leave for an in-charge-held employee
 *     shows in the IN-CHARGE's queue while `inChargeDecision` is PENDING, and
 *     moves to the HOD's queue only once the in-charge has approved. Both
 *     states are seeded, so the difference is visible on two logins.
 *   • a weekly score trend on the real 0–100 scale (manager-given, not self).
 *   • a mixed attendance month: present / late / absent / leave / permission.
 *
 * Everything written is tagged so it can be removed again:
 *   reasons and titles carry the `[SEED]` prefix, matching the convention the
 *   other demo seeds in this folder already use.
 *
 * Run (from hr-backend):
 *   npx ts-node src/scripts/seed-manager-demo.ts                 # DRY RUN — writes nothing
 *   npx ts-node src/scripts/seed-manager-demo.ts --apply
 *   npx ts-node src/scripts/seed-manager-demo.ts --manager=EMP002 --apply
 *   npx ts-node src/scripts/seed-manager-demo.ts --clear --apply  # remove what it wrote
 */

import "dotenv/config";
import { prisma } from "../lib/prisma";
import { getTeamScope } from "../lib/team";

const APPLY = process.argv.includes("--apply");
const CLEAR = process.argv.includes("--clear");
const MANAGER_CODE =
  process.argv.find((a) => a.startsWith("--manager="))?.split("=")[1] ?? "EMP002";

/** Tag on every row this script creates, so --clear can find them again. */
const TAG = "[SEED]";

// ── date helpers ────────────────────────────────────────────────────────────

/** Monday 00:00 IST of the week containing `d` — matches weekly-rating's istWeekStart. */
function istWeekStart(d: Date): Date {
  const ist = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const back = (ist.getDay() + 6) % 7;
  const mon = new Date(ist);
  mon.setDate(ist.getDate() - back);
  const pad = (n: number) => String(n).padStart(2, "0");
  return new Date(`${mon.getFullYear()}-${pad(mon.getMonth() + 1)}-${pad(mon.getDate())}T00:00:00+05:30`);
}

/** Midnight IST on the given day — the key Attendance.date is stored against. */
function dayStart(d: Date): Date {
  const ist = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  ist.setHours(0, 0, 0, 0);
  return ist;
}

function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

function at(day: Date, hour: number, minute: number): Date {
  const out = new Date(day);
  out.setHours(hour, minute, 0, 0);
  return out;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

// ── the shape of a seeded month ─────────────────────────────────────────────
// Index by day-of-month % pattern length. `null` = leave the day absent (no row
// at all is how a real absence looks; an explicit ABSENT row is how HR marks
// one, so both appear).
type DayPattern =
  | { status: "Present"; inMin: number; outMin: number }
  | { status: "ABSENT" }
  | { status: "LEAVE" }
  | { status: "PERMISSION"; inMin: number; outMin: number }
  | null;

const PATTERNS: DayPattern[] = [
  { status: "Present", inMin: -6, outMin: 10 },
  { status: "Present", inMin: 22, outMin: 4 },      // late in
  { status: "Present", inMin: -2, outMin: -35 },    // early out
  { status: "LEAVE" },
  { status: "Present", inMin: 3, outMin: 25 },
  { status: "ABSENT" },
  { status: "Present", inMin: -11, outMin: 40 },
  { status: "PERMISSION", inMin: 95, outMin: 6 },   // came in after a permission
  { status: "Present", inMin: 1, outMin: 15 },
  null,                                             // no row — unmarked
];

async function main() {
  console.log(
    CLEAR
      ? `── ${APPLY ? "CLEARING" : "DRY RUN — would clear"} seeded manager-dashboard demo data ──`
      : `── ${APPLY ? "SEEDING" : "DRY RUN — nothing will be written"} manager-dashboard demo data ──`,
  );

  const manager = await prisma.employee.findUnique({
    where: { employeeCode: MANAGER_CODE },
    select: { id: true, firstName: true, lastName: true, employeeCode: true, roleId: true },
  });
  if (!manager) {
    console.error(`No employee with employeeCode "${MANAGER_CODE}". Pass --manager=<code>.`);
    process.exit(1);
  }

  const scope = await getTeamScope(manager.id);
  if (scope.isEmpty) {
    console.error(
      `${manager.firstName} ${manager.lastName} (${manager.employeeCode}) has no direct reports.\n` +
        `Set inchargeId or reportingManager on some employees first — there is nothing for the dashboard to show.`,
    );
    process.exit(1);
  }

  console.log(`Manager: ${manager.firstName} ${manager.lastName} (${manager.employeeCode}, emp ${manager.id})`);
  console.log(`Team (${scope.employeeIds.length}):`);
  for (const m of scope.members) {
    console.log(`   ${m.id.toString().padStart(4)}  ${m.name.padEnd(20)} ${m.relation}${m.id === scope.managerId ? "" : ""}`);
  }
  console.log();

  if (CLEAR) {
    await clear(scope.employeeIds, manager.id);
    await prisma.$disconnect();
    return;
  }

  await seedAttendance(scope.employeeIds);
  await seedApprovals(scope);
  await seedWeeklyReports(scope);
  await seedRosterApprovals(scope);
  await seedReviews(scope);
  await seedExits(scope);
  await seedCompOffCredits(scope);
  await seedRatings(scope);
  await seedTraining(scope.employeeIds);
  await seedAnnouncement(scope.employeeIds);

  console.log(
    APPLY
      ? `\nDone. Sign in as ${manager.employeeCode} and open /manager-dashboard.`
      : `\nDry run only — nothing was written. Re-run with --apply.`,
  );
  await prisma.$disconnect();
}

// ── 1. Attendance ───────────────────────────────────────────────────────────

async function seedAttendance(teamIds: number[]) {
  const today = dayStart(new Date());
  let created = 0;
  let skipped = 0;

  // Punches are timed against the employee's roster for that day when one
  // exists, so the seeded day agrees with the shift the roster panel shows.
  const assignments = await prisma.shiftAssignment.findMany({
    where: { employeeId: { in: teamIds }, date: { gte: addDays(today, -30), lte: today } },
    select: { employeeId: true, date: true, shift: { select: { startTime: true, endTime: true } } },
  });
  const rosterByKey = new Map<string, { start: Date; end: Date }>();
  for (const a of assignments) {
    if (!a.shift) continue;
    rosterByKey.set(`${a.employeeId}|${iso(new Date(a.date))}`, { start: a.shift.startTime, end: a.shift.endTime });
  }

  for (const [idx, empId] of teamIds.entries()) {
    for (let back = 27; back >= 0; back--) {
      const day = dayStart(addDays(today, -back));
      if (day.getDay() === 0) continue; // Sunday stays a week-off

      // Offset the pattern per employee so the team does not move in lockstep.
      const pattern = PATTERNS[(back + idx * 3) % PATTERNS.length];
      if (!pattern) continue;

      const existing = await prisma.attendance.findFirst({
        where: { employeeId: empId, date: day },
        select: { id: true },
      });
      if (existing) { skipped++; continue; }

      const roster = rosterByKey.get(`${empId}|${iso(day)}`);
      const shiftIn = roster ? at(day, new Date(roster.start).getHours(), new Date(roster.start).getMinutes()) : at(day, 9, 0);
      const shiftOut = roster ? at(day, new Date(roster.end).getHours(), new Date(roster.end).getMinutes()) : at(day, 18, 0);

      let data: any = { employeeId: empId, date: day, status: pattern.status, reason: `${TAG} demo attendance` };
      if (pattern.status === "Present" || pattern.status === "PERMISSION") {
        data.checkIn = new Date(shiftIn.getTime() + pattern.inMin * 60_000);
        data.checkOut = new Date(shiftOut.getTime() + pattern.outMin * 60_000);
        data.source = "BIOMETRIC";
      }

      if (APPLY) await prisma.attendance.create({ data });
      created++;
    }
  }
  console.log(`Attendance      : ${created} row(s)${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 2. Pending approvals ────────────────────────────────────────────────────

async function seedApprovals(scope: Awaited<ReturnType<typeof getTeamScope>>) {
  const today = dayStart(new Date());
  const leaveType = await prisma.leaveType.findFirst({ where: { name: "CL" }, select: { id: true } })
    ?? await prisma.leaveType.findFirst({ select: { id: true } });
  if (!leaveType) { console.log("Approvals       : skipped — no LeaveType rows exist"); return; }

  // Split the team by how this manager holds them: an in-charge-held employee
  // needs the in-charge box cleared before the HOD ever sees the request.
  const held = await prisma.employee.findMany({
    where: { id: { in: scope.employeeIds } },
    select: { id: true, inchargeId: true },
  });
  const hasIncharge = new Map(held.map((h) => [h.id, h.inchargeId != null]));

  let leaves = 0, perms = 0, ot = 0, compOff = 0;

  for (const [idx, empId] of scope.employeeIds.entries()) {
    const needsIncharge = hasIncharge.get(empId) === true;
    const start = addDays(today, 3 + idx);

    // A leave the manager can act on right now. For an in-charge-held employee
    // that means stamping the in-charge decision as already APPROVED.
    const exists = await prisma.leaveRequest.findFirst({
      where: { employeeId: empId, status: "PENDING", reason: { startsWith: TAG } },
      select: { id: true },
    });
    if (!exists) {
      if (APPLY) {
        await prisma.leaveRequest.create({
          data: {
            employeeId: empId,
            leaveTypeId: leaveType.id,
            startDate: start,
            endDate: addDays(start, 1),
            reason: `${TAG} Family function`,
            status: "PENDING",
            inChargeDecision: needsIncharge ? "APPROVED" : "PENDING",
            inChargeDecidedAt: needsIncharge ? addDays(today, -1) : null,
            hodDecision: "PENDING",
            hrDecision: "PENDING",
          },
        });
      }
      leaves++;
    }

    // Second leave for an in-charge-held employee, still sitting at stage one:
    // visible to the IN-CHARGE, deliberately NOT to the HOD.
    if (needsIncharge) {
      const stageOne = await prisma.leaveRequest.findFirst({
        where: { employeeId: empId, status: "PENDING", reason: { startsWith: `${TAG} Medical` } },
        select: { id: true },
      });
      if (!stageOne) {
        if (APPLY) {
          await prisma.leaveRequest.create({
            data: {
              employeeId: empId,
              leaveTypeId: leaveType.id,
              startDate: addDays(today, 9),
              endDate: addDays(today, 9),
              reason: `${TAG} Medical appointment (awaiting in-charge)`,
              status: "PENDING",
              inChargeDecision: "PENDING",
              hodDecision: "PENDING",
              hrDecision: "PENDING",
            },
          });
        }
        leaves++;
      }
    }

    // Permission request — same two-tier rule.
    const permExists = await prisma.permissionRequest.findFirst({
      where: { employeeId: empId, status: "PENDING", reason: { startsWith: TAG } },
      select: { id: true },
    });
    if (!permExists) {
      if (APPLY) {
        await prisma.permissionRequest.create({
          data: {
            employeeId: empId,
            day: addDays(today, 2),
            startTime: at(addDays(today, 2), 14, 0),
            endTime: at(addDays(today, 2), 16, 0),
            reason: `${TAG} Bank work`,
            status: "PENDING",
            permissionType: "PERSONAL",
            timing: "HOURLY",
            inChargeDecision: needsIncharge ? "APPROVED" : "PENDING",
            hodDecision: "PENDING",
            hrDecision: "PENDING",
          },
        });
      }
      perms++;
    }

    // Overtime — an employee-raised request sits at REQUESTED with minutes 0
    // until the manager acknowledges the work; that is what the manager queue
    // matches on for this source, so seeding the legacy PENDING/95-minute shape
    // produced rows neither flow could action.
    const otDate = dayStart(addDays(today, -(idx + 1)));
    const otExists = await prisma.overtimeApproval.findFirst({
      where: { employeeId: empId, date: otDate },
      select: { id: true },
    });
    if (!otExists) {
      if (APPLY) {
        await prisma.overtimeApproval.create({
          data: {
            employeeId: empId,
            date: otDate,
            minutes: 0,
            status: "REQUESTED",
            managerStatus: "PENDING",
            source: "EMPLOYEE_REQUEST",
            taskDescription: `${TAG} Month-end billing backlog`,
            expectedMinutes: 90 + idx * 20,
            requestedAt: addDays(today, -(idx + 2)),
          } as any,
        });
      }
      ot++;
    }
  }

  // WFH is deliberately not seeded: the manager dashboard does not carry a WFH
  // queue, so a row here would be data nothing displays.
  const first = scope.employeeIds[0];
  const coDate = dayStart(addDays(today, -6));
  const coExists = await prisma.compOffRequest.findFirst({
    where: { employeeId: first, workDate: coDate },
    select: { id: true },
  });
  if (!coExists) {
    if (APPLY) {
      await prisma.compOffRequest.create({
        data: {
          employeeId: first,
          workDate: coDate,
          source: "AUTO",
          qualifier: "WEEK_OFF",
          workedMinutes: 480,
          shiftMinutes: 480,
          reason: `${TAG} Worked the week-off for go-live`,
          status: "PENDING_MANAGER",
          managerStatus: "PENDING",
        },
      });
    }
    compOff++;
  }

  console.log(`Approvals       : ${leaves} leave, ${perms} permission, ${ot} overtime, ${compOff} comp-off`);
}

// ── 2b. Weekly performance reports awaiting approval ────────────────────────

async function seedWeeklyReports(scope: Awaited<ReturnType<typeof getTeamScope>>) {
  const lastWeek = addDays(istWeekStart(new Date()), -7);
  const held = await prisma.employee.findMany({
    where: { id: { in: scope.employeeIds } },
    select: { id: true, inchargeId: true },
  });
  let created = 0, skipped = 0;

  for (const h of held) {
    const exists = await prisma.weeklyPerformanceReport.findFirst({
      where: { employeeId: h.id, weekStartDate: lastWeek },
      select: { id: true },
    });
    if (exists) { skipped++; continue; }

    if (APPLY) {
      await prisma.weeklyPerformanceReport.create({
        data: {
          employeeId: h.id,
          weekStartDate: lastWeek,
          weekEndDate: addDays(lastWeek, 6),
          weekLabel: iso(lastWeek),
          status: "SUBMITTED",
          employeeSummary: `${TAG} Closed the pending tickets and covered the evening shift twice.`,
          submittedAt: addDays(lastWeek, 6),
          // Same rule as leave: an in-charge-held employee is cleared at stage
          // one before the HOD ever sees the report.
          inChargeDecision: h.inchargeId ? "APPROVED" : "PENDING",
          inChargeDecidedAt: h.inchargeId ? addDays(lastWeek, 7) : null,
          hodDecision: "PENDING",
          hrDecision: "PENDING",
        },
      });
    }
    created++;
  }
  console.log(`Weekly reports  : ${created} awaiting approval${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 2c. Roster plans awaiting the reporting manager ─────────────────────────

async function seedRosterApprovals(scope: Awaited<ReturnType<typeof getTeamScope>>) {
  // The RM step only exists for employees who HAVE an in-charge — shift.controller
  // answers "RM approval not required" otherwise — so only those can be seeded.
  const withIncharge = await prisma.employee.findMany({
    where: { id: { in: scope.employeeIds }, inchargeId: { not: null } },
    select: { id: true },
  });
  if (!withIncharge.length) {
    console.log("Roster approvals: skipped — no team member has an in-charge, so no RM step exists");
    return;
  }

  const shift = await prisma.shiftTemplate.findFirst({ select: { id: true } });
  const next = addDays(new Date(), 14);
  let created = 0, skipped = 0;

  for (const e of withIncharge) {
    const exists = await prisma.shiftApproval.findFirst({
      where: { employeeId: e.id, status: "PENDING", rmDecision: "PENDING" },
      select: { id: true },
    });
    if (exists) { skipped++; continue; }

    if (APPLY) {
      await prisma.shiftApproval.create({
        data: {
          employeeId: e.id,
          hasIncharge: true,
          requestedBy: scope.managerId,
          requestedMode: "FIXED" as any,
          startDate: next,
          month: next.getMonth() + 1,
          year: next.getFullYear(),
          isMonthly: true,
          fixedShiftId: shift?.id ?? null,
          rmDecision: "PENDING",
          hrDecision: "PENDING",
          status: "PENDING",
        },
      });
    }
    created++;
  }
  console.log(`Roster approvals: ${created} awaiting you${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 2d. Reviews the manager owes ────────────────────────────────────────────

async function seedReviews(scope: Awaited<ReturnType<typeof getTeamScope>>) {
  const today = dayStart(new Date());
  const cycle = `${today.getFullYear()}-${today.getFullYear() + 1}`;
  let appraisals = 0, probation = 0, skipped = 0;

  const held = await prisma.employee.findMany({
    where: { id: { in: scope.employeeIds } },
    select: { id: true, inchargeId: true },
  });

  for (const [idx, h] of held.entries()) {
    // Appraisal sitting in PENDING_FILL with the manager block unfilled. One of
    // them is given a past due date so the Overdue styling has something to hit.
    const exists = await prisma.appraisalForm.findFirst({
      where: { employeeId: h.id, cycle, archivedAt: null },
      select: { id: true },
    });
    if (exists) { skipped++; }
    else {
      if (APPLY) {
        await prisma.appraisalForm.create({
          data: {
            employeeId: h.id,
            cycle,
            status: "PENDING_FILL",
            managerId: scope.managerId,
            inchargeId: h.inchargeId,
            appraisalStartDate: addDays(today, -60),
            appraisalEndDate: addDays(today, -1),
            dueDate: idx === 0 ? addDays(today, -4) : addDays(today, 10),
            hrVerifiedAt: addDays(today, -30),
            // Self section already in, so the form is genuinely waiting on him.
            selfAppraisalSubmittedAt: addDays(today, -20),
          },
        });
      }
      appraisals++;
    }

    // Probation evaluation at the manager stage — only for someone actually on
    // probation, so the row is not nonsense.
    const emp = await prisma.employee.findUnique({
      where: { id: h.id },
      select: { probationStatus: true, probationEndDate: true },
    });
    if (!emp?.probationStatus) continue;

    const pExists = await prisma.probationEvaluation.findFirst({
      where: { employeeId: h.id, status: "PENDING_MANAGER" },
      select: { id: true },
    });
    if (pExists) { skipped++; continue; }

    if (APPLY) {
      await prisma.probationEvaluation.create({
        data: {
          employeeId: h.id,
          round: 1,
          status: "PENDING_MANAGER",
          dueDate: emp.probationEndDate ?? addDays(today, 7),
          managerId: scope.managerId,
        },
      });
    }
    probation++;
  }
  console.log(`Reviews owed    : ${appraisals} appraisal, ${probation} probation evaluation${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 2e. Exits ───────────────────────────────────────────────────────────────

async function seedExits(scope: Awaited<ReturnType<typeof getTeamScope>>) {
  const today = dayStart(new Date());
  const ids = scope.employeeIds;
  if (!ids.length) return;

  let created = 0, tasks = 0, skipped = 0;

  // One resignation still awaiting the manager's decision.
  const pendingOn = ids[0];
  const pExists = await prisma.resignationRequest.findFirst({
    where: { employeeId: pendingOn, reason: { startsWith: TAG } },
    select: { id: true },
  });
  if (pExists) { skipped++; }
  else {
    if (APPLY) {
      await prisma.resignationRequest.create({
        data: {
          employeeId: pendingOn,
          managerId: scope.managerId,
          reason: `${TAG} Relocating to another city`,
          noticePeriodDays: 30,
          proposedLastWorkingDay: addDays(today, 30),
          status: "SUBMITTED",
          managerDecision: "PENDING",
          hrDecision: "PENDING",
        },
      });
    }
    created++;
  }

  // One already approved and serving notice, with handover tasks attached.
  if (ids.length > 1) {
    const noticeEmp = ids[1];
    const nExists = await prisma.resignationRequest.findFirst({
      where: { employeeId: noticeEmp, reason: { startsWith: TAG } },
      select: { id: true },
    });
    if (nExists) { skipped++; }
    else if (APPLY) {
      const r = await prisma.resignationRequest.create({
        data: {
          employeeId: noticeEmp,
          managerId: scope.managerId,
          reason: `${TAG} Higher studies`,
          noticePeriodDays: 60,
          proposedLastWorkingDay: addDays(today, 24),
          status: "APPROVED",
          managerDecision: "APPROVED",
          managerDecidedAt: addDays(today, -6),
          hrDecision: "APPROVED",
          hrDecidedAt: addDays(today, -5),
        },
      });
      for (const [i, title] of [
        "Hand over the duty roster spreadsheet",
        "Transfer ward keys and asset register",
        "Brief the replacement on pending cases",
      ].entries()) {
        await prisma.resignationHandoverTask.create({
          data: {
            resignationId: r.id,
            title: `${TAG} ${title}`,
            assigneeId: noticeEmp,
            dueDate: addDays(today, 7 + i * 5),
            status: i === 0 ? "IN_PROGRESS" : "OPEN",
          },
        });
        tasks++;
      }
      // Serving notice is read off employmentStatus, not the resignation row,
      // because HR can move someone independently of this record. Restored to
      // ACTIVE by --clear.
      await prisma.employee.update({
        where: { id: noticeEmp },
        data: { employmentStatus: "NOTICE_PERIOD" },
      });
      created++;
    } else {
      created++;
      tasks += 3;
    }
  }

  console.log(`Exits           : ${created} resignation(s), ${tasks} handover task(s)${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 2f. Comp-off credits (the balance, not the request) ─────────────────────

async function seedCompOffCredits(scope: Awaited<ReturnType<typeof getTeamScope>>) {
  const today = dayStart(new Date());
  let created = 0, skipped = 0;

  for (const [idx, empId] of scope.employeeIds.entries()) {
    // Three credits each: one used, one healthy, one expiring inside 30 days —
    // so the "expiring soon" warning has something real behind it.
    const plan = [
      { workBack: 60, expiryIn: 30, used: true },
      { workBack: 40, expiryIn: 75, used: false },
      { workBack: 20, expiryIn: 12 + idx, used: false },
    ];
    for (const p of plan) {
      const workDate = dayStart(addDays(today, -p.workBack - idx));
      const exists = await prisma.compOffCredit.findFirst({
        where: { employeeId: empId, workDate },
        select: { id: true },
      });
      if (exists) { skipped++; continue; }

      if (APPLY) {
        await prisma.compOffCredit.create({
          data: {
            employeeId: empId,
            workDate,
            expiryDate: addDays(today, p.expiryIn),
            used: p.used,
            usedOn: p.used ? addDays(today, -5) : null,
            isManualGrant: true,
            grantedBy: scope.managerId,
            grantReason: `${TAG} demo credit`,
          },
        });
      }
      created++;
    }
  }
  console.log(`Comp-off credits: ${created} credit(s)${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 3. Weekly ratings ───────────────────────────────────────────────────────

async function seedRatings(scope: Awaited<ReturnType<typeof getTeamScope>>) {
  const questions = await prisma.weeklyRatingQuestion.findMany({
    where: { isActive: true },
    select: { id: true },
    take: 5,
  });
  const thisWeek = istWeekStart(new Date());
  let created = 0, skipped = 0;

  for (const [idx, empId] of scope.employeeIds.entries()) {
    for (let back = 7; back >= 0; back--) {
      const weekStart = addDays(thisWeek, -7 * back);
      const weekEnd = addDays(weekStart, 6);

      const exists = await prisma.weeklyPerformanceRating.findFirst({
        where: { employeeId: empId, weekStartDate: weekStart, raterType: "MANAGER" },
        select: { id: true },
      });
      if (exists) { skipped++; continue; }

      // Per-question scores are 1–10; the app stores round(avg × 10), i.e. a
      // 0–100 overall. Reproduced here rather than invented, so the seeded
      // numbers sit on the same scale the dashboard labels.
      const base = 6 + idx * 0.6;                       // each person a different level
      const drift = (7 - back) * 0.22;                  // gentle improvement over the window
      const wobble = ((back * 7 + idx * 3) % 5) * 0.18; // week-to-week noise
      const perQuestion = Math.max(1, Math.min(10, Math.round(base + drift - wobble)));
      const overallScore = Math.round(perQuestion * 10);

      if (APPLY) {
        const rating = await prisma.weeklyPerformanceRating.create({
          data: {
            employeeId: empId,
            ratedBy: scope.managerId,
            raterType: "MANAGER",
            weekStartDate: weekStart,
            weekEndDate: weekEnd,
            weekLabel: iso(weekStart),
            overallScore,
            managerRemarks: `${TAG} Weekly review`,
            status: "SUBMITTED",
          },
        });
        if (questions.length) {
          await prisma.weeklyRatingAnswer.createMany({
            data: questions.map((q) => ({ ratingId: rating.id, questionId: q.id, score: perQuestion })),
            skipDuplicates: true,
          });
        }
      }
      created++;
    }
  }
  console.log(`Weekly ratings  : ${created} row(s)${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 4. Training assignments ─────────────────────────────────────────────────

async function seedTraining(teamIds: number[]) {
  const trainings = await prisma.training.findMany({
    where: { status: { in: ["ACTIVE", "COMPLETED"] } },
    select: { id: true, title: true, endDate: true },
    orderBy: { id: "desc" },
    take: 3,
  });
  if (!trainings.length) { console.log("Training        : skipped — no Training rows exist"); return; }

  const states = ["NotStarted", "InProgress", "Completed"];
  let created = 0, skipped = 0;

  for (const [i, empId] of teamIds.entries()) {
    for (const [j, t] of trainings.entries()) {
      const exists = await prisma.trainingAssignment.findFirst({
        where: { trainingId: t.id, employeeId: empId },
        select: { id: true },
      });
      if (exists) { skipped++; continue; }

      const status = states[(i + j) % states.length];
      if (APPLY) {
        await prisma.trainingAssignment.create({
          data: {
            trainingId: t.id,
            employeeId: empId,
            assignedBy: teamIds[0],
            status,
            progress: status === "Completed" ? 100 : status === "InProgress" ? 45 : 0,
            completedAt: status === "Completed" ? new Date() : null,
          },
        });
      }
      created++;
    }
  }
  // Anything still open past its training's endDate lands in the Overdue count.
  console.log(`Training        : ${created} assignment(s)${skipped ? `, ${skipped} already present (kept)` : ""}`);
}

// ── 5. Announcement ─────────────────────────────────────────────────────────

async function seedAnnouncement(teamIds: number[]) {
  const title = `${TAG} Quarterly safety circular`;
  const exists = await prisma.announcement.findFirst({ where: { title }, select: { id: true } });
  if (exists) { console.log("Announcement    : already present (kept)"); return; }

  if (APPLY) {
    const ann = await prisma.announcement.create({
      data: {
        title,
        body: "All staff must complete the quarterly safety acknowledgement before month end.",
        startsAt: addDays(new Date(), -2),
        endsAt: addDays(new Date(), 21),
        createdBy: teamIds[0],
        requireAck: true,
        isPinned: true,
        type: "CIRCULAR",
      },
    });
    // Only the first member acknowledges, so the manager sees a real chase list.
    if (teamIds.length) {
      await prisma.announcementAck.create({
        data: { announcementId: ann.id, employeeId: teamIds[0] },
      });
    }
  }
  console.log(`Announcement    : 1 active circular, ${Math.max(teamIds.length - 1, 0)} pending acknowledgement`);
}

// ── --clear ─────────────────────────────────────────────────────────────────

async function clear(teamIds: number[], managerId: number) {
  const where = { employeeId: { in: teamIds } };
  const tagged = { startsWith: TAG };

  const counts = {
    attendance: await prisma.attendance.count({ where: { ...where, reason: tagged } }),
    leave: await prisma.leaveRequest.count({ where: { ...where, reason: tagged } }),
    permission: await prisma.permissionRequest.count({ where: { ...where, reason: tagged } }),
    overtime: await prisma.overtimeApproval.count({ where: { ...where, taskDescription: tagged } }),
    compOff: await prisma.compOffRequest.count({ where: { ...where, reason: tagged } }),
    ratings: await prisma.weeklyPerformanceRating.count({ where: { ...where, managerRemarks: tagged } }),
    weeklyReports: await prisma.weeklyPerformanceReport.count({ where: { ...where, employeeSummary: tagged } }),
    rosterApprovals: await prisma.shiftApproval.count({
      where: { ...where, status: "PENDING", rmDecision: "PENDING", requestedBy: teamIds[0] ?? -1 },
    }),
    appraisals: await prisma.appraisalForm.count({ where: { ...where, status: "PENDING_FILL" } }),
    probationEvals: await prisma.probationEvaluation.count({ where: { ...where, status: "PENDING_MANAGER" } }),
    resignations: await prisma.resignationRequest.count({ where: { ...where, reason: tagged } }),
    compOffCredits: await prisma.compOffCredit.count({ where: { ...where, grantReason: tagged } }),
    announcements: await prisma.announcement.count({ where: { title: tagged } }),
  };
  console.log("Would delete:", counts);

  if (!APPLY) {
    console.log("\nDry run — nothing deleted. Re-run with --clear --apply.");
    return;
  }

  await prisma.attendance.deleteMany({ where: { ...where, reason: tagged } });
  await prisma.leaveRequest.deleteMany({ where: { ...where, reason: tagged } });
  await prisma.permissionRequest.deleteMany({ where: { ...where, reason: tagged } });
  await prisma.overtimeApproval.deleteMany({ where: { ...where, taskDescription: tagged } });
  await prisma.compOffRequest.deleteMany({ where: { ...where, reason: tagged } });

  // Answers are cascade-deleted with their rating row.
  await prisma.weeklyPerformanceRating.deleteMany({ where: { ...where, managerRemarks: tagged } });
  await prisma.weeklyPerformanceReport.deleteMany({ where: { ...where, employeeSummary: tagged } });

  // Roster plans carry no free-text column, so only the still-pending ones this
  // script could have raised (requested BY the manager, never actioned) go.
  await prisma.shiftApproval.deleteMany({
    where: { ...where, status: "PENDING", rmDecision: "PENDING", requestedBy: { in: teamIds.concat(managerId) } },
  });

  await prisma.appraisalForm.deleteMany({
    where: { ...where, status: "PENDING_FILL", managerId, managerAppraisalSubmittedAt: null },
  });
  await prisma.probationEvaluation.deleteMany({
    where: { ...where, status: "PENDING_MANAGER", managerId },
  });

  // Handover tasks reference the resignation, so they go first.
  const resignations = await prisma.resignationRequest.findMany({
    where: { ...where, reason: tagged },
    select: { id: true, employeeId: true },
  });
  if (resignations.length) {
    const rIds = resignations.map((r) => r.id);
    await prisma.resignationHandoverTask.deleteMany({ where: { resignationId: { in: rIds } } });
    await prisma.resignationClearance.deleteMany({ where: { resignationId: { in: rIds } } });
    await prisma.resignationRequest.deleteMany({ where: { id: { in: rIds } } });
    // Put anyone this script moved to NOTICE_PERIOD back to ACTIVE.
    await prisma.employee.updateMany({
      where: { id: { in: resignations.map((r) => r.employeeId) }, employmentStatus: "NOTICE_PERIOD" },
      data: { employmentStatus: "ACTIVE" },
    });
  }

  await prisma.compOffCredit.deleteMany({ where: { ...where, grantReason: tagged } });

  const anns = await prisma.announcement.findMany({ where: { title: tagged }, select: { id: true } });
  if (anns.length) {
    const ids = anns.map((a) => a.id);
    await prisma.announcementAck.deleteMany({ where: { announcementId: { in: ids } } });
    await prisma.announcement.deleteMany({ where: { id: { in: ids } } });
  }

  // Training assignments carry no free-text field to tag, so only the ones this
  // script could have created (team member × seeded training) are removed.
  const seededTrainings = await prisma.training.findMany({
    where: { title: { startsWith: TAG } },
    select: { id: true },
  });
  if (seededTrainings.length) {
    await prisma.trainingAssignment.deleteMany({
      where: { employeeId: { in: teamIds }, trainingId: { in: seededTrainings.map((t) => t.id) } },
    });
  }

  console.log("\nCleared.");
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
