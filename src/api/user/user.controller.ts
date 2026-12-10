import { Request, Response } from "express";
// import { PrismaClient } from "@prisma/client";
// const prisma = new PrismaClient();
import { prisma } from "../../lib/prisma";
import { config } from "../../config";
import { clientIp } from "../../lib/clientIp";
import { UserAuthService } from "../../services/employee.service";
const userAuthService = new UserAuthService();
import { otpService } from "../../services/otp.service";


import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { sendOtpSms } from "../sms/sms.controller";
import { sendEmailOtp } from "../../utils/sendEmailOtp";
import {
  REFRESH_COOKIE,
  clearAuthCookies,
  createRefreshToken,
  csrfOk,
  issueCsrfCookie,
  readCookie,
  revokeRefreshTokenById,
  revokeRefreshTokenByRaw,
  setRefreshCookie,
  signAccessToken,
  validateRefreshToken,
} from "./auth.helpers";
import { getEmployeeAccess, revokeEmployeeAccess } from "../../lib/employeeAccess";
import { hasPermission } from "../../middleware/authMiddleware";
import crypto from "crypto";
import {
  SecurityError,
  canResetMfa,
  getMfaSetup,
  isDefaultPassword,
  lockoutMinutesLeft,
  maskEmail,
  newPasswordProblem,
  readChallenge,
  readFirstLoginToken,
  requiresMfa,
  sendEmailOtp as sendAccountEmailOtp,
  signChallenge,
  signFirstLoginToken,
  verifyEmailOtp,
  verifyMfaCode,
} from "../../lib/accountSecurity";

/** One message for unknown account and wrong password, so logins can't be used to find accounts. */
const BAD_LOGIN = "Invalid employee code or password";

/** 6-digit login code from a cryptographic source (Math.random is predictable). */
const newOtp = () => String(crypto.randomInt(100000, 1000000));

// REGISTER / CREATE USER (linked to Employee)
export const createUser = async (req: Request, res: Response) => {
  try {
    const { employeeCode, password } = req.body;

    // 1) Check employee exists
    const employee = await prisma.employee.findUnique({
      where: { employeeCode }
    });
    if (!employee) {
      return res.status(400).json({
        error: "Employee does not exist",
        action: "Create the employee first, then create the user",
        employeeCode
      });
    }

    // 2) Check if a user already exists for that employeeCode
    const existingByEmpCode = await prisma.user.findUnique({ where: { employeeCode } });
    if (existingByEmpCode) {
      return res.status(409).json({
        error: "A user is already linked to this employeeCode",
        employeeCode
      });
    }


    const hashedPassword = await bcrypt.hash(password, 10);

    let username = `${employee.firstName}.${employee.lastName}`.toLowerCase().replace(/\s+/g, "");
    // Optional: ensure unique username by appending a number if needed
    let suffix = 1;
    while (await prisma.user.findUnique({ where: { username } })) {
      username = `${employee.firstName}.${employee.lastName}${suffix}`.toLowerCase().replace(/\s+/g, "");
      suffix++;
    }
    const role = await prisma.role.findUnique({
      where: { id: Number(employee.roleId) },
      select: { name: true } // <-- change to { roleName: true } if that's your field
    });
    if (!role) {
      return res.status(400).json({
        error: "Invalid roleId on employee. Role not found.",
        roleId: employee.roleId
      });
    }
    const user = await prisma.user.create({
      data: {
        employeeCode,
        username,
        passwordHash: hashedPassword,
        role: role.name
      },
      // Never send the password hash or MFA secret back to the client.
      select: { id: true, employeeCode: true, username: true, role: true, createdAt: true }
    });

    res.status(201).json(user);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Failed to create user" });
  }
};

const LOGIN_EMPLOYEE_SELECT = {
  id: true,
  departmentId: true,
  photoUrl: true,
  designation: true,
  roleId: true,
  gender: true,
  employmentStatus: true,
  role: { select: { name: true } },
  Department: { select: { name: true } }
} as const;

