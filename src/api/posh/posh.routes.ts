import { Router } from "express";
import {
  createPoshCase,
  listPoshCases,
  addHearing,
  updatePoshStatus,
  getHearings,
  setHearingAttendees,
  getHearingAttendees,
} from "./posh.controller";
import { getPoshCommitteeAcks } from "../grievance/grievance.controller";
import { authenticateToken } from "../../middleware/authMiddleware";
import {
  poshHandlerOnly,
  poshHearingHandlerOnly,
  poshHandlerOrParty,
  poshHearingHandlerOrParty,
} from "./posh.access";

const router = Router();

// Filing and listing are open to every employee; the handler scopes the list
// to cases the caller is a party to or whose committee they sit on.
router.post ("/",                              authenticateToken, createPoshCase);
router.get  ("/",                              authenticateToken, listPoshCases);
router.post ("/:id/hearing",                   authenticateToken, poshHandlerOnly, addHearing);
router.get  ("/:id/hearing",                   authenticateToken, poshHandlerOrParty, getHearings);
router.patch("/:id/status",                    authenticateToken, poshHandlerOnly, updatePoshStatus);
// Hearing attendees (quorum audit trail)
router.post ("/hearings/:hearingId/attendees", authenticateToken, poshHearingHandlerOnly, setHearingAttendees);
router.get  ("/hearings/:hearingId/attendees", authenticateToken, poshHearingHandlerOrParty, getHearingAttendees);
// Committee-member acknowledgement progress for this case (Phase 6).
router.get  ("/:id/committee-acks",            authenticateToken, poshHandlerOnly, getPoshCommitteeAcks);

export default router;
