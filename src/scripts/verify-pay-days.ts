// Checks the payable-days rules in calc/payDays against hand-built months.
// Pure — no database reads or writes.
//
//   npm run verify:paydays
//
// September 2026: 30 days, 1st is a Tuesday, Sundays are 6, 13, 20, 27.
import {
  computePayDays, PayDaysInput, PayDaysLeave, WorkingDaysConfig,
} from '../api/payroll/calc/payDays';
import { normalizeAttendanceStatus } from '../lib/attendanceStatus';

const YEAR = 2026;
const MONTH = 9;
const SUNDAYS = ['2026-09-06', '2026-09-13', '2026-09-20', '2026-09-27'];
const day = (d: number) => `2026-09-${String(d).padStart(2, '0')}`;

const CALENDAR: WorkingDaysConfig = { basis: 'CALENDAR_DAYS', fixedDays: null };

interface Scenario {
  config?: WorkingDaysConfig;
  weekOffs?: string[];
  holidays?: string[];
  /** Date → raw status; overrides the default. */
  attendance?: Record<string, string | null>;
  /** Days with no row at all (absent). */
  absent?: number[];
  leaves?: PayDaysLeave[];
  joinDate?: string | null;
  lastWorkingDay?: string | null;
}

/** Default month: 'Present' on every non-week-off day, no holidays or leave. */
function build(s: Scenario): PayDaysInput {
  const weekOffs = new Set(s.weekOffs ?? SUNDAYS);
  const attendance = new Map<string, string | null>();
  for (let d = 1; d <= 30; d++) {
    const key = day(d);
    if (!weekOffs.has(key) && !(s.absent ?? []).includes(d)) attendance.set(key, 'PRESENT');
  }
  for (const [k, v] of Object.entries(s.attendance ?? {})) {
    // Raw spellings on purpose ('Present', 'Half Day') — loadPayDays normalises.
    if (v === null) attendance.delete(k); else attendance.set(k, normalizeAttendanceStatus(v));
  }
  return {
    year: YEAR,
    month: MONTH,
    config: s.config ?? CALENDAR,
    joinDate: s.joinDate ?? null,
    lastWorkingDay: s.lastWorkingDay ?? null,
    attendance,
    weekOffs,
    holidays: new Set(s.holidays ?? []),
    leaves: s.leaves ?? [],
  };
}

const leave = (start: number, end: number, extra: Partial<PayDaysLeave> = {}): PayDaysLeave => ({
  start: day(start), end: day(end), status: 'APPROVED', isHalfDay: false,
  paidUnits: 0, lopUnits: 0, countsWeekOffs: false, ...extra,
});

let failures = 0;

function check(name: string, s: Scenario, expect: { workingDays: number; lopDays: number; paidDays?: number; leaveDays?: number }) {
  const r = computePayDays(build(s));
  const problems: string[] = [];
  if (r.workingDays !== expect.workingDays) problems.push(`workingDays ${r.workingDays} ≠ ${expect.workingDays}`);
  if (r.lopDays !== expect.lopDays) problems.push(`lopDays ${r.lopDays} ≠ ${expect.lopDays}`);
  if (expect.paidDays !== undefined && r.paidDays !== expect.paidDays) problems.push(`paidDays ${r.paidDays} ≠ ${expect.paidDays}`);
  if (expect.leaveDays !== undefined && r.leaveDays !== expect.leaveDays) problems.push(`leaveDays ${r.leaveDays} ≠ ${expect.leaveDays}`);

  const summary = `wd=${r.workingDays} lop=${r.lopDays} paid=${r.paidDays} present=${r.presentDays} leave=${r.leaveDays}`;
  if (problems.length) {
    failures++;
    console.log(`  FAIL  ${name}\n        ${summary}\n        ${problems.join('; ')}`);
  } else {
    console.log(`  ok    ${name}  (${summary})`);
  }
}

