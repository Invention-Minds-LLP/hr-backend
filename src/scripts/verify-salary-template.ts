// ─────────────────────────────────────────────────────────────────────────────
//  Salary template engine verification.
//
//      npm run verify:template
//
//  Pure maths, no database. The properties that matter to finance:
//    • components ALWAYS re-add to the gross, at any gross, to the paisa
//    • CTC inverts exactly (apply then invert returns the original)
//    • the net solver either hits the target or reports how far off it is
//    • a template that does not total 100% is refused, not silently accepted
// ─────────────────────────────────────────────────────────────────────────────

import {
  validateTemplate, componentsFromGross, ctcFromGross, grossFromCtc,
  netFromGross, grossFromNet, applyTemplate, DEFAULT_COMPONENTS,
  TemplateComponent, TemplateLike,
} from '../api/payroll/calc/salaryTemplate';
import { LEGACY_DEFAULT_RATES, StatutoryRates } from '../api/payroll/calc/statutory';

let pass = 0, fail = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n          expected ${JSON.stringify(expected)}\n          actual   ${JSON.stringify(actual)}`));
};
const section = (t: string) => console.log(`\n${t}\n${'─'.repeat(t.length)}`);

const RATES: StatutoryRates = { ...LEGACY_DEFAULT_RATES };

const TPL: TemplateLike = {
  components: DEFAULT_COMPONENTS,
  pfApplicable: true, esiApplicable: true, ptApplicable: true,
};

const withFixed: TemplateLike = {
  ...TPL,
  components: [
    ...DEFAULT_COMPONENTS,
    { key: 'lta', label: 'LTA', percentage: 0, isFixed: true, fixedAmount: 2000, isBalancing: false, orderNo: 6 },
    { key: 'mobileInternet', label: 'Mobile', percentage: 0, isFixed: true, fixedAmount: 1000, isBalancing: false, orderNo: 7 },
  ],
};

// ─── validation ──────────────────────────────────────────────────────────────
section('Validation');

check('default template is valid', validateTemplate(DEFAULT_COMPONENTS).valid, true);
check('default totals 100%', validateTemplate(DEFAULT_COMPONENTS).totalPercentage, 100);

{
  const bad: TemplateComponent[] = DEFAULT_COMPONENTS.map((c) =>
    c.key === 'basic' ? { ...c, percentage: 45 } : c);
  const v = validateTemplate(bad);
  check('95% total is rejected', v.valid, false);
  check('error names the shortfall', v.errors[0].includes('95'), true);
}

{
  const bad = DEFAULT_COMPONENTS.map((c) => ({ ...c, isBalancing: false }));
  check('no balancing component is rejected', validateTemplate(bad).valid, false);
}

{
  const bad = DEFAULT_COMPONENTS.map((c) => ({ ...c, isBalancing: true }));
  check('two balancing components rejected', validateTemplate(bad).valid, false);
}

{
  const noBasic = DEFAULT_COMPONENTS
    .filter((c) => c.key !== 'basic')
    .map((c) => c.key === 'specialAllowance' ? { ...c, percentage: 70 } : c);
  const v = validateTemplate(noBasic);
  check('template without Basic is rejected', v.valid, false);
  check('reason mentions Basic', v.errors.some((e) => e.includes('Basic')), true);
}

{
  const lowBasic = DEFAULT_COMPONENTS.map((c) =>
    c.key === 'basic' ? { ...c, percentage: 30 } :
    c.key === 'specialAllowance' ? { ...c, percentage: 40 } : c);
  const v = validateTemplate(lowBasic);
  check('30% basic is allowed but warned', v.valid, true);
  check('warning mentions PF/gratuity', v.warnings.some((w) => w.includes('gratuity')), true);
}

// ─── rounding: the property that protects the register ───────────────────────
section('Rounding — components must always re-add to gross');

{
  // Awkward grosses chosen to force fractional splits.
  const grosses = [45000, 45001, 33333, 1, 7, 99999.99, 12345.67, 55555.55, 8, 100000 / 3];
  let worst = 0;
  let allExact = true;
  for (const g of grosses) {
    const c = componentsFromGross(TPL, g);
    const sum = Math.round((c.basic + c.hra + c.medicalAllowance + c.travelAllowance +
      c.specialAllowance + c.otherAllowances) * 100) / 100;
    const expected = Math.round(g * 100) / 100;
    const diff = Math.abs(sum - expected);
    if (diff > worst) worst = diff;
    if (diff > 0.005) { allExact = false; console.log(`        gross ${g}: sum ${sum} vs ${expected}`); }
  }
  check('every test gross reconciles exactly', allExact, true);
  check('worst deviation is zero', worst < 0.005, true);
}

{
  // Exhaustive sweep — a paisa of drift at any gross is a bug.
  let bad = 0;
  for (let g = 1000; g <= 200000; g += 137) {
    const c = componentsFromGross(TPL, g);
    const sum = Math.round((c.basic + c.hra + c.medicalAllowance + c.travelAllowance +
      c.specialAllowance + c.otherAllowances) * 100) / 100;
    if (Math.abs(sum - g) > 0.005) bad++;
  }
  check('sweep of 1,453 grosses: zero drift', bad, 0);
}

{
  const c = componentsFromGross(TPL, 45000);
  check('45,000 → basic 50%', c.basic, 22500);
  check('45,000 → HRA 20%', c.hra, 9000);
  check('45,000 → medical 5%', c.medicalAllowance, 2250);
  check('45,000 → conveyance 5%', c.travelAllowance, 2250);
  check('45,000 → special (balancing) 20%', c.specialAllowance, 9000);
  check('45,000 → gross reconciles', c.monthlyGross, 45000);
}

{
  const c = componentsFromGross(withFixed, 45000);
  check('fixed add-ons excluded from gross', c.monthlyGross, 45000);
  check('fixed add-ons totalled separately', c.monthlyFixed, 3000);
}

// ─── CTC round trip ──────────────────────────────────────────────────────────
section('CTC ⇄ gross');

{
  const ctc = ctcFromGross(TPL, 45000, RATES);
  // gross 45,000 + employer PF 12% of basic 22,500 = 2,700
  check('CTC = gross + employer PF', ctc, 47700);
  check('inverts back to the same gross', grossFromCtc(TPL, ctc, RATES), 45000);
}

{
  const ctc = ctcFromGross(withFixed, 45000, RATES);
  check('CTC includes fixed add-ons', ctc, 50700);
  check('inversion nets out the add-ons', grossFromCtc(withFixed, ctc, RATES), 45000);
}

{
  // Round trip across a wide range — an inversion that drifts is a wrong offer.
  let worst = 0;
  for (let g = 5000; g <= 500000; g += 997) {
    const back = grossFromCtc(TPL, ctcFromGross(TPL, g, RATES), RATES);
    worst = Math.max(worst, Math.abs(back - g));
  }
  check('round trip stable across 497 grosses (<1 paisa)', worst < 0.01, true);
}

{
  // With the PF ceiling binding, employer PF stops scaling with gross.
  const capped: StatutoryRates = { ...RATES, pfCapAtCeiling: true };
  const ctc = ctcFromGross(TPL, 100000, capped);
  // basic 50,000 → PF wage capped at 15,000 → employer PF 1,800
  check('capped PF: CTC uses the ceiling', ctc, 101800);
  check('capped PF inverts correctly', grossFromCtc(TPL, ctc, capped), 100000);
}

{
  // Employer-only cap: CTC carries the employer share, so it bends the same way.
  const employerCapped: StatutoryRates = { ...RATES, pfEmployerCapAtCeiling: true };
  const ctc = ctcFromGross(TPL, 100000, employerCapped);
  check('employer-only cap: CTC uses the ceiling', ctc, 101800);
  check('employer-only cap inverts correctly', grossFromCtc(TPL, ctc, employerCapped), 100000);
}

// ─── NET solve ───────────────────────────────────────────────────────────────
section('Net → gross');

{
  // At gross 45,000: PF 2,700, ESI 0 (above limit), PT 200 → net 42,100
  const net = netFromGross(TPL, 45000, RATES, { month: 6 });
  check('net at 45,000 gross', net, 42100);

  const solved = grossFromNet(TPL, 42100, RATES, { month: 6 });
  check('solver recovers gross 45,000', solved.monthlyGross, 45000);
  check('solver reports exact', solved.exact, true);
  check('solver variance is zero', solved.variance, 0);
}

{
  // Low band where ESI applies: gross 18,000 → PF 1,080, ESI 135, PT 150
  const net = netFromGross(TPL, 18000, RATES, { month: 6 });
  check('net at 18,000 gross (ESI applies)', net, 16635);
  const solved = grossFromNet(TPL, 16635, RATES, { month: 6 });
  check('solver recovers 18,000', solved.monthlyGross, 18000);
}

{
  // Broad sweep: solve for the net produced by each gross and confirm we land
  // back on it. This is the property HR actually relies on.
  let exactCount = 0, total = 0, worstVariance = 0;
  for (let g = 10000; g <= 150000; g += 311) {
    const net = netFromGross(TPL, g, RATES, { month: 6 });
    const solved = grossFromNet(TPL, net, RATES, { month: 6 });
    total++;
    if (solved.exact) exactCount++;
    worstVariance = Math.max(worstVariance, Math.abs(solved.variance));
  }
  console.log(`         ${exactCount}/${total} solved exactly, worst variance ${worstVariance.toFixed(2)}`);
  check('every reachable net is solved exactly', exactCount, total);
}

{
  // A net that falls in the ESI cut-off gap should be reported, not faked.
  // Just above the ESI limit the deduction drops by ~157, so a band of nets is
  // unreachable. Probe for one.
  let unreachableFound = false;
  let sample: any = null;
  for (let target = 19500; target <= 21500; target += 1) {
    const solved = grossFromNet(TPL, target, RATES, { month: 6 });
    if (!solved.exact) { unreachableFound = true; sample = solved; break; }
  }
  check('unreachable nets exist and are detected', unreachableFound, true);
  if (sample) {
    check('unreachable net carries an explanatory note', !!sample.note, true);
    check('variance is reported, not zeroed', sample.variance !== 0, true);
    console.log(`         e.g. requested ${sample.requestedNet} → achieved ${sample.achievedNet} (${sample.variance >= 0 ? '+' : ''}${sample.variance})`);
  }
}

{
  const solved = grossFromNet(withFixed, 45100, RATES, { month: 6 });
  const net = netFromGross(withFixed, solved.monthlyGross, RATES, { month: 6 });
  check('fixed add-ons counted in take-home', Math.abs(net - solved.achievedNet) < 0.01, true);
}

{
  const solved = grossFromNet(TPL, 0, RATES);
  check('zero net is handled', solved.monthlyGross, 0);
}

// ─── applyTemplate ───────────────────────────────────────────────────────────
section('applyTemplate — one entry point');

{
  const r = applyTemplate(TPL, 'GROSS', 45000, RATES, { month: 6 });
  check('GROSS mode: gross honoured', r.monthlyGross, 45000);
  check('GROSS mode: CTC derived', r.monthlyCtc, 47700);
  check('GROSS mode: net derived', r.monthlyNet, 42100);
  check('GROSS mode: employer PF', r.employerPf, 2700);
  check('GROSS mode: PF deduction', r.deductions.pf, 2700);
  check('GROSS mode: PT deduction', r.deductions.pt, 200);
}

{
  const r = applyTemplate(TPL, 'CTC', 47700, RATES, { month: 6 });
  check('CTC mode resolves the same structure', r.monthlyGross, 45000);
}

{
  const r = applyTemplate(TPL, 'NET', 42100, RATES, { month: 6 });
  check('NET mode resolves the same structure', r.monthlyGross, 45000);
  check('NET mode reports the solve', r.netSolve?.exact, true);
}

{
  // TDS is excluded by default — structures are defined pre-tax.
  const noTds = applyTemplate(TPL, 'GROSS', 45000, RATES, { month: 6 });
  const withTds = applyTemplate(TPL, 'GROSS', 45000, RATES, { month: 6, includeTds: true, monthlyTds: 3000 });
  check('TDS excluded by default', noTds.deductions.tds, 0);
  check('TDS included when asked', withTds.deductions.tds, 3000);
  check('TDS reduces net', round(noTds.monthlyNet - withTds.monthlyNet), 3000);
}

function round(n: number) { return Math.round(n * 100) / 100; }

console.log(`\n${'═'.repeat(46)}\n  ${pass} passed, ${fail} failed\n${'═'.repeat(46)}`);
process.exit(fail > 0 ? 1 : 0);
