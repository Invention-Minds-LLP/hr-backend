/**
 * Seed two probation evaluations so the Probation Confirmation screen has
 * something real to exercise:
 *
 *   A. A FIRST evaluation, due six months after joining and awaiting the
 *      reporting manager.
 *   B. A RE-EVALUATION after an extension — round 1 completed with HR granting
 *      an extension, round 2 now open and due at six-plus-three months. This is
 *      the case the manager sees the earlier round read-only against.
 *
 * Idempotent: re-running clears this script's own rows for the chosen employees
 * and rebuilds them, so it is safe to run repeatedly while testing.
 *
 *   npm run seed:probation-demo             seed
 *   npm run seed:probation-demo -- --clean  remove the demo rows and stop
 *
 * DEMO DATA ONLY. It writes probation dates onto real employee rows, so keep it
 * out of production.
 */

import { prisma } from '../lib/prisma';
import { addMonths } from '../lib/appraisal-cycle';
import { DEFAULT_PROBATION_MONTHS, EXTENSION_MONTHS, PROBATION_CATEGORIES } from '../lib/probation';

const CLEAN_ONLY = process.argv.includes('--clean');

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Ratings keyed by the catalog, so the form always renders fully filled. */
function ratings(pattern: ('E' | 'M' | 'B')[]): Record<string, string> {
  const out: Record<string, string> = {};
  PROBATION_CATEGORIES.forEach((c, i) => (out[c.code] = pattern[i % pattern.length]));
  return out;
}

async function pickEmployees() {
  // Anyone active with a reporting manager set — the module never invents one.
  const candidates = await prisma.employee.findMany({
    where: { employmentStatus: 'ACTIVE', reportingManager: { not: null } },
    select: {
      id: true, employeeCode: true, firstName: true, lastName: true,
      dateOfJoining: true, reportingManager: true,
    },
    // Newest joiners first: the demo should produce probation windows that
    // closed recently, not one that lapsed three years ago.
    orderBy: { dateOfJoining: 'desc' },
  });

  if (candidates.length < 2) {
    throw new Error(
      `Need at least 2 active employees with a reportingManager set; found ${candidates.length}.`,
    );
  }

  const now = new Date();
  const elapsed = (e: (typeof candidates)[number], months: number) =>
    addMonths(new Date(e.dateOfJoining), months).getTime() <= now.getTime();

  // B needs 6 + 3 months behind it or the re-evaluation seeds with a due date
  // in the future and reads as "not due yet" on the screen.
  const forExtended = candidates.find((e) => elapsed(e, DEFAULT_PROBATION_MONTHS + EXTENSION_MONTHS));
  if (!forExtended) {
    throw new Error(
      `No employee has ${DEFAULT_PROBATION_MONTHS + EXTENSION_MONTHS} months of service — ` +
      `cannot seed a realistic re-evaluation.`,
    );
  }

  const rest = candidates.filter((e) => e.id !== forExtended.id && elapsed(e, DEFAULT_PROBATION_MONTHS));
  if (!rest.length) {
    throw new Error(`No second employee has ${DEFAULT_PROBATION_MONTHS} months of service.`);
  }

  // Prefer one whose evaluator is an HR Manager, so the seeded form actually
  // lands in a signed-in HR user's "My Pending" tab rather than only showing up
  // in the register.
  const hrManagerIds = new Set(
    (await prisma.employee.findMany({ where: { roleId: 1 }, select: { id: true } })).map((e) => e.id),
  );
  const forFirst = rest.find((e) => hrManagerIds.has(e.reportingManager!)) ?? rest[0];

  return { first: forFirst, extended: forExtended };
}

async function clean(ids: number[]) {
  const removed = await prisma.probationEvaluation.deleteMany({ where: { employeeId: { in: ids } } });
  const recs = await prisma.probationRecord.deleteMany({ where: { employeeId: { in: ids } } });
  console.log(`  cleaned: ${removed.count} evaluation(s), ${recs.count} probation record(s)`);
}

