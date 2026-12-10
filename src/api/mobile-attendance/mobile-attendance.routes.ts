import { Router } from "express";
import { recordPunch, getTodayPunches, getPunchHistory } from "./mobile-attendance.controller";
import { authenticateToken, requireSelfOrPermission } from "../../middleware/authMiddleware";

const router = Router();

// Punches carry location and selfie data: your own, or attendance admins / managers.
const ownPunches = requireSelfOrPermission("employeeId", "admin.attendance.view", "dashboard.manager.view");

router.post("/punch", authenticateToken, recordPunch);
router.get("/today/:employeeId", authenticateToken, ownPunches, getTodayPunches);
router.get("/history/:employeeId", authenticateToken, ownPunches, getPunchHistory);

export default router;
