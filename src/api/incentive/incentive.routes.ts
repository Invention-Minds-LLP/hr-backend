import { Router } from "express";
import { getIncentives, getTeamIncentives, createIncentive, requestIncentive, updateIncentive, deleteIncentive } from "./incentive.controller";
import { authenticateToken, requirePermission } from "../../middleware/authMiddleware";

const router = Router();

router.get("/", authenticateToken, getIncentives);
router.get("/team", authenticateToken, getTeamIncentives);
// Reads scope themselves. Writes follow the web pages that make them: Incentives
// (admin.incentives.view) creates/deletes; Incentive Requests
// (admin.incentiveRequests.view) raises requests and HR approves them via PUT.
// Previously any logged-in employee could create, edit or delete incentives.
router.post("/", authenticateToken, requirePermission("admin.incentives.view"), createIncentive);
router.post("/request", authenticateToken, requirePermission("admin.incentiveRequests.view", "admin.incentives.view"), requestIncentive);
router.put("/:id", authenticateToken, requirePermission("admin.incentives.view", "admin.incentiveRequests.view"), updateIncentive);
router.delete("/:id", authenticateToken, requirePermission("admin.incentives.view"), deleteIncentive);

export default router;