// LOGIN USER
export const loginUser = async (req: Request, res: Response) => {
  const ipAddress = getClientIp(req);
  const userAgent = req.headers["user-agent"] || undefined;
  try {
    const { employeeCode, password } = req.body ?? {};
    if (typeof employeeCode !== "string" || typeof password !== "string" || !employeeCode || !password) {
      return res.status(400).json({ error: "Employee code and password are required" });
    }

    const user = await prisma.user.findUnique({
      where: { employeeCode },
      include: { employee: true }
    });

    const employee = await prisma.employee.findUnique({
      where: { employeeCode },
      select: LOGIN_EMPLOYEE_SELECT
    })

    // Same answer for "no such employee", "no login" and "wrong password".
    if (!employee || !user) return res.status(401).json({ error: BAD_LOGIN });

    const locked = await lockoutMinutesLeft(user.id);
    if (locked > 0) {
      return res.status(429).json({ error: `Too many failed attempts. Try again in ${locked} minute${locked === 1 ? "" : "s"}.` });
    }

    const validPassword = await bcrypt.compare(password, user.passwordHash);

    // Only failures are logged here. A success row is written when a session
    // is actually issued: logging the password step as a success would reset
    // the lockout count and give unlimited authenticator guesses to anyone
    // who knows the password.
    if (!validPassword) {
      await prisma.loginHistory.create({
        data: { userId: user.id, ipAddress, userAgent, success: false }
      }).catch(() => { });
      return res.status(401).json({ error: BAD_LOGIN });
    }

    // Status is only revealed to someone who already knows the password.
    if (employee.employmentStatus !== "ACTIVE" && employee.employmentStatus !== "NOTICE_PERIOD") {
      return res.status(403).json({ error: "Your account is inactive. Please contact HR." });
    }

    // The employee-code default never opens a session: it only starts account
    // activation (emailed code + new password). Anyone can guess an employee
    // code, so whoever logs in first must prove they own the email on file.
    if (isDefaultPassword(password, user.employeeCode)) {
      const email = user.employee?.email?.trim();
      if (!email) {
        return res.status(403).json({ error: "No email is on file for your account. Please contact HR to activate it." });
      }
      await sendAccountEmailOtp(user.id, "first_login", email);
      return res.json({
        firstLogin: { token: signFirstLoginToken(user.id), email: maskEmail(email) }
      });
    }

    // HR / Management / Operations: the password alone is not a session. Hand
    // back a 10-minute challenge; /users/login/mfa exchanges it + the Google
    // Authenticator code for the real session.
    if (requiresMfa({ departmentId: employee.departmentId, roleId: employee.roleId, departmentName: employee.Department?.name })) {
      const step = user.totpEnabledAt ? 'mfa' : 'mfa_setup';
      return res.json({
        challenge: {
          token: signChallenge(user.id),
          step,
          mfaSetup: step === 'mfa_setup' ? await getMfaSetup(user) : undefined,
        }
      });
    }

    return res.json(await issueWebSession(req, res, user, employee));
  } catch (error) {
    if (error instanceof SecurityError) return res.status(error.status).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: "Login failed" });
  }
};

/**
 * First login, step 2 — POST /users/login/first-password
 *   { token, otp, newPassword } -> MFA challenge or session.
 * The emailed code proves the person owns the account; the new password
 * replaces the employee-code default. Existing sessions are ended.
 */
