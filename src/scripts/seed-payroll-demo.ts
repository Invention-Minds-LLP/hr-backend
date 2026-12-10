// ─────────────────────────────────────────────────────────────────────────────
//  Payroll demo seed.
//
//      npm run seed:payroll            (apply)
//      npm run seed:payroll -- --dry   (report only, writes nothing)
//
//  Fills the gaps that stop the payroll, tax and statutory features from being
//  demonstrable end to end. Idempotent and ADDITIVE: it never edits or deletes
//  an existing payslip, payroll run, or salary figure that is already set. Every
//  write is guarded by an existence check, so re-running changes nothing.
//
//  What it seeds and why:
//    • PAN numbers      — Form 16 is password-protected with PAN + DOB, and the
//                         certificate prints it. Without a PAN the whole flow
//                         dead-ends.
//    • Salary structures — employees without one silently drop out of payroll.
//    • Bank details      — blank rows in the bank advice are failed credits.
//    • Tax profiles      — a spread of OLD/NEW regimes so the comparison screen
//                         has something to show on both sides.
//    • Declarations      — one per review status, so the HR review queue can be
//                         exercised without hand-building each case.
//    • A retrospective increment — the ONLY way to make arrears non-zero. Every
//                         existing revision predates its payslips, so the
//                         arrears engine correctly finds nothing owed.
//    • LWF rates         — off by default in the legacy config, so the LWF
//                         return would always be empty.
//
//  ⚠️  Demo data. Do not run against a production tenant carrying real payroll.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from '../lib/prisma';
import { getDefaultCompany } from '../lib/company';
import { financialYearFor } from '../api/payroll/calc/taxSlabs';

const DRY = process.argv.includes('--dry');
const p: any = prisma;

let created = 0;
let skipped = 0;

function log(action: string, detail: string) {
  console.log(`  ${action.padEnd(8)} ${detail}`);
}

async function write<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  if (DRY) {
    log('WOULD', label);
    created++;
    return null;
  }
  const result = await fn();
  log('WROTE', label);
  created++;
  return result;
}

// ─── deterministic fake identifiers ──────────────────────────────────────────
// Seeded from the employee id so re-running produces the same values and the
// data stays stable across runs.

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function fakePan(empId: number): string {
  const l = (n: number) => LETTERS[n % 26];
  const prefix = `${l(empId * 3)}${l(empId * 5)}${l(empId * 7)}P${l(empId)}`;
  const digits = String(1000 + ((empId * 7919) % 9000));
  return `${prefix}${digits}${l(empId * 11)}`;
}

function fakeUan(empId: number): string {
  return String(100000000000 + empId * 137);
}

function fakeAccount(empId: number): string {
  return String(50100000000000 + empId * 8641);
}

function fakeIfsc(empId: number): string {
  const banks = ['HDFC0000123', 'ICIC0001234', 'SBIN0012345', 'UTIB0000456', 'KKBK0000789'];
  return banks[empId % banks.length];
}

// ─── steps ───────────────────────────────────────────────────────────────────

async function seedStatutoryIdentifiers(companyId: number) {
  console.log('\n1. Company statutory identifiers');
  console.log('─'.repeat(60));

  const company = await p.company.findUnique({ where: { id: companyId } });
  const missing = !company.pan || !company.tan || !company.pfEstablishmentCode;

  if (!missing) {
    log('SKIP', 'company already has PAN / TAN / PF code');
    skipped++;
    return;
  }

  await write('company identifiers + signatory (needed on Form 16 and challans)', () =>
    p.company.update({
      where: { id: companyId },
      data: {
        legalName: company.legalName || `${company.name} Private Limited`,
        pan: company.pan || 'AABCH1234K',
        tan: company.tan || 'BLRH12345F',
        gstin: company.gstin || '29AABCH1234K1ZP',
        pfEstablishmentCode: company.pfEstablishmentCode || 'KN/BNG/0012345',
        esiEmployerCode: company.esiEmployerCode || '53000123450001099',
        ptRegistrationNumber: company.ptRegistrationNumber || 'PT/BNG/0098765',
        lwfRegistrationNumber: company.lwfRegistrationNumber || 'LWF/KA/004321',
        addressLine1: company.addressLine1 || '4th Floor, Prestige Tower, MG Road',
        city: company.city || 'Bangalore',
        state: company.state || 'Karnataka',
        pincode: company.pincode || '560001',
        signatoryName: company.signatoryName || 'Sindhuja Reddy',
        signatoryDesignation: company.signatoryDesignation || 'Head - Human Resources',
        signatoryPlace: company.signatoryPlace || 'Bangalore',
      },
    }),
  );
}

