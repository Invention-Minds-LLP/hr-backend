// ─────────────────────────────────────────────────────────────────────────────
//  Payable days — the one answer to "what is this salary divided by, and how
//  many of those days are unpaid?"
//
//  Payroll used to count Mon–Sat and subtract "present" days from it, trusting
//  attendance rows to carry holidays and week-offs. Nothing writes those rows
//  except HR's manual override, so:
//    • a weekday holiday with no row became LOP,
//    • a Sunday punch (or HR-granted Sunday week-off) cancelled an absence,
//    • leave counted every calendar day it spanned, week-offs included,
//    • a half-day leave counted as a full day.
//
//  Here each day of the month is classified once — attendance, leave, the
//  holiday calendar, the employee's approved week-offs, joining and last
//  working day — and the divisor comes from the company's configured basis
//  (Company.workingDaysBasis). The payslip and the approval calendar both read
//  this, so the LOP an approver sees is the LOP that was paid.
//
//  computePayDays is pure so the rules can be checked without a database
//  (npm run verify:paydays); loadPayDays fetches its input.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from '../../../lib/prisma';
import { normalizeAttendanceStatus } from '../../../lib/attendanceStatus';
import { weekOffDatesInMonth } from '../../../lib/workWeek';
import { resolveCompanyId } from '../../../lib/company';

export const WORKING_DAYS_BASES = [
  'CALENDAR_DAYS',
  'FIXED_DAYS',
  'EXCLUDE_WEEK_OFFS',
  'EXCLUDE_WEEK_OFFS_AND_HOLIDAYS',
] as const;
export type WorkingDaysBasis = (typeof WORKING_DAYS_BASES)[number];

export interface WorkingDaysConfig {
  basis: WorkingDaysBasis;
  /** Divisor for FIXED_DAYS; null for every other basis. */
  fixedDays: number | null;
}

const IST = 'Asia/Kolkata';

