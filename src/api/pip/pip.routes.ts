import { Router } from "express";
import { Request, Response, NextFunction } from "express";
import { authenticateToken, requirePermission, requireSelfOrPermission, hasPermission } from "../../middleware/authMiddleware";
import { prisma } from "../../lib/prisma";
import {
  // Templates
  getTemplates, createTemplate, updateTemplate, deleteTemplate, seedDefaultTemplates,
  // Monitoring
  getUnderperformers,
  // Email
  previewEmail, sendWarning,
  // PIP Lifecycle
  initiatePIP, getPIPList, getPIPDetail, addWeeklyReview, closePIP, extendPIP, terminatePIP,
  // Logs
  getEmailLogs,
  // PIP Responses
  getEmployeePIPHistory, logManualResponse, acknowledgeResponse, getPIPResponses,
  // Public token response (respondViaToken) registered in index.ts without auth
} from "./pip.controller";
// Public respond endpoint exported separately
export { respondViaToken } from "./pip.controller";

const router = Router();
router.use(authenticateToken);

// Everything is the HR PIP screen except the three calls the employee's own
// profile makes (their history, a PIP's responses, logging their reply).
const pipAdmin = requirePermission("admin.pip.view");

// The PIP in :id must be the caller's own unless they hold admin.pip.view.
// Sets res.locals.pipAdmin so the handler knows which kind of caller it is.
const ownPipOrAdmin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (await hasPermission(req, "admin.pip.view")) {
      res.locals.pipAdmin = true;
      return next();
    }
    const me = Number((req as any).user?.empId ?? 0);
    const pip = await prisma.employeePIP.findUnique({
      where: { id: Number(req.params.id) },
      select: { employeeId: true },
    });
    if (!pip) return res.status(404).json({ error: "PIP not found" });
    if (!me || pip.employeeId !== me) return res.status(403).json({ error: "Forbidden" });
    res.locals.pipAdmin = false;
    return next();
  } catch {
    return res.status(500).json({ error: "Permission check failed" });
  }
};

// ── Templates ────────────────────────────────────────────────────────────────
router.get("/templates", pipAdmin, getTemplates);
router.post("/templates/seed", pipAdmin, seedDefaultTemplates);
router.post("/templates", pipAdmin, createTemplate);
router.put("/templates/:id", pipAdmin, updateTemplate);
router.delete("/templates/:id", pipAdmin, deleteTemplate);

// ── Monitoring ────────────────────────────────────────────────────────────────
router.get("/underperformers", pipAdmin, getUnderperformers);

// ── Email ─────────────────────────────────────────────────────────────────────
router.get("/preview-email", pipAdmin, previewEmail);
router.post("/send-warning", pipAdmin, sendWarning);

// ── PIP Lifecycle ─────────────────────────────────────────────────────────────
router.get("/list", pipAdmin, getPIPList);
router.get("/email-logs", pipAdmin, getEmailLogs);
router.post("/initiate", pipAdmin, initiatePIP);

// ── PIP Responses ────────────────────────────────────────────────────────────
router.get("/employee/:employeeId/history", requireSelfOrPermission("employeeId", "admin.pip.view"), getEmployeePIPHistory);
router.get("/:id/responses", ownPipOrAdmin, getPIPResponses);
router.post("/:id/log-response", ownPipOrAdmin, logManualResponse);
router.patch("/responses/:id/acknowledge", pipAdmin, acknowledgeResponse);

// ── PIP Lifecycle (parameterised last to avoid conflicts) ─────────────────────
router.get("/:id", pipAdmin, getPIPDetail);
router.post("/:id/weekly-review", pipAdmin, addWeeklyReview);
router.put("/:id/close", pipAdmin, closePIP);
router.put("/:id/extend", pipAdmin, extendPIP);
router.post("/:id/terminate", pipAdmin, terminatePIP);

export default router;