export const firstLoginSetPassword = async (req: Request, res: Response) => {
  try {
    const userId = readFirstLoginToken(req.body?.token);
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(401).json({ error: "Your login session has expired. Please sign in again." });

    const employee = await prisma.employee.findUnique({
      where: { employeeCode: user.employeeCode },
      select: LOGIN_EMPLOYEE_SELECT
    });
    if (!employee || (employee.employmentStatus !== "ACTIVE" && employee.employmentStatus !== "NOTICE_PERIOD")) {
      return res.status(403).json({ error: "Your account is inactive. Please contact HR." });
    }

    const problem = newPasswordProblem(req.body?.newPassword, user.employeeCode);
    if (problem) return res.status(400).json({ error: problem });

    await verifyEmailOtp(user.id, "first_login", req.body?.otp);

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await bcrypt.hash(String(req.body.newPassword), 10) }
    });
    await prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });

    // Same continuation as a normal password login.
    if (requiresMfa({ departmentId: employee.departmentId, roleId: employee.roleId, departmentName: employee.Department?.name })) {
      const step = user.totpEnabledAt ? 'mfa' : 'mfa_setup';
      return res.json({
        challenge: {
          token: signChallenge(user.id),
          step,
          mfaSetup: step === 'mfa_setup' ? await getMfaSetup(user) : undefined,
        }
      });
    }
    return res.json(await issueWebSession(req, res, user, employee));
  } catch (error) {
    if (error instanceof SecurityError) return res.status(error.status).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: "Could not set your password" });
  }
};

/** First login — POST /users/login/first-password/resend { token } -> new emailed code. */
export const firstLoginResendCode = async (req: Request, res: Response) => {
  try {
    const userId = readFirstLoginToken(req.body?.token);
    const user = await prisma.user.findUnique({ where: { id: userId }, include: { employee: { select: { email: true } } } });
    const email = user?.employee?.email?.trim();
    if (!user || !email) return res.status(401).json({ error: "Your login session has expired. Please sign in again." });
    await sendAccountEmailOtp(user.id, "first_login", email);
    return res.json({ email: maskEmail(email) });
  } catch (error) {
    if (error instanceof SecurityError) return res.status(error.status).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: "Could not send the code" });
  }
};

/** Step 2 for MFA users — POST /users/login/mfa { challenge, code } -> session. */
export const loginMfa = async (req: Request, res: Response) => {
  const ipAddress = getClientIp(req);
  const userAgent = req.headers["user-agent"] || undefined;
  try {
    const userId = readChallenge(req.body?.challenge);
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(401).json({ error: "Your login session has expired. Please sign in again." });

    const locked = await lockoutMinutesLeft(user.id);
    if (locked > 0) {
      return res.status(429).json({ error: `Too many failed attempts. Try again in ${locked} minute${locked === 1 ? "" : "s"}.` });
    }

    const employee = await prisma.employee.findUnique({
      where: { employeeCode: user.employeeCode },
      select: LOGIN_EMPLOYEE_SELECT
    });
    if (!employee || (employee.employmentStatus !== "ACTIVE" && employee.employmentStatus !== "NOTICE_PERIOD")) {
      return res.status(403).json({ error: "Your account is inactive. Please contact HR." });
    }

    try {
      await verifyMfaCode(user, req.body?.code);
    } catch (e) {
      await prisma.loginHistory.create({
        data: { userId: user.id, ipAddress, userAgent, success: false }
      }).catch(() => { });
      throw e;
    }

    return res.json(await issueWebSession(req, res, user, employee));
  } catch (error) {
    if (error instanceof SecurityError) return res.status(error.status).json({ error: error.message });
    console.error(error);
    res.status(500).json({ error: "Login failed" });
  }
};

/** IT resets someone's authenticator (lost phone) — they re-scan a QR at next login. */
export const adminResetMfa = async (req: Request, res: Response) => {
  try {
    // Department read fresh from the DB, not the token: a transfer out of IT
    // takes effect immediately.
    const requester = await prisma.employee.findUnique({
      where: { id: Number((req as any).user?.empId ?? 0) },
      select: { Department: { select: { name: true } } }
    });
    if (!canResetMfa(requester?.Department?.name)) {
      return res.status(403).json({ error: "Only the IT department can reset Google Authenticator." });
    }
    const userId = Number(req.body?.userId);
    if (!userId) return res.status(400).json({ error: "userId is required" });

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: "User not found" });

    await prisma.user.update({ where: { id: user.id }, data: { totpSecret: null, totpEnabledAt: null } });
    // End their live sessions too, so a stolen device can't keep going.
    await prisma.refreshToken.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });

    res.json({ message: `Authenticator reset for ${user.username}. They will scan a new QR code at next login.` });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to reset authenticator" });
  }
};

