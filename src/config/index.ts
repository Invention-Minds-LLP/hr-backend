// ─────────────────────────────────────────────────────────────────────────────
//  Central application config
//
//  The ONE place that reads process.env. Every other file should import from
//  here (`import { config } from "../config"`) instead of touching process.env
//  directly. This gives us:
//    • a single source of truth for what a client deployment can configure,
//    • startup validation (an incomplete client .env fails fast at boot, not
//      deep inside a request weeks later),
//    • no more silently-undefined values or drifting duplicate keys.
//
//  Per-client behaviour is driven entirely by that client's .env file. The same
//  code ships to every client; only the .env differs. CLIENT_ID labels which
//  client a given deployment is (used in logs and the rare client-specific
//  branch).
//
//  IMPORTANT: this module must be imported AFTER dotenv has populated
//  process.env. index.ts loads "dotenv/config" on its first line, so importing
//  config anywhere downstream of that is safe.
// ─────────────────────────────────────────────────────────────────────────────

// Collects problems found while building the config so we can report them all
// at once at startup, rather than failing on the first missing key.
const missingRequired: string[] = [];
const missingRecommended: string[] = [];

/** Required: app refuses to start if unset. */
function required(key: string): string {
  const val = process.env[key];
  if (!val || !val.trim()) {
    missingRequired.push(key);
    return "";
  }
  return val;
}

/**
 * Recommended: app starts, but logs a warning at boot. Use for values a
 * feature needs (SMTP, FTP, SMS…) — the feature breaks if unset, but unrelated
 * parts of the app should still run.
 */
function recommended(key: string, fallback = ""): string {
  const val = process.env[key];
  if (!val || !val.trim()) {
    missingRecommended.push(key);
    return fallback;
  }
  return val;
}

/** Optional: silent. Returns the value or the given default. */
function optional(key: string, fallback = ""): string {
  const val = process.env[key];
  return val && val.trim() ? val : fallback;
}

/** Reads the first of several keys that holds a value. For duplicate keys we
 *  are collapsing (e.g. FTP_PASS / FTP_PASSWORD) so callers can't drift. */
function firstOf(keys: string[], fallback = ""): string {
  for (const key of keys) {
    const val = process.env[key];
    if (val && val.trim()) return val;
  }
  return fallback;
}

function bool(key: string, fallback = false): boolean {
  const val = process.env[key];
  if (val === undefined || !val.trim()) return fallback;
  return val.trim().toLowerCase() === "true";
}

