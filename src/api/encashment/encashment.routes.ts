import { Router } from "express";
import {
  getEncashmentEligible,
  processEncashment,
  getEncashmentHistory,
} from "./encashment.controller";
import { authenticateToken, requirePermission, requireSelfOrPermission } from "../../middleware/authMiddleware";

const router = Router();

// Encashment pays out earned leave; `performedBy` came from the body and any
// employee could process anyone's encashment.
const canEncash = requirePermission("admin.encashment.view");

router.get("/eligible", authenticateToken, canEncash, getEncashmentEligible);
router.post("/process", authenticateToken, canEncash, processEncashment);
router.get("/history/:employeeId", authenticateToken, requireSelfOrPermission("employeeId", "admin.encashment.view"), getEncashmentHistory);

export default router;