/** Signs the access token, sets the refresh + CSRF cookies, returns the login body. */
async function issueWebSession(
  req: Request,
  res: Response,
  user: { id: number; username: string; employeeCode: string; role: string },
  employee: {
    id: number; departmentId: number; roleId: number; photoUrl: string | null; gender: any;
    role: { name: string } | null; Department: { name: string } | null; designation: any;
  }
) {
    // Use role from Employee table (source of truth), not User table
    const roleName = employee.role?.name ?? user.role;

    // Generate JWT
    const payload = {
      userId: user.id,
      role: roleName,
      empId: employee.id,
      deptId: employee.departmentId,
      employeeCode: user.employeeCode,
      username: user.username,
      roleId: employee.roleId
    };

    // Short-lived access token — the browser keeps it in memory only. The
    // long-lived half of the session is the httpOnly refresh cookie below,
    // backed by a revocable RefreshToken row.
    const token = signAccessToken(payload);

    const refreshRaw = await createRefreshToken(user.id, req);
    setRefreshCookie(res, refreshRaw, req);
    issueCsrfCookie(res, req);

    // The one place a web login is recorded as successful (see loginUser).
    await prisma.loginHistory.create({
      data: { userId: user.id, ipAddress: getClientIp(req), userAgent: req.headers["user-agent"] || undefined, success: true }
    }).catch(() => { });

    // Update last login
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLogin: new Date() }
    });

    // Send only required fields
    return {
      token,
      username: user.username,
      employeeCode: user.employeeCode,
      id: user.id,
      role: roleName,
      empId: employee.id,
      deptId: employee.departmentId,
      departmentName: employee.Department?.name || '',
      designation: employee?.designation?.name || '',
      photoUrl: employee.photoUrl || null,
      roleId: employee.roleId,
      gender: employee.gender,
      canResetMfa: canResetMfa(employee.Department?.name)
    };
}
async function employeeNeedsMfa(employeeCode: string): Promise<boolean> {
  const emp = await prisma.employee.findUnique({
    where: { employeeCode },
    select: { departmentId: true, roleId: true, Department: { select: { name: true } } }
  });
  return !!emp && requiresMfa({ departmentId: emp.departmentId, roleId: emp.roleId, departmentName: emp.Department?.name });
}

// req.ip via trust proxy, not the client-writable first X-Forwarded-For entry.
const getClientIp = clientIp;


// SELF-SERVE RESET (requires logged-in user & current password)
export const resetMyPassword = async (req: Request, res: Response) => {
  try {
    const authUserId = (req as any).user?.userId as number; // set by auth middleware
    const { confirmPassword, newPassword } = req.body;

    if (!authUserId) return res.status(401).json({ error: "Unauthorized" });
    // Every client (web settings, mobile) sends `confirmPassword` as the
    // re-typed NEW password — none sends the current password, so no
    // current-password check is possible here without a client change.
    if (!confirmPassword || !newPassword) {
      return res.status(400).json({ error: "newPassword and confirmPassword are required" });
    }
    if (confirmPassword !== newPassword) {
      return res.status(400).json({ error: "Passwords do not match" });
    }

    // Always operate on the authenticated user's own account — never trust a
    // userId supplied in the request body (that allowed resetting anyone's password).
    const user = await prisma.user.findUnique({ where: { id: authUserId } });
    if (!user) return res.status(404).json({ error: "User not found" });

    const problem = newPasswordProblem(newPassword, user.employeeCode);
    if (problem) return res.status(400).json({ error: problem });

    // Clients updated after the security review send the current password;
    // when they do, it must match. (Older mobile builds don't send it.)
    const { currentPassword } = req.body;
    if (currentPassword !== undefined) {
      const ok = typeof currentPassword === "string" && await bcrypt.compare(currentPassword, user.passwordHash);
      if (!ok) return res.status(400).json({ error: "Your current password is incorrect" });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: newHash }
    });

    // Sign out every other session (other browsers, phones). The web session
    // making this request keeps its refresh cookie.
    const current = await validateRefreshToken(readCookie(req, REFRESH_COOKIE));
    await prisma.refreshToken.updateMany({
      where: { userId: user.id, revokedAt: null, ...(current ? { id: { not: current.id } } : {}) },
      data: { revokedAt: new Date() }
    });

    res.json({ message: "Password updated successfully" });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to reset password" });
  }
};

