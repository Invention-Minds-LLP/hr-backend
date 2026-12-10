// ─────────────────────────────────────────────────────────────────────────────
//  Keep internal error details out of API responses.
//
//  Hundreds of handlers end with  res.status(500).json({ error: err.message })
//  (or `details: err`, `error: err`). For a database failure that sends Prisma's
//  text, with table, column and constraint names, to the browser. Rather than
//  edit every handler, this wraps res.json for /api and cleans error bodies on
//  the way out. The original is logged server-side with a short reference the
//  user can quote to support.
//
//  5xx: every string field that looks internal is replaced; object/stack
//       fields are dropped. Short, friendly labels ("Failed to approve leave")
//       are kept. If nothing readable is left, a generic message is set.
//  4xx: only strings that clearly come from the runtime / database are replaced
//       (deliberate messages like "Invalid employee code" pass through).
// ─────────────────────────────────────────────────────────────────────────────

import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

export const GENERIC_ERROR = "Something went wrong. Please try again.";

// Text that only an exception, driver or database produces.
const INTERNAL_STRICT = new RegExp(
  [
    "prisma", "invalid `", "`\\w+`\\(", "\\bP[1-3]\\d{3}\\b", "\\bER_[A-Z_]+", "\\bE(CONN\\w*|TIMEDOUT|ACCES|NOENT|PIPE|ADDRINUSE)\\b",
    "\\bat \\S+ \\(\\S+:\\d+:\\d+\\)", "\\.(ts|js):\\d+", "node_modules", "cannot read propert", "is not a function",
    "\\b(type|reference|syntax|range)error\\b", "unique constraint", "foreign key constraint",
    "\\bsql\\b", "sqlstate", "deadlock", "connection pool", "jwt malformed", "invalid signature",
  ].join("|"),
  "i"
);

// Looser signals, only applied to 5xx bodies.
const INTERNAL_LOOSE = /\b(undefined|null|column|table|argument|constraint|stack|errno|timed out|is not defined)\b|[A-Z]:\\|\/usr\/|\/home\//i;

const DROP_KEYS = new Set(["stack", "err", "exception", "meta", "cause", "trace", "sql", "query"]);
const MAX_FRIENDLY_LEN = 160;

function isInternal(s: string, serverError: boolean): boolean {
  if (INTERNAL_STRICT.test(s)) return true;
  if (!serverError) return false;
  return s.length > MAX_FRIENDLY_LEN || INTERNAL_LOOSE.test(s);
}

/** Returns a cleaned copy of an error body, or the same object when nothing changed. */
export function sanitizeErrorBody(body: unknown, status: number): { body: unknown; changed: boolean } {
  if (status < 400) return { body, changed: false };
  const serverError = status >= 500;

  if (typeof body === "string") {
    return isInternal(body, serverError) ? { body: { error: GENERIC_ERROR }, changed: true } : { body, changed: false };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { body, changed: false };

  const out: Record<string, unknown> = {};
  let changed = false;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (DROP_KEYS.has(k)) { changed = true; continue; }
    if (typeof v === "string") {
      if (isInternal(v, serverError)) { changed = true; continue; }
      out[k] = v;
    } else if (v instanceof Error) {
      changed = true; // an Error object serialises its message (and more)
    } else if (v && typeof v === "object" && serverError && (k === "error" || k === "details" || k === "reason")) {
      changed = true; // raw error objects (Prisma errors carry code/meta/clientVersion)
    } else {
      out[k] = v;
    }
  }
  if (!changed) return { body, changed: false };

  const hasText = ["error", "message"].some((k) => typeof out[k] === "string" && (out[k] as string).trim());
  if (!hasText) out.error = serverError ? GENERIC_ERROR : "Request could not be processed.";
  return { body: out, changed: true };
}

/** Express middleware: install before the /api routers. */
export function safeErrors(req: Request, res: Response, next: NextFunction) {
  const json = res.json.bind(res);
  res.json = ((body?: unknown) => {
    const status = res.statusCode;
    if (status >= 400) {
      const { body: clean, changed } = sanitizeErrorBody(body, status);
      if (changed) {
        const ref = crypto.randomBytes(4).toString("hex");
        console.error(`[error-ref ${ref}] ${req.method} ${req.originalUrl} -> ${status}:`, safeStringify(body));
        if (clean && typeof clean === "object" && !Array.isArray(clean)) {
          (clean as Record<string, unknown>).ref = ref;
        }
        return json(clean);
      }
    }
    return json(body);
  }) as Response["json"];
  next();
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, val) => (val instanceof Error ? { name: val.name, message: val.message } : val)).slice(0, 4000);
  } catch {
    return String(v);
  }
}
