// Checks that Maternity Leave is charged by calendar days (week-offs and
// holidays included), and that the per-month ledger split at approval adds up
// to the same total. The Maternity path never queries the DB. Writes nothing.
//
//   npx ts-node src/scripts/verify-maternity-days.ts
import { prisma } from '../lib/prisma';
import {
  countWorkingDays, leaveDayCountOpts, getTouchedMonths, getCalendarYear,
} from '../api/leave/leave.controller';

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

async function main() {
  // Which counting rule each type gets.
  check('opts Maternity Leave', leaveDayCountOpts('Maternity Leave'), { includeWeekOffs: true, includeHolidays: true });
  check('opts EL (unchanged)', leaveDayCountOpts('EL'), { includeWeekOffs: true, includeHolidays: false });
  check('opts CL (unchanged)', leaveDayCountOpts('CL'), { includeWeekOffs: false, includeHolidays: false });
  check('opts Paternity Leave (unchanged)', leaveDayCountOpts('Paternity Leave'), { includeWeekOffs: false, includeHolidays: false });

  // Whole request: 1 Dec 2026 – 31 May 2027 = 26 weeks.
  const start = new Date(2026, 11, 1);
  const end = new Date(2027, 4, 31);
  const opts = leaveDayCountOpts('Maternity Leave');
  const total = await countWorkingDays(0, start, end, opts);
  check('Maternity 1 Dec 2026 – 31 May 2027', total, 182);

  // Per-month split exactly as approveLeave builds its ledger DEBITs.
  const months = getTouchedMonths(start, end).sort((a, b) => a.year - b.year || a.month - b.month);
  // (getTouchedMonths orders by FY then month and can include an empty edge
  // month from the TZ shift in atStartOfDay — approval skips 0-day months — so
  // compare by calendar month, not by position.)
  const perMonth: Record<string, number> = {};
  for (const m of months) {
    const calYear = getCalendarYear(m.year, m.month);
    const monthStart = new Date(calYear, m.month - 1, 1);
    const monthEnd = new Date(calYear, m.month, 0);
    const from = start > monthStart ? start : monthStart;
    const to = end < monthEnd ? end : monthEnd;
    const days = await countWorkingDays(0, from, to, opts);
    if (days > 0) perMonth[`${calYear}-${String(m.month).padStart(2, '0')}`] = days;
  }
  const sorted = Object.fromEntries(Object.entries(perMonth).sort(([a], [b]) => a.localeCompare(b)));
  check('per-month ledger debits', sorted, {
    '2026-12': 31, '2027-01': 31, '2027-02': 28, '2027-03': 31, '2027-04': 30, '2027-05': 31,
  });
  check('per-month split sums to total', Object.values(perMonth).reduce((a, b) => a + b, 0), total);

  // Single day and a leap-year February.
  check('single day', await countWorkingDays(0, new Date(2026, 11, 25), new Date(2026, 11, 25), opts), 1);
  check('Feb 2028 (leap)', await countWorkingDays(0, new Date(2028, 1, 1), new Date(2028, 1, 29), opts), 29);

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
}

main()
  .catch(e => { console.error(e); failures++; })
  .finally(async () => { await prisma.$disconnect(); process.exit(failures ? 1 : 0); });
