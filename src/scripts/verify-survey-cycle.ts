/**
 * Non-destructive checks on the survey cycle engine.
 *
 *   npm run verify:survey-cycle
 *
 * Deliberately does NOT call openDueCycles/closeFinishedCycles — those notify
 * every employee. This exercises the parts that can be checked safely: the
 * recurrence date math (including month-end clamping), the 15-day eligibility
 * boundary, and the duplicate guard on ensureNextCycle. Anything it creates is
 * deleted again before it exits.
 */
import { prisma } from "../lib/prisma";
import { ensureNextCycle, excludedEmployees } from "../schedulers/survey-cycle.scheduler";

const fmt = (d: Date) => new Date(d).toLocaleDateString("en-IN");
let failures = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = String(actual) === String(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`        expected ${expected}, got ${actual}`);
}

async function main() {
  console.log("1. Recurrence date math (via ensureNextCycle)\n");

  // Sep 2026 cycle + 6 months → Mar 2027, same days, window length preserved.
  const created = await ensureNextCycle({
    startDate: new Date(2026, 8, 1),
    endDate: new Date(2026, 8, 5, 23, 59, 59, 999),
    exclusionDays: 15,
    recurrenceMonths: 6,
  });
  if (!created) {
    console.log("  FAIL  expected a next cycle to be created");
    failures++;
  } else {
    check("next start is 1 Mar 2027", fmt(created.startDate), fmt(new Date(2027, 2, 1)));
    check("next end is 5 Mar 2027", fmt(created.endDate), fmt(new Date(2027, 2, 5)));
    check("exclusionDays carried over", created.exclusionDays, 15);
    check("recurrenceMonths carried over", created.recurrenceMonths, 6);
    check("starts SCHEDULED", created.status, "SCHEDULED");

    // Re-running must not stack a duplicate.
    const again = await ensureNextCycle({
      startDate: new Date(2026, 8, 1),
      endDate: new Date(2026, 8, 5, 23, 59, 59, 999),
      exclusionDays: 15,
      recurrenceMonths: 6,
    });
    check("duplicate guard returns null", again, "null");

    await prisma.surveyCycle.delete({ where: { id: created.id } });
    console.log(`  (cleaned up temp cycle #${created.id})`);
  }

  console.log("\n2. Month-end clamping (31 Aug + 6 months must not overflow)\n");
  const clamp = await ensureNextCycle({
    startDate: new Date(2026, 7, 31), // 31 Aug 2026
    endDate: new Date(2026, 8, 4, 23, 59, 59, 999),
    exclusionDays: 15,
    recurrenceMonths: 6,
  });
  if (!clamp) {
    console.log("  FAIL  expected a clamped cycle");
    failures++;
  } else {
    // 31 Feb does not exist — must land on 28 Feb 2027, not 3 Mar.
    check("31 Aug + 6m clamps to 28 Feb 2027", fmt(clamp.startDate), fmt(new Date(2027, 1, 28)));
    await prisma.surveyCycle.delete({ where: { id: clamp.id } });
    console.log(`  (cleaned up temp cycle #${clamp.id})`);
  }

  console.log("\n3. 15-day eligibility boundary\n");
  const cycle = await prisma.surveyCycle.findFirst({ orderBy: { startDate: "asc" } });
  if (!cycle) {
    console.log("  SKIP  no cycle seeded — run npm run seed:survey-cycle first");
  } else {
    const cutoff = new Date(
      new Date(cycle.startDate).setHours(0, 0, 0, 0) - cycle.exclusionDays * 86400000,
    );
    const eligible = await prisma.employee.count({
      where: { employmentStatus: "ACTIVE", dateOfJoining: { lte: new Date(cutoff.setHours(23, 59, 59, 999)) } },
    });
    const excluded = await excludedEmployees(cycle.startDate, cycle.exclusionDays);
    const active = await prisma.employee.count({ where: { employmentStatus: "ACTIVE" } });

    console.log(`  cycle      : ${cycle.name} (${fmt(cycle.startDate)}–${fmt(cycle.endDate)})`);
    console.log(`  active     : ${active}`);
    console.log(`  eligible   : ${eligible}`);
    console.log(`  excluded   : ${excluded.length}`);
    check("eligible + excluded == active", eligible + excluded.length, active);
  }

  console.log("\n4. Legacy rows untouched\n");
  const legacy = await prisma.employeeSurvey.count({ where: { cycleId: null } });
  const statuses = await prisma.employeeSurvey.groupBy({
    by: ["status"],
    _count: { _all: true },
  });
  console.log(`  legacy rows (cycleId null): ${legacy}`);
  console.log(`  statuses: ${statuses.map((s) => `${s.status}=${s._count._all}`).join(", ")}`);

  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
  if (failures) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
