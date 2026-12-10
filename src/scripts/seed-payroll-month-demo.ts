// ─────────────────────────────────────────────────────────────────────────────
//  Payroll month demo seed — a month with every state a payslip has to handle.
//
//      npm run seed:payroll-month                          (dry run, this month)
//      npm run seed:payroll-month -- --month=2026-09        (dry run)
//      npm run seed:payroll-month -- --month=2026-09 --apply
//      npm run seed:payroll-month -- --month=2026-09 --apply --overwrite
//
//  Produces, across the active employees: present days with real punches,
//  Sunday week-offs, one mandatory holiday, half days, absences with no leave,
//  approved CL (paid) and LOP leave (unpaid), and APPROVED overtime — including
//  approving the overtime already sitting in the month, which is what makes it
//  reach a payslip (payroll pays only APPROVED hours, and an employee-raised
//  claim also needs taskCompleted = true).
//
//  ADDITIVE by default: a day that already has an attendance row is left alone,
//  so running it over a month that holds real punches is safe. --overwrite
//  forces the scripted states onto those days instead.
//
//  Dates follow the LIVE convention in this database: Attendance.date is IST
//  midnight stored as an instant (2 Sep → 2026-09-01T18:30:00Z). Writing UTC
//  midnight instead would create a second row for the same calendar day.
// ─────────────────────────────────────────────────────────────────────────────

import 'dotenv/config';
import { prisma } from '../lib/prisma';

const p: any = prisma;

const APPLY = process.argv.includes('--apply');
const OVERWRITE = process.argv.includes('--overwrite');
const DRY = !APPLY;

function parseMonth(): { month: number; year: number } {
  const arg = process.argv.find((a) => a.startsWith('--month='));
  if (arg) {
    const [y, m] = arg.split('=')[1].split('-').map(Number);
    return { month: m, year: y };
  }
  const now = new Date();
  return { month: now.getMonth() + 1, year: now.getFullYear() };
}

const { month, year } = parseMonth();
const daysInMonth = new Date(year, month, 0).getDate();

/** IST midnight for a day, as stored (IST = UTC+5:30). */
const dayDate = (day: number) => new Date(Date.UTC(year, month - 1, day, -5, -30, 0));
/** An IST wall-clock time on a day. */
const istAt = (day: number, hour: number, minute: number) =>
  new Date(Date.UTC(year, month - 1, day, hour - 5, minute - 30, 0));
const ymd = (day: number) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
const weekday = (day: number) => new Date(year, month - 1, day).getDay();

/** The one mandatory holiday of the month (a weekday, so it is visible in payroll). */
const HOLIDAY_DAY = 17;
const HOLIDAY_TITLE = 'Seeded Holiday — payroll demo';

/** Who gets what. Keyed by employee code so a re-run tells the same story. */
interface Story {
  halfDays?: number[];
  absents?: number[];
  /** Paid casual leave: [from, to] inclusive. */
  cl?: [number, number];
  /** Unpaid leave: [from, to] inclusive. */
  lop?: [number, number];
  /** Days to add APPROVED overtime on, with minutes. */
  ot?: { day: number; minutes: number }[];
}

const STORIES: Record<string, Story> = {
  // The only employee with a salary structure — the one that produces a payslip.
  EMP001: {
    cl: [22, 22],                // CL, 1 day, paid
    halfDays: [24],
    absents: [25],
    ot: [{ day: 8, minutes: 120 }, { day: 9, minutes: 120 }, { day: 10, minutes: 90 }],
  },
  EMP002: { lop: [21, 22], halfDays: [18] },
  EMP003: { halfDays: [11], absents: [23, 24] },
  EMP004: { halfDays: [15], lop: [28, 29] },
  EMP005: { halfDays: [16], absents: [30] },
  EMP006: { ot: [{ day: 29, minutes: 60 }] },
};

