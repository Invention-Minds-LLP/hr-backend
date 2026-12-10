import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { getEmployeeAccess } from "../lib/employeeAccess";
import { resolvePermissions } from "../lib/permissionResolver";
import { config } from "../config";

const JWT_SECRET = config.jwtSecret;
if (!JWT_SECRET) {
  // Fail fast: a missing/known-default secret means anyone can forge tokens.
  throw new Error("JWT_SECRET is not set. Refusing to start without a signing secret.");
}

export interface AuthenticatedRequest extends Request {
  user?: any; // you can type this properly if you like
}

/**
 * Authenticate the request and ensure the holder still has system access.
 *
 * Three layers of defence:
 *   1. JWT signature must verify against JWT_SECRET.
 *   2. The employee must currently be in ACTIVE / NOTICE_PERIOD status.
 *   3. The token's `iat` (issued-at) must be ≥ employee.accessRevokedAt
 *      — so revoking access kills every existing token instantly.
 *
 * Candidate-portal tokens (no `empId` claim) bypass employee checks since
 * they aren't backed by an Employee row. They're authenticated only via
 * the JWT signature, which is correct for the candidate flows.
 */
// Set once a request has passed authenticateToken, so the global /api gate and
// the per-route authenticateToken calls don't each repeat the JWT verify and
// the employee-access DB lookup.
const AUTHENTICATED = Symbol("authenticated");

export const authenticateToken = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) => {
  if ((req as any)[AUTHENTICATED]) return next();

  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) {
    res.status(401).json({ message: "Unauthorized: No token provided" });
    return;
  }

  let decoded: any;
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (error: any) {
    // 401, never 403. The client contract is strict:
    //   401 = the session is dead → try a silent refresh, then log out.
    //   403 = authenticated but not allowed here → keep the session.
    // Access tokens are short-lived now, so an expired one is the NORMAL case
    // and must not tear down a perfectly good session.
    // Name + message only: an expired token is the normal case every 15
    // minutes, and the full error object floods the log.
    console.error("JWT verification failed:", error?.name, error?.message);
    const expired = error?.name === "TokenExpiredError";
    res.status(401).json({
      message: expired ? "Session expired. Please log in again." : "Unauthorized: Invalid token",
      code: expired ? "TOKEN_EXPIRED" : "TOKEN_INVALID",
    });
    return;
  }

  // Purpose tokens (MFA login challenge, SSE stream ticket, download grant /
  // ticket) share JWT_SECRET but are not sessions. Session tokens never carry
  // a `purpose` claim. Without this, the MFA challenge — issued after the
  // password but BEFORE the authenticator code — would pass as a login.
  if (decoded?.purpose) {
    res.status(401).json({ message: "Unauthorized: Invalid token", code: "TOKEN_INVALID" });
    return;
  }

  // Employee-backed tokens have an empId claim. Candidate-portal tokens
  // don't and skip the employment-status / revoke check.
  const empId = Number(decoded?.empId ?? 0);
  if (empId > 0) {
    try {
      const access = await getEmployeeAccess(empId);
      // 401, not 403: these are session-terminating conditions, and the client
      // only tears a session down on 401 (403 is reserved for "you're logged
      // in but this route isn't yours" — see requireRole below).
      if (!access.exists) {
        res.status(401).json({ message: "Unauthorized: account not found", code: "ACCOUNT_MISSING" });
        return;
      }
      if (!access.active) {
        res.status(401).json({
          message: `Your account is ${access.status?.toLowerCase() ?? 'inactive'}. Please contact HR.`,
          code: "ACCOUNT_INACTIVE",
        });
        return;
      }
      // Compare the token's iat (in seconds) against accessRevokedAt.
      // A token issued BEFORE the revoke timestamp is no longer trusted.
      if (access.accessRevokedAt && typeof decoded.iat === 'number') {
        const tokenIssuedMs = decoded.iat * 1000;
        if (tokenIssuedMs < access.accessRevokedAt.getTime()) {
          res.status(401).json({ message: "Session expired. Please log in again.", code: "ACCESS_REVOKED" });
          return;
        }
      }
    } catch (e) {
      // Fail closed: if we can't confirm the account is still active (DB
      // hiccup), don't let the request through — a terminated employee's token
      // would otherwise work for as long as the database is unreachable. 503
      // (not 401) so clients retry instead of signing the user out.
      console.error("[auth] access check failed, refusing request:", e);
      res.status(503).json({ message: "Service temporarily unavailable. Please try again.", code: "AUTH_CHECK_UNAVAILABLE" });
      return;
    }
  }

  req.user = decoded;
  (req as any)[AUTHENTICATED] = true;
  next();
};

