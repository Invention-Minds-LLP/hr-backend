import { Request, Response, NextFunction } from "express";
import { prisma } from "../../lib/prisma";
import { hasPermission } from "../../middleware/authMiddleware";

/**
 * Who may open / act on one incident. Mirrors the rules listIncidents uses,
 * so a row you can't see in the list can't be reached by id either.
 *
 * Read:
 *  - HR (role 1 / HR roles) and Management (role 4) — within confidentiality
 *  - the reporter, the assignee and the subject — always
 *  - a manager, for STANDARD incidents whose subject or reporter reports to them
 * Write (status, assignment, CAPA, RCA, links, attachments delete):
 *  - HR, Management, the assignee, or an Incidents-screen holder who can read it
 */
type IncidentRow = {
  id: number;
  confidentiality: string | null;
  reportedBy: number | null;
  assignedTo: number | null;
  employeeId: number | null;
};

export function confidentialityFlags(user: any): { hr: boolean; mgmt: boolean } {
  const role = String(user?.role ?? "").toUpperCase();
  const roleId = Number(user?.roleId);
  return {
    hr: ["HR_MANAGER", "ADMIN", "HR"].includes(role) || roleId === 1,
    mgmt: ["MANAGEMENT", "ADMIN"].includes(role) || roleId === 4,
  };
}

async function canRead(req: Request, inc: IncidentRow): Promise<boolean> {
  const me = Number((req as any).user?.empId ?? 0);
  if (!me) return false;
  if ([inc.reportedBy, inc.assignedTo, inc.employeeId].includes(me)) return true;

  const conf = inc.confidentiality ?? "STANDARD";
  const { hr, mgmt } = confidentialityFlags((req as any).user);
  if (mgmt) return true;
  if (hr) return conf !== "MGMT_ONLY";
  if (conf !== "STANDARD") return false;

  const ids = [inc.employeeId, inc.reportedBy].filter((x): x is number => !!x);
  if (!ids.length) return false;
  const reports = await prisma.employee.count({ where: { id: { in: ids }, reportingManager: me } });
  return reports > 0;
}

async function canWrite(req: Request, inc: IncidentRow): Promise<boolean> {
  const me = Number((req as any).user?.empId ?? 0);
  const { hr, mgmt } = confidentialityFlags((req as any).user);
  if (mgmt || (hr && inc.confidentiality !== "MGMT_ONLY")) return true;
  if (me && inc.assignedTo === me) return true;
  return (await hasPermission(req, "admin.incidents.view")) && (await canRead(req, inc));
}

const SELECT = { id: true, confidentiality: true, reportedBy: true, assignedTo: true, employeeId: true };

type Resolver = (req: Request) => Promise<number | null>;

const fromParamId: Resolver = async (req) => Number(req.params.id) || null;
const fromCapa: Resolver = async (req) => {
  const c = await (prisma as any).incidentCAPA.findUnique({ where: { id: Number(req.params.capaId) }, select: { incidentId: true } });
  return c?.incidentId ?? null;
};
const fromAttachment: Resolver = async (req) => {
  const a = await (prisma as any).incidentAttachment.findUnique({ where: { id: Number(req.params.attachmentId) }, select: { incidentId: true } });
  return a?.incidentId ?? null;
};

function guard(resolve: Resolver, mode: "read" | "write") {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const incidentId = await resolve(req);
      if (!incidentId) return res.status(404).json({ error: "Incident not found" });
      const inc = (await (prisma as any).incident.findUnique({ where: { id: incidentId }, select: SELECT })) as IncidentRow | null;
      if (!inc) return res.status(404).json({ error: "Incident not found" });
      const ok = mode === "read" ? await canRead(req, inc) : await canWrite(req, inc);
      if (!ok) return res.status(403).json({ error: "Forbidden" });
      return next();
    } catch {
      return res.status(500).json({ error: "Permission check failed" });
    }
  };
}

export const incidentRead = guard(fromParamId, "read");
export const incidentWrite = guard(fromParamId, "write");
export const capaWrite = guard(fromCapa, "write");
export const attachmentWrite = guard(fromAttachment, "write");