async function main() {
  const { first, extended } = await pickEmployees();
  const name = (e: typeof first) => `${e.firstName} ${e.lastName} (${e.employeeCode})`;

  console.log('── Probation demo seed ──');
  console.log(`  A. first evaluation  → #${first.id} ${name(first)}`);
  console.log(`  B. re-evaluation     → #${extended.id} ${name(extended)}`);

  await clean([first.id, extended.id]);
  if (CLEAN_ONLY) {
    console.log('\n--clean given; stopping without seeding.');
    return;
  }

  /* ── A. First evaluation, six months after joining ───────────────────── */

  const aStart = new Date(first.dateOfJoining);
  const aEnd = addMonths(aStart, DEFAULT_PROBATION_MONTHS);

  const aRecord = await prisma.probationRecord.create({
    data: { employeeId: first.id, startDate: aStart, endDate: aEnd, status: 'IN_PROGRESS' },
  });

  await prisma.employee.update({
    where: { id: first.id },
    data: {
      probationStartDate: aStart,
      probationEndDate: aEnd,
      probationStatus: 'IN_PROGRESS',
      probationConfirmedOn: null,
      probationConfirmedBy: null,
      probationRemarks: null,
    },
  });

  const aEval = await prisma.probationEvaluation.create({
    data: {
      employeeId: first.id,
      probationRecordId: aRecord.id,
      round: 1,
      status: 'PENDING_MANAGER',
      dueDate: aEnd,
      managerId: first.reportingManager,
    },
  });

  console.log(
    `\nA. evaluation #${aEval.id} — round 1, PENDING_MANAGER` +
    `\n   probation ${day(aStart)} → ${day(aEnd)} (${DEFAULT_PROBATION_MONTHS} months from joining)` +
    `\n   evaluator: employee #${first.reportingManager}`,
  );

  /* ── B. Re-evaluation after a 3-month extension ──────────────────────── */

  const bStart = new Date(extended.dateOfJoining);
  const bFirstEnd = addMonths(bStart, DEFAULT_PROBATION_MONTHS);
  // The manager filled round 1 in a few days after the window closed, and the
  // extension runs from that evaluation date — as the spec requires.
  const bEvaluatedOn = new Date(bFirstEnd.getTime() + 4 * 86400000);
  const bNextReview = addMonths(bEvaluatedOn, EXTENSION_MONTHS);

  const bRound1Record = await prisma.probationRecord.create({
    data: {
      employeeId: extended.id,
      startDate: bStart,
      endDate: bFirstEnd,
      status: 'EXTENDED',
      remarks: 'Extended by 3 months — attendance and documentation to improve.',
      decidedBy: extended.reportingManager,
      decidedOn: bEvaluatedOn,
    },
  });

  const bRound2Record = await prisma.probationRecord.create({
    data: {
      employeeId: extended.id,
      startDate: bFirstEnd,
      endDate: bNextReview,
      status: 'IN_PROGRESS',
      remarks: 'Extension window.',
    },
  });

  await prisma.employee.update({
    where: { id: extended.id },
    data: {
      probationStartDate: bStart,
      probationEndDate: bNextReview,
      probationStatus: 'EXTENDED',
      probationConfirmedOn: null,
      probationConfirmedBy: null,
      probationRemarks: 'Extended by 3 months — attendance and documentation to improve.',
    },
  });

  const bRound1 = await prisma.probationEvaluation.create({
    data: {
      employeeId: extended.id,
      probationRecordId: bRound1Record.id,
      round: 1,
      status: 'COMPLETED',
      dueDate: bFirstEnd,
      evaluationDate: bEvaluatedOn,
      managerId: extended.reportingManager,
      ratings: ratings(['M', 'M', 'E', 'M', 'E', 'B', 'M', 'M']),
      strongPoints:
        'Picks up clinical protocols quickly and is well regarded by the nursing team. ' +
        'Documentation quality improved steadily through the second quarter.',
      improvementPoints:
        'Punctuality is inconsistent — several late starts on early shifts — and shift ' +
        'handover notes are often incomplete. Recommend the handover refresher module.',
      managerRecommendation: 'EXTEND',
      managerComments:
        'Recommend a three-month extension. Expect zero unplanned absences and complete ' +
        'handover notes on every shift during the extension.',
      submittedAt: bEvaluatedOn,
      hrDecision: 'EXTEND',
      hrComments:
        'Agreed with the reporting manager. Extending probation by three months. ' +
        'Expectations to be discussed with the employee and recorded.',
      hrDecidedAt: new Date(bEvaluatedOn.getTime() + 2 * 86400000),
      nextReviewDate: bNextReview,
    },
  });

  const bRound2 = await prisma.probationEvaluation.create({
    data: {
      employeeId: extended.id,
      probationRecordId: bRound2Record.id,
      round: 2,
      status: 'PENDING_MANAGER',
      dueDate: bNextReview,
      managerId: extended.reportingManager,
    },
  });

  console.log(
    `\nB. evaluation #${bRound1.id} — round 1, COMPLETED, HR decision EXTEND` +
    `\n   probation ${day(bStart)} → ${day(bFirstEnd)} (${DEFAULT_PROBATION_MONTHS} months), evaluated ${day(bEvaluatedOn)}` +
    `\n   evaluation #${bRound2.id} — round 2, PENDING_MANAGER` +
    `\n   re-evaluation due ${day(bNextReview)} (${DEFAULT_PROBATION_MONTHS} + ${EXTENSION_MONTHS} months)` +
    `\n   evaluator: employee #${extended.reportingManager}`,
  );

  console.log('\nDone. Open Administration → Performance → Probation.');
  console.log('Round 2 shows round 1 read-only beneath the employee details.');
}

main()
  .catch((e) => {
    console.error('seed-probation-demo failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
