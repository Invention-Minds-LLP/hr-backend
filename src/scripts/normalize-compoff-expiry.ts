// One-off: comp-off validity is 30 days from the day worked, everywhere.
//
// Five of the six paths that issue a credit set their own expiry — three
// defaulted to three months, force-present gave two, and only the approval flow
// used COMP_OFF_VALIDITY_DAYS. The code now shares one helper; this re-dates the
// credits issued before that.
//
// UNUSED credits only. A used credit's expiry is a record of what was true when
// it was spent — rewriting it would falsify history, and it changes nothing
// about the balance either way.
//
// Re-dating can push an expiry into the past, which retires a credit the
// employee can currently see. Those are listed separately before anything is
// written.
//
//   npm run fix:compoff-expiry            (dry run)
//   npm run fix:compoff-expiry -- --apply
import { prisma } from '../lib/prisma';
import { compOffExpiryFor, COMP_OFF_VALIDITY_DAYS } from '../services/comOff.service';

const APPLY = process.argv.includes('--apply');
const day = (d: Date) => new Date(d).toDateString();
const daysBetween = (a: Date, b: Date) =>
  Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400000);

async function main() {
  console.log(APPLY ? '── Applying ──' : '── DRY RUN ──');
  console.log(`   comp-off validity: ${COMP_OFF_VALIDITY_DAYS} days from the day worked\n`);

  const credits = await prisma.compOffCredit.findMany({
    where: { used: false },
    select: { id: true, employeeId: true, workDate: true, expiryDate: true, isManualGrant: true },
    orderBy: { id: 'asc' },
  });

  const now = new Date();
  const retiring: typeof credits = [];
  const shortening: typeof credits = [];
  let unchanged = 0;

  for (const c of credits) {
    const want = compOffExpiryFor(c.workDate);
    if (daysBetween(c.workDate, c.expiryDate) === COMP_OFF_VALIDITY_DAYS) { unchanged++; continue; }

    const liveNow = new Date(c.expiryDate) > now;
    if (liveNow && want <= now) retiring.push(c);
    else shortening.push(c);
  }

  console.log(`  unused credits: ${credits.length}`);
  console.log(`  already ${COMP_OFF_VALIDITY_DAYS}-day: ${unchanged}`);

  if (shortening.length) {
    console.log(`\n  re-dated, still usable (${shortening.length}):`);
    for (const c of shortening) {
      console.log(
        `    #${c.id} emp${c.employeeId} worked ${day(c.workDate)}: ` +
        `${day(c.expiryDate)} (${daysBetween(c.workDate, c.expiryDate)}d) → ${day(compOffExpiryFor(c.workDate))}`
      );
    }
  }

  if (retiring.length) {
    console.log(`\n  ** RETIRED — live today, expiry moves into the past (${retiring.length}):`);
    for (const c of retiring) {
      console.log(
        `    #${c.id} emp${c.employeeId} worked ${day(c.workDate)}: ` +
        `${day(c.expiryDate)} (${daysBetween(c.workDate, c.expiryDate)}d) → ${day(compOffExpiryFor(c.workDate))}` +
        `${c.isManualGrant ? ' [HR grant]' : ''}`
      );
    }
    console.log('    These employees lose a credit they can see in their balance today.');
  }

  if (!APPLY) {
    console.log('\n(dry run — nothing written)');
    return;
  }

  let written = 0;
  for (const c of [...shortening, ...retiring]) {
    await prisma.compOffCredit.update({
      where: { id: c.id },
      data: { expiryDate: compOffExpiryFor(c.workDate) },
    });
    written++;
  }
  console.log(`\n  re-dated ${written} credit(s).`);

  const used = await prisma.compOffCredit.count({ where: { used: true } });
  console.log(`  used credits left untouched: ${used}`);
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
