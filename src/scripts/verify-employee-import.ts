// Checks the employee bulk-import row validation without touching the database.
//
//   npx ts-node --transpile-only src/scripts/verify-employee-import.ts
import {
  ImportLookups,
  parseImportDate,
  validateEmployeeImportRow,
} from '../lib/employeeImport';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}`, detail ?? ''); }
}
function errorOf(fn: () => unknown): string {
  try { fn(); return ''; } catch (e: any) { return e.message; }
}

const lookups: ImportLookups = {
  departments: new Map([['nursing', 1]]),
  branches: new Map([['main branch', 2]]),
  roles: new Map([['employee', 3]]),
  designations: new Map([['staff nurse', 4]]),
  existingCodes: new Set(['EMP0001']),
};

const good = {
  employeeCode: ' emp1001 ',
  firstName: 'Ravi',
  lastName: 'Kumar',
  gender: 'm',
  dob: '1992-04-15',
  dateOfJoining: 46357, // Excel serial for 2026-12-01
  departmentName: 'NURSING ',
  branchName: 'Main Branch',
  roleName: 'Employee',
  designationName: 'staff nurse',
  reportingManagerCode: 'emp0001',
  employmentType: 'probation',
  employmentStatus: 'Active',
  phone: 9876543210,
  email: 'ravi@example.com',
};

console.log('valid row');
const v = validateEmployeeImportRow(good, lookups);
check('code upper-cased and trimmed', v.data.employeeCode === 'EMP1001', v.data.employeeCode);
check('gender M → MALE', v.data.gender === 'MALE');
check('master names matched case-insensitively', v.data.departmentId === 1 && v.data.designationId === 4);
check('excel serial date', v.data.dateOfJoining.toISOString().slice(0, 10) === '2026-12-01', v.data.dateOfJoining);
check('phone number cell → text', v.data.phone === '9876543210');
check('blank bloodGroup → null (not O+)', v.data.bloodGroup === null);
check('blank employeeType → CLINICAL', v.data.employeeType === 'CLINICAL');
check('manager code kept for second pass', v.managerCode === 'EMP0001');
check('enum beyond old list accepted (TRAINEE)',
  validateEmployeeImportRow({ ...good, employmentType: 'trainee' }, lookups).data.employmentType === 'TRAINEE');
check('bloodGroup normalised', validateEmployeeImportRow({ ...good, bloodGroup: 'b +' }, lookups).data.bloodGroup === 'B+');
check('manager "0" → none', validateEmployeeImportRow({ ...good, reportingManagerCode: 0 }, lookups).managerCode === null);

console.log('rejected rows');
let msg = errorOf(() => validateEmployeeImportRow({ ...good, departmentName: 'Nursng' }, lookups));
check('unknown department rejected, not created', /Department "Nursng" does not exist/.test(msg), msg);
msg = errorOf(() => validateEmployeeImportRow({ ...good, roleName: 'Boss' }, lookups));
check('unknown role rejected', /Role "Boss" does not exist/.test(msg), msg);
msg = errorOf(() => validateEmployeeImportRow({ ...good, phone: '', email: '' }, lookups));
check('blank phone + email both reported', /phone is required/.test(msg) && /email is required/.test(msg), msg);
msg = errorOf(() => validateEmployeeImportRow({ ...good, employeeCode: 'EMP0001' }, lookups));
check('existing code rejected', /already exists/.test(msg), msg);
msg = errorOf(() => validateEmployeeImportRow({ ...good, email: 'not-an-email' }, lookups));
check('bad email rejected', /Invalid email/.test(msg), msg);
msg = errorOf(() => validateEmployeeImportRow({ ...good, bloodGroup: 'Z' }, lookups));
check('bad blood group rejected', /Invalid bloodGroup/.test(msg), msg);
msg = errorOf(() => validateEmployeeImportRow({ ...good, reportingManagerCode: 'EMP1001' }, lookups));
check('self as manager rejected', /own code/.test(msg), msg);
msg = errorOf(() => validateEmployeeImportRow({ ...good, gender: 'X', employmentStatus: 'gone' }, lookups));
check('several problems in one message', /gender/.test(msg) && /employmentStatus/.test(msg), msg);

console.log('dates');
const iso = (x: unknown) => parseImportDate(x)?.toISOString().slice(0, 10) ?? null;
check('YYYY-MM-DD', iso('2026-02-28') === '2026-02-28');
check('DD-MM-YYYY', iso('15-04-1992') === '1992-04-15');
check('DD/MM/YYYY', iso('5/4/1992') === '1992-04-05');
check('31-02 rejected', iso('31-02-2026') === null);
check('MM/DD ambiguity not guessed (04/15/1992)', iso('04/15/1992') === null);
check('free text rejected', iso('April 15') === null);
check('blank → null', iso('') === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
