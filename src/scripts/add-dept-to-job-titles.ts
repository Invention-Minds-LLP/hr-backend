// One-time: put the department into the titles of jobs that are still open,
// so the client's career website (which shows only the title) can tell
// "Executive – Billing – Replacement" from "Executive – Front Office – Replacement".
// New jobs get this from buildJobTitle / the resignation backfill.
//
//   npx ts-node src/scripts/add-dept-to-job-titles.ts           # dry run
//   npx ts-node src/scripts/add-dept-to-job-titles.ts --apply   # write
//
// Only OPEN / ON_HOLD, non-archived jobs. Titles that already mention the
// department are left alone.
import { prisma } from '../lib/prisma';

const APPLY = process.argv.includes('--apply');
// "<designation…> – Replacement" (en dash from requisitions, hyphen from resignations)
const TYPE_SUFFIX = /\s+[–-]\s+(Replacement|Planned Addition|New Opening)\s*$/i;

function withDept(title: string, dept: string): string {
  const m = title.match(TYPE_SUFFIX);
  if (m && m.index !== undefined) {
    return `${title.slice(0, m.index)} – ${dept} – ${m[1]}`;
  }
  return `${title} – ${dept}`;
}

async function main() {
  const jobs = await prisma.job.findMany({
    where: { archivedAt: null, status: { in: ['OPEN', 'ON_HOLD'] } },
    select: { id: true, title: true, department: { select: { name: true } } },
    orderBy: { id: 'asc' },
  });

  let changed = 0;
  for (const j of jobs) {
    const dept = j.department?.name?.trim();
    if (!dept) continue;
    if (j.title.toLowerCase().includes(dept.toLowerCase())) continue;

    const next = withDept(j.title, dept);
    changed++;
    console.log(`${APPLY ? 'RENAME' : 'WOULD RENAME'}  job ${j.id}: "${j.title}" → "${next}"`);
    if (APPLY) await prisma.job.update({ where: { id: j.id }, data: { title: next } });
  }

  console.log(`\n${jobs.length} open job(s) checked, ${changed} ${APPLY ? 'renamed' : 'would be renamed'}.`);
  if (!APPLY && changed) console.log('Re-run with --apply to write.');
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
