// Read-only check that GET /leave/balance reports CO and RH from their real
// sources (CompOffCredit / RH requests) rather than the stale
// EmployeeLeaveBalance rows — the cause of web and mobile showing different
// comp-off numbers. Calls the real handler for employees holding comp-off
// credits and compares against independent counts. Writes nothing.
//
//   npm run verify:co-balance
//   npm run verify:co-balance -- 42        (a specific employee id)
import { prisma } from '../lib/prisma';
import { getLeaveBalance, getFinancialYear } from '../api/leave/leave.controller';

async function callBalance(employeeId: number, year: number): Promise<any[]> {
  let body: any;
  let status = 200;
  const req: any = { params: { employeeId: String(employeeId) }, query: { year: String(year) }, user: { empId: employeeId } };
  const res: any = {
    status(s: number) { status = s; return this; },
    json(b: any) { body = b; return this; },
  };
  await getLeaveBalance(req, res);
  if (status !== 200) throw new Error(`balance returned ${status}: ${JSON.stringify(body)}`);
  return body;
}

async function main() {
  const year = getFinancialYear(new Date());
  const arg = Number(process.argv[2]);

  const ids: number[] = Number.isFinite(arg) && arg > 0
    ? [arg]
    : (await prisma.compOffCredit.findMany({ distinct: ['employeeId'], select: { employeeId: true }, take: 15 }))
        .map(r => r.employeeId);

  if (!ids.length) { console.log('No employees with comp-off credits.'); return; }

  const rhType = await prisma.leaveType.findFirst({ where: { name: 'RH' } });
  const now = new Date();
  let failures = 0;

  for (const id of ids) {
    const rows = await callBalance(id, year);
    const co = rows.find(r => r.leaveType === 'CO');
    const rh = rows.find(r => r.leaveType === 'RH');

    // What the old web tile showed: the /comp-off/credits list length.
    const webCount = await prisma.compOffCredit.count({ where: { employeeId: id, used: false, expiryDate: { gte: now } } });
    const staleRow = co ? await prisma.employeeLeaveBalance.findFirst({
      where: { employeeId: id, leaveTypeId: co.leaveTypeId, year, category: 'LEAVE' },
    }) : null;
    const staleRemaining = staleRow ? (staleRow.totalAllowed ?? 0) - (staleRow.used ?? 0) : 0;

    const rhUsed = rhType ? await prisma.leaveRequest.count({
      where: {
        employeeId: id, leaveTypeId: rhType.id, status: { in: ['PENDING', 'APPROVED'] },
        startDate: { gte: new Date(Date.UTC(year, 3, 1)) }, endDate: { lt: new Date(Date.UTC(year + 1, 3, 1)) },
      },
    }) : 0;

    // webCount uses "now", the balance uses start of today — a credit expiring
    // earlier today counts in the balance only, so allow balance >= webCount.
    const coOk = co && co.remaining >= webCount && co.totalAllowed >= co.remaining;
    const rhOk = !rhType || (rh && rh.remaining === Math.max(0, 2 - rhUsed) && rh.totalAllowed === 2);
    if (!coOk || !rhOk) failures++;

    console.log(
      `emp ${id}: CO ${co?.remaining}/${co?.totalAllowed} (credits now ${webCount}, old balance row ${staleRemaining})`
      + `  RH ${rh?.remaining}/${rh?.totalAllowed} (used ${rhUsed})  ${coOk && rhOk ? 'OK' : 'MISMATCH'}`,
    );
  }

  console.log(failures ? `\n${failures} mismatch(es)` : '\nAll OK');
  if (failures) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
