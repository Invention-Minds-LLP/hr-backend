/**
 * Checks for the payroll access audit (lib/payrollAudit.ts).
 *   npx ts-node --transpile-only src/scripts/verify-payroll-audit.ts
 *
 * Also walks every route file under the payroll prefixes and fails if a route
 * has no human-readable action — so a new payroll endpoint can't slip into the
 * log as a bare "GET /api/…" without someone noticing.
 */
import fs from 'fs';
import path from 'path';
import {
  describePayrollRequest,
  isPayrollAuditPath,
  normalizePath,
  pathMatchesPrefixes,
  PAYROLL_SCREENS,
} from '../lib/payrollAudit';
import { PERMISSION_KEYS, computePermissions } from '../lib/permissions';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failed += 1;
}

// Prefix matching on segment boundaries
check('payroll path matches', isPayrollAuditPath('/api/payroll/runs/5'));
check('bare prefix matches', isPayrollAuditPath('/api/loans'));
check('visit path matches', isPayrollAuditPath('/api/payroll-audit/visit/my-tax'));
check('non-payroll path excluded', !isPayrollAuditPath('/api/employees/5'));
check('look-alike prefix excluded', !isPayrollAuditPath('/api/taxonomy'));
check('prisma fragment has exact + child match', JSON.stringify(pathMatchesPrefixes(['/api/tax'])) ===
  JSON.stringify([{ path: '/api/tax' }, { path: { startsWith: '/api/tax/' } }]));

// Normalisation
check('ids normalised', normalizePath('/api/payroll/runs/12/calendar/345') === '/api/payroll/runs/:id/calendar/:id');
check('file name kept', normalizePath('/api/payroll/runs/7/working-sheet.xlsx') === '/api/payroll/runs/:id/working-sheet.xlsx');

// Descriptions
const d1 = describePayrollRequest('GET', '/api/payroll/payslips/42/pdf');
check('payslip pdf action', d1.kind === 'call' && d1.module === 'Payroll' && d1.action === 'Downloaded a payslip PDF', JSON.stringify(d1));
const d2 = describePayrollRequest('PATCH', '/api/payroll/runs/3/publish');
check('publish action', d2.action === 'Published a payroll run', d2.action);
const d3 = describePayrollRequest('GET', '/api/payroll/statutory/summary');
check('statutory summary not mistaken for a download', d3.action === 'Viewed the statutory summary', d3.action);
const d4 = describePayrollRequest('GET', '/api/payroll/statutory/pf-ecr');
check('statutory download', d4.action === 'Downloaded a statutory file', d4.action);
const d5 = describePayrollRequest('POST', '/api/payroll-audit/visit/admin-payroll');
check('visit described', d5.kind === 'visit' && d5.action === 'Opened screen: Payroll' && d5.screen === 'admin-payroll', JSON.stringify(d5));
const d6 = describePayrollRequest('GET', '/api/tax/form16/download/9');
check('tax module + action', d6.module === 'Tax' && d6.action === "Downloaded an employee's Form 16", JSON.stringify(d6));
const d7 = describePayrollRequest('GET', '/api/payroll/brand-new-endpoint');
check('unknown route falls back to method + path', d7.action === 'GET /api/payroll/brand-new-endpoint', d7.action);

// Every payroll route has a named action
const ROUTE_FILES: [string, string][] = [
  ['/api/payroll', 'api/payroll/payroll.routes.ts'],
  ['/api/tax', 'api/tax/tax.routes.ts'],
  ['/api/companies', 'api/company/company.routes.ts'],
  ['/api/loans', 'api/loan/loan.routes.ts'],
  ['/api/incentives', 'api/incentive/incentive.routes.ts'],
  ['/api/payroll-audit', 'api/payroll-audit/payroll-audit.routes.ts'],
];
const unnamed: string[] = [];
let routeCount = 0;
for (const [prefix, file] of ROUTE_FILES) {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  for (const m of src.matchAll(/router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g)) {
    routeCount += 1;
    const method = m[1].toUpperCase();
    // Express params → a concrete sample path
    const sample = (prefix + (m[2] === '/' ? '' : m[2]))
      .replace(/:screen/, 'my-tax')
      .replace(/:type/, 'pf-ecr')
      .replace(/:[A-Za-z]+/g, '1');
    const d = describePayrollRequest(method, sample);
    if (d.action.startsWith(`${method} /api/`)) unnamed.push(`${method} ${sample}`);
  }
}
check(`all ${routeCount} payroll routes have a named action`, unnamed.length === 0, unnamed.join(', '));

// Screens + permission
check('payroll-audit screen registered', !!PAYROLL_SCREENS['payroll-audit']);
check('permission key in catalog', (PERMISSION_KEYS as readonly string[]).includes('admin.payrollAudit.view'));
const base = { empId: 99, deptId: 2, designation: '', departmentName: 'Accounts' };
check('HR Manager gets it', computePermissions({ ...base, roleId: 1, roleName: 'HR Manager' }).includes('admin.payrollAudit.view'));
check('Management gets it', computePermissions({ ...base, roleId: 4, roleName: 'Management' }).includes('admin.payrollAudit.view'));
check('HR-dept executive does not', !computePermissions({ ...base, roleId: 2, deptId: 1, roleName: 'Executive', departmentName: 'HR' }).includes('admin.payrollAudit.view'));

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