// ADMIN RESET (requires admin role)
export const adminResetPassword = async (req: Request, res: Response) => {
  try {
    // Authorised to reset OTHER users' passwords: HR department (deptId 1) or ADMIN.
    const requesterRole = String((req as any).user?.role ?? "").toUpperCase();
    const requesterDeptId = Number((req as any).user?.deptId ?? (req as any).user?.departmentId ?? 0);
    if (requesterDeptId !== 1) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { userId, newPassword } = req.body;
    if (!userId || !newPassword) {
      return res.status(400).json({ error: "userId and newPassword are required" });
    }

    if (String(newPassword).length < 8) {
      return res.status(400).json({ error: "New password must be at least 8 characters" });
    }

    const user = await prisma.user.findUnique({ where: { id: Number(userId) } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // Any HR-department member could reset the HR Manager's or Management's
    // password and take over their account. Those targets now need the HR
    // Manager's own grant (Role Permissions).
    const target = await prisma.employee.findUnique({
      where: { employeeCode: user.employeeCode },
      select: { id: true, roleId: true },
    });
    const privilegedTarget = target && [1, 4].includes(Number(target.roleId));
    if (privilegedTarget && !(await hasPermission(req as any, "masters.permissions.manage"))) {
      return res.status(403).json({ error: "Only the HR Manager can reset this user's password" });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: newHash }
    });

    // Sign the user out everywhere, so whoever held the old password (or a
    // stolen session) loses access at once.
    if (target) {
      await revokeEmployeeAccess(target.id, "password reset by admin").catch((e) =>
        console.error("[adminResetPassword] session revoke failed:", e));
    }

    res.json({ message: `Password reset for user ${user.username}` });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to reset password" });
  }
};
export const listAllUsers = async (_req: Request, res: Response) => {
  try {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        employeeCode: true,
        username: true,
        role: true,
        lastLogin: true,
        createdAt: true,
        updatedAt: true,

        // ✅ employee details only
        employee: {
          select: {
            employeeCode: true,
            firstName: true,
            lastName: true,
            departmentId: true,
            designation: {
              select: {
                id: true,
                name: true
              }
            }
          }
        }

        // ❌ NOT returning: passwordHash, refreshTokens, loginHistory
      }
    });

    res.json(users);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to fetch users" });
  }
};


export const setCandidatePassword = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body as { email: string; password: string };
    if (!email || !password) return res.status(400).json({ error: "email and password are required" });

    const candidate = await prisma.candidate.findUnique({ where: { email: email.toLowerCase() } });
    if (!candidate) return res.status(404).json({ error: "Candidate not found" });

    const passwordHash = await bcrypt.hash(password, 10);
    await prisma.candidate.update({
      where: { id: candidate.id },
      data: { passwordHash }
    });

    return res.json({ message: "Password set successfully" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Failed to set password" });
  }
};
/*
 * Candidate portal login is two-step: password, then an emailed OTP.
 *
 * Mirrors the employee loginInit / verifyOtp pair above, but over email —
 * Candidate.email is unique and always present, while Candidate.phone is
 * optional, so email is the only channel that works for every candidate.
 *
 * The OTP lives in the shared in-memory otpService (2-minute TTL, bcrypt-hashed,
 * single-use), keyed under a `candidate:` prefix so a candidate's code can never
 * collide with an employee code in the same store. A process restart drops
 * pending codes; the user simply requests a new one.
 */
const candidateOtpKey = (email: string) => `candidate:${email.toLowerCase()}`;

