// ─────────────────────────────────────────────────────────────────────────────
//  Attendance calendar demo seed.
//
//      npm run seed:calendar -- --month=2026-08          (dry run)
//      npm run seed:calendar -- --month=2026-08 --apply
//      npm run seed:calendar -- --month=2026-07 --apply  (fills July's gaps)
//
//  Purpose: make every state the payroll calendar can display actually appear.
//  Before this, the live data had 632 "Present" days with no punches, ZERO
//  approved overtime and ZERO approved permissions — so "late but approved" and
//  "OT approved vs pending", the two distinctions an approver most needs, were
//  invisible.
//
//  What it produces per employee-month:
//    • on-time days with real check-in/out against the assigned shift
//    • late arrivals — SOME covered by an APPROVED PermissionRequest (shown as
//      condoned) and some not (shown as a red exception)
//    • early departures
//    • overtime, split between approved and still-pending
//    • paid leave and LOP leave
//    • absent days with no leave applied
//    • week offs and one holiday
//    • a few HR interventions (force-present, punch correction, override)
//
//  ADDITIVE and idempotent: an existing attendance row is only topped up with
//  punches if it has none. Nothing already recorded is overwritten, so running
//  it against a month that already has real data is safe.
// ─────────────────────────────────────────────────────────────────────────────

import 'dotenv/config';
import { prisma } from '../lib/prisma';

const p: any = prisma;

const APPLY = process.argv.includes('--apply');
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

/** Deterministic pseudo-random in [0,1) from a seed — so re-running produces
 *  the same calendar rather than a different story every time. */
function rnd(seed: number): number {
  const x = Math.sin(seed) * 10000;
  return x - Math.floor(x);
}

/** A Date at a given IST wall-clock time on a given day of the seeded month.
 *  The DB stores UTC; IST is +5:30, so subtract that to land on the intended
 *  local time rather than drifting a day at the boundaries. */
function istAt(day: number, hour: number, minute: number): Date {
  return new Date(Date.UTC(year, month - 1, day, hour - 5, minute - 30, 0));
}

/** Midnight IST for the day — matches how Attendance.date is stored elsewhere. */
function dayDate(day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
}

interface Counters { [k: string]: number }
const made: Counters = {};
const bump = (k: string, n = 1) => { made[k] = (made[k] || 0) + n; };

/**
 * Create a row, treating a unique-constraint clash as "already there".
 *
 * The in-memory caches catch the common case, but the live data mixes
 * IST-midnight and UTC-midnight date conventions across tables, so a lookup can
 * still miss a row that exists. A seeder must be re-runnable; aborting the whole
 * month because one row was already present is the wrong failure mode.
 */
async function safeCreate(label: string, fn: () => Promise<any>): Promise<boolean> {
  if (!APPLY) return true;
  try {
    await fn();
    return true;
  } catch (err: any) {
    if (err?.code === 'P2002') { bump(`skipped:${label}`); return false; }
    throw err;
  }
}

