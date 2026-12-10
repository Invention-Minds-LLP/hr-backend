// One-off: two defects left OvertimeApproval rows in shapes nothing downstream
// reads.
//
//  1. HR's bulk approve wrote the raw action string — status 'APPROVE' /
//     'REJECT' — while payroll and every report filter on 'APPROVED'. Every
//     biometric-derived OT approved by HR was therefore invisible to payroll.
//  2. Employee-raised requests stored `date` at UTC midnight while biometric
//     and hr-corrections store local midnight, so the one-row-per-employee-per-
//     day unique key never actually collided across the two sources.
//
//   npm run fix:ot-status            (dry run)
//   npm run fix:ot-status -- --apply
import { prisma } from '../lib/prisma';

const APPLY = process.argv.includes('--apply');

const p: any = prisma;

const d = (x: Date | null) => (x ? x.toISOString() : 'null');

/** Local midnight — how biometric and hr-corrections store the OT day. */
function localMidnight(date: Date): Date {
  const x = new Date(date);
  x.setHours(0, 0, 0, 0);
  return x;
}

async function main() {
  console.log(APPLY ? '── Applying ──' : '── DRY RUN ──');
  console.log(`   server timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}\n`);

  // ── inventory ──────────────────────────────────────────────────────────────
  const byStatus = await p.overtimeApproval.groupBy({
    by: ['status', 'source'],
    _count: { _all: true },
  });
  console.log('  status / source inventory:');
  for (const row of byStatus) {
    console.log(`    ${String(row.status).padEnd(10)} ${String(row.source).padEnd(16)} ${row._count._all}`);
  }
  console.log('');

  // ── 1. status spelling ─────────────────────────────────────────────────────
  const spelling: Array<[string, string]> = [['APPROVE', 'APPROVED'], ['REJECT', 'REJECTED']];
  for (const [from, to] of spelling) {
    const count = await p.overtimeApproval.count({ where: { status: from } });
    if (!count) {
      console.log(`  status '${from}': none`);
      continue;
    }
    console.log(`  status '${from}' → '${to}': ${APPLY ? 'updating' : 'would update'} ${count}`);
    if (APPLY) {
      const res = await p.overtimeApproval.updateMany({
        where: { status: from },
        data: { status: to },
      });
      console.log(`    updated ${res.count}`);
    }
  }
  // Employee-raised rows use their own vocabulary: REQUESTED → APPROVED /
  // REJECTED. Demo seeds wrote the legacy 'PENDING' instead, which now matches
  // neither flow — the legacy queues exclude the source and the request
  // endpoints only act on REQUESTED, so those rows are stranded.
  const stranded = await p.overtimeApproval.count({
    where: { source: 'EMPLOYEE_REQUEST', status: 'PENDING' },
  });
  if (stranded) {
    console.log(`  EMPLOYEE_REQUEST status 'PENDING' → 'REQUESTED': ${APPLY ? 'updating' : 'would update'} ${stranded}`);
    if (APPLY) {
      const res = await p.overtimeApproval.updateMany({
        where: { source: 'EMPLOYEE_REQUEST', status: 'PENDING' },
        data: { status: 'REQUESTED' },
      });
      console.log(`    updated ${res.count}`);
    }
  } else {
    console.log(`  EMPLOYEE_REQUEST status 'PENDING': none`);
  }
  // Employee-raised overtime gained an HR stage. Under the old behaviour a
  // manager's approval wrote status=APPROVED, which is what payroll pays on —
  // so those rows would slip past HR entirely. `status` now belongs to HR and
  // `managerStatus` carries the manager's decision, so hand them back.
  const preHr = await p.overtimeApproval.findMany({
    where: { source: 'EMPLOYEE_REQUEST', status: 'APPROVED', hrDecidedAt: null },
    select: { id: true, employeeId: true, date: true, managerStatus: true, taskCompleted: true },
    orderBy: { id: 'asc' },
  });
  if (preHr.length) {
    console.log(`  EMPLOYEE_REQUEST approved before the HR stage existed: ${preHr.length}`);
    for (const r of preHr) {
      const next = r.taskCompleted === true ? 'HR queue' : 'awaiting manager confirmation';
      console.log(`    #${r.id} emp${r.employeeId} ${new Date(r.date).toDateString()} ack=${r.taskCompleted} → ${next}`);
    }
    if (APPLY) {
      const res = await p.overtimeApproval.updateMany({
        where: { source: 'EMPLOYEE_REQUEST', status: 'APPROVED', hrDecidedAt: null },
        data: { status: 'REQUESTED', managerStatus: 'APPROVED', approvedAt: null },
      });
      console.log(`    updated ${res.count} → status REQUESTED, managerStatus APPROVED`);
    }
  } else {
    console.log('  EMPLOYEE_REQUEST approved before the HR stage existed: none');
  }
  console.log('');

  // ── 2. employee-request day normalization ──────────────────────────────────
  const requests = await p.overtimeApproval.findMany({
    where: { source: 'EMPLOYEE_REQUEST' },
    select: { id: true, employeeId: true, date: true, status: true },
    orderBy: { id: 'asc' },
  });
  console.log(`  EMPLOYEE_REQUEST rows: ${requests.length}`);

  let misaligned = 0;
  let blocked = 0;
  for (const r of requests) {
    const want = localMidnight(r.date);
    if (want.getTime() === r.date.getTime()) continue;

    // Rewriting onto a day that already has a row would break the unique key.
    const clash = await p.overtimeApproval.findFirst({
      where: { employeeId: r.employeeId, date: want, id: { not: r.id } },
      select: { id: true, source: true },
    });
    if (clash) {
      blocked++;
      console.log(`    #${r.id} emp ${r.employeeId}: ${d(r.date)} → ${d(want)} BLOCKED by #${clash.id} (${clash.source})`);
      continue;
    }

    misaligned++;
    console.log(`    #${r.id} emp ${r.employeeId}: ${d(r.date)} → ${d(want)}`);
    if (APPLY) {
      await p.overtimeApproval.update({ where: { id: r.id }, data: { date: want } });
    }
  }

  console.log(`\n  ${APPLY ? 'realigned' : 'would realign'}: ${misaligned}`);
  if (blocked) console.log(`  blocked by an existing row on the target day: ${blocked} (resolve by hand)`);
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
