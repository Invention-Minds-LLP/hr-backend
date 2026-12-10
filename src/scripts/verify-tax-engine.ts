// ─────────────────────────────────────────────────────────────────────────────
//  Verification harness for the tax + statutory engines.
//
//  The repo has no jest config, so this is a plain ts-node script in the same
//  style as the other scripts here. It asserts hand-computed expected values —
//  if a slab, cap or rate is edited incorrectly, this fails loudly.
//
//      npx ts-node src/scripts/verify-tax-engine.ts
//
//  Pure functions only: no database connection is opened.
// ─────────────────────────────────────────────────────────────────────────────

import {
  computeAnnualTax,
  computeMonthlyTds,
  computeHraExemption,
  applyChapterViaCaps,
  compareRegimes,
} from '../api/payroll/calc/tax';
import {
  computeStatutory,
  professionalTaxFor,
  isLwfMonth,
  pfWageFor,
  pfEmployerWageFor,
  earnedBasicFor,
  pfAdminChargeForEstablishment,
  LEGACY_DEFAULT_RATES,
} from '../api/payroll/calc/statutory';
import { financialYearFor, fyMonthIndex } from '../api/payroll/calc/taxSlabs';

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}\n          expected: ${JSON.stringify(expected)}\n          actual:   ${JSON.stringify(actual)}`);
  }
}

function section(title: string) {
  console.log(`\n${title}`);
  console.log('─'.repeat(title.length));
}

const FY = '2025-26';

// ─── New regime ──────────────────────────────────────────────────────────────
section('New regime');

{
  // 6L gross → taxable 5.25L after 75k standard deduction. Slab tax 6,250,
  // fully wiped by the 87A rebate (taxable under 12L).
  const r = computeAnnualTax({
    financialYear: FY, regime: 'NEW', annualGrossSalary: 6_00_000,
  });
  check('6L gross → taxable income', r.taxableIncome, 5_25_000);
  check('6L gross → tax before rebate', r.taxBeforeRebate, 6_250);
  check('6L gross → rebate 87A', r.rebate87A, 6_250);
  check('6L gross → total liability is nil', r.totalTaxLiability, 0);
}

{
  // 15L gross → taxable 14.25L. 20,000 + 40,000 + 33,750 = 93,750, no rebate,
  // plus 4% cess = 97,500.
  const r = computeAnnualTax({
    financialYear: FY, regime: 'NEW', annualGrossSalary: 15_00_000,
  });
  check('15L gross → taxable income', r.taxableIncome, 14_25_000);
  check('15L gross → tax before rebate', r.taxBeforeRebate, 93_750);
  check('15L gross → no rebate above 12L', r.rebate87A, 0);
  check('15L gross → cess', r.cess, 3_750);
  check('15L gross → total liability', r.totalTaxLiability, 97_500);
}

{
  // Chapter VI-A must be ignored entirely under the new regime.
  const r = computeAnnualTax({
    financialYear: FY, regime: 'NEW', annualGrossSalary: 15_00_000,
    deductions: [{ section: '80C', amount: 1_50_000 }],
    annualEmployeePf: 60_000,
  });
  check('new regime ignores 80C', r.chapterViaDeductions, 0);
  check('new regime ignores HRA', r.hraExemption, 0);
}

// ─── Old regime ──────────────────────────────────────────────────────────────
section('Old regime');

{
  // 10L gross, 1.5L of 80C. Salary income 9.5L after 50k std deduction,
  // taxable 8L. 12,500 + 60,000 = 72,500 + 4% cess = 75,400.
  const r = computeAnnualTax({
    financialYear: FY, regime: 'OLD', annualGrossSalary: 10_00_000,
    deductions: [{ section: '80C', amount: 1_50_000 }],
  });
  check('10L + 80C → taxable income', r.taxableIncome, 8_00_000);
  check('10L + 80C → tax before rebate', r.taxBeforeRebate, 72_500);
  check('10L + 80C → total liability', r.totalTaxLiability, 75_400);
}

{
  // Employee PF must be folded into 80C automatically.
  const r = computeAnnualTax({
    financialYear: FY, regime: 'OLD', annualGrossSalary: 10_00_000,
    annualEmployeePf: 60_000,
  });
  check('employee PF counts under 80C', r.chapterViaBreakup['80C'], 60_000);
}

// ─── HRA exemption ───────────────────────────────────────────────────────────
section('HRA exemption (least of three)');

check('rent−10% basic is the binding limit',
  computeHraExemption({ annualBasic: 5_00_000, annualHraReceived: 2_00_000, annualRentPaid: 2_40_000, metroCity: false }),
  1_90_000);

check('40% of basic binds for a non-metro high rent',
  computeHraExemption({ annualBasic: 5_00_000, annualHraReceived: 3_00_000, annualRentPaid: 6_00_000, metroCity: false }),
  2_00_000);

check('50% of basic applies in a metro',
  computeHraExemption({ annualBasic: 5_00_000, annualHraReceived: 3_00_000, annualRentPaid: 6_00_000, metroCity: true }),
  2_50_000);

check('no rent declared → no exemption',
  computeHraExemption({ annualBasic: 5_00_000, annualHraReceived: 2_00_000, annualRentPaid: 0, metroCity: true }),
  0);

// ─── Chapter VI-A caps ───────────────────────────────────────────────────────
section('Chapter VI-A caps');

check('80C capped at 1.5L',
  applyChapterViaCaps([{ section: '80C', amount: 2_00_000 }]).total, 1_50_000);

check('80C + 80CCD(1) share one 1.5L ceiling',
  applyChapterViaCaps([
    { section: '80C', amount: 1_50_000 },
    { section: '80CCD1', amount: 50_000 },
  ]).total, 1_50_000);

check('80CCD(1B) is over and above 80C',
  applyChapterViaCaps([
    { section: '80C', amount: 1_50_000 },
    { section: '80CCD1B', amount: 50_000 },
  ]).total, 2_00_000);

check('80D capped at 1L',
  applyChapterViaCaps([{ section: '80D', amount: 1_50_000 }]).total, 1_00_000);

// ─── Monthly TDS spreading ───────────────────────────────────────────────────
section('Monthly TDS spreading');

check('April is FY month index 0', fyMonthIndex(4), 0);
check('March is FY month index 11', fyMonthIndex(3), 11);
check('Jan/Feb/Mar belong to the previous FY start', financialYearFor(2, 2027), '2026-27');
check('April starts a new FY', financialYearFor(4, 2026), '2026-27');

{
  // 15L new regime → 97,500 liability. In April, nothing deducted yet, so it
  // spreads across all 12 months.
  const r = computeMonthlyTds({
    financialYear: FY, regime: 'NEW', annualGrossSalary: 15_00_000,
    month: 4, tdsDeductedSoFar: 0,
  });
  check('April → 12 months remaining', r.remainingMonths, 12);
  check('April → monthly TDS', r.monthlyTds, 8_125);
}

{
  // December is FY index 8, so 4 months remain. With 8 months already
  // recovered, the balance spreads over the remaining 4 — no March cliff.
  const r = computeMonthlyTds({
    financialYear: FY, regime: 'NEW', annualGrossSalary: 15_00_000,
    month: 12, tdsDeductedSoFar: 65_000,
  });
  check('December → 4 months remaining', r.remainingMonths, 4);
  check('December → balance to recover', r.balanceToRecover, 32_500);
  check('December → monthly TDS', r.monthlyTds, 8_125);
}

{
  // Over-deducted: liability already met, so no further TDS. Must never go
  // negative and start refunding through payroll.
  const r = computeMonthlyTds({
    financialYear: FY, regime: 'NEW', annualGrossSalary: 15_00_000,
    month: 1, tdsDeductedSoFar: 2_00_000,
  });
  check('over-deducted → TDS floors at zero', r.monthlyTds, 0);
}

// ─── Regime comparison ───────────────────────────────────────────────────────
section('Regime comparison');

{
  // No deductions at all → the new regime should always win.
  const c = compareRegimes({ financialYear: FY, annualGrossSalary: 12_00_000 });
  check('no deductions → new regime recommended', c.recommended, 'NEW');
}

{
  // At 12L the new regime still wins even with heavy deductions: taxable income
  // lands under the 12L rebate threshold, so the liability is nil and no amount
  // of Chapter VI-A can beat zero. Worth locking in — it is the single most
  // common misconception when HR advises employees on regime choice.
  const c = compareRegimes({
    financialYear: FY,
    annualGrossSalary: 12_00_000,
    deductions: [
      { section: '80C', amount: 1_50_000 },
      { section: '80CCD1B', amount: 50_000 },
      { section: '80D', amount: 50_000 },
    ],
    hra: { annualBasic: 6_00_000, annualHraReceived: 2_40_000, annualRentPaid: 3_00_000, metroCity: true },
  });
  check('12L + heavy deductions → new regime still wins', c.recommended, 'NEW');
  check('12L new regime liability is nil', c.new.totalTaxLiability, 0);
}

{
  // 25L with the full deduction set. Old: taxable 15.5L → 2,77,500 + 4% cess
  // = 2,88,600. New: taxable 24.25L → 3,07,500 + 4% cess = 3,19,800.
  const c = compareRegimes({
    financialYear: FY,
    annualGrossSalary: 25_00_000,
    deductions: [
      { section: '80C', amount: 1_50_000 },
      { section: '80CCD1B', amount: 50_000 },
      { section: '80D', amount: 1_00_000 },
      { section: '24B', amount: 2_00_000 },
    ],
    hra: { annualBasic: 10_00_000, annualHraReceived: 4_00_000, annualRentPaid: 5_00_000, metroCity: true },
  });
  check('25L → old regime taxable income', c.old.taxableIncome, 15_50_000);
  check('25L → old regime liability', c.old.totalTaxLiability, 2_88_600);
  check('25L → new regime taxable income', c.new.taxableIncome, 24_25_000);
  check('25L → new regime liability', c.new.totalTaxLiability, 3_19_800);
  check('25L + full deductions → old regime recommended', c.recommended, 'OLD');
  check('25L → reported saving', c.saving, 31_200);
}

// ─── Statutory ───────────────────────────────────────────────────────────────
section('Statutory components');

check('PF on full basic when uncapped',
  pfWageFor(20_000, LEGACY_DEFAULT_RATES), 20_000);

check('PF restricted to the ceiling when capped',
  pfWageFor(20_000, { ...LEGACY_DEFAULT_RATES, pfCapAtCeiling: true }), 15_000);

check('employer-only cap leaves the employee PF wage on full basic',
  pfWageFor(20_000, { ...LEGACY_DEFAULT_RATES, pfEmployerCapAtCeiling: true }), 20_000);
check('employer-only cap restricts the employer PF wage',
  pfEmployerWageFor(20_000, { ...LEGACY_DEFAULT_RATES, pfEmployerCapAtCeiling: true }), 15_000);

check('earned basic after 5 LOP of 30', earnedBasicFor(16_000, 30, 5), 13_333.33);
check('earned basic for a legacy payslip without working days', earnedBasicFor(16_000, 0, 5), 16_000);

{
  // Capped company, basic 16,000 with 5 LOP of 30: PF is on the EARNED 13,333.33
  // (below the ceiling), not min(16,000, 15,000). This is the wage the ECR files.
  const capped = { ...LEGACY_DEFAULT_RATES, pfCapAtCeiling: true };
  const r = computeStatutory({
    rates: capped,
    flags: { pfApplicable: true, esiApplicable: false, ptApplicable: false },
    earnedBasic: earnedBasicFor(16_000, 30, 5), earnedGross: 13_333.33,
    fullMonthGross: 16_000, fullMonthBasic: 16_000,
    month: 9,
  });
  check('capped PF follows earned basic below the ceiling', r.pfEmployee, 1_600);
  check('ECR EPF wage matches the contribution', Math.round(pfWageFor(earnedBasicFor(16_000, 30, 5), capped) * 0.12), Math.round(r.pfEmployee));
}

{
  // Employer-only cap on 20,000 basic: employee 12% of 20,000, employer 12% of 15,000.
  const r = computeStatutory({
    rates: { ...LEGACY_DEFAULT_RATES, pfEmployerCapAtCeiling: true },
    flags: { pfApplicable: true, esiApplicable: false, ptApplicable: false },
    earnedBasic: 20_000, earnedGross: 40_000,
    fullMonthGross: 40_000, fullMonthBasic: 20_000,
    month: 9,
  });
  check('employer-only cap: employee PF on full basic', r.pfEmployee, 2_400);
  check('employer-only cap: employer PF + EPS on the ceiling', Math.round(r.pfEmployer + r.epsEmployer), 1_800);
  check('employer-only cap: EDLI on the ceiling', r.edliCharges, 75);
}

// ── EPFO wage-ceiling revision, ₹15,000 → ₹25,000 from 17 Sep 2026 ───────────
// The figures come from the EPFO FAQ (Q7, Q13). A/c 1 differs by ₹1 from the
// FAQ's table at wages sitting exactly on a ceiling: the FAQ splits a rounded
// 12%, while the portal — and the client's accepted Feb 2025 ECR — round 8.33%
// and 3.67% separately. The accepted file wins.
{
  const r25 = { ...LEGACY_DEFAULT_RATES, pfCapAtCeiling: true, pfWageCeiling: 25_000 };
  const on = (wage: number, flags?: Partial<{ epsApplicable: boolean }>) => computeStatutory({
    rates: r25,
    flags: { pfApplicable: true, esiApplicable: false, ptApplicable: false, ...flags },
    earnedBasic: wage, earnedGross: wage, fullMonthGross: wage, fullMonthBasic: wage, month: 10,
  });

  const a = on(10_000);
  check('FAQ 10,000: EE / EPS / A1', [a.pfEmployee, Math.round(a.epsEmployer), Math.round(a.pfEmployer)], [1_200, 833, 367]);
  check('FAQ 10,000: EDLI and admin', [a.edliCharges, a.pfAdminCharges], [50, 50]);

  const b = on(20_000);
  check('FAQ 20,000: EE / EPS / A1', [b.pfEmployee, Math.round(b.epsEmployer), Math.round(b.pfEmployer)], [2_400, 1_666, 734]);
  check('FAQ 20,000: EDLI and admin', [b.edliCharges, b.pfAdminCharges], [100, 100]);

  const c = on(25_000);
  check('FAQ 25,000 (new cap): EE and EPS', [c.pfEmployee, Math.round(c.epsEmployer)], [3_000, 2_083]);

  // Above the ceiling and outside EPS: the employer's whole 12% stays in A/c 1,
  // while EDLI and admin are still reckoned on the ceiling.
  const d = on(35_000, { epsApplicable: false });
  check('FAQ 35,000: no EPS for a non-member', d.epsEmployer, 0);
  check('FAQ 35,000: employer 12% all to EPF', d.pfEmployer, 3_000);
  check('FAQ 35,000: EDLI and admin on the ceiling', [d.edliCharges, d.pfAdminCharges], [125, 125]);

  // Q7 Scenario C — Sept 2026 wage split across the two ceilings, fed in as the
  // prorated wage: 15,000 × 16/30 + 20,000 × 14/30.
  const e = on(15_000 * 16 / 30 + 20_000 * 14 / 30);
  check('FAQ Q7-C: EE on the split wage', e.pfEmployee, 2_080);
  check('FAQ Q7-C: A/c 1 and EPS', [e.pfEmployer, e.epsEmployer], [636.13, 1_443.87]);
  check('FAQ Q7-C: EDLI and admin', [e.edliCharges, e.pfAdminCharges], [86.67, 86.67]);
}

check('admin charge floor applies with contributing members',
  pfAdminChargeForEstablishment(120, 4, LEGACY_DEFAULT_RATES), 500);
check('admin charge floor for a month with no members',
  pfAdminChargeForEstablishment(0, 0, LEGACY_DEFAULT_RATES), 75);
check('admin charge above the floor is kept',
  pfAdminChargeForEstablishment(1_250, 30, LEGACY_DEFAULT_RATES), 1_250);

check('PT nil below the first slab', professionalTaxFor(14_000, null, 5), 0);
check('PT middle slab', professionalTaxFor(16_000, null, 5), 150);
check('PT top slab', professionalTaxFor(25_000, null, 5), 200);

check('LWF monthly is always collected', isLwfMonth(7, 'MONTHLY', null), true);
check('LWF half-yearly collects in June', isLwfMonth(6, 'HALF_YEARLY', null), true);
check('LWF half-yearly skips July', isLwfMonth(7, 'HALF_YEARLY', null), false);
check('LWF honours explicit months', isLwfMonth(3, 'HALF_YEARLY', [3, 9]), true);

{
  const r = computeStatutory({
    rates: LEGACY_DEFAULT_RATES,
    flags: { pfApplicable: true, esiApplicable: true, ptApplicable: true },
    earnedBasic: 10_000, earnedGross: 20_000,
    fullMonthGross: 20_000, fullMonthBasic: 10_000,
    month: 7,
  });
  check('PF employee 12% of basic', r.pfEmployee, 1_200);
  check('EPS capped at the ceiling wage', r.epsEmployer, 833);
  check('PF + EPS employer sums to 12%', Math.round(r.pfEmployer + r.epsEmployer), 1_200);
  check('ESI employee 0.75%', r.esiEmployee, 150);
  check('ESI employer 3.25%', r.esiEmployer, 650);
  check('PT from default slabs', r.professionalTax, 200);
  check('LWF off by default', r.lwfEmployee, 0);
  check('gratuity provision 4.81% of basic', r.gratuityProvision, 481);
  check('deductions exclude employer cost', r.totalEmployeeDeductions, 1_550);
}

{
  // Above the ESI wage limit → no ESI at all.
  const r = computeStatutory({
    rates: LEGACY_DEFAULT_RATES,
    flags: { pfApplicable: true, esiApplicable: true, ptApplicable: true },
    earnedBasic: 30_000, earnedGross: 60_000,
    fullMonthGross: 60_000, fullMonthBasic: 30_000,
    month: 7,
  });
  check('ESI not applied above the wage limit', r.esiEmployee, 0);
}

{
  // Eligibility uses the FULL-month gross: unpaid leave must not pull someone
  // below the limit and make them ESI-eligible.
  const r = computeStatutory({
    rates: LEGACY_DEFAULT_RATES,
    flags: { pfApplicable: true, esiApplicable: true, ptApplicable: true },
    earnedBasic: 12_000, earnedGross: 18_000,
    fullMonthGross: 25_000, fullMonthBasic: 15_000,
    month: 7,
  });
  check('ESI eligibility uses full-month gross, not prorated', r.esiEmployee, 0);
}

// ─── Summary ─────────────────────────────────────────────────────────────────
console.log(`\n${'═'.repeat(46)}`);
console.log(`  ${passed} passed, ${failed} failed`);
console.log('═'.repeat(46));

process.exit(failed > 0 ? 1 : 0);