/** Step 1 — POST /users/candidate/login { email, password } -> emails an OTP. */
export const loginCandidate = async (req: Request, res: Response) => {
  const ipAddress = getClientIp(req);
  const userAgent = req.headers["user-agent"] || undefined;

  try {
    const { email, password } = req.body as { email: string; password: string };
    if (!email || !password) return res.status(400).json({ error: "email and password are required" });

    const candidate = await prisma.candidate.findUnique({
      where: { email: email.toLowerCase() }
    });

    if (!candidate) {
      return res.status(404).json({ error: "Candidate not found" });
    }
    if (!candidate.passwordHash) {
      return res.status(400).json({ error: "Password not set. Use the set-password flow." });
    }

    const ok = await bcrypt.compare(password, candidate.passwordHash);
    if (!ok) {
      // Only failures are recorded here now. A correct password is no longer a
      // completed login, so `success: true` is written at the OTP step instead —
      // that way the history still means "this person got in".
      await prisma.candidateLoginHistory.create({
        data: { candidateId: candidate.id, ipAddress, userAgent, success: false }
      }).catch(() => { });
      return res.status(401).json({ error: "Invalid credentials" });
    }

    const otp = newOtp();
    await otpService.generate(candidateOtpKey(candidate.email), otp);

    try {
      await sendEmailOtp({
        to: candidate.email,
        otp,
        employeeName: candidate.name,
        purpose: "Candidate Portal Login",
      });
    } catch (mailErr) {
      // No token is issued without a delivered code, so a mail failure has to be
      // a hard error — otherwise the candidate is stuck on a code they can't see.
      console.error("[loginCandidate] OTP email failed:", mailErr);
      return res.status(502).json({ error: "Could not send the verification code. Please try again." });
    }

    return res.json({
      otpRequired: true,
      email: candidate.email,
      expiresInSeconds: 120,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Login failed" });
  }
};

/** Step 2 — POST /users/candidate/login/verify-otp { email, otp } -> session. */
export const verifyCandidateOtp = async (req: Request, res: Response) => {
  const ipAddress = getClientIp(req);
  const userAgent = req.headers["user-agent"] || undefined;

  try {
    const { email, otp } = req.body as { email: string; otp: string };
    if (!email || !otp) return res.status(400).json({ error: "email and otp are required" });

    const candidate = await prisma.candidate.findUnique({
      where: { email: email.toLowerCase() }
    });
    if (!candidate) return res.status(404).json({ error: "Candidate not found" });

    // Single-use: otpService deletes the code on a successful verify, so a
    // replayed code can't mint a second session.
    const valid = await otpService.verify(candidateOtpKey(candidate.email), otp);
    if (!valid) {
      await prisma.candidateLoginHistory.create({
        data: { candidateId: candidate.id, ipAddress, userAgent, success: false }
      }).catch(() => { });
      return res.status(401).json({ error: "Invalid or expired code" });
    }

    // JWT for candidates (role: 'candidate')
    const token = jwt.sign(
      { candidateId: candidate.id, role: "candidate" },
      config.jwtSecret,
      { expiresIn: "12h" }
    );

    await prisma.candidateLoginHistory.create({
      data: { candidateId: candidate.id, ipAddress, userAgent, success: true }
    }).catch(() => { });

    await prisma.candidate.update({
      where: { id: candidate.id },
      data: { lastLogin: new Date() }
    });

    return res.json({
      token,
      candidateId: candidate.id,
      name: candidate.name,
      email: candidate.email
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Verification failed" });
  }
};


export const loginInit = async (req: Request, res: Response) => {
  try {
    const { empId, password } = req.body ?? {};
    if (typeof empId !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ message: 'Employee code and password are required' });
    }

    const known = await prisma.user.findUnique({ where: { employeeCode: empId }, select: { id: true } });
    if (known) {
      const locked = await lockoutMinutesLeft(known.id);
      if (locked > 0) return res.status(429).json({ message: `Too many failed attempts. Try again in ${locked} minutes.` });
    }

    const user = await userAuthService.validateCredentials(empId, password);
    // Failures only: a password-step success must not reset the lockout count
    // (it would let a known password unlock unlimited second-factor guesses).
    if (known && !user) {
      await prisma.loginHistory.create({
        data: { userId: known.id, ipAddress: getClientIp(req), userAgent: req.headers["user-agent"] || undefined, success: false }
      }).catch(() => { });
    }
    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }
    // The default password must be replaced on the web first (emailed code).
    if (isDefaultPassword(password, user.employeeCode)) {
      return res.status(403).json({ message: 'Please sign in on the web portal once to activate your account.' });
    }

    // This SMS path issues a session without Google Authenticator, so it is
    // closed to the departments that must use it.
    if (await employeeNeedsMfa(user.employeeCode)) {
      return res.status(403).json({ message: 'Please sign in from the web portal with Google Authenticator.' });
    }

    const phone = user.employee?.phone;
    if (!phone) {
      return res.status(400).json({ message: 'Phone number not found' });
    }

    const otp = newOtp();

    await otpService.generate(empId, otp);

    await sendOtpSms({
      patientName: user.employee?.firstName || 'Employee',
      otp,
      service: 'Employee Login',
      phoneNumber: phone
    });

    res.json({
      success: true,
      empId
    });
  } catch (err) {
    res.status(500).json({ message: 'OTP sending failed' });
  }
};

export const verifyOtp = async (req: Request, res: Response) => {
    const ipAddress = getClientIp(req);
  const userAgent = req.headers["user-agent"] || undefined;
  try {
    const { empId, otp } = req.body;

    const isValid = await otpService.verify(empId, otp);
    if (!isValid) {
      return res.status(401).json({ message: 'Invalid or expired OTP' });
    }
    const user = await prisma.user.findUnique({
      where: { employeeCode: empId }
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    if (await employeeNeedsMfa(user.employeeCode)) {
      return res.status(403).json({ message: 'Please sign in from the web portal with Google Authenticator.' });
    }

    // OTP success → finalize login
    const response = await userAuthService.finalizeLogin(user.id, ipAddress, userAgent);
    res.json({ ...response });
  } catch (err) {
    res.status(500).json({ message: 'OTP verification failed' });
  }
};

/**
 * Mint a fresh access token from the httpOnly refresh cookie.
 *
 * This is the "is my session still alive?" check — it's the server, not the
 * browser, that answers. Called by the SPA at boot (so a page reload restores
 * the in-memory access token) and whenever a request comes back 401.
 *
 * Authenticated by the cookie alone, so it carries no bearer token and needs
 * the double-submit CSRF header instead. The refresh token is ROTATED on every
 * use: the presented one is revoked and a new one issued, so a stolen cookie
 * has a short useful life and replay of an already-used token fails.
 */
export const refreshAccessToken = async (req: Request, res: Response) => {
  try {
    if (!csrfOk(req)) {
      return res.status(403).json({ message: 'Invalid CSRF token' });
    }

    const raw = readCookie(req, REFRESH_COOKIE);
    const session = await validateRefreshToken(raw);
    if (!session) {
      clearAuthCookies(res, req);
      return res.status(401).json({ message: 'Session expired. Please log in again.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.userId },
      select: { id: true, username: true, employeeCode: true, role: true }
    });
    if (!user) {
      await revokeRefreshTokenById(session.id);
      clearAuthCookies(res, req);
      return res.status(401).json({ message: 'Session expired. Please log in again.' });
    }

    const employee = await prisma.employee.findUnique({
      where: { employeeCode: user.employeeCode },
      select: {
        id: true,
        departmentId: true,
        photoUrl: true,
        designation: true,
        roleId: true,
        gender: true,
        employmentStatus: true,
        role: { select: { name: true } },
        Department: { select: { name: true } }
      }
    });

    // Re-check employment status / revocation on every refresh, so terminating
    // someone kills their web session within one access-token lifetime rather
    // than waiting for the 7-day refresh cookie to expire.
    const access = employee ? await getEmployeeAccess(employee.id) : null;
    if (!employee || !access?.exists || !access.active) {
      await revokeRefreshTokenById(session.id);
      clearAuthCookies(res, req);
      return res.status(401).json({ message: 'Your account is inactive. Please contact HR.' });
    }

    // Rotate: the presented token dies here, a new one takes its place.
    await revokeRefreshTokenById(session.id);
    const nextRaw = await createRefreshToken(user.id, req);
    setRefreshCookie(res, nextRaw, req);
    issueCsrfCookie(res, req);

    const roleName = employee.role?.name ?? user.role;
    const token = signAccessToken({
      userId: user.id,
      role: roleName,
      empId: employee.id,
      deptId: employee.departmentId,
      employeeCode: user.employeeCode,
      username: user.username,
      roleId: employee.roleId
    });

    // Same shape as the login response — the SPA reuses one setSession() for
    // both, so display data (role, dept, photo…) refreshes from the DB too.
    return res.json({
      token,
      username: user.username,
      employeeCode: user.employeeCode,
      id: user.id,
      role: roleName,
      empId: employee.id,
      deptId: employee.departmentId,
      departmentName: employee.Department?.name || '',
      designation: employee?.designation?.name || '',
      photoUrl: employee.photoUrl || null,
      roleId: employee.roleId,
      gender: employee.gender,
      canResetMfa: canResetMfa(employee.Department?.name)
    });
  } catch (error) {
    console.error('Refresh error:', error);
    return res.status(500).json({ message: 'Refresh failed' });
  }
};

/**
 * End a session server-side.
 *
 * Two callers with two token transports:
 *   • web    — refresh token in the httpOnly cookie, CSRF header required.
 *   • mobile — opaque refresh token in the request body (legacy, unchanged).
 * Returns 200 even when nothing matched: logout must never leave a client
 * stuck holding credentials it can't clear.
 */
export const logout = async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body ?? {};

    if (typeof refreshToken === 'string' && refreshToken) {
      // Mobile path. Tokens are stored hashed now; rows minted before that
      // still hold the raw value, so match either.
      const hashed = crypto.createHash('sha256').update(refreshToken).digest('hex');
      await prisma.refreshToken.deleteMany({ where: { token: { in: [refreshToken, hashed] } } });
    }

    const cookieRaw = readCookie(req, REFRESH_COOKIE);
    if (cookieRaw) {
      if (!csrfOk(req)) {
        return res.status(403).json({ message: 'Invalid CSRF token' });
      }
      await revokeRefreshTokenByRaw(cookieRaw);
    }
    clearAuthCookies(res, req);

    return res.json({ message: 'Logged out successfully' });

  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ message: 'Logout failed' });
  }
};