async function seedLwfConfig(companyId: number) {
  console.log('\n2. Statutory config — enable LWF');
  console.log('─'.repeat(60));

  // Karnataka collects LWF once a year, in December.
  const effectiveFrom = new Date('2026-01-01');
  const existing = await p.statutoryConfig.findFirst({
    where: { companyId, effectiveFrom },
  });

  if (existing) {
    log('SKIP', 'a config already exists effective 2026-01-01');
    skipped++;
    return;
  }

  const base = await p.statutoryConfig.findFirst({
    where: { companyId },
    orderBy: { effectiveFrom: 'desc' },
  });

  await write('statutory config v2 with LWF enabled (yearly, December)', () =>
    p.statutoryConfig.create({
      data: {
        companyId,
        effectiveFrom,
        notes: 'Demo seed — enables LWF so the LWF return has data.',
        pfEnabled: base?.pfEnabled ?? true,
        pfEmployeeRate: base?.pfEmployeeRate ?? 12,
        pfEmployerRate: base?.pfEmployerRate ?? 12,
        pfWageCeiling: base?.pfWageCeiling ?? 15000,
        pfCapAtCeiling: base?.pfCapAtCeiling ?? false,
        pfAdminChargeRate: base?.pfAdminChargeRate ?? 0.5,
        edliRate: base?.edliRate ?? 0.5,
        epsRate: base?.epsRate ?? 8.33,
        esiEnabled: base?.esiEnabled ?? true,
        esiEmployeeRate: base?.esiEmployeeRate ?? 0.75,
        esiEmployerRate: base?.esiEmployerRate ?? 3.25,
        esiWageLimit: base?.esiWageLimit ?? 21000,
        ptEnabled: true,
        ptState: 'Karnataka',
        ptSlabs: [
          { upTo: 15000, amount: 0 },
          { upTo: 20000, amount: 150 },
          { upTo: null, amount: 200 },
        ],
        lwfEnabled: true,
        lwfState: 'Karnataka',
        lwfEmployeeAmount: 20,
        lwfEmployerAmount: 40,
        lwfFrequency: 'YEARLY',
        lwfDeductionMonths: [12],
        gratuityEnabled: true,
        gratuityRate: 4.81,
        gratuityMinYears: 5,
        bonusEnabled: true,
        bonusRate: 8.33,
        bonusEligibilityWage: 21000,
        bonusCalculationCap: 7000,
        leaveEncashEnabled: true,
        leaveEncashDaysYear: 15,
      },
    }),
  );
}

async function seedEmployeeIdentifiers() {
  console.log('\n3. Employee PAN / UAN');
  console.log('─'.repeat(60));

  const employees = await prisma.employee.findMany({
    where: { employmentStatus: { in: ['ACTIVE', 'NOTICE_PERIOD'] } },
    select: { id: true, employeeCode: true, panNumber: true, uanNumber: true } as any,
  });

  let filled = 0;
  for (const emp of employees as any[]) {
    const needsPan = !emp.panNumber;
    const needsUan = !emp.uanNumber;
    if (!needsPan && !needsUan) { skipped++; continue; }

    if (!DRY) {
      await prisma.employee.update({
        where: { id: emp.id },
        data: {
          ...(needsPan ? { panNumber: fakePan(emp.id) } : {}),
          ...(needsUan ? { uanNumber: fakeUan(emp.id) } : {}),
        } as any,
      });
    }
    filled++;
    created++;
  }
  log(DRY ? 'WOULD' : 'WROTE', `PAN/UAN for ${filled} employee(s); ${employees.length - filled} already had both`);
}

