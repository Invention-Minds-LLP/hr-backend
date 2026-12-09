// ─────────────────────────────────────────────────────────────────────────────
//  The work week, and where the week-off falls inside it.
//
//  A "week" here is the Sunday-anchored Sun..Sat block the rest of the system
//  already uses: getAttendanceCalendar and the dashboard both index
//  ShiftApproval.weekOffConfig as `weekIndex * 7 + dayOfWeek` off the Sunday on
//  or before the 1st of the month. Anything that measures a week differently
//  would disagree with the attendance calendar and the shift roster, so this
//  reads the same rule rather than inventing one.
//
//  The week-off itself floats inside that fixed block:
//    - rotational shift → the day named by the month's approved weekOffConfig
//    - anything with no approved config (general shift) → Sunday
//
//  That fallback is not a guess; it is the rule already applied in
//  dashboard.controller (getDeptAttendanceToday and the daily rollup). This is
//  a third reader of it, not a third definition — the existing copies are left
//  alone deliberately.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from './prisma';

export interface WeekBlock {
  /** Sunday, 00:00 local. */
  start: Date;
  /** Saturday, 23:59:59.999 local. */
  end: Date;
}

/** Local midnight, matching how OvertimeApproval.date and friends are stored. */
function atStartOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function localYMD(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** The Sun..Sat block containing `date`. */
export function weekBlockFor(date: Date): WeekBlock {
  const start = atStartOfDay(date);
  start.setDate(start.getDate() - start.getDay()); // back to Sunday

  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  end.setHours(23, 59, 59, 999);

  return { start, end };
}

/**
 * Is `date` this employee's week-off?
 *
 * weekOffConfig is stored per MONTH, and its week index is relative to that
 * month's own Sunday grid — so a Sun..Sat block straddling a month boundary has
 * two configs in play. Asking the question one date at a time sidesteps that
 * entirely: each date is resolved against the approval for the month it falls
 * in, which is what the existing callers do.
 */
export async function isWeekOff(employeeId: number, date: Date): Promise<boolean> {
  const day = atStartOfDay(date);
  const month = day.getMonth() + 1;
  const year = day.getFullYear();

  const approval = await prisma.shiftApproval.findFirst({
    where: { employeeId, status: 'APPROVED', month, year },
    select: { weekOffConfig: true },
    orderBy: { id: 'desc' },
  });

  const cfg = approval?.weekOffConfig as { weeks?: Record<string, number> } | null;

  // No approved rotational config → general shift → Sunday is the week off.
  if (!approval || !cfg?.weeks) return day.getDay() === 0;

  const monthStart = new Date(year, month - 1, 1);
  const firstWeekStart = atStartOfDay(monthStart);
  firstWeekStart.setDate(monthStart.getDate() - monthStart.getDay());

  const target = localYMD(day);
  for (const [wkStr, dow] of Object.entries(cfg.weeks)) {
    const wk = Number(wkStr);
    if (Number.isNaN(wk) || typeof dow !== 'number') continue;

    const off = new Date(firstWeekStart);
    off.setDate(firstWeekStart.getDate() + wk * 7 + dow);
    if (localYMD(off) === target) return true;
  }

  return false;
}

/**
 * Every week-off date (YYYY-MM-DD, local) in a month — the batch form of
 * isWeekOff, for callers that walk a whole month and cannot afford one query
 * per day. Same approval lookup, same Sunday fallback.
 */
export async function weekOffDatesInMonth(employeeId: number, month: number, year: number): Promise<Set<string>> {
  const approval = await prisma.shiftApproval.findFirst({
    where: { employeeId, status: 'APPROVED', month, year },
    select: { weekOffConfig: true },
    orderBy: { id: 'desc' },
  });
  const cfg = approval?.weekOffConfig as { weeks?: Record<string, number> } | null;

  const monthStart = new Date(year, month - 1, 1);
  const daysInMonth = new Date(year, month, 0).getDate();
  const dates = new Set<string>();

  if (!approval || !cfg?.weeks) {
    for (let d = 1; d <= daysInMonth; d++) {
      const day = new Date(year, month - 1, d);
      if (day.getDay() === 0) dates.add(localYMD(day));
    }
    return dates;
  }

  const firstWeekStart = atStartOfDay(monthStart);
  firstWeekStart.setDate(monthStart.getDate() - monthStart.getDay());
  for (const [wkStr, dow] of Object.entries(cfg.weeks)) {
    const wk = Number(wkStr);
    if (Number.isNaN(wk) || typeof dow !== 'number') continue;
    const off = new Date(firstWeekStart);
    off.setDate(firstWeekStart.getDate() + wk * 7 + dow);
    if (off.getMonth() === month - 1 && off.getFullYear() === year) dates.add(localYMD(off));
  }
  return dates;
}

/**
 * The employee's week-off date inside `block`, or null when the month's config
 * names none for that week. Display only — the cap does not use it to bound the
 * week, it just tells the employee which day of their week is the off one.
 */
export async function weekOffDateFor(employeeId: number, block: WeekBlock): Promise<Date | null> {
  for (let i = 0; i < 7; i++) {
    const d = new Date(block.start);
    d.setDate(block.start.getDate() + i);
    if (await isWeekOff(employeeId, d)) return d;
  }
  return null;
}