/**
 * Routes reachable without a session token. Everything else under /api needs
 * one (see apiAuthGate). Paths are relative to /api and matched exactly; a
 * path that doesn't match (odd casing, encoding, extra segments) falls through
 * to "login required", so ambiguity fails closed.
 *
 * Adding a route here makes it PUBLIC TO THE INTERNET. It must authenticate by
 * other means (OTP, single-use token, ticket) or be harmless to expose.
 */
const PUBLIC_API_ROUTES: ReadonlyArray<readonly [string, RegExp]> = [
  // Web login: password / OTP / MFA steps, cookie refresh + logout (CSRF-checked).
  ["POST", /^\/users\/login$/],
  ["POST", /^\/users\/login\/mfa$/],
  // First login with the default password: emailed code + new password.
  ["POST", /^\/users\/login\/first-password$/],
  ["POST", /^\/users\/login\/first-password\/resend$/],
  ["POST", /^\/users\/login-init$/],
  ["POST", /^\/users\/verify-otp$/],
  ["POST", /^\/users\/refresh$/],
  ["POST", /^\/users\/logout$/],
  ["POST", /^\/users\/candidate\/login$/],
  ["POST", /^\/users\/candidate\/login\/verify-otp$/],
  // Mobile login steps.
  ["POST", /^\/auth\/mobile\/(phone\/init|phone\/verify|confirm-identity|email\/init|email\/verify|finalize|refresh|confirm-client)$/],
  ["GET", /^\/auth\/mobile\/client$/],
  // SSE stream: EventSource can't send headers; verifies its own short-lived ticket.
  ["GET", /^\/notifications\/stream$/],
  // Anonymous incident reporting (rate-limited; tracking token is 192-bit random).
  ["GET", /^\/incidents\/public\/categories$/],
  ["POST", /^\/incidents\/public\/report$/],
  ["GET", /^\/incidents\/public\/track\/[^/]+$/],
  // Public careers page: job list + application form.
  ["GET", /^\/recruiting\/jobs$/],
  ["POST", /^\/recruiting\/applications$/],
  // PIP response link emailed to the employee (single-use random token).
  ["POST", /^\/pip-respond\/[^/]+$/],
];

export function isPublicApiRoute(method: string, path: string): boolean {
  const p = path.length > 1 ? path.replace(/\/+$/, "") : path;
  return PUBLIC_API_ROUTES.some(([m, re]) => m === method && re.test(p));
}

/**
 * Default-deny gate, mounted on /api in index.ts before every router. Any
 * route not in PUBLIC_API_ROUTES needs a valid session token — so a route that
 * forgets `authenticateToken` is no longer open to the internet. Role and
 * permission checks remain the routes' job.
 */
export const apiAuthGate = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (req.method === "OPTIONS" || isPublicApiRoute(req.method, req.path)) return next();
  return authenticateToken(req, res, next);
};

/**
 * Role-based access guard. Use AFTER `authenticateToken`.
 * Accepts either role names ('HR_MANAGER', 'ADMIN', etc.) or numeric roleIds.
 * The JWT payload is expected to include `roleId` and/or `role` (role name).
 *
 * Example:
 *   router.post('/jobs', authenticateToken, requireRole(['HR_MANAGER', 'ADMIN']), createJob);
 */