/** YYYY-MM-DD in IST, so day boundaries match the working day, not UTC. */
export function istDateKey(d: Date | string): string {
  const date = new Date(d);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export interface PayDaysLeave {
  /** YYYY-MM-DD, inclusive. */
  start: string;
  end: string;
  status: 'APPROVED' | 'PENDING';
  isHalfDay: boolean;
  paidUnits: number;
  lopUnits: number;
  /** EL charges the week-offs inside its range (sandwich rule), so those days
   *  are leave days carrying the leave's paid/LOP split, not free week-offs. */
  countsWeekOffs: boolean;
}

export interface PayDaysInput {
  year: number;
  month: number;
  config: WorkingDaysConfig;
  /** YYYY-MM-DD; days before it are unpaid. */
  joinDate: string | null;
  /** YYYY-MM-DD; days after it are unpaid. */
  lastWorkingDay: string | null;
  /** Date → normalised attendance status (see lib/attendanceStatus). */
  attendance: Map<string, string | null>;
  weekOffs: Set<string>;
  /** Mandatory holidays that apply to this employee's branch. */
  holidays: Set<string>;
  leaves: PayDaysLeave[];
}

export type PayDayKind =
  | 'NOT_EMPLOYED' | 'WORKED' | 'HALF_DAY' | 'WEEK_OFF' | 'HOLIDAY'
  | 'LEAVE' | 'LEAVE_PENDING' | 'ABSENT';

export interface PayDay {
  date: string;
  kind: PayDayKind;
  /** Counted in the divisor under the configured basis. */
  inDivisor: boolean;
  isWeekOff: boolean;
  isHoliday: boolean;
  /** Days actually at work: 0, 0.5 or 1. */
  worked: number;
  /** Approved leave units on this day. */
  leave: number;
  /** Unpaid units; always 0 for a day outside the divisor. */
  lop: number;
}

export interface PayDaysResult {
  days: PayDay[];
  workingDays: number;
  lopDays: number;
  paidDays: number;
  presentDays: number;
  leaveDays: number;
  weekOffDays: number;
  holidayDays: number;
}

const WORKED_STATUSES = new Set(['PRESENT', 'WFH', 'COMP_OFF']);

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const pad = (n: number) => String(n).padStart(2, '0');

/** Share of a leave that is unpaid. Legacy rows (both units 0) are fully paid. */
function lopFraction(l: PayDaysLeave): number {
  const total = (l.paidUnits || 0) + (l.lopUnits || 0);
  return total > 0 ? (l.lopUnits || 0) / total : 0;
}

export function toWorkingDaysConfig(raw: { workingDaysBasis?: string | null; fixedWorkingDays?: number | null } | null): WorkingDaysConfig {
  const basis = (WORKING_DAYS_BASES as readonly string[]).includes(raw?.workingDaysBasis ?? '')
    ? (raw!.workingDaysBasis as WorkingDaysBasis)
    : 'CALENDAR_DAYS';
  const fixed = Number(raw?.fixedWorkingDays);
  return {
    basis,
    fixedDays: basis === 'FIXED_DAYS' && Number.isInteger(fixed) && fixed > 0 ? fixed : null,
  };
}

export function computePayDays(input: PayDaysInput): PayDaysResult {
  const { year, month, config } = input;
  const total = new Date(year, month, 0).getDate();
  const days: PayDay[] = [];

  for (let d = 1; d <= total; d++) {
    const date = `${year}-${pad(month)}-${pad(d)}`;
    const status = input.attendance.get(date) ?? null;

    // HR's manual week-off / holiday grant is honoured alongside the calendar.
    const isWeekOff = input.weekOffs.has(date) || status === 'WEEK_OFF';
    const isHoliday = input.holidays.has(date) || status === 'HOLIDAY';
    const inDivisor =
      config.basis === 'EXCLUDE_WEEK_OFFS' ? !isWeekOff
        : config.basis === 'EXCLUDE_WEEK_OFFS_AND_HOLIDAYS' ? !isWeekOff && !isHoliday
          : true;

    const covering = (s: PayDaysLeave['status']) =>
      input.leaves.find((l) => l.status === s && date >= l.start && date <= l.end);
    const approved = covering('APPROVED');

    const employed =
      (!input.joinDate || date >= input.joinDate) &&
      (!input.lastWorkingDay || date <= input.lastWorkingDay);

    let kind: PayDayKind;
    let worked = 0;
    let leave = 0;
    let lop = 0;

    if (!employed) {
      kind = 'NOT_EMPLOYED';
      lop = 1;
    } else if (status && WORKED_STATUSES.has(status)) {
      // Working a week-off or holiday is paid through overtime / comp-off, not
      // by adding a day here — that is what used to cancel out absences.
      kind = 'WORKED';
      worked = 1;
    } else if (isHoliday) {
      kind = 'HOLIDAY';
    } else if (isWeekOff && !approved?.countsWeekOffs) {
      kind = 'WEEK_OFF';
    } else if (status === 'HALF_DAY') {
      kind = 'HALF_DAY';
      worked = 0.5;
      if (approved) {
        leave = 0.5;
        lop = 0.5 * lopFraction(approved);
      } else {
        lop = 0.5;
      }
    } else if (approved) {
      kind = 'LEAVE';
      leave = approved.isHalfDay ? 0.5 : 1;
      // The other half of a half-day leave is unpaid unless it was worked
      // (a worked half arrives as PRESENT / HALF_DAY and is handled above).
      lop = leave * lopFraction(approved) + (1 - leave);
    } else if (covering('PENDING')) {
      // Applied but undecided — unpaid until someone acts.
      kind = 'LEAVE_PENDING';
      lop = 1;
    } else {
      kind = 'ABSENT';
      lop = 1;
    }

    if (!inDivisor) lop = 0;

    days.push({
      date, kind, inDivisor, isWeekOff, isHoliday,
      worked, leave, lop: Math.round(lop * 10000) / 10000,
    });
  }

  const workingDays =
    config.basis === 'FIXED_DAYS' ? (config.fixedDays ?? total)
      : config.basis === 'CALENDAR_DAYS' ? total
        : days.filter((x) => x.inDivisor).length;

  const lopDays = Math.min(workingDays, round2(days.reduce((s, x) => s + x.lop, 0)));

  return {
    days,
    workingDays,
    lopDays,
    paidDays: round2(Math.max(0, workingDays - lopDays)),
    presentDays: round2(days.reduce((s, x) => s + x.worked, 0)),
    leaveDays: round2(days.reduce((s, x) => s + x.leave, 0)),
    weekOffDays: days.filter((x) => x.isWeekOff).length,
    holidayDays: days.filter((x) => x.isHoliday).length,
  };
}

export async function resolveWorkingDaysConfig(companyId: number): Promise<WorkingDaysConfig> {
  const company = await (prisma as any).company.findUnique({
    where: { id: companyId },
    select: { workingDaysBasis: true, fixedWorkingDays: true },
  });
  return toWorkingDaysConfig(company);
}

/** Rows a caller has already fetched for the month, so they are not queried twice. */
export interface PayDaysPrefetch {
  attendance?: any[];
  /** Must include `leaveType: { name }` and cover APPROVED + PENDING. */
  leaves?: any[];
  holidays?: any[];
}

export async function loadPayDays(
  employeeId: number,
  month: number,
  year: number,
  opts: { companyId?: number; prefetched?: PayDaysPrefetch } = {},
): Promise<PayDaysResult | null> {
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { dateOfJoining: true, branchId: true },
  });
  if (!employee) return null;

  const start = new Date(year, month - 1, 1);
  const end = new Date(year, month, 0, 23, 59, 59, 999);
  const pre = opts.prefetched ?? {};

  const [config, attendance, leaves, holidays, weekOffs, resignation] = await Promise.all([
    resolveWorkingDaysConfig(opts.companyId ?? (await resolveCompanyId(employeeId))),
    pre.attendance ?? prisma.attendance.findMany({ where: { employeeId, date: { gte: start, lte: end } } }),
    pre.leaves ?? prisma.leaveRequest.findMany({
      where: {
        employeeId,
        startDate: { lte: end },
        endDate: { gte: start },
        status: { in: ['APPROVED', 'PENDING'] as any },
      },
      include: { leaveType: { select: { name: true } } } as any,
    }),
    pre.holidays ?? prisma.holiday.findMany({ where: { date: { gte: start, lte: end } } }),
    weekOffDatesInMonth(employeeId, month, year),
    prisma.resignationRequest.findFirst({
      where: { employeeId, status: { in: ['APPROVED', 'COMPLETED'] } },
      orderBy: { id: 'desc' },
      select: { actualLastWorkingDay: true, proposedLastWorkingDay: true },
    }),
  ]);

  // A day with a worked row and another row must not lose the worked one.
  const attMap = new Map<string, string | null>();
  for (const a of attendance as any[]) {
    const key = istDateKey(a.date);
    const status = normalizeAttendanceStatus(a.status);
    const existing = attMap.get(key);
    if (existing && WORKED_STATUSES.has(existing)) continue;
    attMap.set(key, status);
  }

  const holidaySet = new Set<string>();
  for (const h of holidays as any[]) {
    if (h.isOptional) continue; // an optional holiday is paid only when taken as RH leave
    if (h.branchId != null && h.branchId !== employee.branchId) continue;
    holidaySet.add(istDateKey(h.date));
  }

  const leaveRows: PayDaysLeave[] = (leaves as any[])
    .filter((l) => ['APPROVED', 'PENDING'].includes(String(l.status).toUpperCase()))
    .map((l) => ({
      start: istDateKey(l.startDate),
      end: istDateKey(l.endDate),
      status: String(l.status).toUpperCase() as 'APPROVED' | 'PENDING',
      isHalfDay: !!l.isHalfDay,
      paidUnits: l.paidUnits ?? 0,
      lopUnits: l.lopUnits ?? 0,
      countsWeekOffs: l.leaveType?.name === 'EL',
    }));

  const lwd = resignation?.actualLastWorkingDay ?? resignation?.proposedLastWorkingDay ?? null;

  return computePayDays({
    year,
    month,
    config,
    joinDate: employee.dateOfJoining ? istDateKey(employee.dateOfJoining) : null,
    lastWorkingDay: lwd ? istDateKey(lwd) : null,
    attendance: attMap,
    weekOffs,
    holidays: holidaySet,
    leaves: leaveRows,
  });
}
