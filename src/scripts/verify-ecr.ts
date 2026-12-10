// Checks the PF ECR line format and contribution rounding against the values the
// EPFO portal expects. Pure — no database reads or writes.
//
//   npm run verify:ecr
import { ecrLine, ecrBody, isValidUan } from '../api/payroll/statutoryFilings';
import { LEGACY_DEFAULT_RATES } from '../api/payroll/calc/statutory';

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`));
}

const capped = { ...LEGACY_DEFAULT_RATES, pfCapAtCeiling: true };
const member = { uan: '100000000001', name: 'TEST MEMBER', grossWages: 19067, ncpDays: 0 };

console.log('\nContribution rounding (portal recomputes from the wages)');
check('capped at 15,000: ER share is 551, not 1800 − 1250 = 550',
  ecrLine({ ...member, epfWage: 15000, erWage: 15000 }, capped).line,
  '100000000001#~#TEST MEMBER#~#19067#~#15000#~#15000#~#15000#~#1800#~#1250#~#551#~#0#~#0');

check('14,000 wage below the ceiling',
  ecrLine({ ...member, grossWages: 14000, epfWage: 14000, erWage: 14000 }, capped).line,
  '100000000001#~#TEST MEMBER#~#14000#~#14000#~#14000#~#14000#~#1680#~#1166#~#514#~#0#~#0');

check('uncapped 20,000: EPS and EDLI wages still stop at the ceiling',
  ecrLine({ ...member, grossWages: 40000, epfWage: 20000, erWage: 20000 }, LEGACY_DEFAULT_RATES).line,
  '100000000001#~#TEST MEMBER#~#40000#~#20000#~#15000#~#15000#~#2400#~#1250#~#1151#~#0#~#0');

check('employer-only cap: employee on 20,000, employer on 15,000',
  ecrLine({ ...member, grossWages: 40000, epfWage: 20000, erWage: 15000 },
    { ...LEGACY_DEFAULT_RATES, pfEmployerCapAtCeiling: true }).line,
  '100000000001#~#TEST MEMBER#~#40000#~#20000#~#15000#~#15000#~#2400#~#1250#~#551#~#0#~#0');

check('member outside EPS: nil pension wage, EDLI still on the ceiling, 12% to A/c 1',
  ecrLine({ ...member, grossWages: 40000, epfWage: 25000, erWage: 25000, epsMember: false },
    { ...LEGACY_DEFAULT_RATES, pfWageCeiling: 25000 }).line,
  '100000000001#~#TEST MEMBER#~#40000#~#25000#~#0#~#25000#~#3000#~#0#~#3000#~#0#~#0');

check('NCP days carried as whole days',
  ecrLine({ ...member, epfWage: 15000, erWage: 15000, ncpDays: 3 }, capped).line.split('#~#')[9], '3');

console.log('\nUAN');
check('12-digit UAN is valid', isValidUan('102138513735'), true);
check('surrounding spaces are tolerated', isValidUan(' 102138513735 '), true);
check('blank UAN is rejected', isValidUan(''), false);
check('missing UAN is rejected', isValidUan(null), false);
check('short UAN is rejected', isValidUan('12345'), false);

console.log('\nFile shape (matches the accepted upload)');
const body = ecrBody(['a#~#1', 'b#~#2']);
check('starts with a UTF-8 BOM', body.charCodeAt(0), 0xfeff);
check('CRLF between lines, no trailing newline', body.slice(1), 'a#~#1\r\nb#~#2');

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
