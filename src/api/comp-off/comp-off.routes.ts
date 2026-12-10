import { Router } from "express";
import { getCompOffCredits, createCompOff, deleteCompOff } from "./comp-off.controller";
import {
  listMyCompOffRequests,
  listPendingForManager,
  listPendingForHr,
  listAllCompOffRequests,
  createCompOffRequest,
  createMyCompOffRequest,
  managerDecideCompOff,
  confirmCompOff,
  hrDecideCompOff,
  withdrawCompOffRequest,
} from "./comp-off-request.controller";
import { authenticateToken, requirePermission } from "../../middleware/authMiddleware";

const router = Router();

// Issuing a credit is gated by its own key — seeing the register is not the
// same act as putting a day into someone's balance. Stage one is gated by the
// reporting-manager relationship instead, inside the handler.
const canApprove = requirePermission("admin.compOff.approve");

// Requests (approval flow). Literal paths before '/:id' so they match first.
router.get("/requests/my", authenticateToken, listMyCompOffRequests);
router.get("/requests/pending", authenticateToken, listPendingForManager);
router.get("/requests/hr-pending", authenticateToken, canApprove, listPendingForHr);
router.get("/requests", authenticateToken, canApprove, listAllCompOffRequests);

// Claiming your own comp-off is self-service; raising one FOR someone else
// stays an HR act, so the two POSTs are gated differently.
router.post("/requests/mine", authenticateToken, createMyCompOffRequest);
router.post("/requests", authenticateToken, canApprove, createCompOffRequest);

// Stages one and two are both the reporting manager's, gated by the
// relationship inside the handler. Only the credit needs the permission.
router.patch("/requests/:id/manager-decide", authenticateToken, managerDecideCompOff);
router.patch("/requests/:id/confirm", authenticateToken, confirmCompOff);
router.patch("/requests/:id/hr-decide", authenticateToken, canApprove, hrDecideCompOff);
router.delete("/requests/:id", authenticateToken, withdrawCompOffRequest);

// Credits
// The credit register is the HR screen (admin.compOff.view). Issuing or
// deleting a credit changes someone's balance, so it needs the approve key —
// before this anyone signed in could grant themselves comp-off days.
router.get("/", authenticateToken, requirePermission("admin.compOff.view"), getCompOffCredits);
router.post("/", authenticateToken, canApprove, createCompOff);
router.delete("/:id", authenticateToken, canApprove, deleteCompOff);

export default router;
