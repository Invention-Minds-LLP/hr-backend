// Checks the Dept Performance Indicator's official total and who may see it
// (lib/performance-scoring). Pure — no database reads or writes.
//
//   npx ts-node src/scripts/verify-performance-totals.ts
//
// The bug this guards: every reviewer's browser saved its OWN column's total
// into the period's single PerformanceSummary row, so the last saver won. The
// official total is now the HOD's column, computed server-side.
import {
  officialTotal,
  canSeeOfficialTotal,
  DEFAULT_SCORE_BANDS,
  ScoreBand,
} from '../lib/performance-scoring';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      expected ${JSON.stringify(expected)}\n      got      ${JSON.stringify(actual)}`}`);
}

// Four questions, one weighted ×2 → max = 5×(1+1+1+2) = 25.
const questions = [
  { id: 1, weight: null },
  { id: 2, weight: null },
  { id: 3, weight: 1 },
  { id: 4, weight: 2 },
];

const r = (questionId: number, reviewerRole: string, score: number | null) => ({ questionId, reviewerRole, score });

const incharge = [r(1, 'INCHARGE', 2), r(2, 'INCHARGE', 2), r(3, 'INCHARGE', 2), r(4, 'INCHARGE', 2)]; // 10
const hod      = [r(1, 'HOD', 5), r(2, 'HOD', 5), r(3, 'HOD', 4), r(4, 'HOD', 5)];                     // 24
const mgmt     = [r(1, 'MANAGEMENT', 1), r(2, 'MANAGEMENT', 1)];                                       // 2

// ── Whose total ────────────────────────────────────────────────────────────
check('HOD total wins regardless of save order (incharge then HOD)',
  officialTotal([...incharge, ...hod], questions)?.total, 24);
check('HOD total wins regardless of save order (HOD then incharge)',
  officialTotal([...hod, ...incharge], questions)?.total, 24);
check('Management and in-charge never become the official total',
  officialTotal([...incharge, ...mgmt], questions), null);
check('Official total reports the column it came from',
  officialTotal([...hod, ...mgmt], questions)?.role, 'HOD');
check('Legacy single-score rows stand in when no HOD has scored',
  officialTotal([r(1, 'REVIEWER', 3), r(4, 'REVIEWER', 4)], questions), { total: 11, band: 'Not Acceptable', role: 'REVIEWER' });
check('HOD beats legacy when both exist',
  officialTotal([r(1, 'REVIEWER', 1), ...hod], questions)?.role, 'HOD');

// ── Weights, nulls, foreign questions ──────────────────────────────────────
check('Weighted question counts double',
  officialTotal([r(4, 'HOD', 5)], questions)?.total, 10);
check('Null scores are ignored',
  officialTotal([r(1, 'HOD', null), r(2, 'HOD', 3)], questions)?.total, 3);
check('All-null HOD column is no total at all',
  officialTotal([r(1, 'HOD', null)], questions), null);
check('Responses to a question outside the template are ignored',
  officialTotal([r(99, 'HOD', 5), r(1, 'HOD', 2)], questions)?.total, 2);
check('No template: weight 1, no band',
  officialTotal([r(1, 'HOD', 4), r(99, 'HOD', 5)], null), { total: 9, band: null, role: 'HOD' });

// ── Bands, as a percentage of the template's own maximum (25) ─────────────
check('24/25 = 96% → Outstanding', officialTotal(hod, questions)?.band, 'Outstanding');
check('20/25 = 80% → Commendable',
  officialTotal([r(1, 'HOD', 4), r(2, 'HOD', 4), r(3, 'HOD', 4), r(4, 'HOD', 4)], questions)?.band, 'Commendable');
const strict: ScoreBand[] = [{ label: 'Top', minPercent: 100 }, { label: 'Rest', minPercent: 0 }];
check('Template bands are honoured', officialTotal(hod, questions, strict)?.band, 'Rest');
check('Default bands unchanged', DEFAULT_SCORE_BANDS.map(b => b.minPercent), [95, 80, 60, 0]);

// ── Who may see it ─────────────────────────────────────────────────────────
const signedOff = new Date('2026-12-01');
check('HR sees it before sign-off',        canSeeOfficialTotal(null, true, null), true);
check('HOD sees it before sign-off',       canSeeOfficialTotal('HOD', false, null), true);
check('Employee does not see it before sign-off', canSeeOfficialTotal('SELF', false, null), false);
check('Employee sees it after sign-off',   canSeeOfficialTotal('SELF', false, signedOff), true);
check('In-charge never sees it',           canSeeOfficialTotal('INCHARGE', false, signedOff), false);
check('Unrelated viewer never sees it',    canSeeOfficialTotal(null, false, signedOff), false);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