export const syncUsersFromEmployees = async (_req: Request, res: Response) => {
  try {
    // 1) Get employees who DO NOT have users
    const employeesWithoutUsers = await prisma.employee.findMany({
      where: {
        User: null   // 👈 because Employee → User? relation exists
      },
      select: {
        employeeCode: true,
        firstName: true,
        lastName: true,
        roleId: true
      }
    });

    if (employeesWithoutUsers.length === 0) {
      return res.json({
        message: "All employees already have users",
        created: 0
      });
    }

    let createdCount = 0;

    for (const emp of employeesWithoutUsers) {
      // password = employeeCode
      const passwordHash = await bcrypt.hash(emp.employeeCode, 10);

      // generate username
      let username = `${emp.firstName}.${emp.lastName}`
        .toLowerCase()
        .replace(/\s+/g, "");

      let suffix = 1;
      while (await prisma.user.findUnique({ where: { username } })) {
        username = `${emp.firstName}.${emp.lastName}${suffix}`
          .toLowerCase()
          .replace(/\s+/g, "");
        suffix++;
      }

      // resolve role
      const roleRow = await prisma.role.findUnique({
        where: { id: emp.roleId },
        select: { name: true }
      });

      if (!roleRow) {
        console.warn(`Skipping ${emp.employeeCode}: role not found`);
        continue;
      }

      await prisma.user.create({
        data: {
          employeeCode: emp.employeeCode,
          username,
          passwordHash,
          role: roleRow.name
        }
      });

      createdCount++;
    }

    return res.json({
      message: "User sync completed",
      created: createdCount
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "User sync failed" });
  }
};