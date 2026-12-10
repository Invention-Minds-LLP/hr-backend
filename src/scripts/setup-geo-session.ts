/**
 * Turn on field-session (geo) tracking for one employee and create one session
 * for them to start from the mobile app.
 *
 *   npx ts-node src/scripts/setup-geo-session.ts IM010                 # dry run (prints only)
 *   npx ts-node src/scripts/setup-geo-session.ts IM010 --apply         # writes
 *   npx ts-node src/scripts/setup-geo-session.ts IM010 --apply --name "Site visit"
 *
 * Run it against the tenant's own database (e.g. on the IM server, inside the
 * backend container, where DATABASE_URL points at the IM database).
 *
 * What it changes (only with --apply):
 *   - Employee.geoTrackingEnabled = true   (the same switch HR flips on the web panel)
 *   - one LocationSession { status: CREATED } owned by that employee — it shows in the
 *     app's Field session list and is started there with "Start tracking"
 *
 * It does NOT set geoTrackingConsent: under DPDP the employee gives consent
 * themselves (the app asks on next launch, as the old app did).
 */
import 'dotenv/config';
import { prisma } from '../lib/prisma';

async function main() {
  const args = process.argv.slice(2);
  const code = args.find((a) => !a.startsWith('--'))?.trim();
  const apply = args.includes('--apply');
  const nameIdx = args.indexOf('--name');
  const sessionName = (nameIdx >= 0 ? args[nameIdx + 1] : undefined)?.trim() || 'Field session';

  if (!code) throw new Error('Usage: setup-geo-session.ts <EMPLOYEE_CODE> [--apply] [--name "Session name"]');

  const emp = await prisma.employee.findUnique({
    where: { employeeCode: code },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, geoTrackingEnabled: true, geoTrackingConsent: true },
  });
  if (!emp) throw new Error(`No employee with code ${code} in this database.`);

  const existing = await prisma.locationSession.findMany({
    where: { employeeId: emp.id, status: { in: ['CREATED', 'ACTIVE'] } },
    select: { id: true, name: true, status: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });

  console.log(`Employee   : ${emp.employeeCode} (id ${emp.id}) ${emp.firstName ?? ''} ${emp.lastName ?? ''}`.trim());
  console.log(`Tracking   : ${emp.geoTrackingEnabled ? 'enabled' : 'disabled'} · consent ${emp.geoTrackingConsent ? 'given' : 'not given yet'}`);
  console.log(`Open sessions: ${existing.length ? existing.map((s) => `#${s.id} "${s.name}" ${s.status}`).join(', ') : 'none'}`);

  if (!apply) {
    console.log(`\nDry run. Re-run with --apply to enable tracking and create session "${sessionName}".`);
    return;
  }

  if (!emp.geoTrackingEnabled) {
    await prisma.employee.update({ where: { id: emp.id }, data: { geoTrackingEnabled: true } });
    console.log('✔ Tracking enabled');
  } else {
    console.log('• Tracking was already enabled');
  }

  const created = await prisma.locationSession.create({
    data: { employeeId: emp.id, name: sessionName, status: 'CREATED' },
    select: { id: true, name: true, status: true },
  });
  console.log(`✔ Session #${created.id} "${created.name}" created (${created.status}).`);
  console.log(
    emp.geoTrackingConsent
      ? 'Next: open HRMinds → Field session → Start tracking.'
      : 'Next: open HRMinds — it will ask for location-tracking consent — then Field session → Start tracking.',
  );
}

main()
  .catch((e) => {
    console.error('✖', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
