// Checks the offboarding rules that decide money, access and paperwork.
// Pure — no database reads or writes.
//
//   npm run verify:offboarding
import {
  computeClearanceDecision, exitDocumentEligibility, lastWorkingDayFor, coversDepartment,
  resolveClearanceDepartments,
} from '../api/resignation/offboardingRules';

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`));
}

const items = (...statuses: string[]) => statuses.map((status) => ({ status: status as any }));

console.log('\nClearance decision (computed from the checklist, never chosen)');
check('any DUE item rejects the clearance',
  computeClearanceDecision(items('CLEARED', 'DUE', 'NA')), 'REJECTED');
check('all cleared approves it',
  computeClearanceDecision(items('CLEARED', 'CLEARED')), 'APPROVED');
check('cleared + not-applicable approves it',
  computeClearanceDecision(items('CLEARED', 'NA')), 'APPROVED');
check('anything still pending keeps it pending',
  computeClearanceDecision(items('CLEARED', 'PENDING')), 'PENDING');
check('an empty checklist is not an approval',
  computeClearanceDecision(items()), 'PENDING');
check('a DUE item outranks a pending one',
  computeClearanceDecision(items('PENDING', 'DUE')), 'REJECTED');

console.log('\nLast working day (drives payroll and the access cut-off)');
const proposed = new Date('2026-10-31');
const actual = new Date('2026-10-15');
check('the actual date wins when set', lastWorkingDayFor({ actualLastWorkingDay: actual, proposedLastWorkingDay: proposed }), actual);
check('a blank actual date falls back to the proposed one',
  lastWorkingDayFor({ actualLastWorkingDay: null, proposedLastWorkingDay: proposed }), proposed);
check('nothing at all is null',
  lastWorkingDayFor({ actualLastWorkingDay: null, proposedLastWorkingDay: null }), null);

console.log('\nWho covers a department (an HOD can head several)');
check('a department they head', coversDepartment({ isHR: false, headedDepartmentIds: [2, 7] }, 7), true);
check('a department they do not head', coversDepartment({ isHR: false, headedDepartmentIds: [2, 7] }, 3), false);
check('HR covers every department', coversDepartment({ isHR: true, headedDepartmentIds: [] }, 99), true);
check('no department on the clearance', coversDepartment({ isHR: false, headedDepartmentIds: [2] }, null), false);

console.log('\nWhich departments must clear the leaver');
check("the leaver's own department decides",
  resolveClearanceDepartments({ employeeDepartmentId: 5, mappedDepartmentIds: [1, 2, 3], defaultDepartmentIds: [9] }),
  [1, 2, 3]);
check('no mapping falls back to the org-wide default list',
  resolveClearanceDepartments({ employeeDepartmentId: 5, mappedDepartmentIds: [], defaultDepartmentIds: [1, 9] }),
  [1, 9]);
check('their own department is never added (that is the HOD clearance)',
  resolveClearanceDepartments({ employeeDepartmentId: 2, mappedDepartmentIds: [1, 2, 3], defaultDepartmentIds: [] }),
  [1, 3]);
check('duplicates collapse',
  resolveClearanceDepartments({ employeeDepartmentId: 5, mappedDepartmentIds: [1, 1, 3], defaultDepartmentIds: [] }),
  [1, 3]);
check('nothing configured anywhere means no department clearances',
  resolveClearanceDepartments({ employeeDepartmentId: 5, mappedDepartmentIds: [], defaultDepartmentIds: [] }),
  []);

console.log('\nCertificate and letters are issued only when the exit is finished');
const ready = {
  status: 'APPROVED',
  clearances: [{ decision: 'APPROVED' }, { decision: 'APPROVED' }],
  handoverTasks: [{ status: 'DONE' }],
  settlementStatus: 'PAID',
};
check('everything settled → eligible', exitDocumentEligibility(ready as any).eligible, true);
check('a pending clearance blocks it',
  exitDocumentEligibility({ ...ready, clearances: [{ decision: 'PENDING' }] } as any).eligible, false);
check('an unfinished handover task blocks it',
  exitDocumentEligibility({ ...ready, handoverTasks: [{ status: 'OPEN' }] } as any).eligible, false);
check('settlement not paid blocks it',
  exitDocumentEligibility({ ...ready, settlementStatus: 'DUE' } as any).eligible, false);
check('a draft resignation blocks it',
  exitDocumentEligibility({ ...ready, status: 'UNDER_REVIEW' } as any).eligible, false);
check('no clearances at all is not "all approved"',
  exitDocumentEligibility({ ...ready, clearances: [] } as any).eligible, false);
check('a completed exit still issues documents',
  exitDocumentEligibility({ ...ready, status: 'COMPLETED' } as any).eligible, true);
check('the reason is reported back',
  exitDocumentEligibility({ ...ready, settlementStatus: 'PROCESSING' } as any).details.settlementPaid, false);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