console.log('\nCalendar-days basis');
check('full attendance', {}, { workingDays: 30, lopDays: 0, paidDays: 30 });
check('weekday holiday with no attendance row is paid', {
  holidays: [day(17)], absent: [17],
}, { workingDays: 30, lopDays: 0 });
check('worked Sunday does not cancel a Wednesday absence', {
  attendance: { [day(13)]: 'Present' }, absent: [16],
}, { workingDays: 30, lopDays: 1, paidDays: 29 });
check('HR-granted week-off on a weekday is paid', {
  attendance: { [day(16)]: 'WEEK_OFF' },
}, { workingDays: 30, lopDays: 0 });
check('CL Sat–Mon: Sunday is a week-off, not leave; separate absence still LOP', {
  absent: [19, 21, 23], leaves: [leave(19, 21, { paidUnits: 2 })],
}, { workingDays: 30, lopDays: 1, leaveDays: 2 });
check('half-day leave + half-day punch is fully paid', {
  attendance: { [day(22)]: 'Half Day' }, leaves: [leave(22, 22, { isHalfDay: true, paidUnits: 0.5 })],
}, { workingDays: 30, lopDays: 0, leaveDays: 0.5 });
check('half-day leave with no punch for the other half', {
  absent: [22], leaves: [leave(22, 22, { isHalfDay: true, paidUnits: 0.5 })],
}, { workingDays: 30, lopDays: 0.5, leaveDays: 0.5 });
check('rotational: Wednesday off, Sunday worked', {
  weekOffs: [day(2), day(9), day(16), day(23), day(30)],
  attendance: { [day(6)]: 'Present', [day(13)]: 'Present', [day(20)]: 'Present', [day(27)]: 'Present' },
}, { workingDays: 30, lopDays: 0 });
check('leave split paid 1 / LOP 1', {
  absent: [14, 15], leaves: [leave(14, 15, { paidUnits: 1, lopUnits: 1 })],
}, { workingDays: 30, lopDays: 1, leaveDays: 2 });
check('EL fully LOP charges the Sunday inside it (sandwich rule)', {
  absent: [19, 21], leaves: [leave(19, 21, { lopUnits: 3, countsWeekOffs: true })],
}, { workingDays: 30, lopDays: 3, leaveDays: 3 });
check('pending leave is unpaid', {
  absent: [24], leaves: [leave(24, 24, { status: 'PENDING', paidUnits: 1 })],
}, { workingDays: 30, lopDays: 1 });
check('mid-month joiner on the 16th', {
  joinDate: day(16),
  absent: [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 14, 15],
}, { workingDays: 30, lopDays: 15, paidDays: 15 });
check('last working day 25th', {
  lastWorkingDay: day(25), absent: [26, 28, 29, 30],
}, { workingDays: 30, lopDays: 5, paidDays: 25 });
check('legacy leave row (no units) stays paid', {
  absent: [8], leaves: [leave(8, 8)],
}, { workingDays: 30, lopDays: 0, leaveDays: 1 });

console.log('\nFixed days (26)');
const FIXED26: WorkingDaysConfig = { basis: 'FIXED_DAYS', fixedDays: 26 };
check('full attendance', { config: FIXED26 }, { workingDays: 26, lopDays: 0, paidDays: 26 });
check('one absence', { config: FIXED26, absent: [16] }, { workingDays: 26, lopDays: 1, paidDays: 25 });

console.log('\nExclude week-offs');
const EXCL_WO: WorkingDaysConfig = { basis: 'EXCLUDE_WEEK_OFFS', fixedDays: null };
check('divisor drops Sundays, holiday still counted and paid', {
  config: EXCL_WO, holidays: [day(17)], absent: [17],
}, { workingDays: 26, lopDays: 0, paidDays: 26 });
check('worked Sunday is outside the divisor', {
  config: EXCL_WO, attendance: { [day(13)]: 'Present' }, absent: [16],
}, { workingDays: 26, lopDays: 1, paidDays: 25 });
check('joiner on the 16th: pre-joining Sundays are not in the divisor', {
  config: EXCL_WO, joinDate: day(16),
  absent: [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 14, 15],
}, { workingDays: 26, lopDays: 13, paidDays: 13 });

console.log('\nExclude week-offs and holidays');
const EXCL_BOTH: WorkingDaysConfig = { basis: 'EXCLUDE_WEEK_OFFS_AND_HOLIDAYS', fixedDays: null };
check('divisor drops Sundays and the holiday', {
  config: EXCL_BOTH, holidays: [day(17)], absent: [17],
}, { workingDays: 25, lopDays: 0, paidDays: 25 });

console.log(failures ? `\n${failures} scenario(s) FAILED\n` : '\nAll scenarios passed\n');
process.exit(failures ? 1 : 0);
