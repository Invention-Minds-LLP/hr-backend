import { Router } from "express";
import { authenticateToken, requirePermission } from "../../middleware/authMiddleware";
import {
  markForcePresent,
  getForcePresentList,
  getApprovedLeavesOnDate,
} from "./force-present.controller";

const router = Router();

// Marking someone present overrides biometric attendance (and so payroll).
router.use(authenticateToken, requirePermission("admin.forcePresent.view"));

router.post("/", authenticateToken, markForcePresent);
router.get("/", authenticateToken, getForcePresentList);
router.get("/preview", authenticateToken, getApprovedLeavesOnDate);

export default router;
