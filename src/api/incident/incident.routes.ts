import { Router } from "express";
import { Request, Response, NextFunction } from "express";
import { authenticateToken, hasPermission, requireSelfOrPermission } from "../../middleware/authMiddleware";
import { rateLimit } from "../../middleware/rateLimitMiddleware";
import { incidentRead, incidentWrite, capaWrite, attachmentWrite, confidentialityFlags } from "./incident.access";
import {
  // categories
  listCategories, upsertCategory,
  // incidents — new
  createIncident, listIncidents, getIncident, updateIncident,
  // discussion
  addComment, addWitness, addAttachment, deleteAttachment,
  // Phase 2 — investigation tools
  listCAPA, createCAPA, updateCAPA, deleteCAPA,
  upsertRCA, getRCA,
  linkIncident, unlinkIncident, getLinkedIncidents,
  // Phase 3 — dashboard
  getIncidentDashboard,
  // Phase 4 — public anonymous reporting
  listPublicCategories, submitPublicIncident, trackPublicIncident,
  // Subject-view (employee self-portal — redacted)
  listMyIncidents, getMyIncident, addMyComment,
  // legacy
  listAllIncidents, listIncidentsByEmployee, listIncidentsByReporter,
} from "./incident.controller";

const router = Router();

// Org-wide incident views (dashboard, category master): the Incidents screen,
// or HR / Management by role (Management isn't on that screen by default).
const incidentsAdmin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { hr, mgmt } = confidentialityFlags((req as any).user);
    if (hr || mgmt || (await hasPermission(req, "admin.incidents.view"))) return next();
    return res.status(403).json({ error: "Forbidden" });
  } catch {
    return res.status(500).json({ error: "Permission check failed" });
  }
};

/* ─── Phase 4: Public endpoints (NO AUTH, rate-limited) ─────────────
   These must be registered BEFORE the dashboard / categories / :id routes
   below so Express's path-matching picks them up first. */
// Read-only — list categories that allow anonymous reports
router.get(
  "/public/categories",
  rateLimit({ max: 30, windowMs: 60_000, keyPrefix: 'incident-pub-cats' }),
  listPublicCategories,
);
// Submit anonymous incident report
router.post(
  "/public/report",
  rateLimit({ max: 5, windowMs: 60_000, keyPrefix: 'incident-pub-report' }),
  submitPublicIncident,
);
// Follow up on a previously-submitted anonymous report via tracking token
router.get(
  "/public/track/:token",
  rateLimit({ max: 30, windowMs: 60_000, keyPrefix: 'incident-pub-track' }),
  trackPublicIncident,
);

/* ─── Phase 3: Dashboard (must be registered before /:id catches it) ─── */
router.get("/dashboard", authenticateToken, incidentsAdmin, getIncidentDashboard);

/* ─── Subject-view (employee self-portal — redacted shape) ─────────────
   Must be registered before /:id so "/mine" doesn't get matched as an id. */
router.get ("/mine",                   authenticateToken, listMyIncidents);
router.get ("/mine/:id",               authenticateToken, getMyIncident);
router.post("/mine/:id/comments",      authenticateToken, addMyComment);

/* ─── Configurable categories ─── */
router.get ("/categories",     authenticateToken, listCategories);
router.post("/categories",     authenticateToken, incidentsAdmin, upsertCategory);

/* ─── Incidents ─── */
// Read = may see this incident (see incident.access.ts); write = may act on it.
router.post  ("/",              authenticateToken, createIncident);
// Closed the auth hole: GET / used to be public.
router.get   ("/",              authenticateToken, listIncidents);
router.get   ("/:id",           authenticateToken, incidentRead, getIncident);
router.patch ("/:id",           authenticateToken, incidentWrite, updateIncident);

/* ─── Comments / witnesses / attachments ─── */
router.post  ("/:id/comments",     authenticateToken, incidentRead, addComment);
router.post  ("/:id/witnesses",    authenticateToken, incidentRead, addWitness);
router.post  ("/:id/attachments",  authenticateToken, incidentRead, addAttachment);
router.delete("/attachments/:attachmentId", authenticateToken, attachmentWrite, deleteAttachment);

/* ─── Phase 2: CAPA (Corrective & Preventive Actions) ─── */
router.get   ("/:id/capa",            authenticateToken, incidentRead, listCAPA);
router.post  ("/:id/capa",            authenticateToken, incidentWrite, createCAPA);
router.patch ("/capa/:capaId",        authenticateToken, capaWrite, updateCAPA);
router.delete("/capa/:capaId",        authenticateToken, capaWrite, deleteCAPA);

/* ─── Phase 2: RCA (Root Cause Analysis — 5-Why or Fishbone) ─── */
router.get   ("/:id/rca",   authenticateToken, incidentRead, getRCA);
router.post  ("/:id/rca",   authenticateToken, incidentWrite, upsertRCA);     // upsert (one RCA per incident)
router.put   ("/:id/rca",   authenticateToken, incidentWrite, upsertRCA);     // alias

/* ─── Phase 2: Linked incidents (parent ↔ child) ─── */
router.get   ("/:id/links",  authenticateToken, incidentRead, getLinkedIncidents);
router.post  ("/:id/link",   authenticateToken, incidentWrite, linkIncident);
router.delete("/:id/link",   authenticateToken, incidentWrite, unlinkIncident);

/* ─── Legacy (kept so existing UI keeps working) ─── */
router.get("/reported-by/:reporterId", authenticateToken, requireSelfOrPermission("reporterId", "admin.incidents.view"), listIncidentsByReporter);
router.get("/employee/:employeeId",    authenticateToken, requireSelfOrPermission("employeeId", "admin.incidents.view"), listIncidentsByEmployee);
// Note: `listAllIncidents` is now an alias for the new paginated list, but
// we keep the export so any old code path that imports it doesn't break.
void listAllIncidents;

export default router;