const counts: Record<string, number> = {};
const bump = (k: string, n = 1) => { counts[k] = (counts[k] || 0) + n; };
const lines: string[] = [];

async function main() {
  console.log(
    `${DRY ? '── DRY RUN — nothing will be written ──' : '── Seeding payroll month demo ──'}\n` +
    `Month: ${String(month).padStart(2, '0')}/${year} (${daysInMonth} days)` +
    `${OVERWRITE ? '  [overwrite existing days]' : '  [additive — existing days kept]'}\n`,
  );

  const employees = await prisma.employee.findMany({
    where: { employmentStatus: { in: ['ACTIVE', 'NOTICE_PERIOD'] } },
    select: { id: true, employeeCode: true, firstName: true, lastName: true },
    orderBy: { id: 'asc' },
  });
  if (!employees.length) return console.log('No active employees — nothing to seed.');

  const monthStart = dayDate(1);
  const monthEnd = istAt(daysInMonth, 23, 59);

  // Existing rows, loaded once — a remote DB will not take 30 lookups per employee.
  const existing = await prisma.attendance.findMany({
    where: { date: { gte: monthStart, lte: monthEnd } },
    select: { employeeId: true, date: true },
  });
  const hasRow = new Set(existing.map((a) => `${a.employeeId}|${a.date.toISOString()}`));

  const shiftSettings = await p.employeeShiftSetting.findMany({ include: { fixedShift: true } });
  const settingByEmp = new Map<number, any>(shiftSettings.map((s: any) => [s.employeeId, s]));

  const leaveTypes = await prisma.leaveType.findMany({ select: { id: true, name: true } });
  const clType = leaveTypes.find((l) => l.name === 'CL');
  const lopType = leaveTypes.find((l) => l.name === 'LOP');

  // Days already covered by a PENDING leave request. Marking those present would
  // contradict the request; left empty they show as applied-but-undecided, which
  // payroll treats as unpaid until someone acts — a state worth seeing.
  const pendingLeaves = await prisma.leaveRequest.findMany({
    where: { status: 'PENDING' as any, startDate: { lte: monthEnd }, endDate: { gte: monthStart } },
    select: { employeeId: true, startDate: true, endDate: true },
  });
  const pendingDays = new Set<string>();
  for (const l of pendingLeaves) {
    for (let day = 1; day <= daysInMonth; day++) {
      const d = dayDate(day);
      if (d >= l.startDate && d <= l.endDate) pendingDays.add(`${l.employeeId}|${day}`);
    }
  }

  // ── The holiday ─────────────────────────────────────────────────────────────
  const calendar = await p.holidayCalendar.findFirst({ where: { year } });
  if (!calendar) {
    console.log(`No holiday calendar for ${year} — create one first; skipping the holiday.`);
  } else {
    const already = await p.holiday.findFirst({
      where: { calendarId: calendar.id, date: dayDate(HOLIDAY_DAY) },
    });
    if (already) {
      lines.push(`holiday ${ymd(HOLIDAY_DAY)} already present — kept`);
    } else {
      if (APPLY) {
        await p.holiday.create({
          data: {
            calendarId: calendar.id, title: HOLIDAY_TITLE, date: dayDate(HOLIDAY_DAY),
            isOptional: false, description: 'Mandatory holiday, seeded for payroll testing',
          },
        });
      }
      bump('holidays');
      lines.push(`holiday ${ymd(HOLIDAY_DAY)} "${HOLIDAY_TITLE}" (mandatory, org-wide)`);
    }
  }

  // ── Per employee ────────────────────────────────────────────────────────────
  for (const emp of employees) {
    const story: Story = STORIES[emp.employeeCode] ?? {};
    const setting = settingByEmp.get(emp.id);
    const shift = setting?.fixedShift;
    // Punch window in IST; default 09:00–18:00.
    const startHour = shift ? (new Date(shift.startTime).getUTCHours() + 5) % 24 : 9;
    const startMin = shift ? (new Date(shift.startTime).getUTCMinutes() + 30) % 60 : 0;

    const leaveDays = new Set<number>();
    for (const range of [story.cl, story.lop]) {
      if (!range) continue;
      for (let d = range[0]; d <= range[1]; d++) leaveDays.add(d);
    }

    const per: Record<string, number> = {};
    const note = (k: string) => { per[k] = (per[k] || 0) + 1; bump(k); };

    for (let day = 1; day <= daysInMonth; day++) {
      const date = dayDate(day);
      const taken = hasRow.has(`${emp.id}|${date.toISOString()}`);
      if (taken && !OVERWRITE) { note('daysKept'); continue; }
      // A day with an undecided leave request is left without attendance.
      if (pendingDays.has(`${emp.id}|${day}`) && !leaveDays.has(day)) { note('pendingLeaveDays'); continue; }

      let data: any;
      if (weekday(day) === 0) {
        data = { status: 'WEEK_OFF' };
        note('weekOff');
      } else if (day === HOLIDAY_DAY) {
        data = { status: 'HOLIDAY' };
        note('holidayDays');
      } else if (leaveDays.has(day)) {
        data = { status: 'LEAVE' };
        note(story.cl && day >= story.cl[0] && day <= story.cl[1] ? 'clDays' : 'lopDays');
      } else if (story.absents?.includes(day)) {
        data = { status: 'ABSENT' };
        note('absent');
      } else if (story.halfDays?.includes(day)) {
        data = {
          status: 'HALF_DAY',
          checkIn: istAt(day, startHour, startMin),
          checkOut: istAt(day, startHour + 4, startMin),
          source: 'BIOMETRIC',
        };
        note('halfDay');
      } else {
        data = {
          status: 'PRESENT',
          checkIn: istAt(day, startHour, startMin + 4),
          checkOut: istAt(day, startHour + 9, startMin),
          source: 'BIOMETRIC',
        };
        note('present');
      }

      if (APPLY) {
        await p.attendance.upsert({
          where: { employeeId_date: { employeeId: emp.id, date } },
          create: { employeeId: emp.id, date, ...data },
          update: data,
        });
      }
    }

    // ── Leave requests behind the LEAVE days ──────────────────────────────────
    if (story.cl && clType) await ensureLeave(emp.id, clType.id, story.cl, 'paid', 'Casual leave — seeded');
    if (story.lop && lopType) await ensureLeave(emp.id, lopType.id, story.lop, 'lop', 'Leave without pay — seeded');

    // ── Approved overtime ────────────────────────────────────────────────────
    for (const o of story.ot ?? []) {
      const date = dayDate(o.day);
      const already = await p.overtimeApproval.findFirst({ where: { employeeId: emp.id, date } });
      if (already) { bump('otKept'); continue; }
      if (APPLY) {
        await p.overtimeApproval.create({
          data: {
            employeeId: emp.id, date, minutes: o.minutes,
            status: 'APPROVED', managerStatus: 'APPROVED',
            source: 'MANUAL', manuallyEntered: true,
            taskDescription: 'Seeded overtime for payroll testing',
            taskCompleted: true, taskAckAt: istAt(o.day, 21, 0),
            managerApprovedAt: istAt(o.day, 20, 0), approvedAt: istAt(o.day, 21, 0),
            hrDecidedAt: istAt(o.day, 21, 0),
            scheduledEnd: istAt(o.day, startHour + 9, startMin),
            checkOut: istAt(o.day, startHour + 9, startMin + o.minutes),
          },
        });
      }
      bump('otCreated');
    }

    const summary = Object.entries(per).map(([k, v]) => `${k} ${v}`).join(', ');
    lines.push(`${emp.employeeCode} ${emp.firstName} ${emp.lastName}: ${summary || 'nothing to do'}`);
  }

  // ── Approve every overtime row already in the month ─────────────────────────
  // Payroll pays only APPROVED hours; an employee-raised claim also needs the
  // completion acknowledgement, so set both.
  const pendingOt = await p.overtimeApproval.findMany({
    where: {
      date: { gte: monthStart, lte: monthEnd },
      OR: [
        { status: { notIn: ['APPROVED', 'APPROVE'] } },
        { managerStatus: { not: 'APPROVED' } },
        { taskCompleted: null },
      ],
    },
    select: { id: true, employeeId: true, minutes: true, status: true },
  });
  for (const row of pendingOt) {
    if (APPLY) {
      await p.overtimeApproval.update({
        where: { id: row.id },
        data: {
          status: 'APPROVED', managerStatus: 'APPROVED', taskCompleted: true,
          managerApprovedAt: new Date(), approvedAt: new Date(), taskAckAt: new Date(),
        },
      });
    }
    bump('otApproved');
  }
  if (pendingOt.length) {
    lines.push(`overtime approved: ${pendingOt.length} existing row(s) (${pendingOt.map((r: any) => `#${r.id} ${r.minutes}m`).join(', ')})`);
  }

  // ── Report ──────────────────────────────────────────────────────────────────
  console.log('─'.repeat(70));
  for (const l of lines) console.log(`  ${l}`);
  console.log('─'.repeat(70));
  console.log(DRY ? '  WOULD WRITE' : '  WROTE');
  for (const k of Object.keys(counts).sort()) console.log(`    ${k.padEnd(14)} ${counts[k]}`);
  console.log('─'.repeat(70));
  if (DRY) console.log('\nRe-run with --apply to write.\n');
  else console.log('\nDone. Recreate the payroll run for this month to pick the data up.\n');
}

/**
 * The approved leave request behind the LEAVE days. `kind` decides the split
 * payroll reads: paid units are paid, lopUnits are deducted.
 */
async function ensureLeave(
  employeeId: number, leaveTypeId: number, range: [number, number],
  kind: 'paid' | 'lop', reason: string,
) {
  const startDate = dayDate(range[0]);
  const endDate = dayDate(range[1]);
  const units = range[1] - range[0] + 1;

  const already = await prisma.leaveRequest.findFirst({
    where: { employeeId, leaveTypeId, startDate: { lte: endDate }, endDate: { gte: startDate } },
  });
  if (already) {
    // A pending request over these days is what HR would approve, so do that
    // rather than adding a second overlapping request.
    if (String(already.status).toUpperCase() !== 'APPROVED') {
      if (APPLY) {
        await prisma.leaveRequest.update({
          where: { id: already.id },
          data: {
            status: 'APPROVED' as any, approvedDate: new Date(),
            hodDecision: 'APPROVED' as any, hodDecidedAt: new Date(),
            hrDecision: 'APPROVED' as any, hrDecidedAt: new Date(),
            paidUnits: kind === 'paid' ? units : 0,
            lopUnits: kind === 'lop' ? units : 0,
          },
        });
      }
      bump('leaveApproved');
    } else {
      bump('leaveKept');
    }
    return;
  }

  if (APPLY) {
    await prisma.leaveRequest.create({
      data: {
        employeeId, leaveTypeId, startDate, endDate, reason,
        status: 'APPROVED' as any, isHalfDay: false,
        paidUnits: kind === 'paid' ? units : 0,
        lopUnits: kind === 'lop' ? units : 0,
        approvedDate: new Date(),
        hodDecision: 'APPROVED' as any, hodDecidedAt: new Date(),
        hrDecision: 'APPROVED' as any, hrDecidedAt: new Date(),
      },
    });

    // Paid leave draws on the balance; LOP does not. Only touch a balance that
    // already exists — inventing entitlement would be worse than leaving it.
    if (kind === 'paid') {
      await p.employeeLeaveBalance.updateMany({
        where: { employeeId, leaveTypeId, year },
        data: { used: { increment: units } },
      });
    }
  }
  bump(kind === 'paid' ? 'clRequests' : 'lopRequests');
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
