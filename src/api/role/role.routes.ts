import { Router } from "express";
import {
  createRole,
  getRoles,
  getRoleById,
  updateRole,
  deleteRole
} from "./role.controller";
import { authenticateToken, requirePermission } from "../../middleware/authMiddleware";

const router = Router();

// requireRole() trusts the role NAME in the token, so renaming a role (e.g.
// "Employee" -> "HR_MANAGER") changed what everyone holding it could do.
// Renaming/deleting is the HR Manager's (Role Permissions); creating stays
// with the Roles master screen. Reads remain open for dropdowns.

router.post("/", authenticateToken, requirePermission("masters.roles.view"), createRole);
router.get("/", authenticateToken,getRoles);
router.get("/:id", authenticateToken,getRoleById);
router.put("/:id", authenticateToken, requirePermission("masters.permissions.manage"), updateRole);
router.delete("/:id", authenticateToken, requirePermission("masters.permissions.manage"), deleteRole);

export default router;
