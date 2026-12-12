// Derives TrainingAssignment.status from what actually happened:
//   NotStarted  — never marked PRESENT for the training
//   InProgress  — marked PRESENT, but some linked test isn't finished
//   Completed   — marked PRESENT and every linked test is Completed/Reviewed
//                 (or the training has no tests)
// Linked tests are the AssignedTest rows created at assignment time
// (trainingAssignmentId), i.e. the training's mandatory tests.
//
// Best-effort: callers run this after their own write succeeded, so a failure
// here is logged and swallowed rather than failing the user's request.

import { prisma } from "./prisma";

const DONE_TEST_STATUSES = new Set(["Completed", "Reviewed"]);

export async function recomputeAssignmentStatus(trainingId: number, employeeId: number): Promise<void> {
  try {
    const assignment = await prisma.trainingAssignment.findUnique({
      where: { trainingId_employeeId: { trainingId, employeeId } },
      select: { id: true, status: true, completedAt: true, assignedTests: { select: { status: true } } },
    });
    if (!assignment) return;

    const attended = await prisma.trainingAttendance.count({
      where: { trainingId, employeeId, status: "PRESENT" },
    });

    let status = "NotStarted";
    if (attended > 0) {
      const testsDone = assignment.assignedTests.every((t) => DONE_TEST_STATUSES.has(t.status));
      status = testsDone ? "Completed" : "InProgress";
    }

    if (status === assignment.status) return;
    await prisma.trainingAssignment.update({
      where: { id: assignment.id },
      data: {
        status,
        completedAt: status === "Completed" ? assignment.completedAt ?? new Date() : null,
      },
    });
  } catch (err) {
    console.error(`[trainingStatus] recompute failed (training ${trainingId}, employee ${employeeId}):`, err);
  }
}

/** For test flows: resolve the training (if any) behind an AssignedTest and recompute. */
export async function recomputeForAssignedTest(assignedTestId: number): Promise<void> {
  try {
    const at = await prisma.assignedTest.findUnique({
      where: { id: assignedTestId },
      select: { TrainingAssignment: { select: { trainingId: true, employeeId: true } } },
    });
    const ta = at?.TrainingAssignment;
    if (ta) await recomputeAssignmentStatus(ta.trainingId, ta.employeeId);
  } catch (err) {
    console.error(`[trainingStatus] recompute for assigned test ${assignedTestId} failed:`, err);
  }
}
