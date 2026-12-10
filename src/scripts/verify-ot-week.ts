// Read-only check of the overtime week rules against real rows: the Sun..Sat
// block, the rotational/general week-off resolution, and the 4h weekly cap
// arithmetic. Writes nothing.
//
//   npm run verify:ot-week
//   npm run verify:ot-week -- 42        (a specific employee id)
import { prisma } from '../lib/prisma';
import { weekBlockFor, weekOffDateFor, isWeekOff } from '../lib/workWeek';

const p: any = prisma;
const MAX_WEEK = 4 * 60;

/** Mirrors committedMinutes() in overtimeRequest.controller. */
function committed(r: any): number {
  if (r.source === 'EMPLOYEE_REQUEST' && r.taskCompleted !== true) return r.expectedMinutes ?? 0;
  return r.minutes ?? 0;
}

const ymd = (d: Date) =>
  d.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });

async function report(employeeId: number, anchor: Date) {
  const block = weekBlockFor(anchor);
  const weekOff = await weekOffDateFor(employeeId, block);
  const emp = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { firstName: true, lastName: true, overtimeEnabled: true, reportingManager: true } as any,
  });

  const rows = await p.overtimeApproval.findMany({
    where: {
      employeeId,
      date: { gte: block.start, lte: block.end },
      status: { not: 'REJECTED' },
      OR: [{ taskCompleted: null }, { taskCompleted: true }],
    },
    select: { date: true, minutes: true, expectedMinutes: true, source: true, status: true, taskCompleted: true },
    orderBy: { date: 'asc' },
  });

  const used = rows.reduce((n: number, r: any) => n + committed(r), 0);

  console.log(`\n─ emp ${employeeId} — ${emp?.firstName ?? '?'} ${emp?.lastName ?? ''}`);
  console.log(`  otEnabled=${(emp as any)?.overtimeEnabled}  manager=${(emp as any)?.reportingManager ?? 'NONE'}`);
  console.log(`  week block : ${ymd(block.start)} .. ${ymd(block.end)}  (starts on weekday ${block.start.getDay()}, 0=Sun)`);
  console.log(`  week-off   : ${weekOff ? ymd(weekOff) : 'none resolved for this week'}`);

  for (const r of rows) {
    const d = new Date(r.date);
    const off = await isWeekOff(employeeId, d);
    console.log(
      `    ${ymd(d)}  ${String(r.source).padEnd(16)} ${String(r.status).padEnd(10)}` +
      ` min=${String(r.minutes).padStart(4)} exp=${String(r.expectedMinutes ?? '-').padStart(4)}` +
      ` ack=${String(r.taskCompleted)} → counts ${committed(r)}m${off ? '   [WEEK-OFF]' : ''}`
    );
  }
  if (!rows.length) console.log('    (no overtime rows in this week)');

  console.log(
    `  used ${used}m of ${MAX_WEEK}m → remaining ${Math.max(0, MAX_WEEK - used)}m` +
    (used > MAX_WEEK ? '   ** already over the cap **' : '')
  );
}

async function main() {
  const arg = process.argv.slice(2).find(a => /^\d+$/.test(a));

  if (arg) {
    await report(Number(arg), new Date());
    return;
  }

  // No id given: sample the most recent overtime rows, one week per employee.
  const recent = await p.overtimeApproval.findMany({
    select: { employeeId: true, date: true },
    orderBy: { date: 'desc' },
    take: 60,
  });

  const seen = new Set<number>();
  for (const r of recent) {
    if (seen.has(r.employeeId)) continue;
    seen.add(r.employeeId);
    await report(r.employeeId, new Date(r.date));
    if (seen.size >= 4) break;
  }
  if (!seen.size) console.log('No overtime rows to sample.');
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