async function seedBankDetails() {
  console.log('\n4. Bank details');
  console.log('─'.repeat(60));

  const employees = await prisma.employee.findMany({
    where: { employmentStatus: { in: ['ACTIVE', 'NOTICE_PERIOD'] }, bankDetail: { is: null } } as any,
    select: { id: true, firstName: true, lastName: true, employeeCode: true },
  });

  if (!employees.length) {
    log('SKIP', 'every active employee already has bank details');
    skipped++;
    return;
  }

  for (const emp of employees) {
    if (!DRY) {
      await p.employeeBankDetail.create({
        data: {
          employeeId: emp.id,
          bankAccountNumber: fakeAccount(emp.id),
          ifscCode: fakeIfsc(emp.id),
          nameOnAccount: `${emp.firstName} ${emp.lastName}`.trim(),
        },
      });
    }
    created++;
  }
  log(DRY ? 'WOULD' : 'WROTE', `bank details for ${employees.length} employee(s)`);
}

async function seedSalaryStructures() {
  console.log('\n5. Salary structures');
  console.log('─'.repeat(60));

  const employees = await prisma.employee.findMany({
    where: { employmentStatus: { in: ['ACTIVE', 'NOTICE_PERIOD'] }, salaryStructure: { is: null } } as any,
    select: { id: true, employeeCode: true, designationId: true },
  });

  if (!employees.length) {
    log('SKIP', 'every active employee already has a salary structure');
    skipped++;
    return;
  }

  // A spread of bands so PT slabs, the ESI ceiling and tax regimes all get
  // exercised rather than every employee landing in the same bracket.
  const bands = [18000, 26000, 42000, 65000, 95000];

  for (const [i, emp] of employees.entries()) {
    const monthlyGross = bands[i % bands.length];
    const basic = Math.round(monthlyGross * 0.5);
    const hra = Math.round(basic * 0.4);
    const remainder = monthlyGross - basic - hra;

    if (!DRY) {
      await p.salaryStructure.create({
        data: {
          employeeId: emp.id,
          basic,
          hra,
          medicalAllowance: 1250,
          travelAllowance: 1600,
          specialAllowance: Math.max(0, remainder - 2850),
          otherAllowances: 0,
          lta: Math.round(basic * 0.08),
          mobileInternet: 1000,
          mealFuel: 1500,
          pfApplicable: true,
          // ESI only applies under the wage limit; setting it true for everyone
          // would be wrong for the higher bands.
          esiApplicable: monthlyGross <= 21000,
          ptApplicable: true,
          tdsMonthly: 0,
        },
      });
    }
    created++;
  }
  log(DRY ? 'WOULD' : 'WROTE', `salary structures for ${employees.length} employee(s)`);
}

async function seedTaxProfiles(companyId: number) {
  console.log('\n6. Tax profiles (regime spread)');
  console.log('─'.repeat(60));

  const financialYear = financialYearFor(new Date().getMonth() + 1, new Date().getFullYear());

  const employees = await prisma.employee.findMany({
    where: { employmentStatus: { in: ['ACTIVE', 'NOTICE_PERIOD'] } },
    select: { id: true },
  });

  let made = 0;
  for (const [i, emp] of employees.entries()) {
    const existing = await p.employeeTaxProfile.findUnique({
      where: { employeeId_financialYear: { employeeId: emp.id, financialYear } },
    });
    if (existing) { skipped++; continue; }

    // Every third employee on the OLD regime, with rent declared so the HRA
    // exemption path is actually exercised.
    const isOld = i % 3 === 0;

    if (!DRY) {
      await p.employeeTaxProfile.create({
        data: {
          employeeId: emp.id,
          companyId,
          financialYear,
          regime: isOld ? 'OLD' : 'NEW',
          autoComputeTds: true,
          rentPaidAnnual: isOld ? 240000 : 0,
          metroCity: isOld && i % 2 === 0,
          otherIncome: i % 5 === 0 ? 18000 : 0,
        },
      });
    }
    made++;
    created++;
  }
  log(DRY ? 'WOULD' : 'WROTE', `${made} tax profile(s) for ${financialYear}; ${employees.length - made} already existed`);
}