export const requireRole = (allowed: (string | number)[]) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    const userRoleName = String(user.role ?? user.roleName ?? '').toUpperCase();
    const userRoleId   = Number(user.roleId);

    const allowedNames = allowed
      .filter((a) => typeof a === 'string')
      .map((a) => String(a).toUpperCase());
    const allowedIds = allowed.filter((a) => typeof a === 'number');

    if (allowedNames.includes(userRoleName) || allowedIds.includes(userRoleId)) {
      return next();
    }
    return res.status(403).json({ message: "Forbidden: insufficient role" });
  };
};

/**
 * Permission-based guard. Use AFTER `authenticateToken`.
 *
 * Prefer this over `requireRole` for anything new: role checks hardcode WHO,
 * permission checks state WHAT, and the WHO is editable from the Role
 * Permissions screen without a deploy.
 *
 *   router.get('/payroll', authenticateToken,
 *     requirePermission('admin.payroll.view'), handler);
 *
 * Passing several keys means any-of.
 */
export const requirePermission = (...required: string[]) => {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const empId = Number(req.user?.empId ?? 0);
    if (!empId) {
      // Candidate tokens have no Employee row, so no permissions to hold.
      return res.status(403).json({ message: "Forbidden: insufficient permission" });
    }
    try {
      const held = await resolvePermissions(empId);
      if (required.some((key) => held.includes(key as any))) return next();
      return res.status(403).json({ message: "Forbidden: insufficient permission" });
    } catch (e) {
      // Unlike the access check above, fail CLOSED — this guard is the whole
      // reason the route is protected.
      console.error("[auth] permission check failed:", e);
      return res.status(500).json({ message: "Permission check failed" });
    }
  };
};

/**
 * True if the signed-in employee holds any of `keys`. For checks that can only
 * be made inside a handler (e.g. "own record, or HR"). Candidate tokens hold
 * nothing. Resolved per call from the DB, like requirePermission.
 */
export async function hasPermission(req: AuthenticatedRequest, ...keys: string[]): Promise<boolean> {
  const empId = Number(req.user?.empId ?? 0);
  if (!empId) return false;
  const held = await resolvePermissions(empId);
  return keys.some((k) => held.includes(k as any));
}

/**
 * For routes addressed by an employee id (`/balance/:employeeId`): the
 * employee may read their own record; anyone else's needs one of `keys`.
 * Closes the "change the id in the URL" hole without breaking self-service.
 */
export const requireSelfOrPermission = (param: string, ...keys: string[]) => {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const empId = Number(req.user?.empId ?? 0);
    const raw = req.params[param] ?? req.query[param];
    // No id given → the handler acts on the caller themselves.
    if (empId && (raw === undefined || raw === "")) return next();
    const target = Number(raw);
    if (empId && target === empId) return next();
    try {
      if (await hasPermission(req, ...keys)) return next();
      return res.status(403).json({ message: "Forbidden: insufficient permission" });
    } catch (e) {
      console.error("[auth] permission check failed:", e);
      return res.status(500).json({ message: "Permission check failed" });
    }
  };
};

/**
 * Same as `requireRole`, but also lets through users whose `deptId` is in
 * the given department allowlist. Used for "any role in the list, OR anyone
 * in this department" gates — e.g. recruiting endpoints where any HR-dept
 * employee should have access regardless of their role tier.
 *
 * Example:
 *   router.get('/recruiter-dashboard', authenticateToken,
 *     requireRoleOrDept(['HR_MANAGER', 'ADMIN', 1, 4], [1]), handler);
 */
export const requireRoleOrDept = (
  allowedRoles: (string | number)[],
  allowedDepts: number[],
) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const userRoleName = String(user.role ?? user.roleName ?? '').toUpperCase();
    const userRoleId   = Number(user.roleId);
    const userDeptId   = Number(user.deptId ?? user.departmentId ?? 0);

    const allowedNames = allowedRoles
      .filter((a) => typeof a === 'string')
      .map((a) => String(a).toUpperCase());
    const allowedIds = allowedRoles.filter((a) => typeof a === 'number');

    if (
      allowedNames.includes(userRoleName) ||
      allowedIds.includes(userRoleId) ||
      (Number.isFinite(userDeptId) && allowedDepts.includes(userDeptId))
    ) {
      return next();
    }
    return res.status(403).json({ message: "Forbidden: insufficient role / department" });
  };
};
