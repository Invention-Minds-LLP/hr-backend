import { Request, Response, NextFunction } from "express";
import { prisma } from "../../lib/prisma";

/**
 * POSH Act confidentiality: a case is handled only by the ICC it is bound to,
 * and read only by that ICC and the two parties. A case with no committee
 * (none was configured when it was filed) falls back to the HR department,
 * the same people the filing notification went to.
 */
type Via = "case" | "hearing";

async function resolveCase(req: Request, via: Via) {
  if (via === "hearing") {
    const hearing = await (prisma as any).poshHearing.findUnique({
      where: { id: Number(req.params.hearingId) },
      select: { poshCase: { select: { id: true, committeeId: true, complainantId: true, accusedId: true } } },
    });
    return hearing?.poshCase ?? null;
  }
  return prisma.poshCase.findUnique({
    where: { id: Number(req.params.id) },
    select: { id: true, committeeId: true, complainantId: true, accusedId: true },
  });
}

async function isHandler(me: number, committeeId: number | null): Promise<boolean> {
  if (committeeId) {
    const m = await (prisma as any).committeeMember.findFirst({
      where: { employeeId: me, committeeId, isActive: true },
      select: { id: true },
    });
    return !!m;
  }
  const emp = await prisma.employee.findUnique({ where: { id: me }, select: { departmentId: true } });
  return emp?.departmentId === 1;
}

function guard(via: Via, allowParties: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const me = Number((req as any).user?.empId ?? 0);
      if (!me) return res.status(403).json({ error: "Forbidden" });
      const c = await resolveCase(req, via);
      if (!c) return res.status(404).json({ error: "Not found" });
      if (await isHandler(me, c.committeeId ?? null)) return next();
      if (allowParties && (c.complainantId === me || c.accusedId === me)) return next();
      return res.status(403).json({ error: "Forbidden" });
    } catch {
      return res.status(500).json({ error: "Permission check failed" });
    }
  };
}

/** Writes on a case (hearings, status, attendance): its committee only. */
export const poshHandlerOnly = guard("case", false);
export const poshHearingHandlerOnly = guard("hearing", false);
/** Reads on a case: its committee or the complainant / accused. */
export const poshHandlerOrParty = guard("case", true);
export const poshHearingHandlerOrParty = guard("hearing", true);