function int(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** Comma-separated list. Returns the parsed, trimmed entries, or `fallback`
 *  (the previous hardcoded array) when the key is unset. */
function list(key: string, fallback: string[]): string[] {
  const raw = process.env[key];
  if (raw === undefined || !raw.trim()) return fallback;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export const config = {
  // ── Identity ──────────────────────────────────────────────────────────────
  // Which client this deployment serves. Set CLIENT_ID=IM, CLIENT_ID=ABC, etc.
  // in each client's .env. Shows up in logs and is the hook for any rare
  // client-specific branch: `if (config.clientId === "IM") { … }`.
  clientId: required("CLIENT_ID"),

  // ── Runtime ───────────────────────────────────────────────────────────────
  nodeEnv: optional("NODE_ENV", "development"),
  // App listens on a fixed 3002 today (see index.ts). Kept here so it can be
  // made env-driven later without hunting for the literal.
  port: int("PORT", 3002),
  appPublicUrl: optional("APP_PUBLIC_URL"),
  publicBaseUrl: optional("PUBLIC_BASE_URL"),
  candidatePortalUrl: optional("CANDIDATE_PORTAL_URL"),

  // ── Google Calendar / Meet (auto-generate video links for online interviews)
  // Requires a Workspace service account with domain-wide delegation + the
  // Calendar API. `impersonate` is the Workspace user the events are created as.
  // When keyFile + impersonate are unset, online interviews fall back to a
  // manually-entered meeting link.
  googleCalendar: {
    keyFile: optional("GOOGLE_CALENDAR_KEY_FILE"),
    impersonate: optional("GOOGLE_CALENDAR_IMPERSONATE"),
    calendarId: optional("GOOGLE_CALENDAR_ID") || "primary",
  },
  // Directory on the server's disk where uploaded files are stored. Empty =
  // <cwd>/uploads (see src/lib/fileStorage.ts). In Docker set to the mounted
  // volume path, e.g. /usr/src/app/uploads.
  uploadsDir: optional("UPLOADS_DIR"),

  // Hard size ceiling for a stored image, in bytes. Uploaded jpeg/png/webp are
  // re-encoded down to fit (see src/lib/imageCompress.ts); PDFs and office docs
  // are untouched. Raise this if scanned documents come out too soft to read.
  imageMaxBytes: int("IMAGE_MAX_BYTES", 50 * 1024),

  // Run uploaded PDFs through Ghostscript (installed in the Docker image). The
  // result is kept only when it is smaller, so text PDFs are left alone and
  // only scans actually shrink. Set false to disable without a redeploy; with
  // Ghostscript absent this is a no-op either way.
  pdfCompress: bool("PDF_COMPRESS", true),

  // Ghostscript quality preset: screen | ebook | printer | prepress. "ebook"
  // keeps scanned text sharp at roughly 160 KB per page.
  pdfPreset: optional("PDF_PRESET", "ebook"),

  // ── CORS ──────────────────────────────────────────────────────────────────
  // Allowed browser origins. Default is the previous hardcoded list (dev +
  // both clients' production domains) so behaviour is unchanged. Per client,
  // override with a comma-separated CORS_ALLOWED_ORIGINS in the .env to list
  // only that client's own domains.
  cors: {
    allowedOrigins: list("CORS_ALLOWED_ORIGINS", [
      "http://localhost:4300", // Angular web
      "http://192.168.3.25:4300", // LAN testing
      "https://demo.hrproindia.in",
      "http://localhost", // Capacitor Android
      "https://localhost",
      "capacitor://localhost", // Capacitor iOS
      "http://localhost:8100",
      "http://localhost:8101",
      "https://hrminds.imapps.in",
      "https://hrmindsjmrh.imapps.in",
      "http://localhost:4200",
      "https://rashtrotthanahospital.com",
      "http://192.168.8.189:4300",
      "https://www.rashtrotthanahospital.com",
    ]),
  },

  // ── Auth / DB ─────────────────────────────────────────────────────────────
  jwtSecret: required("JWT_SECRET"),
  databaseUrl: required("DATABASE_URL"),

  // Web session (browser) settings. The access token is short-lived and lives
  // only in the SPA's memory; the long-lived refresh token lives in an httpOnly
  // cookie and is mirrored (hashed) in the RefreshToken table so the server —
  // not the browser — decides whether a session is still alive.
  // COOKIE_DOMAIN is only needed when the API and the SPA sit on different
  // sub-domains of the same site (e.g. api.example.com + app.example.com);
  // leave it unset otherwise and the cookie stays host-only.
  auth: {
    accessTtl: optional("ACCESS_TTL", "15m"),
    refreshTtlDays: int("REFRESH_TTL_DAYS", 7),
    cookieDomain: optional("COOKIE_DOMAIN"),
  },

  // ── SMTP (email / OTP) ────────────────────────────────────────────────────
  // host/port/secure were hardcoded to Gmail in sendEmailOtp.ts. Surfaced here
  // so a client on Hostinger/other SMTP is just a .env change.
  smtp: {
    host: optional("SMTP_HOST", "smtp.gmail.com"),
    port: int("SMTP_PORT", 587),
    secure: bool("SMTP_SECURE", false),
    user: recommended("SMTP_USER"),
    pass: recommended("SMTP_PASS"),
    // Address emails are sent "from". Falls back to SMTP_USER (current behaviour).
    from: optional("SMTP_FROM") || optional("SMTP_USER"),
  },

  // ── FTP (file storage) ────────────────────────────────────────────────────
  // FTP_PASS and FTP_PASSWORD both existed in the wild and had to be "kept in
  // sync" by hand. Collapsed to one value here — set either key, callers read
  // config.ftp.pass.
  ftp: {
    host: recommended("FTP_HOST"),
    user: recommended("FTP_USER"),
    pass: firstOf(["FTP_PASS", "FTP_PASSWORD"]),
    secure: bool("FTP_SECURE", false),
    publicDir: optional("FTP_PUBLIC_DIR"),
  },

  // ── SMS (OTP / notifications) ─────────────────────────────────────────────
  sms: {
    apiKey: recommended("SMS_API_KEY"),
    apiUrl: recommended("SMS_API_URL"),
    sender: optional("SMS_SENDER"),
    dltTeIdForOtp: optional("SMS_DLT_TE_ID_FOR_OTP"),
    dltEntityId: optional("DLT_ENTITY_ID"),
  },

  // ── WhatsApp (leave notifications) ────────────────────────────────────────
  whatsapp: {
    fromPhoneNumber: optional("WHATSAPP_FROM_PHONE_NUMBER"),
    authToken: optional("WHATSAPP_AUTH_TOKEN"),
    apiUrl: optional("WHATSAPP_API_URL"),
    // Registered WhatsApp template id for the mobile-login OTP (IM only).
    otpTemplateId: optional("WHATSAPP_OTP_TEMPLATE_ID"),
  },

  // ── Biometric device (COSEC) ──────────────────────────────────────────────
  // Was hardcoded in biometric.controller.ts. Each client's device has its own
  // LAN IP + credentials, so this MUST be per-client config.
  cosec: {
    baseUrl: optional("COSEC_BASE_URL", "http://192.168.14.114:83/COSEC/api.svc/v2"),
    username: optional("COSEC_USERNAME", "api"),
    password: optional("COSEC_PASSWORD", "Api@123"),
  },

  // ── Directory sync ────────────────────────────────────────────────────────
  directory: {
    url: optional("DIRECTORY_URL"),
    apiKey: optional("DIRECTORY_API_KEY"),
    syncCron: optional("DIRECTORY_SYNC_CRON"),
  },

  // ── Branding (letters, offer/PIP docs, emails) ────────────────────────────
  branding: {
    companyName: optional("COMPANY_NAME"),
    companyAddress: optional("COMPANY_ADDRESS"),
    companyLogoUrl: optional("COMPANY_LOGO_URL"),
    companyTagline: optional("COMPANY_TAGLINE"),
    hospitalName: optional("HOSPITAL_NAME"),
    hospitalAddress: optional("HOSPITAL_ADDRESS"),
    hospitalGoogleMap: optional("HOSPITAL_GOOGLE_MAP"),
    hrSignatoryName: optional("HR_SIGNATORY_NAME"),
    hrSignatoryTitle: optional("HR_SIGNATORY_TITLE"),
    mobileClientName: optional("MOBILE_CLIENT_NAME"),
  },

  // ── Recruiting defaults ───────────────────────────────────────────────────
  recruiting: {
    // Numeric IDs of seed records; defaults match the previous hardcoded fallbacks.
    hrDepartmentId: int("HR_DEPARTMENT_ID", 1),
    defaultBranchId: int("DEFAULT_BRANCH_ID", 1),
    defaultEmployeeRoleId: int("DEFAULT_EMPLOYEE_ROLE_ID", 3),
    defaultHrRoleId: int("DEFAULT_HR_ROLE_ID", 1),
    // Defaults match the previous call-site fallbacks (7 / 80 / 8 / 90).
    staleDays: int("RECRUIT_STALE_DAYS", 7),
    hotTestScore: int("RECRUIT_HOT_TEST_SCORE", 80),
    hotInterviewAvg: int("RECRUIT_HOT_INTERVIEW_AVG", 8),
    referralProbationDays: int("REFERRAL_PROBATION_DAYS", 90),
  },

  // ── Probation confirmation ────────────────────────────────────────────────
  probation: {
    /**
     * Go-live cutoff, as YYYY-MM-DD. The daily job will not open an evaluation
     * for a probation that closed BEFORE this date.
     *
     * Without it, switching the module on retro-opens a form for every employee
     * whose probation has ever lapsed — including everyone already confirmed on
     * paper — and notifies their manager about each one. Those cases are
     * backlog: HR records the signed decision from the Probation screen instead.
     *
     * Empty = no cutoff (every overdue probation is opened). Deliberate, so a
     * deployment that forgets to set it misses nobody; `startSchedulers` logs
     * which mode is active.
     */
    cutoffDate: optional("PROBATION_CUTOFF_DATE"),
  },

  // ── Employee code generation ──────────────────────────────────────────────
  // Kept as raw strings: callers apply their own defaults ('EMP' / '001' / '1')
  // and coercion, which differ between the employee and recruiting flows.
  employeeCode: {
    prefix: optional("EMPLOYEE_CODE_PREFIX"),
    start: optional("EMPLOYEE_CODE_START"),
  },

  // ── Leave ─────────────────────────────────────────────────────────────────
  leave: {
    balanceStartMode: optional("LEAVE_BALANCE_START_MODE"),
    // One-time EL credit when an employee completes 1 year of service.
    // Only anniversaries falling on or after this date (YYYY-MM-DD) are
    // credited — anything earlier was settled manually before go-live.
    // Unset = feature off, nothing is written.
    elAnniversaryCreditFrom: optional("EL_ANNIVERSARY_CREDIT_FROM"),
  },

  // ── Management dashboard "attention" thresholds ───────────────────────────
  // Defaults match the previous call-site fallbacks in management.controller.
  attn: {
    attendanceRed: int("ATTN_ATTENDANCE_RED", 80),
    attendanceYellow: int("ATTN_ATTENDANCE_YELLOW", 90),
    pendingLeaves: int("ATTN_PENDING_LEAVES", 20),
    pendingPerms: int("ATTN_PENDING_PERMS", 20),
    pipRed: int("ATTN_PIP_RED", 5),
    pipYellow: int("ATTN_PIP_YELLOW", 2),
    attritionRed: int("ATTN_ATTRITION_RED", 5),
    attritionYellow: int("ATTN_ATTRITION_YELLOW", 2),
    otPending: int("ATTN_OT_PENDING", 30),
    openJobs: int("ATTN_OPEN_JOBS", 10),
    trainingRed: int("ATTN_TRAINING_RED", 50),
    trainingYellow: int("ATTN_TRAINING_YELLOW", 70),
  },

  // ── Google Play review bypass (mobile auth) ───────────────────────────────
  playReview: {
    mode: bool("PLAY_REVIEW_MODE", false),
    phone: optional("PLAY_REVIEW_PHONE"),
  },

  // ── Security: API access logging + alerting ───────────────────────────────
  // Every API request is logged (file + ApiAccessLog table) by the accessLogger
  // middleware. Requests that trip a rule (anonymous hit on a sensitive route,
  // 401/403, brute-force from one IP) are emailed — aggregated — to the
  // addresses below. See src/middleware/accessLog.ts + src/lib/securityAlert.ts.
  security: {
    // Master switch. Set ACCESS_LOG_ENABLED=false to disable logging+alerting.
    accessLogEnabled: bool("ACCESS_LOG_ENABLED", true),
    // Who receives security alerts. Comma-separated. If empty, alerts are still
    // logged to the console but no email is sent.
    alertEmails: list("SECURITY_ALERT_EMAILS", []),
    // Route prefixes considered sensitive — an anonymous request to any of these
    // is flagged. Override per client via SENSITIVE_PREFIXES (comma-separated).
    sensitivePrefixes: list("SENSITIVE_PREFIXES", [
      "/api/payroll",
      "/api/employees",
      "/api/management",
      "/api/export",
      "/api/loans",
      "/api/incentives",
    ]),
    // Persist EVERY request to the DB table, not just flagged ones. The file log
    // always captures everything regardless. Default true (your choice: DB+file).
    logAllToDb: bool("ACCESS_LOG_ALL_TO_DB", true),
    // ≥ this many 401/403 from one IP within the alert window triggers a
    // brute-force alert.
    bruteForceThreshold: int("SECURITY_BRUTEFORCE_THRESHOLD", 10),
    // Days to keep ApiAccessLog rows; a daily cron prunes older rows.
    retentionDays: int("ACCESS_LOG_RETENTION_DAYS", 90),
    // Payroll requests and screen visits (the payroll access audit) are kept
    // longer than the rest. Never shorter than retentionDays.
    payrollRetentionDays: int("PAYROLL_LOG_RETENTION_DAYS", 365),

    // ── DPDP controls (see src/lib/accountSecurity.ts) ──
    // Google Authenticator at web login for these departments (matched by
    // Department.name, case-insensitive) and these role ids. The HR department
    // (HR_DEPARTMENT_ID) is always included. MFA_ENABLED=false switches it off.
    mfaEnabled: bool("MFA_ENABLED", true),
    mfaDepartments: list("MFA_DEPARTMENTS", ["Human Resources", "HR", "Management", "Operations"]),
    mfaRoleIds: list("MFA_ROLE_IDS", ["4"]).map(Number).filter(Number.isFinite),
    // Departments (Department.name, case-insensitive) whose members may reset
    // someone's Google Authenticator after a lost / reinstalled phone.
    mfaResetDepartments: list("MFA_RESET_DEPARTMENTS", ["IT", "Information Technology"]),
    // Key that encrypts stored authenticator secrets. Changing it forces every
    // enrolled user to re-scan the QR code. Falls back to JWT_SECRET if unset.
    mfaEncKey: recommended("MFA_ENC_KEY"),
    // Email OTP + captcha + reason before every download, logged in DownloadLog.
    // DOWNLOAD_GATE_ENABLED=false switches it off.
    downloadGateEnabled: bool("DOWNLOAD_GATE_ENABLED", true),
  },

  // ── Feature flags ─────────────────────────────────────────────────────────
  // Per-client on/off switches for *the same* feature (vs. config values above).
  // Add booleans here as features start to differ between clients, e.g.
  //   useWhatsappOtp: bool("FLAG_USE_WHATSAPP_OTP", false),
  flags: {
    // Mobile-login OTP delivery channel, per client by which provider they own:
    // "whatsapp" (IM — uses config.whatsapp.* + otpTemplateId) or
    // "sms" (JMRH — uses config.sms.*). Default "sms".
    otpChannel: optional("OTP_CHANNEL", "sms"),
    // Pull active loan EMIs into the payroll run as a deduction, and settle the
    // repayment when the run is published. Default on; a client that recovers
    // loans outside payroll sets PAYROLL_LOAN_RECOVERY=false.
    payrollLoanRecovery: bool("PAYROLL_LOAN_RECOVERY", true),
    // Pay approved incentives through payroll and mark them PAID on publish.
    // Default on; set PAYROLL_INCENTIVE_PAYOUT=false where incentives are paid
    // separately from salary.
    payrollIncentivePayout: bool("PAYROLL_INCENTIVE_PAYOUT", true),
    // Skip the phone-OTP step in mobile login. When true (IM), the flow goes
    // phone → identity confirmation → email OTP, with no phone OTP sent.
    // Default false (JMRH keeps phone OTP).
    skipPhoneOtp: bool("MOBILE_SKIP_PHONE_OTP", false),
    // Require the Google Authenticator code at mobile login for the staff who
    // need it on the web (HR / Management / Operations — requiresMfa). Leave
    // false until the app build with the Authenticator field is live in the
    // stores; until then the code is checked when sent but not required.
    mobileMfaEnforced: bool("MOBILE_MFA_ENFORCED", false),
  },
} as const;

/**
 * Validate config at startup. Call once, early in index.ts (after dotenv).
 * Throws if any REQUIRED key is missing — the process should not start a
 * deployment whose .env is missing JWT_SECRET / DATABASE_URL / CLIENT_ID.
 * Logs a warning (does not throw) for recommended-but-missing keys.
 */
export function validateConfig(): void {
  if (missingRecommended.length) {
    console.warn(
      `⚠️  [config] Recommended env vars not set (related features will fail): ${missingRecommended.join(", ")}`
    );
  }
  if (missingRequired.length) {
    throw new Error(
      `[config] Missing REQUIRED env vars: ${missingRequired.join(", ")}. ` +
        `Set them in this client's .env (see .env.example) before starting.`
    );
  }
  console.log(`✅ [config] Loaded for client "${config.clientId}" (env: ${config.nodeEnv})`);
}
