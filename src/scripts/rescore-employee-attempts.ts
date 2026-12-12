// One-time repair: re-score employee test attempts that were auto-scored by the
// old calcMCQScore, which read zero questions and saved every attempt as 0%
// (so correct answers showed "On-Hold").
//
//   npx ts-node src/scripts/rescore-employee-attempts.ts           # dry run
//   npx ts-node src/scripts/rescore-employee-attempts.ts --apply   # write
//
// Only status "Completed" attempts are touched — those are the auto-scored,
// pure-MCQ ones. "Reviewed" (HR-scored) and "Pending Review" are left alone.
import { prisma } from '../lib/prisma';
import { calcMCQScore } from '../api/test-attempt/test-attempt.controller';

const APPLY = process.argv.includes('--apply');

async function main() {
  const attempts = await prisma.evaluationAttempt.findMany({
    where: { status: 'Completed' },
    select: { id: true, employeeId: true, testId: true, score: true, response: true, createdAt: true },
    orderBy: { id: 'asc' },
  });

  let changed = 0;
  for (const a of attempts) {
    let responses: any[] = [];
    try {
      const parsed = JSON.parse(a.response || '[]');
      responses = Array.isArray(parsed) ? parsed : [];
    } catch {
      console.log(`SKIP  attempt ${a.id}: unreadable response JSON`);
      continue;
    }

    const score = await calcMCQScore(responses, a.testId);
    if (score === Number(a.score)) continue;

    changed++;
    console.log(`${APPLY ? 'FIX ' : 'WOULD FIX'}  attempt ${a.id} (employee ${a.employeeId}, test ${a.testId}, ${a.createdAt.toISOString().slice(0, 10)}): ${a.score} → ${score}`);
    if (APPLY) {
      await prisma.evaluationAttempt.update({ where: { id: a.id }, data: { score } });
    }
  }

  console.log(`\n${attempts.length} completed attempt(s) checked, ${changed} ${APPLY ? 'updated' : 'would change'}.`);
  if (!APPLY && changed) console.log('Re-run with --apply to write.');
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
