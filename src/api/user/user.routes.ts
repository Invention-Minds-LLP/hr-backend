import { Router, Response, NextFunction } from "express";
import { adminResetMfa, adminResetPassword, createUser, firstLoginResendCode, firstLoginSetPassword, listAllUsers, loginCandidate, loginInit, loginMfa, loginUser, logout, refreshAccessToken, resetMyPassword, setCandidatePassword, syncUsersFromEmployees, verifyCandidateOtp, verifyOtp } from "./user.controller";
import { AuthenticatedRequest, authenticateToken, hasPermission, requirePermission } from "../../middleware/authMiddleware";
import { config } from "../../config";
import { prisma } from "../../lib/prisma";
import { canResetMfa } from "../../lib/accountSecurity";

const router = Router();

/**
 * Account administration. The web and mobile apps show "Create employee login"
 * and "Login activity" to the HR department only; the server now enforces the
 * same rule (HR department, or anyone granted the Employee screen). These
 * routes previously needed just a login — even a job candidate's token could
 * create a login, with a password of their choosing, for any employee who
 * didn't have one yet.
 */
function hrOr(...keys: string[]) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const empId = Number(req.user?.empId ?? 0);
    if (!empId) return res.status(403).json({ message: "Forbidden: insufficient permission" });
    if (Number(req.user?.deptId) === config.recruiting.hrDepartmentId) return next();
    try {
      if (await hasPermission(req, ...keys)) return next();
      return res.status(403).json({ message: "Forbidden: insufficient permission" });
    } catch (e) {
      console.error("[auth] permission check failed:", e);
      return res.status(500).json({ message: "Permission check failed" });
    }
  };
}
const accountAdmin = hrOr("admin.employee.view");
// Login activity also appears on the management / manager / HR-analytics dashboards.
const loginActivityViewer = hrOr(
  "admin.employee.view", "dashboard.management.view", "dashboard.manager.view", "dashboard.hrAnalytics.view",
);

/**
 * IT resets Google Authenticator and picks the employee from this same list.
 * Department read fresh from the DB (as adminResetMfa does), so a transfer
 * out of IT takes effect immediately. Everyone else falls through to the
 * normal login-activity rule.
 */
async function mfaResetterOrLoginActivityViewer(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const empId = Number(req.user?.empId ?? 0);
  if (empId) {
    try {
      const emp = await prisma.employee.findUnique({
        where: { id: empId },
        select: { Department: { select: { name: true } } },
      });
      if (canResetMfa(emp?.Department?.name)) return next();
    } catch (e) {
      console.error("[auth] IT department check failed:", e);
      return res.status(500).json({ message: "Permission check failed" });
    }
  }
  return loginActivityViewer(req, res, next);
}

router.post("/register", authenticateToken, accountAdmin, createUser);
router.post("/login",loginUser);
// Google Authenticator step for HR / Management / Operations (see loginUser).
router.post("/login/mfa", loginMfa);
// First login with the employee-code default: emailed code + new password.
// Codes are throttled (5 per 15 min) and allow 5 wrong guesses each.
router.post("/login/first-password", firstLoginSetPassword);
router.post("/login/first-password/resend", firstLoginResendCode);
router.post("/reset-password", authenticateToken, resetMyPassword); // self-serve
router.post("/admin/reset-password", authenticateToken, adminResetPassword); // admin only (checked in handler)
router.post("/admin/reset-mfa", authenticateToken, adminResetMfa); // IT department only (checked in handler)
router.post("/candidate/set-password", authenticateToken, accountAdmin, setCandidatePassword);
// Candidate portal login is two-step: password sends an emailed OTP, the OTP
// exchanges for the session token. /candidate/login no longer returns a token.
router.post("/candidate/login",loginCandidate);
router.post("/candidate/login/verify-otp", verifyCandidateOtp);
router.post('/login-init', loginInit);
router.post('/verify-otp', verifyOtp);
// Cookie-authenticated (httpOnly refresh cookie + X-CSRF-Token header). No
// bearer token — by design, since these are what the SPA calls when its
// in-memory access token is missing or expired.
router.post('/refresh', refreshAccessToken);
router.post('/logout', logout);

// Users listing (admin)
router.get("/users", authenticateToken, mfaResetterOrLoginActivityViewer, listAllUsers);
// Bulk-creates a login for every employee without one, password = employee
// code. No client calls it; kept for one-off onboarding by the HR Manager only.
router.post("/user-creation", authenticateToken, requirePermission("masters.permissions.manage"), syncUsersFromEmployees);

export default router;
