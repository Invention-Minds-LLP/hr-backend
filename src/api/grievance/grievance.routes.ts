import { Router } from "express";
import {
  createGrievance,
  listGrievances,
  addGrievanceComment,
  updateGrievanceStatus,
  createAcknowledgement,
  getAcknowledgementsByEmployee,
  checkAcknowledgement,
  getUnacknowledgedComplaints,
  getGrievanceCommitteeAcks,
  getPoshCommitteeAcks,
} from "./grievance.controller";
import { authenticateToken, requireSelfOrPermission } from "../../middleware/authMiddleware";

const router = Router();

router.post("/",authenticateToken, createGrievance);
router.get("/", authenticateToken,listGrievances);
router.post("/:id/comment", authenticateToken,addGrievanceComment);
router.patch("/:id/status", authenticateToken,updateGrievanceStatus);
router.post("/acknowledge", authenticateToken, createAcknowledgement);

// Get all acknowledgements for an employee
router.get("/acknowledge/:employeeId", authenticateToken, requireSelfOrPermission("employeeId", "admin.committees.view"), getAcknowledgementsByEmployee);

// Check if already acknowledged
router.get("/acknowledge", authenticateToken, checkAcknowledgement);
router.get("/get-unacknowledged/:employeeId", authenticateToken, getUnacknowledgedComplaints)

// Committee-member acknowledgement progress for a case (Phase 6).
router.get("/:id/committee-acks", authenticateToken, getGrievanceCommitteeAcks);

export default router;