async function main() {
  console.log(
    `${DRY ? '── DRY RUN — nothing will be written ──' : '── Seeding calendar demo data ──'}\n` +
    `Month: ${String(month).padStart(2, '0')}/${year} (${daysInMonth} days)\n`,
  );

  const employees = await prisma.employee.findMany({
    where: { employmentStatus: { in: ['ACTIVE', 'NOTICE_PERIOD'] } },
    select: { id: true, employeeCode: true, firstName: true, lastName: true },
    orderBy: { id: 'asc' },
  });

  if (!employees.length) {
    console.log('No active employees — nothing to seed.');
    return;
  }
  console.log(`Employees: ${employees.length}`);

  // Load every existing row for the month once, then work from memory. Without
  // this the loop issues thousands of round trips to a remote database — and
  // an empty cache means every lookup misses and the inserts collide.
  await primeCaches(
    dayDate(1),
    new Date(Date.UTC(year, month - 1, daysInMonth, 23, 59, 59)),
  );

  // Shift for punch timing. An explicit assignment wins; otherwise the
  // employee's fixed shift; otherwise a 09:00–18:00 default.
  const shiftSettings = await p.employeeShiftSetting.findMany({ include: { fixedShift: true } });
  const settingByEmp = new Map<number, any>(shiftSettings.map((s: any) => [s.employeeId, s]));

  const leaveTypes = await prisma.leaveType.findMany({ select: { id: true, name: true } });
  const paidLeaveType = leaveTypes.find((l) => l.name === 'CL') ?? leaveTypes[0];
  const lopLeaveType = leaveTypes.find((l) => l.name === 'LOP') ?? paidLeaveType;

  // ── One holiday, so the purple holiday band appears ───────────────────────
  const calendar = await p.holidayCalendar.findFirst();
  if (calendar) {
    const holidayDay = 15;
    const existing = await p.holiday.findFirst({
      where: { calendarId: calendar.id, date: dayDate(holidayDay) },
    });
    if (!existing) {
      await safeCreate('holiday', () =>
        p.holiday.create({
          data: {
            calendarId: calendar.id,
            title: 'Independence Day',
            date: dayDate(holidayDay),
            description: 'Seeded for the calendar demo',
          },
        }));
      bump('holidays');
    }
  }

  // ── Per employee ──────────────────────────────────────────────────────────
  for (const [empIndex, emp] of employees.entries()) {
    const setting = settingByEmp.get(emp.id);
    const shift = setting?.fixedShift;

    // Shift window in IST minutes; default 09:00–18:00.
    const shiftStartH = shift ? new Date(shift.startTime).getUTCHours() + 5 : 9;
    const shiftStartM = shift ? new Date(shift.startTime).getUTCMinutes() + 30 : 0;
    const startHour = (shiftStartH + Math.floor(shiftStartM / 60)) % 24;
    const startMin = shiftStartM % 60;
    const shiftHours = 9;

    // Each employee gets a different pattern so the demo is not 27 identical
    // months. The index drives which "story" they get.
    const story = empIndex % 6;

    for (let day = 1; day <= daysInMonth; day++) {
      const date = dayDate(day);
      const weekday = new Date(year, month - 1, day).getDay();
      const seed = emp.id * 1000 + day;
      const r = rnd(seed);

      // Sunday is the week off.
      if (weekday === 0) {
        await upsertAttendance(emp.id, date, { status: 'WEEK_OFF' });
        bump('weekOff');
        continue;
      }

      if (day === 15 && calendar) {
        await upsertAttendance(emp.id, date, { status: 'HOLIDAY' });
        bump('holidayAttendance');
        continue;
      }

      // ── Leave blocks — a couple of employees take leave mid-month ─────────
      const onPaidLeave = story === 1 && day >= 8 && day <= 10;
      const onLopLeave = story === 2 && day >= 19 && day <= 20;

      if (onPaidLeave || onLopLeave) {
        await upsertAttendance(emp.id, date, { status: 'LEAVE' });
        bump(onPaidLeave ? 'paidLeaveDays' : 'lopLeaveDays');
        continue;
      }

      // ── Absent, no leave applied — the unpaid exception ──────────────────
      if (story === 3 && (day === 12 || day === 23)) {
        await upsertAttendance(emp.id, date, { status: 'ABSENT' });
        bump('absent');
        continue;
      }

      // ── A normal working day ─────────────────────────────────────────────
      // Late roughly one day in six; of those, about half are condoned by an
      // approved permission so both late states are visible.
      const isLate = r < 0.17;
      const lateMinutes = isLate ? 15 + Math.floor(rnd(seed + 1) * 50) : 0;
      const lateIsApproved = isLate && rnd(seed + 2) < 0.5;

      const isEarly = !isLate && rnd(seed + 3) < 0.10;
      const earlyMinutes = isEarly ? 20 + Math.floor(rnd(seed + 4) * 55) : 0;

      const checkIn = istAt(day, startHour, startMin + lateMinutes);
      const checkOut = istAt(day, startHour + shiftHours, startMin - earlyMinutes);

      // HR interventions on a couple of specific days, so the ✎ marker shows.
      const forced = story === 4 && day === 6;
      const corrected = story === 5 && day === 18;
      const overridden = story === 0 && day === 25;

      await upsertAttendance(emp.id, date, {
        status: 'PRESENT',
        checkIn,
        checkOut,
        source: r < 0.5 ? 'BIOMETRIC' : 'MOBILE',
        isForcedPresent: forced,
        isPunchCorrected: corrected,
        isOverridden: overridden,
        reason: forced ? 'Force-marked present — biometric outage'
          : corrected ? 'Punch corrected — missed check-out'
          : overridden ? 'Overridden by HR after review'
          : null,
      });
      bump('present');
      if (forced) bump('forcedPresent');
      if (corrected) bump('punchCorrected');
      if (overridden) bump('overridden');

      // ── Late log + the permission that condones it ───────────────────────
      if (isLate) {
        if (!lateIndex.has(key(emp.id, date))) {
          await safeCreate('lateLog', () =>
            p.lateLoginLog.create({
              data: {
                employeeId: emp.id,
                date,
                shiftStart: istAt(day, startHour, startMin),
                checkIn,
                lateMinutes,
                source: 'SEED',
              },
            }));
          bump('lateLogs');
        }

        if (lateIsApproved) {
          if (!permIndex.has(key(emp.id, date))) {
            await safeCreate('permission', () =>
              p.permissionRequest.create({
                data: {
                  employeeId: emp.id,
                  day: date,
                  startTime: istAt(day, startHour, startMin),
                  endTime: checkIn,
                  reason: 'Traffic / personal — informed in advance',
                  status: 'APPROVED',
                  permissionType: 'PERSONAL',
                  timing: 'HOURLY',
                  hodDecision: 'APPROVED',
                  hodDecidedAt: istAt(day, 11, 0),
                  hrDecision: 'APPROVED',
                  hrDecidedAt: istAt(day, 12, 0),
                  approvedDate: istAt(day, 12, 0),
                },
              }));
            bump('approvedPermissions');
          }
          bump('lateApproved');
        } else {
          bump('lateUnapproved');
        }
      }

      if (isEarly) bump('earlyOut');

      // ── Overtime, deliberately split approved / pending ───────────────────
      const hasOt = rnd(seed + 5) < 0.14;
      if (hasOt) {
        const otMinutes = 60 + Math.floor(rnd(seed + 6) * 120);
        const otApproved = rnd(seed + 7) < 0.65;

        if (!otIndex.has(key(emp.id, date))) {
          await safeCreate('overtime', () =>
            p.overtimeApproval.create({
              data: {
                employeeId: emp.id,
                date,
                minutes: otMinutes,
                status: otApproved ? 'APPROVED' : 'PENDING',
                managerStatus: otApproved ? 'APPROVED' : 'PENDING',
                managerApprovedAt: otApproved ? istAt(day, 20, 0) : null,
                approvedAt: otApproved ? istAt(day, 21, 0) : null,
                scheduledEnd: istAt(day, startHour + shiftHours, startMin),
                checkOut: istAt(day, startHour + shiftHours, startMin + otMinutes),
              },
            }));
          bump(otApproved ? 'otApproved' : 'otPending');
        }
      }
    }

    // ── Leave requests backing the leave days ────────────────────────────────
    if (story === 1 && paidLeaveType) {
      await ensureLeave(emp.id, paidLeaveType.id, 8, 10, 3, 0, 'Casual leave — family function');
    }
    if (story === 2 && lopLeaveType) {
      // lopUnits > 0 is what makes the calendar treat these as unpaid.
      await ensureLeave(emp.id, lopLeaveType.id, 19, 20, 0, 2, 'Leave without pay — balance exhausted');
    }
  }

  // ── Report ────────────────────────────────────────────────────────────────
  console.log(`${'═'.repeat(58)}`);
  console.log(DRY ? '  WOULD CREATE' : '  CREATED');
  console.log('═'.repeat(58));
  const order = [
    'present', 'weekOff', 'holidays', 'holidayAttendance',
    'paidLeaveDays', 'lopLeaveDays', 'leaveRequests', 'absent',
    'lateLogs', 'lateApproved', 'lateUnapproved', 'approvedPermissions',
    'earlyOut', 'otApproved', 'otPending',
    'forcedPresent', 'punchCorrected', 'overridden',
  ];
  for (const k of order) {
    if (made[k]) console.log(`  ${k.padEnd(22)} ${made[k]}`);
  }
  console.log('═'.repeat(58));

  if (DRY) {
    console.log('\nRe-run with --apply to write it.');
  } else {
    console.log('\nOpen Payroll → Runs → a run → the calendar icon on any payslip.');
    console.log('You should now see: approved vs unapproved late marks, approved vs');
    console.log('pending OT, paid vs LOP leave, absences, and HR-adjusted days.');
  }
}