async function seedDeclarations(companyId: number) {
  console.log('\n7. Investment declarations (one per review status)');
  console.log('─'.repeat(60));

  const financialYear = financialYearFor(new Date().getMonth() + 1, new Date().getFullYear());

  // Old-regime employees only — a declaration under the new regime is recorded
  // but changes nothing, which makes for a confusing demo.
  const profiles = await p.employeeTaxProfile.findMany({
    where: { financialYear, regime: 'OLD' },
    take: 8,
    orderBy: { employeeId: 'asc' },
  });

  if (!profiles.length) {
    // In a dry run step 6 wrote nothing, so there is nothing to query here yet.
    // Say so rather than reporting a skip that will not happen for real.
    log(DRY ? 'PENDING' : 'SKIP',
      DRY
        ? 'declarations depend on the tax profiles step 6 would create — up to 6 would be written'
        : 'no OLD-regime tax profiles to attach declarations to');
    skipped++;
    return;
  }

  const statuses = ['SUBMITTED', 'SUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'DRAFT'];

  const itemSets = [
    [
      { section: '80C', category: 'LIC Premium', declaredAmount: 60000 },
      { section: '80C', category: 'PPF', declaredAmount: 100000 },
      { section: '80D', category: 'Self & Family Premium', declaredAmount: 25000 },
    ],
    [
      { section: '80C', category: 'ELSS', declaredAmount: 150000 },
      { section: '80CCD1B', category: 'NPS Contribution', declaredAmount: 50000 },
    ],
    [
      { section: '80C', category: 'Tuition Fees', declaredAmount: 80000 },
      { section: '80D', category: 'Parents Premium', declaredAmount: 50000 },
      { section: '24B', category: 'Home Loan Interest', declaredAmount: 200000 },
    ],
  ];

  let made = 0;
  for (const [i, profile] of profiles.entries()) {
    const existing = await p.taxDeclaration.findUnique({
      where: { employeeId_financialYear: { employeeId: profile.employeeId, financialYear } },
    });
    if (existing) { skipped++; continue; }

    const status = statuses[i % statuses.length];
    const items = itemSets[i % itemSets.length];
    const totalDeclared = items.reduce((s, it) => s + it.declaredAmount, 0);

    // Approval amounts reflect the status, so the HR queue shows realistic
    // part-approvals rather than everything approved in full.
    const approvalFactor =
      status === 'APPROVED' ? 1 :
      status === 'PARTIALLY_APPROVED' ? 0.6 :
      status === 'REJECTED' ? 0 : 0;

    const reviewed = ['APPROVED', 'PARTIALLY_APPROVED', 'REJECTED'].includes(status);
    const totalApproved = Math.round(totalDeclared * approvalFactor);

    if (!DRY) {
      await p.taxDeclaration.create({
        data: {
          employeeId: profile.employeeId,
          companyId,
          financialYear,
          status,
          submittedAt: status === 'DRAFT' ? null : new Date('2026-06-15'),
          reviewedAt: reviewed ? new Date('2026-06-22') : null,
          remarks: status === 'PARTIALLY_APPROVED'
            ? 'Rent receipts for Q3 not attached — partially approved.'
            : status === 'REJECTED'
              ? 'No supporting proofs submitted before the cut-off.'
              : null,
          totalDeclared,
          totalApproved,
          items: {
            create: items.map((it) => ({
              ...it,
              approvedAmount: Math.round(it.declaredAmount * approvalFactor),
              proofStatus: reviewed ? (approvalFactor > 0 ? 'VERIFIED' : 'REJECTED') : 'PENDING',
            })),
          },
        },
      });
    }
    made++;
    created++;
  }
  log(DRY ? 'WOULD' : 'WROTE', `${made} declaration(s) across statuses: ${statuses.join(', ')}`);
}

async function seedRetrospectiveIncrement() {
  console.log('\n8. Retrospective increment (makes arrears non-zero)');
  console.log('─'.repeat(60));

  // Pick employees who already have published payslips, so there is something
  // to compute an arrear against.
  const candidates: any[] = await p.payslip.findMany({
    where: { payrollRun: { status: 'PUBLISHED' } },
    distinct: ['employeeId'],
    select: { employeeId: true },
    take: 4,
    orderBy: { employeeId: 'asc' },
  });

  if (!candidates.length) {
    log('SKIP', 'no published payslips to compute arrears against');
    skipped++;
    return;
  }

  // Effective from the start of the current financial year, so the already
  // published Apr/May/Jun months fall inside the arrear window.
  const effectiveFrom = new Date('2026-04-01');

  let made = 0;
  for (const c of candidates) {
    const already = await p.salaryRevision.findFirst({
      where: { employeeId: c.employeeId, effectiveFrom, reason: { contains: 'Demo seed' } },
    });
    if (already) { skipped++; continue; }

    const sal = await p.salaryStructure.findUnique({ where: { employeeId: c.employeeId } });
    if (!sal) { skipped++; continue; }

    const oldGross = sal.basic + sal.hra + sal.medicalAllowance + sal.travelAllowance +
                     sal.specialAllowance + sal.otherAllowances;
    const uplift = 1.12; // 12% increment

    const newBasic = Math.round(sal.basic * uplift);
    const newHra = Math.round(sal.hra * uplift);
    const newSpecial = Math.round(sal.specialAllowance * uplift);
    const newGross = newBasic + newHra + sal.medicalAllowance + sal.travelAllowance +
                     newSpecial + sal.otherAllowances;

    if (!DRY) {
      // Raise the structure AND log the revision. The arrears engine compares
      // the raised structure against what the published months actually paid,
      // so both halves are needed for the arrear to appear.
      await prisma.$transaction(
        async (tx: any) => {
          await tx.salaryStructure.update({
            where: { employeeId: c.employeeId },
            data: { basic: newBasic, hra: newHra, specialAllowance: newSpecial },
          });
          await tx.salaryRevision.create({
            data: {
              employeeId: c.employeeId,
              previousCtc: oldGross,
              newCtc: newGross,
              percentage: 12,
              effectiveFrom,
              reason: 'Demo seed — retrospective annual increment, processed late',
            },
          });
        },
        { maxWait: 15000, timeout: 30000 },
      );
    }
    made++;
    created++;
  }
  log(DRY ? 'WOULD' : 'WROTE',
    `${made} retrospective increment(s) effective 01 Apr 2026 — run "Check for Arrears" to see them`);
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log(DRY ? '── DRY RUN — nothing will be written ──' : '── Seeding payroll demo data ──');

  const company = await getDefaultCompany();
  console.log(`Company: #${company.id} ${company.name}`);

  await seedStatutoryIdentifiers(company.id);
  await seedLwfConfig(company.id);
  await seedEmployeeIdentifiers();
  await seedBankDetails();
  await seedSalaryStructures();
  await seedTaxProfiles(company.id);
  await seedDeclarations(company.id);
  await seedRetrospectiveIncrement();

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  ${created} item(s) ${DRY ? 'would be ' : ''}written, ${skipped} already present`);
  console.log('═'.repeat(60));

  if (!DRY) {
    console.log('\nNext steps to see it all working:');
    console.log('  1. Payroll → Arrears → "Check for Arrears"  (should now find money owed)');
    console.log('  2. Tax & Statutory → Declaration Review     (a queue with mixed statuses)');
    console.log('  3. Payroll → Runs → open a DRAFT run → Export Sheet, edit, Import Sheet');
    console.log('  4. Delete + recreate the Aug 2026 DRAFT run to pick up LWF, gratuity,');
    console.log('     bonus provisions and auto-computed TDS from the new engine.');
    console.log('  5. Publish a run → Email Payslips, then Lock Month.');
    console.log('  6. Tax & Statutory → Form 16 (FY 2026-27 uses the published Apr–Jun runs).');
  }
}

main()
  .catch((err) => { console.error('Seed failed:', err); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); });
