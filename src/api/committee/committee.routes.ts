import { Router } from "express";
import { authenticateToken, requirePermission } from "../../middleware/authMiddleware";
import {
  listCommittees, getCommittee, createCommittee, updateCommittee,
  addCommitteeMember, updateCommitteeMember, removeCommitteeMember,
  checkPoshCompliance,
} from "./committee.controller";

const router = Router();

// Only the Committees admin screen calls these. Before, anyone signed in could
// add themselves to the ICC and then read every POSH case.
router.use(authenticateToken, requirePermission("admin.committees.view"));

// Committee CRUD
router.get   ("/",                    authenticateToken, listCommittees);
router.post  ("/",                    authenticateToken, createCommittee);
router.get   ("/:id",                 authenticateToken, getCommittee);
router.patch ("/:id",                 authenticateToken, updateCommittee);

// Members
router.post  ("/:id/members",         authenticateToken, addCommitteeMember);
router.patch ("/members/:memberId",   authenticateToken, updateCommitteeMember);
router.delete("/members/:memberId",   authenticateToken, removeCommitteeMember);

// POSH ICC compliance check (Phase 2)
router.get   ("/:id/posh-compliance", authenticateToken, checkPoshCompliance);

export default router;
