import { Router } from "express";
import { getLoans, createLoan, updateLoan, addRepayment, deleteLoan } from "./loan.controller";
import { authenticateToken, requirePermission } from "../../middleware/authMiddleware";

const router = Router();

router.get("/", authenticateToken, getLoans);
// GET scopes itself (own rows unless admin.loans.view). Every write is the Loans
// page's job — previously any logged-in employee could create, edit, repay or delete.
router.post("/", authenticateToken, requirePermission("admin.loans.view"), createLoan);
router.put("/:id", authenticateToken, requirePermission("admin.loans.view"), updateLoan);
router.post("/:id/repayment", authenticateToken, requirePermission("admin.loans.view"), addRepayment);
router.delete("/:id", authenticateToken, requirePermission("admin.loans.view"), deleteLoan);

export default router;
