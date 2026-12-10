// Checks the phase 5 code changes that don't need the database or a server:
//   - error responses lose database / runtime details (middleware/safeErrors)
//   - client IP comes from req.ip (trust proxy), not a spoofable header
//
//   npx ts-node src/scripts/verify-phase5.ts
import { GENERIC_ERROR, sanitizeErrorBody } from '../middleware/safeErrors';
import { clientIp } from '../lib/clientIp';
import { uniqueUploadName } from '../lib/fileStorage';
import { RANDOM_NAME, replaceBounded } from './rename-legacy-uploads';

let passed = 0;
let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}` +
    (ok ? '' : `\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`));
}
const clean = (body: unknown, status: number) => sanitizeErrorBody(body, status).body;

const PRISMA_MSG =
  'Invalid `prisma.leaveRequest.create()` invocation in /usr/src/app/dist/api/leave/leave.controller.js:812:41\n\n' +
  'Unique constraint failed on the constraint: `LeaveRequest_employeeId_startDate_key`';

console.log('\n5xx bodies');
check('raw Prisma message replaced', clean({ error: PRISMA_MSG }, 500), { error: GENERIC_ERROR });
check('friendly label kept, raw error dropped',
  clean({ message: 'Failed to create leave', error: PRISMA_MSG }, 500), { message: 'Failed to create leave' });
check('Prisma error object dropped',
  clean({ error: { code: 'P2002', meta: { target: ['email'] }, clientVersion: '6.1.0' } }, 500), { error: GENERIC_ERROR });
check('stack dropped', clean({ error: 'Failed', stack: 'Error: x\n    at foo (/usr/src/app/dist/x.js:1:2)' }, 500), { error: 'Failed' });
check('TypeError text replaced', clean({ error: "Cannot read properties of undefined (reading 'id')" }, 500), { error: GENERIC_ERROR });
check('long text replaced', clean({ error: 'x'.repeat(300) }, 500), { error: GENERIC_ERROR });
check('connection error replaced', clean({ error: 'connect ECONNREFUSED 10.0.0.5:3306' }, 500), { error: GENERIC_ERROR });
check('other fields kept', clean({ success: false, error: PRISMA_MSG }, 500), { success: false, error: GENERIC_ERROR });
check('friendly 500 untouched', sanitizeErrorBody({ error: 'Login failed' }, 500).changed, false);
check('plain string body replaced', clean(PRISMA_MSG, 500), { error: GENERIC_ERROR });

console.log('\n4xx bodies');
check('deliberate 400 untouched', sanitizeErrorBody({ error: 'Invalid employee code or password' }, 400).changed, false);
check('"not defined" wording allowed in 4xx', sanitizeErrorBody({ error: 'Shift is not defined for this date' }, 400).changed, false);
check('validation message with "null" allowed in 4xx', sanitizeErrorBody({ error: 'Reason cannot be null' }, 400).changed, false);
check('Prisma text in a 400 replaced', clean({ error: PRISMA_MSG }, 400), { error: 'Request could not be processed.' });
check('Prisma code in a 409 replaced', clean({ message: 'Error P2002 on save' }, 409), { error: 'Request could not be processed.' });
check('4xx object details kept', sanitizeErrorBody({ error: 'Bad rows', rows: [{ row: 2 }] }, 400).changed, false);

console.log('\nSuccess bodies');
check('2xx never touched', sanitizeErrorBody({ error: PRISMA_MSG }, 200).changed, false);

console.log('\nClient IP');
const fakeReq = (ip: string | undefined, xff: string, remote = '10.0.0.9') =>
  ({ ip, headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: remote } } as any);
check('uses req.ip, ignores spoofed X-Forwarded-For', clientIp(fakeReq('203.0.113.7', '1.2.3.4, 203.0.113.7')), '203.0.113.7');
check('IPv4-mapped IPv6 trimmed', clientIp(fakeReq('::ffff:203.0.113.7', '')), '203.0.113.7');
check('falls back to socket address', clientIp(fakeReq(undefined, '1.2.3.4')), '10.0.0.9');

console.log('\nLegacy upload rename — matching');
const OLD = 'bgv/1712345678901_report.pdf';
const NEW = 'bgv/1765000000000_0123456789abcdef.pdf';
check('full URL rewritten',
  replaceBounded('https://hrmindsjmrh.imapps.in/uploads/bgv/1712345678901_report.pdf', OLD, NEW).out,
  'https://hrmindsjmrh.imapps.in/uploads/bgv/1765000000000_0123456789abcdef.pdf');
check('inside a JSON array',
  replaceBounded('["/uploads/bgv/1712345678901_report.pdf","/uploads/bgv/other.pdf"]', OLD, NEW).out,
  '["/uploads/bgv/1765000000000_0123456789abcdef.pdf","/uploads/bgv/other.pdf"]');
check('longer name not touched (suffix)', replaceBounded('/uploads/bgv/1712345678901_report.pdf.bak', OLD, NEW).n, 0);
check('longer name not touched (prefix)', replaceBounded('/uploads/xbgv/1712345678901_report.pdf', OLD, NEW).n, 0);
check('bare name rewritten at boundary', replaceBounded('1712345678901_report.pdf', '1712345678901_report.pdf', 'n.pdf').out, 'n.pdf');
check('bare name inside other word not touched', replaceBounded('a1712345678901_report.pdf', '1712345678901_report.pdf', 'n.pdf').n, 0);
check('every occurrence rewritten', replaceBounded('x/a.pdf;y/a.pdf', 'a.pdf', 'b.pdf').out, 'x/b.pdf;y/b.pdf');
check('random names recognised', RANDOM_NAME.test('1765000000000_0123456789abcdef.pdf'), true);
check('timestamp names not random', RANDOM_NAME.test('1712345678901_report.pdf'), false);
check('employee-code names not random', RANDOM_NAME.test('EMP001.jpg'), false);
check('new names pass the random check', RANDOM_NAME.test(uniqueUploadName('Resume Final (2).PDF')), true);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