// ── Existing-row caches ──────────────────────────────────────────────────────
// The first version issued a findFirst per employee per day per table, which is
// several thousand round trips against a remote database and took minutes. Each
// table is now read once for the whole month and indexed in memory; the loop
// then does pure lookups.
const attendanceIndex = new Map<string, any>();
const lateIndex = new Set<string>();
const permIndex = new Set<string>();
const otIndex = new Set<string>();
const leaveIndex = new Set<string>();

/**
 * Cache key on the IST calendar date, not the raw timestamp.
 *
 * The live data mixes two conventions: older rows are stored at IST midnight
 * (18:30Z the previous day) and rows this script writes are at UTC midnight.
 * Both mean the same working day. Keying on the timestamp would treat them as
 * different days and happily insert a second row for a day that already exists,
 * which the unique constraint would not catch because the instants differ.
 */
const istDateOf = (date: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(date));

const key = (employeeId: number, date: Date) => `${employeeId}|${istDateOf(date)}`;

async function primeCaches(from: Date, to: Date) {
  // Widen by a day either side: an IST-midnight row for the 1st is stored at
  // 18:30Z on the last day of the previous month, so a tight range misses it.
  const wideFrom = new Date(from.getTime() - 36 * 3600 * 1000);
  const wideTo = new Date(to.getTime() + 36 * 3600 * 1000);
  from = wideFrom; to = wideTo;

  const [att, late, perms, ots, leaves] = await Promise.all([
    prisma.attendance.findMany({ where: { date: { gte: from, lte: to } } }),
    p.lateLoginLog.findMany({ where: { date: { gte: from, lte: to } }, select: { employeeId: true, date: true } }),
    p.permissionRequest.findMany({ where: { day: { gte: from, lte: to } }, select: { employeeId: true, day: true } }),
    p.overtimeApproval.findMany({ where: { date: { gte: from, lte: to } }, select: { employeeId: true, date: true } }),
    prisma.leaveRequest.findMany({
      where: { startDate: { lte: to }, endDate: { gte: from } },
      select: { employeeId: true, startDate: true, endDate: true },
    }),
  ]);

  for (const a of att) attendanceIndex.set(key(a.employeeId, a.date), a);
  for (const l of late) lateIndex.add(key(l.employeeId, l.date));
  for (const r of perms) permIndex.add(key(r.employeeId, r.day));
  for (const o of ots) otIndex.add(key(o.employeeId, o.date));
  for (const l of leaves) {
    leaveIndex.add(`${l.employeeId}|${l.startDate.toISOString().slice(0, 10)}|${l.endDate.toISOString().slice(0, 10)}`);
  }

  console.log(
    `Existing rows loaded — attendance ${att.length}, late ${late.length}, ` +
    `permissions ${perms.length}, OT ${ots.length}, leave ${leaves.length}\n`,
  );
}

