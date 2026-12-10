// Checks the phase 4 login-hardening pieces that don't need the database:
//   - default-password detection and the new-password rules
//   - the first-login token (purpose-bound, rejected as a session token)
//   - the public first-login routes in the /api gate
//   - the in-memory OTP store's 5-attempt cap and one-time use
//
//   npx ts-node src/scripts/verify-login-hardening.ts
import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { authenticateToken, isPublicApiRoute } from '../middleware/authMiddleware';
import {
  isDefaultPassword,
  newPasswordProblem,
  readFirstLoginToken,
  signChallenge,
  signFirstLoginToken,
  LOCKOUT_MAX_FAILURES,
} from '../lib/accountSecurity';
import { OtpService } from '../services/otp.service';

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`));
}

function throws(fn: () => unknown): boolean {
  try { fn(); return false; } catch { return true; }
}

async function runMw(mw: any, token: string): Promise<'next' | number> {
  return new Promise((resolve) => {
    const req: any = { method: 'GET', path: '/x', headers: { authorization: `Bearer ${token}` } };
    const res: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json() { resolve(this.statusCode); return this; },
      sendStatus(code: number) { resolve(code); return this; },
    };
    Promise.resolve(mw(req, res, () => resolve('next'))).catch(() => resolve(-1));
  });
}

async function main() {
  console.log('\nDefault password');
  check('exact employee code', isDefaultPassword('JMRH042', 'JMRH042'), true);
  check('case / spaces ignored', isDefaultPassword(' jmrh042 ', 'JMRH042'), true);
  check('other password', isDefaultPassword('Secret123', 'JMRH042'), false);
  check('non-string', isDefaultPassword(undefined, 'JMRH042'), false);

  console.log('\nNew-password rules');
  check('too short', newPasswordProblem('ab12', 'E1') !== null, true);
  check('letters only', newPasswordProblem('abcdefgh', 'E1') !== null, true);
  check('digits only', newPasswordProblem('12345678', 'E1') !== null, true);
  check('employee code refused', newPasswordProblem('emp12345', 'EMP12345') !== null, true);
  check('too long', newPasswordProblem('a1'.repeat(70), 'E1') !== null, true);
  check('non-string', newPasswordProblem(12345678, 'E1') !== null, true);
  check('good password', newPasswordProblem('Monsoon2026', 'E1'), null);

  console.log('\nFirst-login token');
  const first = signFirstLoginToken(42);
  check('round-trips the user id', readFirstLoginToken(first), 42);
  check('MFA challenge not accepted as first-login token', throws(() => readFirstLoginToken(signChallenge(42))), true);
  check('garbage rejected', throws(() => readFirstLoginToken('nope')), true);
  check('missing rejected', throws(() => readFirstLoginToken(undefined)), true);
  const expired = jwt.sign({ id: 42, purpose: 'first_login', exp: Math.floor(Date.now() / 1000) - 10 }, config.jwtSecret, { algorithm: 'HS256' });
  check('expired rejected', throws(() => readFirstLoginToken(expired)), true);
  check('first-login token is not a session token', await runMw(authenticateToken, first) !== 'next', true);

  console.log('\nPublic routes');
  check('POST /users/login/first-password public', isPublicApiRoute('POST', '/users/login/first-password'), true);
  check('POST /users/login/first-password/resend public', isPublicApiRoute('POST', '/users/login/first-password/resend'), true);
  check('GET /users/login/first-password not public', isPublicApiRoute('GET', '/users/login/first-password'), false);
  check('POST /users/login/first-password/x not public', isPublicApiRoute('POST', '/users/login/first-password/x'), false);
  check('POST /users/reset-password not public', isPublicApiRoute('POST', '/users/reset-password'), false);

  console.log('\nOTP store (SMS / mobile email codes)');
  const otp = new OtpService();
  await otp.generate('k1', '123456');
  check('right code accepted', await otp.verify('k1', '123456'), true);
  check('code is one-time', await otp.verify('k1', '123456'), false);

  await otp.generate('k2', '123456');
  const wrong: boolean[] = [];
  for (let i = 0; i < 5; i++) wrong.push(await otp.verify('k2', '000000'));
  check('5 wrong guesses all refused', wrong.every((w) => w === false), true);
  check('right code refused after 5 wrong guesses', await otp.verify('k2', '123456'), false);

  await otp.generate('k3', '123456');
  for (let i = 0; i < 4; i++) await otp.verify('k3', '000000');
  check('right code still accepted after 4 wrong guesses', await otp.verify('k3', '123456'), true);

  await otp.generate('k4', '123456');
  const parallel = await Promise.all(Array.from({ length: 10 }, () => otp.verify('k4', '000000')));
  check('parallel guesses refused', parallel.every((w) => w === false), true);
  check('parallel guesses still burn the code', await otp.verify('k4', '123456'), false);

  check('non-string code refused', await (async () => { await otp.generate('k5', '123456'); return otp.verify('k5', 123456 as any); })(), false);

  console.log('\nLockout');
  check('lockout threshold is 5', LOCKOUT_MAX_FAILURES, 5);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
