// One-off: comp-off gained a confirmation stage between the manager's approval
// and HR's credit.
//
// Under the old two-gate flow a manager's approval sent the claim straight to
// PENDING_HR, so those rows sit in HR's queue having never been confirmed —
// which is precisely the "approved but nobody checked" state the new stage
// exists to stop. Hand them back to PENDING_CONFIRMATION so the manager who
// approved them says, once, that the day was actually worked.
//
// Rows already credited (APPROVED) are left alone: the credit exists, and
// reopening a balance someone may have spent would cause more harm than the
// missing signature.
//
//   npm run fix:compoff-stages            (dry run)
//   npm run fix:compoff-stages -- --apply
import { prisma } from '../lib/prisma';

const APPLY = process.argv.includes('--apply');

const fmt = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

async function main() {
  console.log(APPLY ? '── Applying ──' : '── DRY RUN ──');

  const byStatus = await prisma.compOffRequest.groupBy({
    by: ['status', 'source'],
    _count: { _all: true },
  });
  console.log('\n  status / source inventory:');
  for (const row of byStatus) {
    console.log(`    ${String(row.status).padEnd(22)} ${String(row.source).padEnd(18)} ${row._count._all}`);
  }

  const stranded = await prisma.compOffRequest.findMany({
    where: { status: 'PENDING_HR', confirmedAt: null },
    select: {
      id: true, employeeId: true, workDate: true, source: true,
      managerId: true, managerDecidedAt: true,
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
    },
    orderBy: { id: 'asc' },
  });

  console.log(`\n  PENDING_HR with no confirmation: ${stranded.length}`);
  for (const r of stranded) {
    console.log(
      `    #${r.id} ${r.employee.employeeCode} ${r.employee.firstName} ${r.employee.lastName} ` +
      `${fmt(r.workDate)} (${r.source}) approved by ${r.managerId ?? '?'} ` +
      `${r.managerDecidedAt ? 'on ' + fmt(r.managerDecidedAt) : ''} → PENDING_CONFIRMATION`
    );
  }

  if (stranded.length && APPLY) {
    const res = await prisma.compOffRequest.updateMany({
      where: { status: 'PENDING_HR', confirmedAt: null },
      data: { status: 'PENDING_CONFIRMATION' },
    });
    console.log(`\n  moved ${res.count} back to PENDING_CONFIRMATION`);
  } else if (!stranded.length) {
    console.log('  nothing to move.');
  }

  const credited = await prisma.compOffRequest.count({ where: { status: 'APPROVED' } });
  console.log(`\n  already credited and left untouched: ${credited}`);
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
