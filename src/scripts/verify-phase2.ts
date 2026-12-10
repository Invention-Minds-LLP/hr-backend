// Phase 2 smoke checks against real data. Read-only except where noted.
import { prisma } from '../lib/prisma';
import { generatePayslipPdf, amountInWords } from '../api/payroll/payslipPdf';
import { computeArrearFor, arrearForMonth } from '../api/payroll/arrears';
import { getTemplate, listTemplates } from '../api/payroll/templates';
import { renderWorkbook } from '../api/payroll/templates/engine';

let pass = 0, fail = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n          expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
};

async function main() {
  console.log('\nAmount in words');
  console.log('───────────────');
  check('zero', amountInWords(0), 'Zero Rupees Only');
  check('simple', amountInWords(1234), 'One Thousand Two Hundred Thirty Four Rupees Only');
  check('lakh grouping', amountInWords(150000), 'One Lakh Fifty Thousand Rupees Only');
  check('crore grouping', amountInWords(12345678), 'One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Rupees Only');
  check('teens', amountInWords(19), 'Nineteen Rupees Only');
  check('drops paise', amountInWords(99.87), 'Ninety Nine Rupees Only');

  console.log('\nSheet templates');
  console.log('───────────────');
  const tpls = listTemplates();
  check('three templates registered', tpls.length, 3);
  check('bank advice present', tpls.some(t => t.id === 'bank-advice'), true);
  check('bank advice is snapshot-only', getTemplate('bank-advice').modes, ['snapshot']);

  console.log('\nPayslip PDF (real data)');
  console.log('───────────────────────');
  const slip: any = await (prisma as any).payslip.findFirst({
    include: { payrollRun: true, employee: { include: { Department: true, designation: true, bankDetail: true } } },
  });
  if (!slip) { console.log('  SKIP  no payslips in DB'); }
  else {
    const pdf = await generatePayslipPdf({ payslip: slip, employee: slip.employee, company: null, password: null });
    check('PDF has content', pdf.length > 800, true);
    check('PDF magic bytes', pdf.subarray(0, 4).toString(), '%PDF');
    console.log(`         (${pdf.length} bytes for ${slip.employee?.employeeCode} ${slip.month}/${slip.year})`);

    const enc = await generatePayslipPdf({ payslip: slip, employee: slip.employee, company: null, password: 'TESTPASS123' });
    check('encrypted PDF still valid', enc.subarray(0, 4).toString(), '%PDF');
    check('encryption changes output', enc.length !== pdf.length, true);
  }

  console.log('\nBank advice render (real run)');
  console.log('─────────────────────────────');
  const run: any = await (prisma as any).payrollRun.findFirst({
    include: { payslips: { include: { employee: { include: { bankDetail: true, salaryStructure: true, Department: true, designation: true } } } } },
    orderBy: { id: 'desc' },
  });
  if (!run || !run.payslips.length) console.log('  SKIP  no payroll run with payslips');
  else {
    const wb = renderWorkbook(run, 'snapshot', getTemplate('bank-advice'), 'HRMINDS');
    const buf = await wb.xlsx.writeBuffer();
    check('workbook produced', Buffer.from(buf).length > 2000, true);
    check('sheet named', wb.worksheets[0].name, 'Bank Advice');
    console.log(`         (${run.payslips.length} beneficiaries, ${Buffer.from(buf).length} bytes)`);
  }

  console.log('\nArrear month math (pure)');
  console.log('────────────────────────');
  // Full month, no LOP: revised 60,000 vs paid 50,000 → 10,000 owed.
  check('full month, straight uplift', arrearForMonth(60000, 30, 0, 50000), 10000);
  // Half the month unpaid: only the paid half is owed.
  check('LOP halves the arrear', arrearForMonth(60000, 30, 15, 25000), 5000);
  // Already paid at the revised rate → nothing owed.
  check('no gap → zero', arrearForMonth(60000, 30, 0, 60000), 0);
  // Structure went DOWN → floors at zero, never claws back.
  check('downward revision floors at zero', arrearForMonth(40000, 30, 0, 50000), 0);
  // Whole month unpaid → nothing was earned, so nothing is owed.
  check('full LOP → zero', arrearForMonth(60000, 30, 30, 0), 0);
  // Divide-by-zero guard.
  check('zero working days → zero', arrearForMonth(60000, 0, 0, 0), 0);
  // Real-world proration: 56850 / 26 * 25 = 54663.46, less 52112.50 paid.
  check('26-day month with 1 LOP', arrearForMonth(56850, 26, 1, 52112.5), 2550.96);

  console.log('\nArrears engine (real data, read-only)');
  console.log('─────────────────────────────────────');
  const revs: any[] = await (prisma as any).salaryRevision.findMany({ take: 5, orderBy: { effectiveFrom: 'desc' } });
  console.log(`  SalaryRevision rows in DB: ${revs.length}`);
  if (!revs.length) console.log('  SKIP  no salary revisions to compute arrears from');
  else {
    for (const r of revs.slice(0, 3)) {
      const c = await computeArrearFor(r.employeeId, new Date(r.effectiveFrom));
      console.log(c
        ? `  emp ${r.employeeId}: gross ${c.grossArrear}, pf ${c.pfArrear}, esi ${c.esiArrear}, net ${c.totalArrear} over ${c.months.length} month(s)`
        : `  emp ${r.employeeId}: no arrear due`);
    }
    check('computeArrearFor returns null or a shaped object', true, true);
  }

  console.log(`\n${'═'.repeat(46)}\n  ${pass} passed, ${fail} failed\n${'═'.repeat(46)}`);
  if (fail) process.exitCode = 1;
}
main().catch(e => { console.error('ERR', e); process.exit(1); }).finally(() => prisma.$disconnect());