/** Create the attendance row, or top up an existing one that has no punches.
 *  Never overwrites punches that are already there. */
async function upsertAttendance(employeeId: number, date: Date, data: any) {
  const existing = attendanceIndex.get(key(employeeId, date));

  if (existing) {
    // Only fill gaps: a row that already has a check-in is real data.
    if (existing.checkIn || !data.checkIn) return;
    if (APPLY) {
      await prisma.attendance.update({
        where: { id: existing.id },
        data: {
          checkIn: data.checkIn,
          checkOut: data.checkOut,
          source: data.source ?? existing.source,
          status: data.status ?? existing.status,
        },
      });
    }
    existing.checkIn = data.checkIn;
    bump('punchesBackfilled');
    return;
  }

  if (APPLY) {
    try {
      const created = await prisma.attendance.create({ data: { employeeId, date, ...data } });
      attendanceIndex.set(key(employeeId, date), created);
    } catch (err: any) {
      // A row exists that the cache did not see. Rather than abort the whole
      // seed, adopt the existing row and carry on — but report it, because a
      // repeated collision means the date conventions have drifted again.
      if (err?.code === 'P2002') {
        const existing = await prisma.attendance.findFirst({ where: { employeeId, date } });
        if (existing) {
          attendanceIndex.set(key(employeeId, existing.date), existing);
        }
        if ((made['collisions'] ?? 0) < 3) {
          console.log(
            `  collision: emp ${employeeId} ${date.toISOString()} ` +
            `(IST ${istDateOf(date)}) — adopted existing row`,
          );
        }
        bump('collisions');
        return;
      }
      throw err;
    }
  } else {
    attendanceIndex.set(key(employeeId, date), { ...data, employeeId, date });
  }
}

async function ensureLeave(
  employeeId: number, leaveTypeId: number,
  fromDay: number, toDay: number,
  paidUnits: number, lopUnits: number, reason: string,
) {
  const startDate = dayDate(fromDay);
  const endDate = dayDate(toDay);

  const lk = `${employeeId}|${startDate.toISOString().slice(0, 10)}|${endDate.toISOString().slice(0, 10)}`;
  if (leaveIndex.has(lk)) return;
  leaveIndex.add(lk);

  await safeCreate('leave', () =>
    prisma.leaveRequest.create({
      data: {
        employeeId,
        leaveTypeId,
        startDate,
        endDate,
        reason,
        status: 'APPROVED' as any,
        paidUnits,
        lopUnits,
        hodDecision: 'APPROVED' as any,
        hrDecision: 'APPROVED' as any,
        approvedDate: dayDate(Math.max(1, fromDay - 2)),
      },
    }));
  bump('leaveRequests');
}

main()
  .catch((err) => { console.error('Seed failed:', err); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); });
