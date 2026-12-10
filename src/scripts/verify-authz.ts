// Checks the phase 3 authorization fixes that don't need the database:
//   - every sensitive route carries a guard beyond authenticateToken
//   - routers gated as a whole (router.use) have that gate before any route
//   - requireSelfOrPermission lets the caller act on themselves without a lookup
//   - checkApprover refuses self-approval before touching the database
//   - every export table has a permission mapping (no silent fallthrough)
//
//   npx ts-node src/scripts/verify-authz.ts
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { requireSelfOrPermission } from '../middleware/authMiddleware';
import { checkApprover } from '../lib/approverCheck';
import { TABLE_PERMISSION } from '../api/export/export.routes';

import payrollRoutes from '../api/payroll/payroll.routes';
import compOffRoutes from '../api/comp-off/comp-off.routes';
import pipRoutes from '../api/pip/pip.routes';
import committeeRoutes from '../api/committee/committee.routes';
import internshipRoutes from '../api/internship/internship.routes';
import poshRoutes from '../api/posh/posh.routes';
import smsRoutes from '../api/sms/sms.routes';
import shiftRoutes from '../api/shift/shift.routes';
import appraisalRoutes from '../api/appraisal/appraisal.routes';
import testAttemptRoutes from '../api/test-attempt/test-attempt.routes';
import incidentRoutes from '../api/incident/incident.routes';
import mobileAttendanceRoutes from '../api/mobile-attendance/mobile-attendance.routes';
import grievanceRoutes from '../api/grievance/grievance.routes';
import attendanceRoutes from '../api/attendance/attendance.routes';

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`));
}

/** Number of handlers on a route: auth + guard(s) + controller. */
function handlerCount(router: any, method: string, routePath: string): number {
  for (const layer of router.stack) {
    if (layer.route?.path === routePath && layer.route.methods[method.toLowerCase()]) {
      return layer.route.stack.length;
    }
  }
  return -1;
}

/**
 * A route is guarded if it has more than authenticateToken + the handler.
 * Routers that run authenticateToken once via router.use (PIP) need only a
 * guard + the handler on the route itself.
 */
function guarded(router: any, method: string, routePath: string): boolean {
  const first = router.stack.findIndex((l: any) => l.route);
  const authAtRouterLevel = router.stack.slice(0, first).some((l: any) => !l.route);
  return handlerCount(router, method, routePath) >= (authAtRouterLevel ? 2 : 3);
}

/** True if the router has a router.use() layer before its first route (a whole-router gate). */
function gatedAsWhole(router: any): boolean {
  const first = router.stack.findIndex((l: any) => l.route);
  const uses = router.stack.slice(0, first).filter((l: any) => !l.route);
  return uses.length >= 2; // authenticateToken + requirePermission
}

async function runMw(mw: any, req: any): Promise<'next' | number> {
  return new Promise((resolve) => {
    const res: any = {
      statusCode: 200,
      locals: {},
      status(code: number) { this.statusCode = code; return this; },
      json() { resolve(this.statusCode); return this; },
    };
    Promise.resolve(mw(req, res, () => resolve('next'))).catch(() => resolve(-1));
  });
}

async function main() {
  console.log('\nRoute guards (beyond authenticateToken)');
  const mustGuard: [string, any, string, string][] = [
    ['payroll run list', payrollRoutes, 'GET', '/runs'],
    ['comp-off credit create', compOffRoutes, 'POST', '/'],
    ['comp-off credit delete', compOffRoutes, 'DELETE', '/:id'],
    ['comp-off register list', compOffRoutes, 'GET', '/'],
    ['PIP initiate', pipRoutes, 'POST', '/initiate'],
    ['PIP detail', pipRoutes, 'GET', '/:id'],
    ['PIP responses (own or admin)', pipRoutes, 'GET', '/:id/responses'],
    ['PIP log response (own or admin)', pipRoutes, 'POST', '/:id/log-response'],
    ['POSH add hearing', poshRoutes, 'POST', '/:id/hearing'],
    ['POSH status', poshRoutes, 'PATCH', '/:id/status'],
    ['POSH hearing attendees write', poshRoutes, 'POST', '/hearings/:hearingId/attendees'],
    ['SMS send-otp', smsRoutes, 'POST', '/send-otp'],
    ['shift template create', shiftRoutes, 'POST', '/templates'],
    ['shift assignment create', shiftRoutes, 'POST', '/assignments'],
    ['shift attendance report', shiftRoutes, 'GET', '/attendance-report'],
    ['appraisal hr-verify', appraisalRoutes, 'PATCH', '/:id/hr-verify'],
    ['appraisal hr-review', appraisalRoutes, 'POST', '/:id/hr-review'],
    ['appraisal detail', appraisalRoutes, 'GET', '/detail/:id'],
    ['appraisal admin seed', appraisalRoutes, 'POST', '/admin/seed-review-questions'],
    ['test evaluate', testAttemptRoutes, 'POST', '/evaluate'],
    ['test attempts list', testAttemptRoutes, 'GET', '/'],
    ['assigned test read', testAttemptRoutes, 'GET', '/:id'],
    ['incident read', incidentRoutes, 'GET', '/:id'],
    ['incident update', incidentRoutes, 'PATCH', '/:id'],
    ['incident CAPA update', incidentRoutes, 'PATCH', '/capa/:capaId'],
    ['incident dashboard', incidentRoutes, 'GET', '/dashboard'],
    ['mobile punches today', mobileAttendanceRoutes, 'GET', '/today/:employeeId'],
    ['grievance acks by employee', grievanceRoutes, 'GET', '/acknowledge/:employeeId'],
    ['attendance approve', attendanceRoutes, 'POST', '/approve'],
  ];
  for (const [label, router, method, p] of mustGuard) {
    check(`${label} (${method} ${p}) is guarded`, guarded(router, method, p), true);
  }

  console.log('\nWhole-router gates');
  check('committees router gated', gatedAsWhole(committeeRoutes), true);
  check('internships router gated', gatedAsWhole(internshipRoutes), true);

  console.log('\nrequireSelfOrPermission (no DB needed for these cases)');
  const selfOr = requireSelfOrPermission('employeeId', 'admin.payroll.view');
  check('own id passes', await runMw(selfOr, { params: { employeeId: '7' }, query: {}, user: { empId: 7 } }), 'next');
  check('no id passes (handler acts on caller)', await runMw(selfOr, { params: {}, query: {}, user: { empId: 7 } }), 'next');

  console.log('\ncheckApprover');
  check('self-approval refused', await checkApprover(7, 'HR_MANAGER', { id: 7 }), 'You cannot approve your own request');
  check('no caller refused', await checkApprover(0, 'INCHARGE', { id: 7 }), 'Not authenticated');

  console.log('\nExport table map');
  const ctrl = fs.readFileSync(path.join(__dirname, '../api/export/export.controller.ts'), 'utf8');
  const cases = [...ctrl.matchAll(/case\s+['"]([a-z0-9-]+)['"]/g)].map(m => m[1]);
  const unmapped = cases.filter(t => !Object.prototype.hasOwnProperty.call(TABLE_PERMISSION, t));
  check(`all ${cases.length} export tables have a permission entry`, unmapped, []);
  const sensitive = ['users', 'roles', 'permissions', 'posh-cases'];
  for (const t of sensitive) {
    if (cases.includes(t)) check(`export "${t}" needs a key`, TABLE_PERMISSION[t] !== null && TABLE_PERMISSION[t] !== undefined, true);
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
