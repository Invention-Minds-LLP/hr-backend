import type { Request } from "express";

/**
 * The caller's IP for rate limits, lockout history and audit logs.
 *
 * Uses Express's req.ip, which honours `app.set("trust proxy", 1)` in index.ts:
 * it takes the address our one reverse proxy (nginx) appended to
 * X-Forwarded-For. Never read the FIRST X-Forwarded-For entry directly; the
 * client writes that one, so it can be anything, and a spoofed value would
 * dodge every per-IP rate limit.
 */
export function clientIp(req: Request): string {
  return (req.ip || req.socket?.remoteAddress || "unknown").replace(/^::ffff:/, "");
}
