// Checks the pre-audit security fixes that don't need the database:
//   - the default-deny /api gate and its public-route allowlist
//   - authenticateToken rejecting purpose tokens (MFA challenge, SSE ticket,
//     download grant) and non-HS256 tokens
//   - upload paths that can't leave UPLOADS_DIR, and random stored file names
//
//   npx ts-node src/scripts/verify-security-gate.ts
import 'dotenv/config';
import path from 'path';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { apiAuthGate, authenticateToken, isPublicApiRoute } from '../middleware/authMiddleware';
import { signChallenge, signDownloadGrant } from '../lib/accountSecurity';
import { resolveInUploads, uniqueUploadName, UPLOADS_DIR } from '../lib/fileStorage';

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`));
}

/** Runs a middleware against a fake request; reports whether it called next() or the status it sent. */
async function run(mw: any, method: string, reqPath: string, token?: string): Promise<'next' | number> {
  return new Promise((resolve) => {
    const req: any = { method, path: reqPath, headers: token ? { authorization: `Bearer ${token}` } : {} };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json() { resolve(this.statusCode); return this; },
    };
    Promise.resolve(mw(req, res, () => resolve('next'))).catch(() => resolve(-1));
  });
}

function throws(fn: () => unknown): boolean {
  try { fn(); return false; } catch { return true; }
}

async function main() {
  console.log('\nPublic-route allowlist');
  check('POST /users/login is public', isPublicApiRoute('POST', '/users/login'), true);
  check('POST /users/login/ (trailing slash) is public', isPublicApiRoute('POST', '/users/login/'), true);
  check('POST /auth/mobile/finalize is public', isPublicApiRoute('POST', '/auth/mobile/finalize'), true);
  check('GET /incidents/public/track/<token> is public', isPublicApiRoute('GET', '/incidents/public/track/abc123'), true);
  check('POST /recruiting/applications is public', isPublicApiRoute('POST', '/recruiting/applications'), true);
  check('POST /pip-respond/<token> is public', isPublicApiRoute('POST', '/pip-respond/tok'), true);
  check('GET /recruiting/applications (list) is NOT public', isPublicApiRoute('GET', '/recruiting/applications'), false);
  check('POST /recruiting/jobs (create) is NOT public', isPublicApiRoute('POST', '/recruiting/jobs'), false);
  check('GET /grievances/get-unacknowledged/5 is NOT public', isPublicApiRoute('GET', '/grievances/get-unacknowledged/5'), false);
  check('PUT /employees/5/profile is NOT public', isPublicApiRoute('PUT', '/employees/5/profile'), false);
  check('POST /users/register is NOT public', isPublicApiRoute('POST', '/users/register'), false);
  check('extra segment after a public path is NOT public', isPublicApiRoute('POST', '/users/login/x'), false);
  check('track path with extra segment is NOT public', isPublicApiRoute('GET', '/incidents/public/track/a/b'), false);
  check('different case is NOT public (fails closed)', isPublicApiRoute('POST', '/Users/Login'), false);

  // Tokens. Candidate tokens have no empId, so authenticateToken does not
  // touch the database for them — which lets this run offline.
  const candidate = jwt.sign({ candidateId: 1, role: 'candidate' }, config.jwtSecret, { expiresIn: '5m' });
  const challenge = signChallenge(42);
  const { grant } = signDownloadGrant(42);
  const sse = jwt.sign({ empId: 7, purpose: 'sse' }, config.jwtSecret, { expiresIn: 60 });
  const forged = jwt.sign({ candidateId: 1 }, 'not-the-secret');
  const hs512 = jwt.sign({ candidateId: 1 }, config.jwtSecret, { algorithm: 'HS512' });

  console.log('\nDefault-deny gate');
  check('protected route with no token -> 401', await run(apiAuthGate, 'GET', '/payroll/runs'), 401);
  check('previously-open grievance route with no token -> 401', await run(apiAuthGate, 'GET', '/grievances/get-unacknowledged/3'), 401);
  check('previously-open profile edit with no token -> 401', await run(apiAuthGate, 'PUT', '/employees/3/profile'), 401);
  check('public login route with no token -> next', await run(apiAuthGate, 'POST', '/users/login'), 'next');
  check('public application form with no token -> next', await run(apiAuthGate, 'POST', '/recruiting/applications'), 'next');
  check('CORS preflight (OPTIONS) -> next', await run(apiAuthGate, 'OPTIONS', '/payroll/runs'), 'next');
  check('protected route with a valid session token -> next', await run(apiAuthGate, 'GET', '/payroll/runs', candidate), 'next');

  console.log('\nauthenticateToken rejects non-session tokens');
  check('MFA login-challenge token -> 401', await run(authenticateToken, 'GET', '/x', challenge), 401);
  check('download grant token -> 401', await run(authenticateToken, 'GET', '/x', grant), 401);
  check('SSE stream ticket (carries empId) -> 401', await run(authenticateToken, 'GET', '/x', sse), 401);
  check('token signed with another secret -> 401', await run(authenticateToken, 'GET', '/x', forged), 401);
  check('HS512 token -> 401 (algorithm pinned to HS256)', await run(authenticateToken, 'GET', '/x', hs512), 401);
  check('ordinary session token -> next', await run(authenticateToken, 'GET', '/x', candidate), 'next');

  console.log('\nUpload paths stay inside UPLOADS_DIR');
  const root = path.resolve(UPLOADS_DIR);
  check('resume/x.pdf resolves inside uploads', resolveInUploads('resume/x.pdf'), path.join(root, 'resume', 'x.pdf'));
  check('"../x.js" is refused', throws(() => resolveInUploads('../x.js')), true);
  // "1700_.." is an ordinary folder name, so three "../" only climb back to the root.
  check('"resume/1700_../../../dist/x.js" stays inside uploads', resolveInUploads('resume/1700_../../../dist/x.js'), path.join(root, 'dist', 'x.js'));
  check('"resume/1700_../../../../dist/x.js" is refused', throws(() => resolveInUploads('resume/1700_../../../../dist/x.js')), true);
  check('"resume/../../x" is refused', throws(() => resolveInUploads('resume/../../x')), true);
  check('absolute path is refused', throws(() => resolveInUploads(path.resolve(root, '..', 'etc'))), true);
  check('the uploads root itself is refused', throws(() => resolveInUploads('.')), true);

  console.log('\nRandom stored file names');
  const pattern = /^\d{13}_[0-9a-f]{16}(\.[a-z0-9]{1,8})?$/;
  const traversal = uniqueUploadName('../../../dist/index.js');
  check('traversal name keeps only ".js" and no path', traversal.endsWith('.js') && !traversal.includes('/') && pattern.test(traversal), true);
  check('"My CV.PDF" -> random name ending .pdf', /\.pdf$/.test(uniqueUploadName('My CV.PDF')), true);
  check('backslash path is stripped', /[\\/]/.test(uniqueUploadName('..\\..\\x.png')), false);
  check('odd extension is dropped', pattern.test(uniqueUploadName('x.p<h>p')) && !uniqueUploadName('x.p<h>p').includes('<'), true);
  check('null name still yields a valid name', pattern.test(uniqueUploadName(null)), true);
  check('two names for the same file differ', uniqueUploadName('a.pdf') !== uniqueUploadName('a.pdf'), true);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
