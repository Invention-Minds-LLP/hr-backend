// recruiting.controller.ts
import { Request, Response, NextFunction } from 'express';
import { PrismaClient, JobStatus, ApplicationStatus, OfferStatus, JoinOutcome, RejectReason, EmploymentType, EmploymentStatus, Gender } from '@prisma/client';
import formidable, { File as FormidableFile } from "formidable";
import fs from "fs";
import path from "path";
// Legacy FTP upload (kept for reference / fallback). Files now go to local disk.
// import { Client } from 'basic-ftp';
import { saveLocal, publicUrl, uniqueUploadName } from '../../lib/fileStorage';
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import { createNotification } from '../notifications/notifications.controller';
import { generateOfferLetterPdf, OfferLetterData } from './offerLetterPdf';
import { isPanelAckStatus } from './recruiting.constants';
import { createMeetForInterview, googleCalendarConfigured } from '../../lib/googleMeet';
import { isDepartmentHead, headedDepartmentIds } from '../../lib/departmentHeads';
import { applyRoundsToJob, computeApplicationRounds } from './interviewRounds.controller';
import { config } from '../../config';
import jwt from 'jsonwebtoken';

/** True when the request carries a valid HR Minds login token (same check as authenticateToken). */
function hasValidToken(req: Request): boolean {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token || !config.jwtSecret) return false;
  try {
    jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    return true;
  } catch {
    return false;
  }
}

// Why a job is open (Replacement / New Opening / Planned Addition) is internal;
// the public career site shows only "Executive – Billing".
const JOB_TYPE_SUFFIX = /\s+[–-]\s+(Replacement|Planned Addition|New Opening)\s*$/i;
function publicJobTitle(title: string): string {
  return title.replace(JOB_TYPE_SUFFIX, '').trim() || title;
}

/**
 * The bare designation behind a generated job title, for places that carry the
 * department separately (offer letter) or need a real designation (joining):
 *   "Executive (2-4 yrs) – Billing – Replacement" → "Executive"
 * Strips the opening type, then " – <department>", then the experience tag.
 * Hand-typed titles without these parts come back unchanged.
 */
function designationFromJobTitle(title: string, departmentName?: string | null): string {
  let t = publicJobTitle(title);
  const dept = departmentName?.trim();
  if (dept) {
    const esc = dept.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(`\\s+[–-]\\s+${esc}\\s*$`, 'i'), '');
  }
  t = t.replace(/\s*\((Fresher|\d+(-\d+)?\+? yrs)\)\s*$/i, '');
  return t.trim() || title.trim();
}


const prisma = new PrismaClient();

// Legacy FTP credentials — no longer used now that uploads are stored locally.
// FTP credentials come from this client's .env via src/config (FTP_HOST /
// FTP_USER / FTP_PASS / FTP_SECURE).
// const FTP_CONFIG = {
//   host: config.ftp.host,
//   user: config.ftp.user,
//   password: config.ftp.pass,
//   secure: config.ftp.secure,
// };
// if (!FTP_CONFIG.host || !FTP_CONFIG.user || !FTP_CONFIG.password) {
//   console.warn(
//     "⚠️  [recruiting] FTP_HOST / FTP_USER / FTP_PASS not set in env — file uploads will fail",
//   );
// }

// Default IDs that used to be hard-coded throughout this file. Override per
// client by setting these in the .env (see src/config).
// Résumé types accepted from the public application form. Anything else
// (.html, .svg, .exe …) is refused rather than stored and served.
const RESUME_EXTENSIONS = [".pdf", ".doc", ".docx", ".rtf", ".odt", ".txt", ".jpg", ".jpeg", ".png", ".webp"];

const RECRUITING_DEFAULTS = {
  hrDepartmentId:     config.recruiting.hrDepartmentId,
  defaultBranchId:    config.recruiting.defaultBranchId,
  defaultEmployeeRoleId: config.recruiting.defaultEmployeeRoleId,
  defaultHrRoleId:    config.recruiting.defaultHrRoleId,
};

/**
 * Read panel member IDs for an interview, preferring the new junction table
 * (`InterviewPanelMember`) and falling back to the legacy CSV column for any
 * row that hasn't been backfilled yet. Use this helper everywhere instead of
 * parsing the CSV directly so we stay forward-compatible.
 */
function readInterviewPanelIds(itv: {
  panelUserIds?: string | null;
  panel?: { employeeId: number }[] | null;
}): number[] {
  if (itv.panel && itv.panel.length) {
    return itv.panel.map((p) => p.employeeId);
  }
  return String(itv.panelUserIds ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

/**
 * A candidate can only be in one interview at a time. Returns any non-cancelled
 * interviews for the same application whose time window overlaps [start, end)
 * (optionally excluding one interview id — used when rescheduling that one).
 */
async function candidateOverlaps(
  applicationId: number,
  start: Date,
  end: Date,
  excludeInterviewId?: number,
): Promise<{ id: number; stage: string; startTime: Date; endTime: Date }[]> {
  return prisma.interview.findMany({
    where: {
      applicationId,
      cancelledAt: null,
      ...(excludeInterviewId ? { id: { not: excludeInterviewId } } : {}),
      startTime: { lt: end },
      endTime: { gt: start },
    },
    select: { id: true, stage: true, startTime: true, endTime: true },
  });
}

/** Format candidate-overlap rows into the standard `conflicts` string list. */
function candidateConflictList(rows: { stage: string; startTime: Date; endTime: Date }[]): string[] {
  return rows.map((c) => `🕒 ${c.stage}: ${new Date(c.startTime).toLocaleString()} – ${new Date(c.endTime).toLocaleString()}`);
}

// Maps a document type to the employee `Document.category`, mirroring the
// frontend employee-form taxonomy. Used when carrying BGV documents onto the
// new employee at join. Unknown / free-text "Other" types fall back to
// CERTIFICATE (a generic bucket for verification papers).
const DOC_TYPE_CATEGORY: Record<string, string> = {
  AADHAAR: 'IDENTITY', PASSPORT: 'IDENTITY', PAN: 'IDENTITY',
  SSLC: 'EDUCATION', PU: 'EDUCATION', DEGREE: 'EDUCATION', DIPLOMA: 'EDUCATION',
  EMPLOYMENT_CONTRACT: 'EMPLOYMENT_CONTRACT',
  OFFER_LETTER: 'OFFER_LETTER',
  EXPERIENCE: 'EXPERIENCE',
  REGISTRATION_CERT: 'CERTIFICATE', SALARY_CERT: 'CERTIFICATE', VERIFICATION_CERT: 'CERTIFICATE',
  BANK: 'FINANCIAL',
};
function categoryForDocType(docType: string): string {
  return DOC_TYPE_CATEGORY[String(docType ?? '').toUpperCase().trim()] || 'CERTIFICATE';
}

/*
 * Recruiter-capable predicate — the single source of truth for "may this
 * employee act on recruitment data". recruiting.routes.ts imports these for its
 * `requireRoleOrDept` guard, and the offer handlers below use the same rule for
 * the checks they have to make in-handler (where the answer depends on which
 * offer is being touched, so a route-level guard can't decide it).
 */
export const RECRUITER_ROLES: (string | number)[] =
  ['HR_MANAGER', 'ADMIN', 'RECRUITER', 'MANAGEMENT', 1, 4];
export const RECRUITER_DEPTS: number[] = [1]; // HR department

export function isRecruiterCapable(user: any): boolean {
  if (!user) return false;
  const roleName = String(user.role ?? user.roleName ?? '').toUpperCase();
  const roleId = Number(user.roleId);
  const deptId = Number(user.deptId ?? user.departmentId ?? 0);
  const allowedNames = RECRUITER_ROLES.filter(r => typeof r === 'string').map(r => String(r).toUpperCase());
  const allowedIds = RECRUITER_ROLES.filter(r => typeof r === 'number');
  return (
    allowedNames.includes(roleName) ||
    allowedIds.includes(roleId) ||
    (Number.isFinite(deptId) && RECRUITER_DEPTS.includes(deptId))
  );
}

/**
 * Gate a candidate-facing offer action (view / sign / decline).
 *
 * Two kinds of caller are legitimate:
 *   • the candidate the offer belongs to — token carries `candidateId`;
 *   • a recruiter / HR employee recording the outcome on their behalf.
 *
 * Anyone else is refused. This previously waved through EVERY employee token,
 * because the only check was "if the token has a candidateId, it must match" —
 * and staff tokens carry `empId`, never `candidateId`, so the condition was
 * skipped entirely and any logged-in employee could sign or decline any offer.
 *
 * Returns true if the request may proceed; false after it has already responded.
 */
function candidateMayActOnOffer(req: Request, res: Response, offerCandidateId: number): boolean {
  const user = (req as any).user;
  const candidateId = Number(user?.candidateId);

  // Candidate-portal token — must own the offer.
  if (Number.isFinite(candidateId) && candidateId > 0) {
    if (candidateId !== Number(offerCandidateId)) {
      bad(res, 'This offer does not belong to you', 403);
      return false;
    }
    return true;
  }

  // Employee token — only recruiter-capable staff may act for a candidate.
  if (isRecruiterCapable(user)) return true;

  bad(res, 'Forbidden: only the candidate or HR may act on this offer', 403);
  return false;
}

/**
 * Who may act on one candidate's test.
 *
 *   canMark   — read the answers and score the written ones. HR/recruiters, the
 *               head of the job's department (a head may cover several), and
 *               anyone sitting on an interview panel for this application: the
 *               people who actually know the subject.
 *   canDecide — set PASS / FAIL. HR and recruiters only; a manager's marks feed
 *               the decision but don't make it.
 */
export async function candidateTestAccess(
  user: any,
  applicationId: number,
): Promise<{ canMark: boolean; canDecide: boolean }> {
  if (isRecruiterCapable(user)) return { canMark: true, canDecide: true };

  const employeeId = Number(user?.empId);
  if (!Number.isFinite(employeeId) || employeeId <= 0) return { canMark: false, canDecide: false };

  const application = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { job: { select: { departmentId: true } } },
  });

  if (application?.job?.departmentId && (await isDepartmentHead(employeeId, application.job.departmentId))) {
    return { canMark: true, canDecide: false };
  }

  const onPanel = await prisma.interviewPanelMember.findFirst({
    where: { employeeId, interview: { applicationId } },
    select: { id: true },
  });

  return { canMark: !!onPanel, canDecide: false };
}

/**
 * Append an audit-log entry for an Application. Pass the request's transaction
 * client (`tx`) when called inside a transaction so the log is committed atomically.
 * Failures are logged but never throw — auditing must not break business flows.
 */
async function logApplicationAction(
  tx: any,
  applicationId: number,
  action: string,
  opts: {
    fromStatus?: string | null;
    toStatus?: string | null;
    note?: string | null;
    performedBy?: number | null;
  } = {},
) {
  try {
    await tx.applicationAuditLog.create({
      data: {
        applicationId,
        action,
        fromStatus: opts.fromStatus ?? null,
        toStatus:   opts.toStatus ?? null,
        note:       opts.note ?? null,
        performedBy: opts.performedBy ?? null,
      },
    });
  } catch (err) {
    console.error(`[audit] failed to log ${action} on application ${applicationId}:`, err);
  }
}
const transporter = nodemailer.createTransport({
  host: config.smtp.host,
  port: config.smtp.port,
  secure: config.smtp.secure,
  auth: {
    user: config.smtp.user,
    pass: config.smtp.pass
  }
});

async function uploadToFTP(localFilePath: string, remoteFileName: string): Promise<any> {
  // Local disk storage (current). remoteFileName is a legacy
  // "/public_html/resume/<file>" path; saveLocal stores it under UPLOADS_DIR.
  await saveLocal(localFilePath, remoteFileName);

  // ── Legacy FTP upload (kept for reference / fallback) ─────────────────────
  // const client = new Client();
  // client.ftp.verbose = false;
  // try {
  //   await client.access(FTP_CONFIG);
  //   const remoteDir = "/public_html/resume";
  //   await client.ensureDir(remoteDir); // Change folder for HR docs
  //   console.log(remoteFileName)
  //   await client.uploadFrom(localFilePath, remoteFileName);
  //   await client.close();
  //
  //   // return `https://hrproindia.in/documents/${remoteFileName}`; // public URL
  // } catch (error) {
  //   console.error("FTP Upload Error:", error);
  //   throw new Error("FTP upload failed");
  // }
}

/** Small helper to catch async errors */
const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<any>) =>
    (req: Request, res: Response, next: NextFunction) =>
      fn(req, res, next).catch(next);

function bad(res: Response, msg: string, code = 400) {
  return res.status(code).json({ error: msg });
}

/**
 * The acting employee's id, for the "who did this" columns.
 *
 * Employee tokens carry `empId` — there is no `id` claim (payload is
 * { userId, role, empId, deptId, employeeCode, username, roleId }). Reading
 * `user.id` therefore wrote null into every audit row and every *By column in
 * this module. `userId` is deliberately NOT used as a fallback: it is a User id,
 * and these columns are all Employee ids.
 */
function actorEmpId(req: Request): number | null {
  const empId = Number((req as any).user?.empId);
  return Number.isFinite(empId) && empId > 0 ? empId : null;
}

/**
 * Who is performing an offer action, for the audit trail.
 * Candidate-portal tokens have no Employee behind them, so `empId` is null and
 * the label records that the candidate acted for themselves.
 */
function offerActor(req: Request): { empId: number | null; label: string } {
  const user = (req as any).user;
  const candidateId = Number(user?.candidateId);
  if (Number.isFinite(candidateId) && candidateId > 0) {
    return { empId: null, label: 'by the candidate' };
  }
  const empId = Number(user?.empId);
  const who = user?.employeeCode || user?.username || (empId > 0 ? `#${empId}` : 'unknown');
  return {
    empId: Number.isFinite(empId) && empId > 0 ? empId : null,
    label: `recorded by ${who}`,
  };
}

/** Active HR-department employees — the recruitment module's notification audience. */
async function hrRecipientIds(): Promise<number[]> {
  const hr = await prisma.employee.findMany({
    where: { departmentId: RECRUITING_DEFAULTS.hrDepartmentId, employmentStatus: 'ACTIVE' },
    select: { id: true },
  });
  return hr.map((h) => h.id);
}

/**
 * Tell HR the candidate responded. Nothing did this before — a recruiter learned
 * an offer had been accepted or declined only by reloading the dashboard.
 * Never throws: the transition has already committed by the time this runs, and
 * a notification failure must not turn a successful acceptance into a 500.
 */
async function notifyHrOfOfferOutcome(
  applicationId: number,
  outcome: 'ACCEPTED' | 'DECLINED',
  actorLabel: string,
  reason?: string | null,
): Promise<void> {
  try {
    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      select: { candidate: { select: { name: true } }, job: { select: { title: true } } },
    });
    if (!app) return;

    const accepted = outcome === 'ACCEPTED';
    const msg =
      `${accepted ? '✅' : '❌'} ${app.candidate.name} has ${accepted ? 'accepted' : 'declined'} ` +
      `the offer for ${app.job.title} (${actorLabel}).` +
      (!accepted && reason ? ` Reason: ${reason}` : '');

    for (const hrId of await hrRecipientIds()) {
      await createNotification(hrId, msg, accepted ? '✅ Offer accepted' : '❌ Offer declined')
        .catch(() => undefined);
    }
  } catch (e) {
    console.error('[notifyHrOfOfferOutcome] failed', e);
  }
}

/**
 * Release an Application whose offer just died (withdrawn / expired) so it stops
 * being counted as "awaiting candidate response". Moves OFFERED back to
 * INTERVIEWED — where reviseOffer also puts it — so HR can amend and resend.
 * Applications already past OFFERED (accepted / hired) are left untouched; the
 * audit entry is written either way.
 */
async function syncApplicationToDeadOffer(
  tx: any,
  offer: { applicationId: number; application?: { status: ApplicationStatus } | null },
  action: string,
  note: string,
  performedBy: number | null,
): Promise<void> {
  const current = offer.application?.status ?? null;
  const releasing = current === ApplicationStatus.OFFERED;

  if (releasing) {
    await tx.application.update({
      where: { id: offer.applicationId },
      data: { status: ApplicationStatus.INTERVIEWED },
    });
  }
  await logApplicationAction(tx, offer.applicationId, action, {
    fromStatus: current,
    toStatus: releasing ? ApplicationStatus.INTERVIEWED : current,
    note,
    performedBy,
  });
}

/**
 * Default acceptance window, in days from send, when HR doesn't set one.
 * Only a default — `validUntil` on the send payload overrides it per offer.
 */
const OFFER_VALIDITY_DAYS = 7;

const ALLOWED_FOR_OFFER = new Set<ApplicationStatus>([
  ApplicationStatus.INTERVIEWED,
  ApplicationStatus.OFFERED,
  ApplicationStatus.OFFER_ACCEPTED,
]);

/** Guard helpers */
const canAdvanceTo: Record<ApplicationStatus, ApplicationStatus[]> = {
  APPLIED: ['SCREENING', 'SHORTLISTED', 'REJECTED', 'WITHDRAWN'],
  SCREENING: ['SHORTLISTED', 'REJECTED', 'WITHDRAWN'],
  SHORTLISTED: ['INTERVIEW_SCHEDULED', 'REJECTED', 'WITHDRAWN'],
  INTERVIEW_SCHEDULED: ['INTERVIEWED', 'REJECTED', 'WITHDRAWN', 'NO_SHOW'],
  INTERVIEWED: ['OFFERED', 'REJECTED', 'WITHDRAWN'],
  OFFERED: ['OFFER_ACCEPTED', 'OFFER_DECLINED', 'WITHDRAWN'],
  // HIRED is intentionally NOT reachable via the status dropdown — it must go
  // through Mark Joined (POST /offers/:id/mark-joined), which creates the
  // Employee record and then sets HIRED. A direct move here would leave a HIRED
  // application with no employee.
  OFFER_ACCEPTED: ['NO_SHOW'],
  OFFER_DECLINED: [],
  REJECTED: [],
  WITHDRAWN: [],
  HIRED: [],
  NO_SHOW: [],
};

const offerNext: Record<OfferStatus, OfferStatus[]> = {
  DRAFT: ['SENT', 'WITHDRAWN'],
  SENT: ['VIEWED', 'SIGNED', 'DECLINED', 'WITHDRAWN', 'EXPIRED'],
  VIEWED: ['SIGNED', 'DECLINED', 'WITHDRAWN', 'EXPIRED'],
  SIGNED: [],
  // DECLINED / EXPIRED / WITHDRAWN can be re-opened to DRAFT via `reviseOffer`
  // (offer-negotiation loop) — HR amends the terms and re-sends.
  DECLINED: ['DRAFT'],
  WITHDRAWN: ['DRAFT'],
  EXPIRED: ['DRAFT'],
};

/**
 * Ensure the candidate has a portal login. First-time candidates get a secure
 * random password (returned in plaintext ONCE so the caller can email it);
 * candidates who already have a `passwordHash` return null (nothing to send).
 * Mirrors the first-time provisioning done on test-assignment so a candidate
 * who goes straight to an offer can still log in to view / sign it.
 */
async function ensureCandidatePortalCredential(
  candidateId: number,
  existingHash: string | null,
): Promise<string | null> {
  if (existingHash) return null;
  const plain = generateRandomPassword(10);
  const hash = await bcrypt.hash(plain, 10);
  await prisma.candidate.update({
    where: { id: candidateId },
    data: { passwordHash: hash },
  });
  return plain;
}

export class RecruitingController {
  // ---------------- Jobs ----------------

  /** POST /jobs */
  createJob = asyncHandler(async (req, res) => {
    const { title, departmentId, location, headcount = 1, createdBy, backfillForEmployeeId, roundTemplateId } = req.body || {};
    if (!title || !departmentId || !createdBy) return bad(res, 'title, departmentId, createdBy are required');

    const job = await prisma.job.create({
      data: { title, departmentId: Number(departmentId), location, headcount: Number(headcount), createdBy, backfillForEmployeeId },
    });

    // Copy the round sequence onto the job: the chosen template, else the one
    // for its department, else the default. A copy, not a link — editing the
    // template later must not reshuffle a job already part-way through hiring.
    // No template configured anywhere leaves roundsConfigured 0, and the job
    // falls back to the legacy Panel -> Test -> Management order.
    const roundsConfigured = await applyRoundsToJob(
      job.id,
      roundTemplateId ? Number(roundTemplateId) : null,
      Number(departmentId),
    );

    res.status(201).json({ ...job, roundsConfigured });
  });

  /** GET /jobs?status=OPEN&dept=2&q=engineer&page=1&pageSize=20 */
  listJobs = asyncHandler(async (req, res) => {
    const { status, dept, q, page = '1', pageSize = '20' } = req.query as any;

    // Archived jobs are kept but stay out of the register. Distinct from
    // status CLOSED, which is a hiring outcome the list still shows.
    const where: any = { archivedAt: null };
    if (status) where.status = status as JobStatus;
    if (dept) where.departmentId = Number(dept);
    if (q) where.title = { contains: String(q), mode: 'insensitive' };

    const take = Math.min(100, Number(pageSize) || 20);
    const skip = (Math.max(1, Number(page) || 1) - 1) * take;

    const [rows, total] = await Promise.all([
      prisma.job.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          department: { select: { id: true, name: true } },  // only what you need
          _count: { select: { applications: true } },
        },
        take,
        skip,
      }),
      prisma.job.count({ where }),
    ]);

    // This list is public (career website, no login) and internal (HR screens,
    // logged in). Only logged-in callers see the opening type in the title.
    const internal = hasValidToken(req);

    // Flatten department name + keep a compact shape
    const out = rows.map((j) => ({
      id: j.id,
      title: internal ? j.title : publicJobTitle(j.title),
      departmentId: j.departmentId,
      departmentName: j.department?.name ?? null,
      location: j.location,
      headcount: j.headcount,
      status: j.status,
      // Requirements for the public career form (null on jobs created before
      // these were added). Experience stays encoded in the title.
      skills: j.skills,
      education: j.education,
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
      applicationsCount: j._count.applications,
    }));

    res.json({ total, rows: out });
  });


  /** PATCH /jobs/:id/status { status } */
  changeJobStatus = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { status } = req.body || {};
    if (!status) return bad(res, 'status required');
    const job = await prisma.job.update({ where: { id }, data: { status } });
    res.json(job);
  });

  // ---------------- Candidates & Applications ----------------

  /** POST /candidates (raw) */
  createCandidate = asyncHandler(async (req, res) => {
    const { name, email, phone, source, resumeUrl, address } = req.body || {};
    if (!name || !email) return bad(res, 'name and email are required');
    const cand = await prisma.candidate.create({ data: { name, email, phone, source, resumeUrl, address } });
    res.status(201).json(cand);
  });

  /** POST /applications  { jobId, candidate: { name, email, ... } } OR { jobId, candidateId } */
  // createApplication = asyncHandler(async (req, res) => {
  //   const { jobId, candidateId, candidate } = req.body || {};
  //   if (!jobId) return bad(res, 'jobId is required');

  //   const app = await prisma.$transaction(async (tx) => {
  //     let candId = candidateId ? Number(candidateId) : undefined;

  //     if (!candId) {
  //       if (!candidate?.name || !candidate?.email) throw new Error('candidate.name and candidate.email are required');
  //       // upsert by email
  //       const cand = await tx.candidate.upsert({
  //         where: { email: candidate.email },
  //         update: { name: candidate.name, phone: candidate.phone, source: candidate.source, resumeUrl: candidate.resumeUrl, experience: candidate.experience.toString(), qualification: candidate.qualification },
  //         create: { name: candidate.name, email: candidate.email, phone: candidate.phone, source: candidate.source, resumeUrl: candidate.resumeUrl, experience: candidate.experience.toString(), qualification: candidate.qualification },
  //       });
  //       candId = cand.id;
  //     }

  //     return tx.application.create({
  //       data: { jobId: Number(jobId), candidateId: candId, status: ApplicationStatus.APPLIED },
  //       include: { candidate: true, job: true },
  //     });
  //   });

  //   res.status(201).json(app);
  // });


  // PUBLIC route (careers form, no login): everything here is attacker-supplied.
  createApplication = asyncHandler(async (req, res) => {
    // The web form caps résumés at 1 MB; 5 MB leaves headroom for other clients
    // while stopping formidable's 200 MB default being used to fill the disk.
    const form = formidable({ multiples: false, maxFiles: 1, maxFileSize: 5 * 1024 * 1024 });

    form.parse(req, async (err, fields, files) => {
      if (err) {
        console.error("Form parse error:", err);
        return res.status(400).json({ error: "File upload failed" });
      }

      try {
        // fields can be string | string[] | undefined
        const jobId = fields.jobId
          ? Number(Array.isArray(fields.jobId) ? fields.jobId[0] : fields.jobId)
          : undefined;

        // Attaching an application to an existing candidate id is only honoured
        // for a signed-in employee. Anonymously it let anyone enumerate ids and
        // read back each candidate's stored record.
        const isEmployeeCaller = Number((req as any).user?.empId ?? 0) > 0;
        const candidateId = isEmployeeCaller && fields.candidateId
          ? Number(Array.isArray(fields.candidateId) ? fields.candidateId[0] : fields.candidateId)
          : undefined;

        const candidateRaw = fields.candidate
          ? Array.isArray(fields.candidate)
            ? fields.candidate[0]
            : fields.candidate
          : "{}";

        const candidate = JSON.parse(candidateRaw);

        // Optional referral block — sent as JSON-encoded `referral` form field.
        // Shape: { type, referrerEmployeeId?, referrerName?, referrerEmail?,
        //          referrerPhone?, referrerCompany? }. Validated below.
        const referralRaw = fields.referral
          ? Array.isArray(fields.referral) ? fields.referral[0] : fields.referral
          : null;
        const referral = referralRaw ? JSON.parse(referralRaw) : null;

        if (!jobId) return res.status(400).json({ error: "jobId is required" });

        // Validate referral payload (if any). INTERNAL must point to a real
        // employee (via either referrerEmployeeId OR referrerEmployeeCode —
        // candidates know the code, not our internal numeric id). EXTERNAL /
        // AGENCY must supply a name. Other types are open.
        const REFERRAL_TYPES = ['INTERNAL','EXTERNAL','AGENCY','JOB_BOARD','SOCIAL','WALK_IN','OTHER'];
        let referralData: any = null;
        if (referral && referral.type) {
          if (!REFERRAL_TYPES.includes(referral.type)) {
            return res.status(400).json({ error: `referral.type must be one of ${REFERRAL_TYPES.join(',')}` });
          }
          if (referral.type === 'INTERNAL' && !referral.referrerEmployeeId && !referral.referrerEmployeeCode) {
            return res.status(400).json({ error: 'INTERNAL referral requires referrerEmployeeId or referrerEmployeeCode' });
          }
          if ((referral.type === 'EXTERNAL' || referral.type === 'AGENCY') && !referral.referrerName) {
            return res.status(400).json({ error: `${referral.type} referral requires referrerName` });
          }

          // Resolve to a numeric Employee.id. Prefer explicit id when both are
          // sent. If only code provided, look it up.
          let resolvedEmployeeId: number | null = null;
          if (referral.referrerEmployeeId) {
            const emp = await prisma.employee.findUnique({
              where: { id: Number(referral.referrerEmployeeId) },
              select: { id: true },
            });
            if (!emp) return res.status(400).json({ error: 'referrerEmployeeId not found' });
            resolvedEmployeeId = emp.id;
          } else if (referral.referrerEmployeeCode) {
            const emp = await prisma.employee.findUnique({
              where: { employeeCode: String(referral.referrerEmployeeCode).trim() },
              select: { id: true, employmentStatus: true },
            });
            if (!emp) return res.status(400).json({ error: `Employee code "${referral.referrerEmployeeCode}" not found` });
            if (emp.employmentStatus !== 'ACTIVE') {
              return res.status(400).json({ error: `Referrer must be an active employee` });
            }
            resolvedEmployeeId = emp.id;
          }

          referralData = {
            referralType: referral.type,
            referrerEmployeeId: resolvedEmployeeId,
            referrerName:    referral.referrerName    ?? null,
            referrerEmail:   referral.referrerEmail   ?? null,
            referrerPhone:   referral.referrerPhone   ?? null,
            referrerCompany: referral.referrerCompany ?? null,
            // Internal referrals start in NOT_APPLICABLE — flipped to PENDING_JOIN
            // when the offer is signed (so we don't track bonus for rejected apps).
            referralBonusStatus: 'NOT_APPLICABLE' as const,
          };
        }

        const resumeField = files.resume as FormidableFile | FormidableFile[] | undefined;
        let resumeUrl: string | undefined;
        let resumeFile: FormidableFile | undefined;
        if (Array.isArray(resumeField)) {
          resumeFile = resumeField[0]; // take the first file if multiple
        } else {
          resumeFile = resumeField;
        }

        if (resumeFile) {
          const filePath = resumeFile.filepath;
          const ext = path.extname(resumeFile.originalFilename || "").toLowerCase();
          if (!RESUME_EXTENSIONS.includes(ext)) {
            try { fs.unlinkSync(filePath); } catch { }
            return res.status(400).json({
              error: `Resume must be one of: ${RESUME_EXTENSIONS.join(", ")}`,
            });
          }
          // Random stored name: the client's file name previously went straight
          // into the path ("../" escaped the uploads folder) and was guessable.
          const fileName = uniqueUploadName(resumeFile.originalFilename);
          const remoteFilePath = `/public_html/resume/${fileName}`;

          await uploadToFTP(filePath, remoteFilePath);
          // resumeUrl = `https://hrproindia.in/resume/${fileName}`; // legacy FTP URL
          resumeUrl = publicUrl(remoteFilePath);
          console.log("Uploaded resume URL:", resumeUrl);

          fs.unlinkSync(filePath);
        }

        // A typed-in résumé link is shown to recruiters in an iframe, so only
        // plain http(s) links are kept — never javascript:/data: URLs.
        if (candidate && typeof candidate.resumeUrl === "string" && !/^https?:\/\//i.test(candidate.resumeUrl.trim())) {
          candidate.resumeUrl = undefined;
        }


        // --- Transaction ---
        const app = await prisma.$transaction(async (tx) => {
          let candId = candidateId;

          if (!candId) {
            if (!candidate?.name || !candidate?.email) {
              throw new Error("candidate.name and candidate.email are required");
            }

            // Upsert by email
            const cand = await tx.candidate.upsert({
              where: { email: candidate.email },
              update: {
                name: candidate.name,
                phone: candidate.phone.toString(),
                source: candidate.source,
                resumeUrl: resumeUrl || candidate.resumeUrl,
                experience: candidate.experience?.toString(),
                qualification: candidate.qualification,
                address: candidate.address,
              },
              create: {
                name: candidate.name,
                email: candidate.email,
                phone: candidate.phone.toString(),
                source: candidate.source,
                resumeUrl: resumeUrl || candidate.resumeUrl,
                experience: candidate.experience?.toString(),
                qualification: candidate.qualification,
                address: candidate.address,
              },
            });

            candId = cand.id;
          }

          return tx.application.create({
            data: {
              jobId,
              candidateId: candId,
              status: ApplicationStatus.APPLIED,
              ...(referralData ?? {}),
            },
            include: { candidate: true, job: true },
          });
        });

        // 🔔 Notify HR about new application
        try {
          const hrEmployees = await prisma.employee.findMany({
            where: {
              departmentId: RECRUITING_DEFAULTS.hrDepartmentId,
              employmentStatus: 'ACTIVE'
            },
            select: { id: true }
          });

          const hrIds = hrEmployees.map(e => e.id);

          if (hrIds.length) {
            const message = `New application received for ${app.job.title} from ${app.candidate.name}.`;

            for (const id of hrIds) {
              await createNotification(id, message);
            }
          }
        } catch (notifyErr) {
          console.error("HR notification failed:", notifyErr);
        }


        // Confirmation only. The full row (with the candidate record) was sent
        // back to anonymous callers; no client reads more than this.
        res.status(201).json({ id: app.id, jobId: app.jobId, candidateId: app.candidateId, status: app.status });
      } catch (error) {
        console.error("Error creating application:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    });
  });


  /** GET /applications?jobId=..&status=..&q=.. */
  listApplications = asyncHandler(async (req, res) => {
    const { jobId, status, q, page = '1', pageSize = '20' } = req.query as any;
    const where: any = {};
    if (jobId) where.jobId = Number(jobId);
    if (status) where.status = status as ApplicationStatus;
    if (q) where.OR = [{ candidate: { name: { contains: q, mode: 'insensitive' } } }, { candidate: { email: { contains: q, mode: 'insensitive' } } }];

    const take = Math.min(100, Number(pageSize) || 20);
    const skip = (Math.max(1, Number(page) || 1) - 1) * take;

    const [rows, total] = await Promise.all([
      prisma.application.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        include: { candidate: true, job: true, offer: true, interviews: true, CandidateAssignedTest: true },
        take,
        skip,
      }),
      prisma.application.count({ where }),
    ]);
    res.json({ total, rows });
  });

  /** PATCH /applications/:id/status { to, rejectReason?, currentStage? } */
  /** PATCH /applications/:id/status { to, rejectReason?, currentStage? } */
  moveApplication = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { to, rejectReason, currentStage, shortListNote } = req.body || {};
    if (!to) return bad(res, '`to` is required');

    const app = await prisma.application.findUnique({
      where: { id },
      include: { candidate: true, job: true },
    });
    if (!app) return bad(res, 'Application not found', 404);

    if (!canAdvanceTo[app.status as ApplicationStatus]?.includes(to as ApplicationStatus)) {
      return bad(res, `Cannot move application from ${app.status} → ${to}`);
    }

    // Enforce inputs for specific transitions
    if (to === ApplicationStatus.REJECTED && !rejectReason) {
      return bad(res, 'rejectReason is required when rejecting');
    }
    if (to === ApplicationStatus.SHORTLISTED && !shortListNote) {
      return bad(res, 'shortlistNotes is required when shortlisting (e.g., "Tech Round 1")');
    }

    // (optional) validate enum
    if (to === ApplicationStatus.REJECTED) {
      const valid = Object.values(RejectReason).includes(rejectReason as RejectReason);
      if (!valid) return bad(res, `rejectReason must be one of: ${Object.values(RejectReason).join(', ')}`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.application.update({
        where: { id },
        data: {
          status: to as ApplicationStatus,
          rejectReason: to === ApplicationStatus.REJECTED ? (rejectReason as RejectReason) : null,
          currentStage: to === ApplicationStatus.SHORTLISTED ? currentStage : app.currentStage,
          shortlistNote: to === ApplicationStatus.SHORTLISTED ? shortListNote : app.shortlistNote,
        },
      });

      await logApplicationAction(tx, id, 'STATUS_CHANGE', {
        fromStatus: app.status,
        toStatus: to,
        note: to === ApplicationStatus.REJECTED ? `Rejected: ${rejectReason}` : (shortListNote || null),
        performedBy: (req as any).user?.empId ?? null,
      });

      return u;
    });

    // Notify the candidate on rejection (outside the txn — email latency must
    // not hold a DB connection, and a delivery failure must not roll back the
    // status change). Only fires for REJECTED; other transitions stay silent.
    if (to === ApplicationStatus.REJECTED && app.candidate.email) {
      try {
        await sendApplicationRejectionMail({
          to: app.candidate.email,
          candidateName: app.candidate.name,
          jobTitle: publicJobTitle(app.job.title),
          companyName: config.branding.companyName || config.branding.hospitalName || undefined,
        });
      } catch (mailErr) {
        console.error('[moveApplication] rejection email failed:', mailErr);
      }
    }

    res.json(updated);
  });

  /**
   * GET /recruiter-dashboard
   * Single endpoint that powers the recruiter management view:
   *   • Hiring funnel (counts at each stage)
   *   • Time-to-hire (avg days from APPLIED → HIRED, last 90 days)
   *   • Source effectiveness (applications per source + how many got hired)
   *   • Panel utilization (top 10 employees by interview load — last 30 days)
   *   • Open positions vs. seats filled
   *   • Pending actions: review queue, offers awaiting response, scheduled interviews
   */
  getRecruiterDashboard = asyncHandler(async (_req, res) => {
    const now = new Date();
    const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [
      openHeadcountAgg,
      filledSeats,
      // Funnel counts
      totalApps,
      countApplied,
      countShortlisted,
      countInterviewScheduled,
      countInterviewed,
      countOffered,
      countAccepted,
      countHired,
      countRejected,
      countDeclined,
      // Pending actions
      pendingTestReviews,
      pendingOfferResponses,
      upcomingInterviews,
      // Time-to-hire raw data
      hiredApplications,
      // Source effectiveness raw
      sourceData,
      // Panel utilization raw
      recentInterviews,
    ] = await Promise.all([
      prisma.job.aggregate({ where: { status: JobStatus.OPEN }, _sum: { headcount: true } }),
      prisma.application.count({
        where: {
          job: { status: JobStatus.OPEN },
          status: { in: [ApplicationStatus.OFFER_ACCEPTED, ApplicationStatus.HIRED] },
        },
      }),
      prisma.application.count(),
      prisma.application.count({ where: { status: ApplicationStatus.APPLIED } }),
      prisma.application.count({ where: { status: ApplicationStatus.SHORTLISTED } }),
      prisma.application.count({ where: { status: ApplicationStatus.INTERVIEW_SCHEDULED } }),
      prisma.application.count({ where: { status: ApplicationStatus.INTERVIEWED } }),
      prisma.application.count({ where: { status: ApplicationStatus.OFFERED } }),
      prisma.application.count({ where: { status: ApplicationStatus.OFFER_ACCEPTED } }),
      prisma.application.count({ where: { status: ApplicationStatus.HIRED } }),
      prisma.application.count({ where: { status: ApplicationStatus.REJECTED } }),
      prisma.application.count({ where: { status: ApplicationStatus.OFFER_DECLINED } }),
      prisma.candidateAssignedTest.count({
        where: { status: 'Completed', reviewedAt: null },
      }),
      prisma.offer.count({
        where: { status: { in: [OfferStatus.SENT, OfferStatus.VIEWED] } },
      }),
      prisma.interview.count({
        where: { startTime: { gte: now }, result: null },
      }),
      prisma.application.findMany({
        where: { status: ApplicationStatus.HIRED, updatedAt: { gte: ninetyDaysAgo } },
        select: { id: true, createdAt: true, updatedAt: true, source: true },
      }),
      prisma.application.groupBy({
        by: ['source'],
        _count: { id: true },
      }),
      prisma.interview.findMany({
        where: { startTime: { gte: thirtyDaysAgo } },
        select: { panel: { select: { employeeId: true } }, panelUserIds: true, startTime: true },
      }),
    ]);

    // Funnel — ordered list with counts + drop-off %
    const funnelStages = [
      { stage: 'Applied',             count: countApplied + countShortlisted + countInterviewScheduled + countInterviewed + countOffered + countAccepted + countHired + countRejected + countDeclined },
      { stage: 'Shortlisted',         count: countShortlisted + countInterviewScheduled + countInterviewed + countOffered + countAccepted + countHired },
      { stage: 'Interview Scheduled', count: countInterviewScheduled + countInterviewed + countOffered + countAccepted + countHired },
      { stage: 'Interviewed',         count: countInterviewed + countOffered + countAccepted + countHired },
      { stage: 'Offered',             count: countOffered + countAccepted + countHired },
      { stage: 'Accepted',            count: countAccepted + countHired },
      { stage: 'Hired',               count: countHired },
    ];
    // Compute drop-off % stage-over-stage
    const funnel = funnelStages.map((s, i) => {
      const prev = i === 0 ? s.count : funnelStages[i - 1].count;
      const dropPct = prev > 0 ? Math.round(((prev - s.count) / prev) * 100) : 0;
      return { ...s, dropPct };
    });

    // Time-to-hire (avg days)
    const ttHires = hiredApplications.map(
      (a) => (a.updatedAt.getTime() - a.createdAt.getTime()) / (1000 * 60 * 60 * 24),
    );
    const avgTimeToHire = ttHires.length
      ? Math.round((ttHires.reduce((s, x) => s + x, 0) / ttHires.length) * 10) / 10
      : 0;
    const medianTimeToHire = ttHires.length
      ? (() => {
          const sorted = [...ttHires].sort((a, b) => a - b);
          const m = Math.floor(sorted.length / 2);
          return Math.round(
            (sorted.length % 2 === 0 ? (sorted[m - 1] + sorted[m]) / 2 : sorted[m]) * 10,
          ) / 10;
        })()
      : 0;

    // Source effectiveness — total apps + how many got hired
    const sourceMap = new Map<string, { total: number; hired: number }>();
    for (const s of sourceData) {
      sourceMap.set(s.source ?? 'Unknown', {
        total: s._count.id,
        hired: 0,
      });
    }
    // Count hired per source
    const hiredBySource = await prisma.application.groupBy({
      by: ['source'],
      where: { status: ApplicationStatus.HIRED },
      _count: { id: true },
    });
    for (const h of hiredBySource) {
      const cur = sourceMap.get(h.source ?? 'Unknown');
      if (cur) cur.hired = h._count.id;
    }
    const sourceEffectiveness = Array.from(sourceMap.entries())
      .map(([source, v]) => ({
        source,
        total: v.total,
        hired: v.hired,
        conversionPct: v.total > 0 ? Math.round((v.hired / v.total) * 100) : 0,
      }))
      .sort((a, b) => b.total - a.total);

    // Panel utilization (last 30 days) — top 10 employees by interview count
    const panelLoad = new Map<number, number>();
    for (const itv of recentInterviews) {
      const ids = readInterviewPanelIds(itv as any);
      for (const id of ids) {
        panelLoad.set(id, (panelLoad.get(id) ?? 0) + 1);
      }
    }
    const panelIds = Array.from(panelLoad.keys());
    const panelEmps = panelIds.length
      ? await prisma.employee.findMany({
          where: { id: { in: panelIds } },
          select: {
            id: true, firstName: true, lastName: true, employeeCode: true,
            Department: { select: { name: true } },
          },
        })
      : [];
    const panelUtilization = panelEmps
      .map((e) => ({
        employeeId: e.id,
        name: `${e.firstName} ${e.lastName}`,
        employeeCode: e.employeeCode,
        dept: e.Department?.name ?? '—',
        interviewCount: panelLoad.get(e.id) ?? 0,
      }))
      .sort((a, b) => b.interviewCount - a.interviewCount)
      .slice(0, 10);

    res.json({
      vacancies: Math.max(0, (openHeadcountAgg._sum.headcount ?? 0) - filledSeats),
      openHeadcount: openHeadcountAgg._sum.headcount ?? 0,
      filledSeats,
      kpis: {
        totalApps,
        avgTimeToHireDays: avgTimeToHire,
        medianTimeToHireDays: medianTimeToHire,
        offerAcceptanceRate:
          (countOffered + countAccepted + countHired + countDeclined) > 0
            ? Math.round(((countAccepted + countHired) / (countOffered + countAccepted + countHired + countDeclined)) * 100)
            : 0,
        rejectionRate:
          totalApps > 0 ? Math.round((countRejected / totalApps) * 100) : 0,
      },
      pendingActions: {
        testReviews:    pendingTestReviews,
        offerResponses: pendingOfferResponses,
        upcomingInterviews,
      },
      funnel,
      sourceEffectiveness,
      panelUtilization,
    });
  });

  /**
   * GET /recruiter-insights
   *
   * Action-oriented analytics for the recruitment dashboard. Returns 12
   * widgets in one shot to keep API chatter low. Each section answers a
   * specific recruiter question:
   *
   *  Today's work:
   *   • staleCandidates       — apps untouched > N days, not in terminal stage
   *   • hotCandidates         — high test/interview scores, not yet hired
   *   • activityFeed          — chronological audit-log of recent moves
   *   • stageDurationDays     — avg days spent in each pipeline stage
   *
   *  Prevent mistakes:
   *   • complianceGaps        — offered apps missing BGV / refs / consent
   *   • offerExpiringSoon     — sent offers approaching join date, unsigned
   *
   *  Strategy:
   *   • topReferrers          — employees with most successful referrals
   *   • demandVsSupplyByDept  — open seats vs apps received per dept
   *   • offerAcceptTrend      — accept vs decline last 6 months
   *   • testScoreDistribution — histogram of candidate test scores
   *
   *  Reporting:
   *   • interviewHeatmap      — interview density by weekday × hour
   *
   * Configurable via ENV:
   *   RECRUIT_STALE_DAYS=7
   *   RECRUIT_HOT_TEST_SCORE=80
   *   RECRUIT_HOT_INTERVIEW_AVG=8
   */
  getRecruiterInsights = asyncHandler(async (_req, res) => {
    const STALE_DAYS         = config.recruiting.staleDays;
    const HOT_TEST_SCORE     = config.recruiting.hotTestScore;
    const HOT_INTERVIEW_AVG  = config.recruiting.hotInterviewAvg;

    const now = new Date();
    const staleCutoff   = new Date(now.getTime() - STALE_DAYS * 86400000);
    const sevenDaysAhead = new Date(now.getTime() + 7 * 86400000);
    const sixMonthsAgo  = new Date(now.getFullYear(), now.getMonth() - 5, 1);

    // Terminal statuses: don't surface these in stale or last-touch widgets
    const TERMINAL: ApplicationStatus[] = [
      ApplicationStatus.HIRED,
      ApplicationStatus.REJECTED,
      ApplicationStatus.WITHDRAWN,
      ApplicationStatus.OFFER_DECLINED,
      ApplicationStatus.NO_SHOW,
    ];

    const [
      // Today's work
      staleApps,
      hotTestApps,
      hotInterviewFeedback,
      activityRows,
      auditForStageDuration,
      // Prevent mistakes
      offeredApps,
      offerExpiringSoon,
      // Strategy
      hiredReferrals,
      jobsOpenAgg,
      appsByDept,
      offerHistory,
      testScores,
      // Reporting
      recentInterviews,
    ] = await Promise.all([
      // 🥶 Stale: apps not touched recently and still in flight
      prisma.application.findMany({
        where: {
          updatedAt: { lt: staleCutoff },
          status:    { notIn: TERMINAL },
        },
        select: {
          id: true, status: true, updatedAt: true,
          candidate: { select: { name: true, email: true } },
          job:       { select: { title: true } },
        },
        orderBy: { updatedAt: 'asc' },
        take: 20,
      }),

      // 🔥 Hot — top test scorers not yet hired
      prisma.candidateAssignedTest.findMany({
        where: {
          score: { gte: HOT_TEST_SCORE },
          application: { status: { notIn: TERMINAL } },
        },
        select: {
          id: true, score: true, reviewDecision: true,
          application: {
            select: {
              id: true, status: true,
              candidate: { select: { name: true, email: true } },
              job:       { select: { title: true } },
            },
          },
        },
        orderBy: { score: 'desc' },
        take: 10,
      }),

      // 🔥 Hot — high panel-feedback averages
      prisma.interviewFeedback.findMany({
        where: {
          average: { gte: HOT_INTERVIEW_AVG },
          interview: { application: { status: { notIn: TERMINAL } } },
        },
        select: {
          id: true, average: true,
          interview: {
            select: {
              id: true,
              application: {
                select: {
                  id: true, status: true,
                  candidate: { select: { name: true, email: true } },
                  job:       { select: { title: true } },
                },
              },
            },
          },
        },
        orderBy: { average: 'desc' },
        take: 10,
      }),

      // 📜 Activity feed — last 25 audit log entries.
      // The schema doesn't define an `application` relation on the audit log,
      // so we hydrate candidate / job details client-side after this query.
      prisma.applicationAuditLog.findMany({
        select: {
          id: true, applicationId: true,
          action: true, fromStatus: true, toStatus: true,
          note: true, performedAt: true, performedBy: true,
        },
        orderBy: { performedAt: 'desc' },
        take: 25,
      }),

      // 🕒 Stage duration — pull all status-change audit entries from the
      // last 90 days, then compute avg dwell time per fromStatus client-side
      prisma.applicationAuditLog.findMany({
        where: {
          performedAt: { gte: new Date(now.getTime() - 90 * 86400000) },
          fromStatus: { not: null },
          toStatus:   { not: null },
        },
        select: {
          applicationId: true, fromStatus: true, toStatus: true, performedAt: true,
        },
        orderBy: [{ applicationId: 'asc' }, { performedAt: 'asc' }],
      }),

      // ⚠️ Compliance — offered or offer-accepted apps; later we filter
      // those missing consent / refs / BGV
      prisma.application.findMany({
        where: { status: { in: [ApplicationStatus.OFFERED, ApplicationStatus.OFFER_ACCEPTED] } },
        select: {
          id: true, status: true,
          referencesConsentAt: true, bgvConsentAt: true,
          candidate: { select: { name: true } },
          job:       { select: { title: true } },
          references: { select: { id: true, checkStatus: true } },
          bgv:        { select: { id: true, status: true } },
        } as any,
        take: 50,
      }).catch(() => [] as any[]),

      // 🛑 Offer expiry — sent / viewed offers approaching proposedJoinAt
      prisma.offer.findMany({
        where: {
          status: { in: [OfferStatus.SENT, OfferStatus.VIEWED] },
          proposedJoinAt: { gte: now, lte: sevenDaysAhead },
        },
        select: {
          id: true, status: true, sentAt: true, proposedJoinAt: true,
          application: {
            select: {
              id: true,
              candidate: { select: { name: true, email: true } },
              job:       { select: { title: true } },
            },
          },
        },
        orderBy: { proposedJoinAt: 'asc' },
        take: 10,
      }),

      // 🎁 Top referrers — internal referrals that became HIRED
      prisma.application.groupBy({
        by: ['referrerEmployeeId'] as any,
        where: {
          referralType: 'INTERNAL',
          referrerEmployeeId: { not: null },
          status: ApplicationStatus.HIRED,
        } as any,
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
        take: 10,
      }).catch(() => [] as any[]),

      // 💼 Demand — open job seats per department
      prisma.job.groupBy({
        by: ['departmentId'],
        where: { status: JobStatus.OPEN },
        _sum: { headcount: true },
      }),

      // 💼 Supply — apps received per department in the last 30 days
      prisma.application.findMany({
        where: { createdAt: { gte: new Date(now.getTime() - 30 * 86400000) } },
        select: { job: { select: { departmentId: true } } },
      }),

      // 📈 Offer trend — accepted/declined offers in the last 6 months
      prisma.offer.findMany({
        where: {
          OR: [
            { signedAt:   { gte: sixMonthsAgo } },
            { declinedAt: { gte: sixMonthsAgo } },
          ],
        },
        select: { status: true, signedAt: true, declinedAt: true },
      }),

      // 🎯 Test scores for histogram
      prisma.candidateAssignedTest.findMany({
        where: { score: { not: null } },
        select: { score: true },
        take: 500,
      }),

      // 📅 Calendar heatmap — interviews in the last 60 days
      prisma.interview.findMany({
        where: { startTime: { gte: new Date(now.getTime() - 60 * 86400000) } },
        select: { startTime: true },
      }),
    ]);

    // ── Process: stale candidates ─────────────────────────────
    const staleCandidates = staleApps.map((a) => ({
      applicationId: a.id,
      candidateName: a.candidate.name,
      candidateEmail: a.candidate.email,
      jobTitle:      a.job.title,
      status:        a.status,
      lastUpdate:    a.updatedAt,
      daysIdle:      Math.floor((now.getTime() - a.updatedAt.getTime()) / 86400000),
    }));

    // ── Process: hot candidates (merge test + interview, dedup by appId) ──
    const hotMap = new Map<number, any>();
    for (const t of hotTestApps) {
      const app = t.application;
      hotMap.set(app.id, {
        applicationId: app.id,
        candidateName: app.candidate.name,
        candidateEmail: app.candidate.email,
        jobTitle: app.job.title,
        status: app.status,
        signal: 'TEST',
        score: t.score,
        scoreOutOf: 100,
      });
    }
    for (const fb of hotInterviewFeedback) {
      const app = fb.interview.application;
      // Test signal wins if both exist (numeric score is more objective)
      if (!hotMap.has(app.id)) {
        hotMap.set(app.id, {
          applicationId: app.id,
          candidateName: app.candidate.name,
          candidateEmail: app.candidate.email,
          jobTitle: app.job.title,
          status: app.status,
          signal: 'INTERVIEW',
          score: fb.average,
          scoreOutOf: 10,
        });
      }
    }
    const hotCandidates = Array.from(hotMap.values())
      .sort((a, b) => (b.score / b.scoreOutOf) - (a.score / a.scoreOutOf))
      .slice(0, 10);

    // ── Process: activity feed ────────────────────────────────
    // Hydrate candidate name + job title in one batched lookup since the
    // audit log doesn't have a direct `application` relation in this schema.
    const activityAppIds = Array.from(new Set(activityRows.map((r) => r.applicationId)));
    const activityApps = activityAppIds.length
      ? await prisma.application.findMany({
          where: { id: { in: activityAppIds } },
          select: {
            id: true,
            candidate: { select: { name: true } },
            job:       { select: { title: true } },
          },
        })
      : [];
    const activityAppMap = new Map(activityApps.map((a) => [a.id, a]));
    const activityFeed = activityRows.map((r) => {
      const app = activityAppMap.get(r.applicationId);
      return {
        id: r.id,
        action: r.action,
        fromStatus: r.fromStatus,
        toStatus: r.toStatus,
        note: r.note,
        at: r.performedAt,
        applicationId: r.applicationId,
        candidateName: app?.candidate?.name ?? 'Unknown',
        jobTitle:      app?.job?.title ?? 'Unknown role',
      };
    });

    // ── Process: stage duration ─────────────────────────────
    // For each application, walk its sorted history, compute (next.performedAt - this.performedAt)
    // for each row whose fromStatus === a stage of interest. Average per fromStatus.
    const stageBuckets = new Map<string, number[]>();
    let prevApp: number | null = null;
    let prevAt: Date | null = null;
    let prevStatus: string | null = null;
    for (const row of auditForStageDuration) {
      if (row.applicationId !== prevApp) {
        prevApp = row.applicationId;
        prevAt = row.performedAt;
        prevStatus = row.toStatus;
        continue;
      }
      if (prevStatus && prevAt) {
        const days = (row.performedAt.getTime() - prevAt.getTime()) / 86400000;
        if (days >= 0 && days < 365) {
          const arr = stageBuckets.get(prevStatus) ?? [];
          arr.push(days);
          stageBuckets.set(prevStatus, arr);
        }
      }
      prevAt = row.performedAt;
      prevStatus = row.toStatus;
    }
    const stageDurationDays = Array.from(stageBuckets.entries())
      .map(([stage, arr]) => ({
        stage,
        avgDays: Math.round((arr.reduce((s, x) => s + x, 0) / arr.length) * 10) / 10,
        sampleSize: arr.length,
      }))
      .sort((a, b) => b.avgDays - a.avgDays);

    // ── Process: compliance gaps ───────────────────────────
    const complianceGaps = (offeredApps as any[]).map((a) => {
      const refsCount = (a.references || []).length;
      const refsCompletedCount = (a.references || []).filter(
        (r: any) => r.checkStatus === 'DONE' || r.checkStatus === 'UNREACHABLE',
      ).length;
      const bgvStatus = a.bgv?.status ?? 'NOT_INITIATED';
      const issues: string[] = [];
      if (!a.referencesConsentAt) issues.push('Reference consent missing');
      if (!a.bgvConsentAt)        issues.push('BGV consent missing');
      if (refsCount === 0)        issues.push('No references captured');
      if (refsCount > 0 && refsCompletedCount < refsCount) issues.push(`${refsCount - refsCompletedCount} reference check(s) pending`);
      if (bgvStatus === 'NOT_INITIATED') issues.push('BGV not started');
      else if (bgvStatus === 'IN_PROGRESS') issues.push('BGV in progress');
      else if (bgvStatus === 'FAILED' || bgvStatus === 'FLAGGED') issues.push(`BGV ${bgvStatus}`);
      return {
        applicationId: a.id,
        candidateName: a.candidate.name,
        jobTitle:      a.job.title,
        status:        a.status,
        issues,
      };
    }).filter((x) => x.issues.length > 0);

    // ── Process: offer expiring soon ───────────────────────
    const offerExpiringSoonOut = offerExpiringSoon.map((o) => ({
      offerId: o.id,
      applicationId: o.application.id,
      candidateName: o.application.candidate.name,
      jobTitle:      o.application.job.title,
      offerStatus:   o.status,
      sentAt:        o.sentAt,
      proposedJoinAt: o.proposedJoinAt,
      daysUntilJoin: o.proposedJoinAt
        ? Math.ceil((o.proposedJoinAt.getTime() - now.getTime()) / 86400000)
        : null,
    }));

    // ── Process: top referrers ────────────────────────────
    const referrerIds = (hiredReferrals as any[]).map((r: any) => r.referrerEmployeeId).filter(Boolean);
    const referrerEmps = referrerIds.length
      ? await prisma.employee.findMany({
          where: { id: { in: referrerIds } },
          select: { id: true, firstName: true, lastName: true, employeeCode: true, Department: { select: { name: true } } },
        })
      : [];
    const refMap = new Map(referrerEmps.map((e) => [e.id, e]));
    const topReferrers = (hiredReferrals as any[])
      .map((r: any) => {
        const emp = refMap.get(r.referrerEmployeeId);
        return {
          employeeId: r.referrerEmployeeId,
          name:       emp ? `${emp.firstName} ${emp.lastName}` : `Employee #${r.referrerEmployeeId}`,
          employeeCode: emp?.employeeCode ?? '—',
          dept:       emp?.Department?.name ?? '—',
          hiredCount: r._count.id,
        };
      });

    // ── Process: demand vs supply by dept ───────────────────
    // Need dept names too — fetch them once for the involved IDs.
    const demandDeptIds = jobsOpenAgg.map((j) => j.departmentId).filter((x): x is number => x != null);
    const supplyDeptIds = appsByDept.map((a) => a.job?.departmentId).filter((x): x is number => x != null);
    const allDeptIds = Array.from(new Set([...demandDeptIds, ...supplyDeptIds]));
    const depts = allDeptIds.length
      ? await prisma.department.findMany({
          where: { id: { in: allDeptIds } },
          select: { id: true, name: true },
        })
      : [];
    const deptNameMap = new Map(depts.map((d) => [d.id, d.name]));
    const supplyMap = new Map<number, number>();
    for (const a of appsByDept) {
      const did = a.job?.departmentId;
      if (did != null) supplyMap.set(did, (supplyMap.get(did) ?? 0) + 1);
    }
    const demandVsSupply = jobsOpenAgg.map((j) => ({
      departmentId: j.departmentId,
      departmentName: j.departmentId != null ? (deptNameMap.get(j.departmentId) ?? '—') : '—',
      openSeats: j._sum.headcount ?? 0,
      applicationsLast30d: j.departmentId != null ? (supplyMap.get(j.departmentId) ?? 0) : 0,
    })).sort((a, b) => b.openSeats - a.openSeats);

    // ── Process: offer accept trend (last 6 calendar months) ──
    const monthBuckets = new Map<string, { signed: number; declined: number }>();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      monthBuckets.set(key, { signed: 0, declined: 0 });
    }
    for (const o of offerHistory) {
      const ts = o.signedAt ?? o.declinedAt;
      if (!ts) continue;
      const key = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, '0')}`;
      const bucket = monthBuckets.get(key);
      if (!bucket) continue;
      if (o.signedAt)   bucket.signed++;
      if (o.declinedAt) bucket.declined++;
    }
    const offerAcceptTrend = Array.from(monthBuckets.entries()).map(([month, v]) => {
      const total = v.signed + v.declined;
      return {
        month,
        signed: v.signed,
        declined: v.declined,
        acceptPct: total > 0 ? Math.round((v.signed / total) * 100) : 0,
      };
    });

    // ── Process: test score histogram ─────────────────────
    const buckets = [
      { label: '0-19',   min: 0,  max: 20  },
      { label: '20-39',  min: 20, max: 40  },
      { label: '40-59',  min: 40, max: 60  },
      { label: '60-79',  min: 60, max: 80  },
      { label: '80-100', min: 80, max: 101 },
    ];
    const testScoreDistribution = buckets.map((b) => ({
      label: b.label,
      count: testScores.filter((t) => t.score != null && t.score >= b.min && t.score < b.max).length,
    }));

    // ── Process: interview heatmap (weekday × hour) ──────
    // Output a 7×24 matrix-of-counts plus row/col totals for easy frontend rendering
    const heatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const itv of recentInterviews) {
      const t = new Date(itv.startTime);
      const dow = t.getDay();
      const hr  = t.getHours();
      heatmap[dow][hr]++;
    }
    const interviewHeatmap = {
      counts: heatmap,
      totalsByDay:  heatmap.map((row) => row.reduce((s, x) => s + x, 0)),
      totalsByHour: Array.from({ length: 24 }, (_, h) => heatmap.reduce((s, row) => s + row[h], 0)),
    };

    res.json({
      generatedAt: now.toISOString(),
      thresholds: { staleDays: STALE_DAYS, hotTestScore: HOT_TEST_SCORE, hotInterviewAvg: HOT_INTERVIEW_AVG },
      // Today's work
      staleCandidates,
      hotCandidates,
      activityFeed,
      stageDurationDays,
      // Prevent mistakes
      complianceGaps,
      offerExpiringSoon: offerExpiringSoonOut,
      // Strategy
      topReferrers,
      demandVsSupply,
      offerAcceptTrend,
      testScoreDistribution,
      // Reporting
      interviewHeatmap,
    });
  });

  // GET /applications/:id/audit-log — full timeline of actions
  getApplicationAuditLog = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const logs = await prisma.applicationAuditLog.findMany({
      where: { applicationId: id },
      orderBy: { performedAt: 'desc' },
    });
    // Attach actor names where we have an employee id
    const empIds = [...new Set(logs.map((l) => l.performedBy).filter((x): x is number => !!x))];
    const emps = empIds.length
      ? await prisma.employee.findMany({
          where: { id: { in: empIds } },
          select: { id: true, firstName: true, lastName: true, employeeCode: true },
        })
      : [];
    const empMap = new Map(emps.map((e) => [e.id, e]));
    res.json(
      logs.map((l) => ({
        ...l,
        performedByName: l.performedBy
          ? `${empMap.get(l.performedBy)?.firstName ?? ''} ${empMap.get(l.performedBy)?.lastName ?? ''}`.trim() || `#${l.performedBy}`
          : 'System',
      })),
    );
  });


  // ---------------- Interviews ----------------

  /** POST /applications/:id/interviews  { stage, startTime, endTime, panelUserIds?, feedbackDue? } */
  // scheduleInterview = asyncHandler(async (req, res) => {
  //   const applicationId = Number(req.params.id);
  //   const { stage, startTime, endTime, panelUserIds, feedbackDue } = req.body || {};
  //   if (!stage || !startTime || !endTime) return bad(res, 'stage, startTime, endTime are required');

  //   const app = await prisma.application.findUnique({ where: { id: applicationId } });
  //   if (!app) return bad(res, 'Application not found', 404);

  //   const itv = await prisma.$transaction(async (tx) => {
  //     // move status if needed
  //     if (app.status === ApplicationStatus.SHORTLISTED || app.status === ApplicationStatus.SCREENING) {
  //       await tx.application.update({ where: { id: applicationId }, data: { status: ApplicationStatus.INTERVIEW_SCHEDULED } });
  //     }
  //     return tx.interview.create({
  //       data: {
  //         applicationId,
  //         stage,
  //         startTime: new Date(startTime),
  //         endTime: new Date(endTime),
  //         panelUserIds,
  //         feedbackDue: feedbackDue ? new Date(feedbackDue) : null,
  //       },
  //     });
  //   });

  //   res.status(201).json(itv);
  // });
  /** POST /applications/:id/interviews  
 * body: { stage, startTime, endTime, panelUserIds: number[], feedbackDue? }
 */
  scheduleInterview = asyncHandler(async (req, res) => {
    const applicationId = Number(req.params.id);
    const {
      stage, startTime, endTime, panelUserIds, feedbackDue, grouped, sessionGroupId, mode, meetingLink,
      roundSeq, outOfOrderReason,
    } = req.body || {};

    if (!stage || !startTime || !endTime) return bad(res, 'stage, startTime, endTime are required');

    // Interview mode: OFFLINE (default) or ONLINE (video). For ONLINE we need a
    // Meet link — auto-generated via Google Calendar when configured, else a
    // manually-supplied `meetingLink`.
    const interviewMode = String(mode || 'OFFLINE').toUpperCase() === 'ONLINE' ? 'ONLINE' : 'OFFLINE';

    // Multi-session round grouping. `sessionGroupId` (when adding a session to an
    // existing round) links this session to that group; otherwise `grouped: true`
    // makes this interview a NEW group anchor (its id becomes the group id, set
    // just after creation). Neither → a standalone single-session interview.
    const joinGroupId = Number(sessionGroupId);
    const hasGroupId = Number.isFinite(joinGroupId) && joinGroupId > 0;
    const startNewGroup = !hasGroupId && !!grouped;

    // ── Validate interview times ────────────────────────────────────
    const start = new Date(startTime);
    const end   = new Date(endTime);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return bad(res, 'Invalid startTime or endTime');
    }
    if (end <= start) {
      return bad(res, 'endTime must be after startTime');
    }
    const now = new Date();
    if (start < new Date(now.getTime() - 5 * 60 * 1000)) {
      // allow up to 5-min clock skew but reject anything noticeably in the past
      return bad(res, 'startTime cannot be in the past');
    }
    const durationMin = (end.getTime() - start.getTime()) / 60000;
    if (durationMin < 5) return bad(res, 'Interview must be at least 5 minutes long');
    if (durationMin > 8 * 60) return bad(res, 'Interview cannot exceed 8 hours');

    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      include: {
        candidate: true,
        job: true,
      }
    });
    if (!app) return bad(res, 'Application not found', 404);

    // Rounds run in the configured order. Jumping ahead is allowed — HR
    // sometimes has to — but only with a reason, so the exception ends up on
    // the record instead of quietly becoming the norm.
    const requestedRound = Number(roundSeq);
    if (Number.isFinite(requestedRound)) {
      const progress = await computeApplicationRounds(applicationId);
      const expected = progress?.nextSeq;
      if (expected != null && requestedRound > expected && !String(outOfOrderReason || '').trim()) {
        return bad(
          res,
          `Round ${requestedRound} comes after round ${expected} in this job's sequence. Give a reason to schedule it out of order.`,
        );
      }
    }

    // ✅ Step 1: Parse panelUserIds safely
    const panels: number[] = Array.isArray(panelUserIds)
      ? panelUserIds.map(Number).filter((n) => Number.isFinite(n))
      : typeof panelUserIds === 'string'
        ? panelUserIds.split(',').map(s => Number(s.trim())).filter((n) => Number.isFinite(n))
        : [];

    if (!panels.length) return bad(res, 'At least one panel member is required');

    // Candidate can't be double-booked — reject if they already have another
    // (non-cancelled) interview overlapping this slot (incl. other sessions of
    // the same round when adding a session).
    const candBusy = await candidateOverlaps(applicationId, start, end);
    if (candBusy.length) {
      return res.status(409).json({
        warning: true,
        message: 'The candidate already has an interview during this time.',
        conflicts: candidateConflictList(candBusy),
      });
    }

    const panelEmployees = await prisma.employee.findMany({
      where: { id: { in: panels } },
      select: { firstName: true, lastName: true }
    });

    const panelNames = panelEmployees
      .map(e => `${e.firstName} ${e.lastName}`)
      .join(', ');
    // (start and end already validated and declared above)

    // ✅ Step 2: Check for overlapping interviews via the junction table.
    // Find every interview that (a) overlaps the requested time window and
    // (b) has at least one panel member in common with our requested panel.
    const overlapsRaw = await prisma.interview.findMany({
      where: {
        cancelledAt: null, // cancelled interviews never conflict
        startTime: { lt: end },
        endTime:   { gt: start },
        OR: [
          // New: junction-table match (preferred)
          { panel: { some: { employeeId: { in: panels } } } },
          // Legacy fallback for rows that haven't been backfilled yet.
          // Filtering here is approximate (CSV `contains`) but we'll recheck
          // exact membership in JS below.
          { panelUserIds: { not: null } },
        ],
      },
      include: {
        panel: { select: { employeeId: true } },
        application: {
          include: {
            candidate: { select: { name: true } },
            job: { select: { title: true } },
          },
        },
      },
    });

    // Filter out false positives from the legacy CSV branch by re-checking
    // exact panel membership using the helper.
    const overlaps = overlapsRaw.filter((o) => {
      const ids = readInterviewPanelIds(o);
      return ids.some((id) => panels.includes(id));
    });

    // ✅ Step 3: If overlaps found → find which employee(s)
    if (overlaps.length > 0) {
      const allPanelIdsInConflicts = new Set<number>();

      overlaps.forEach(o => {
        readInterviewPanelIds(o)
          .filter(id => panels.includes(id))
          .forEach(id => allPanelIdsInConflicts.add(id));
      });

      // Get employee names for the conflicting panel members
      const conflictingEmployees = await prisma.employee.findMany({
        where: { id: { in: Array.from(allPanelIdsInConflicts) } },
        select: { id: true, firstName: true, lastName: true, employeeCode: true },
      });

      // Build detailed message list
      const conflicts = overlaps.map(o => {
        const overlappingPanelIds = readInterviewPanelIds(o)
          .filter(id => panels.includes(id));

        const names = conflictingEmployees
          .filter(e => overlappingPanelIds.includes(e.id))
          .map(e => `${e.firstName} ${e.lastName}${e.employeeCode ? ` (${e.employeeCode})` : ''}`)
          .join(', ');

        const startT = new Date(o.startTime).toLocaleString();
        const endT = new Date(o.endTime).toLocaleString();
        return `🕒 ${names} already scheduled for "${o.application.job.title}" with candidate "${o.application.candidate.name}" from ${startT} to ${endT}`;
      });

      return res.status(409).json({
        warning: true,
        message: 'Some panel members already have interviews scheduled during this time.',
        conflicts,
      });
    }

    // ── Resolve the online meeting link (network call — before the DB write) ──
    let resolvedMeetingLink: string | null =
      interviewMode === 'ONLINE' ? (String(meetingLink || '').trim() || null) : null;
    if (interviewMode === 'ONLINE' && !resolvedMeetingLink) {
      if (googleCalendarConfigured()) {
        try {
          const panelEmails = (await prisma.employee.findMany({
            where: { id: { in: panels } }, select: { email: true },
          })).map((e) => e.email).filter(Boolean) as string[];
          resolvedMeetingLink = await createMeetForInterview({
            summary: `${stage} interview — ${app.candidate.name} (${app.job.title})`,
            description: `Panel: ${panelNames}`,
            start, end,
            attendees: [app.candidate.email, ...panelEmails].filter(Boolean) as string[],
          });
        } catch (e: any) {
          console.error('[scheduleInterview] Meet link generation failed:', e);
          return bad(res, `Could not generate the Google Meet link: ${e?.message || e}. Provide a link manually or check the Google Calendar setup.`);
        }
      }
      if (!resolvedMeetingLink) {
        return bad(res, 'Online interview requires a meeting link — provide one, or configure Google Calendar to auto-generate it.');
      }
    }

    // ✅ Step 4: No conflicts → create the interview + populate junction table
    const itv = await prisma.$transaction(async (tx) => {
      if (
        app.status === ApplicationStatus.SHORTLISTED ||
        app.status === ApplicationStatus.SCREENING
      ) {
        await tx.application.update({
          where: { id: applicationId },
          data: { status: ApplicationStatus.INTERVIEW_SCHEDULED },
        });
      }

      const created = await tx.interview.create({
        data: {
          applicationId,
          stage,
          startTime: start,
          endTime: end,
          // Keep legacy CSV in sync for any old code path still reading it.
          // Junction table is the source of truth going forward.
          panelUserIds: panels.join(','),
          feedbackDue: feedbackDue ? new Date(feedbackDue) : null,
          ...(hasGroupId ? { sessionGroupId: joinGroupId } : {}),
          // Which configured round this fulfils, and the reason when HR runs
          // it ahead of its turn (see GET /applications/:id/rounds).
          roundSeq: Number.isFinite(Number(roundSeq)) ? Number(roundSeq) : null,
          outOfOrderReason: String(outOfOrderReason || '').trim() || null,
          mode: interviewMode,
          meetingLink: resolvedMeetingLink,
          panel: {
            create: panels.map((employeeId) => ({ employeeId })),
          },
        },
        include: { panel: { select: { employeeId: true } } },
      });

      // Converting a normal interview: it becomes the group's first session.
      if (hasGroupId) {
        await tx.interview.updateMany({
          where: { id: joinGroupId, applicationId, sessionGroupId: null },
          data: { sessionGroupId: joinGroupId },
        });
      }

      // Anchor a brand-new multi-session group to this interview's own id.
      if (startNewGroup) {
        await tx.interview.update({
          where: { id: created.id },
          data: { sessionGroupId: created.id },
        });
        (created as any).sessionGroupId = created.id;
      }

      await logApplicationAction(tx, applicationId, 'INTERVIEW_SCHEDULED', {
        toStatus: ApplicationStatus.INTERVIEW_SCHEDULED,
        note: `${stage} on ${start.toLocaleString()} (panel: ${panelNames})`,
        performedBy: (req as any).user?.empId ?? null,
      });

      return created;
    }, { maxWait: 10000, timeout: 30000 });

    // Email failure must NOT block interview creation — log and continue
    let mailStatus: "sent" | "failed" | "skipped" = "skipped";
    let mailError: string | undefined;
    if (app.candidate.email) {
      try {
        await sendInterviewMail({
          to: app.candidate.email,
          candidateName: app.candidate.name,
          jobTitle: publicJobTitle(app.job.title),
          stage,
          startTime: start.toLocaleString(),
          endTime: end.toLocaleString(),
          panelNames,
          hospitalName: config.branding.hospitalName,
          hospitalAddress: config.branding.hospitalAddress,
          googleLocationUrl: config.branding.hospitalGoogleMap,
          mode: interviewMode,
          meetingLink: resolvedMeetingLink,
        });
        mailStatus = "sent";
      } catch (e: any) {
        mailStatus = "failed";
        mailError = e?.message || "email send failed";
        console.error("[scheduleInterview] candidate email failed:", e);
      }
    }

    // ── Notify panel members ──────────────────────────────────────
    // In-app bell + email so they know they're on the panel BEFORE the
    // interview start time. Failures are isolated per panelist; one bad
    // email never blocks others or the response.
    let panelNotifyCount = 0;
    let panelMailCount  = 0;
    try {
      const panelDetails = await prisma.employee.findMany({
        where: { id: { in: panels } },
        select: { id: true, firstName: true, lastName: true, email: true },
      });

      const inAppMessage =
        `🎤 You have been scheduled as a panel member for ${stage} interview ` +
        `with ${app.candidate.name} (${app.job.title}) on ${start.toLocaleString()}.`;

      for (const p of panelDetails) {
        try {
          await createNotification(p.id, inAppMessage);
          panelNotifyCount++;
        } catch (e) {
          console.error(`[scheduleInterview] notify failed for emp ${p.id}:`, e);
        }
        if (p.email) {
          try {
            await sendInterviewMail({
              to: p.email,
              candidateName: app.candidate.name,
              jobTitle: app.job.title,
              stage,
              startTime: start.toLocaleString(),
              endTime: end.toLocaleString(),
              panelNames,
              hospitalName: config.branding.hospitalName,
              hospitalAddress: config.branding.hospitalAddress,
              googleLocationUrl: config.branding.hospitalGoogleMap,
              mode: interviewMode,
              meetingLink: resolvedMeetingLink,
              // Hint to the email helper that this is the panelist copy. Helper
              // can use it to re-write the salutation if needed; if it ignores
              // the field, the candidate-facing text still reads OK.
              recipientType: "PANELIST",
              recipientName: `${p.firstName} ${p.lastName}`.trim(),
            });
            panelMailCount++;
          } catch (e) {
            console.error(`[scheduleInterview] panel email failed for emp ${p.id}:`, e);
          }
        }
      }
      console.log(
        `[scheduleInterview] interview #${itv.id} → ` +
        `${panelNotifyCount}/${panelDetails.length} panel notified, ` +
        `${panelMailCount}/${panelDetails.length} emailed.`,
      );
    } catch (e) {
      console.error("[scheduleInterview] panel notification block failed:", e);
    }

    res.status(201).json({
      ...itv,
      mailStatus,
      mailError,
      panelNotified: panelNotifyCount,
      panelEmailed:  panelMailCount,
    });
  });

  /**
   * POST /recruiting/applications/:id/interviews/multi-session
   * body: { stage, feedbackDue?, sessions: [{ panelUserIds, startTime, endTime }] }
   * Schedules a multi-session round in ONE atomic call: different panel members
   * on different days for the same round. All created interviews share a
   * sessionGroupId (the first session's id). Per-session overlap-checked.
   */
  scheduleMultiSessionRound = asyncHandler(async (req, res) => {
    const applicationId = Number(req.params.id);
    const { stage, feedbackDue, sessions } = req.body || {};
    if (!stage) return bad(res, 'stage is required');
    if (!Array.isArray(sessions) || sessions.length < 1) return bad(res, 'At least one session is required');
    if (sessions.length > 10) return bad(res, 'Too many sessions (max 10)');

    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      include: { candidate: true, job: true },
    });
    if (!app) return bad(res, 'Application not found', 404);

    // Parse + validate every session up-front.
    const now = new Date();
    const parsed: { panels: number[]; start: Date; end: Date }[] = [];
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i] || {};
      const panels = (Array.isArray(s.panelUserIds) ? s.panelUserIds : String(s.panelUserIds ?? '').split(','))
        .map((x: any) => Number(String(x).trim()))
        .filter((n: number) => Number.isFinite(n) && n > 0);
      if (!panels.length) return bad(res, `Session ${i + 1}: at least one panel member is required`);
      const start = new Date(s.startTime), end = new Date(s.endTime);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) return bad(res, `Session ${i + 1}: invalid start/end time`);
      if (end <= start) return bad(res, `Session ${i + 1}: end must be after start`);
      if (start < new Date(now.getTime() - 5 * 60 * 1000)) return bad(res, `Session ${i + 1}: start cannot be in the past`);
      const dur = (end.getTime() - start.getTime()) / 60000;
      if (dur < 5) return bad(res, `Session ${i + 1}: must be at least 5 minutes long`);
      if (dur > 8 * 60) return bad(res, `Session ${i + 1}: cannot exceed 8 hours`);
      parsed.push({ panels, start, end });
    }

    // The candidate attends EVERY session, so no two sessions of the round may
    // overlap in time — regardless of which panel members are in each.
    for (let a = 0; a < parsed.length; a++) {
      for (let b = a + 1; b < parsed.length; b++) {
        const timeOverlap = parsed[a].start < parsed[b].end && parsed[b].start < parsed[a].end;
        if (timeOverlap) return bad(res, `Sessions ${a + 1} and ${b + 1} overlap in time — the candidate can't attend two sessions at once.`);
      }
    }

    // Per-session clash against existing (non-cancelled) interviews.
    for (let i = 0; i < parsed.length; i++) {
      const { panels, start, end } = parsed[i];

      // Candidate can't already be in another interview at this time.
      const candBusy = await candidateOverlaps(applicationId, start, end);
      if (candBusy.length) {
        return res.status(409).json({
          warning: true,
          message: `Session ${i + 1}: the candidate already has an interview then.`,
          conflicts: candidateConflictList(candBusy),
        });
      }

      const raw = await prisma.interview.findMany({
        where: {
          cancelledAt: null,
          startTime: { lt: end },
          endTime: { gt: start },
          OR: [{ panel: { some: { employeeId: { in: panels } } } }, { panelUserIds: { not: null } }],
        },
        select: {
          startTime: true, endTime: true, panelUserIds: true,
          panel: { select: { employeeId: true } },
          application: { select: { candidate: { select: { name: true } }, job: { select: { title: true } } } },
        },
      });
      const clashes = raw.filter((o) => readInterviewPanelIds(o).some((pid) => panels.includes(pid)));
      if (clashes.length) {
        const list = clashes.map((o) =>
          `🕒 ${o.application.job.title} / ${o.application.candidate.name} ${new Date(o.startTime).toLocaleString()}–${new Date(o.endTime).toLocaleString()}`);
        return res.status(409).json({ warning: true, message: `Session ${i + 1}: a panel member is already booked then.`, conflicts: list });
      }
    }

    const created = await prisma.$transaction(async (tx) => {
      const ids: number[] = [];
      for (const { panels, start, end } of parsed) {
        const itv = await tx.interview.create({
          data: {
            applicationId,
            stage,
            startTime: start,
            endTime: end,
            panelUserIds: panels.join(','),
            feedbackDue: feedbackDue ? new Date(feedbackDue) : null,
            panel: { create: panels.map((employeeId) => ({ employeeId })) },
          },
        });
        ids.push(itv.id);
      }
      // Anchor the whole round to the first session's id.
      const groupId = ids[0];
      await tx.interview.updateMany({ where: { id: { in: ids } }, data: { sessionGroupId: groupId } });

      if (app.status === ApplicationStatus.SHORTLISTED || app.status === ApplicationStatus.SCREENING) {
        await tx.application.update({ where: { id: applicationId }, data: { status: ApplicationStatus.INTERVIEW_SCHEDULED } });
      }
      return { groupId, ids };
    }, { maxWait: 10000, timeout: 30000 });

    // Audit + notifications AFTER commit (best-effort; not part of the atomic unit).
    await logApplicationAction(prisma, applicationId, 'MULTI_SESSION_SCHEDULED', {
      toStatus: ApplicationStatus.INTERVIEW_SCHEDULED,
      note: `${stage}: ${parsed.length} session(s) scheduled (round #${created.groupId})`,
      performedBy: (req as any).user?.empId ?? null,
    });

    (async () => {
      for (let i = 0; i < parsed.length; i++) {
        const { panels, start, end } = parsed[i];
        const emps = await prisma.employee.findMany({
          where: { id: { in: panels } },
          select: { id: true, firstName: true, lastName: true, email: true },
        });
        const panelNames = emps.map((e) => `${e.firstName} ${e.lastName}`).join(', ');
        const base = {
          candidateName: app.candidate.name, jobTitle: app.job.title, stage,
          startTime: start.toLocaleString(), endTime: end.toLocaleString(), panelNames,
          hospitalName: config.branding.hospitalName, hospitalAddress: config.branding.hospitalAddress,
          googleLocationUrl: config.branding.hospitalGoogleMap,
        };
        try { if (app.candidate.email) await sendInterviewMail({ ...base, jobTitle: publicJobTitle(app.job.title), to: app.candidate.email }); } catch { /* */ }
        for (const e of emps) {
          try { await createNotification(e.id, `🎤 You're on the ${stage} panel (session ${i + 1}) for ${app.candidate.name} (${app.job.title}) on ${start.toLocaleString()}.`); } catch { /* */ }
          if (e.email) { try { await sendInterviewMail({ ...base, to: e.email, recipientType: 'PANELIST', recipientName: `${e.firstName} ${e.lastName}`.trim() }); } catch { /* */ } }
        }
      }
    })().catch((e) => console.error('[scheduleMultiSessionRound] notify failed:', e));

    res.status(201).json({ groupId: created.groupId, interviewIds: created.ids, sessions: parsed.length });
  });

  /**
   * PATCH /interviews/:id/reschedule
   * body: { startTime, endTime, panelUserIds?, feedbackDue?, stage? }
   * Moves an existing (non-cancelled) interview to a new slot, re-checks panel
   * overlaps (ignoring itself + cancelled rows), optionally swaps the panel,
   * and re-notifies the candidate + panel.
   */
  rescheduleInterview = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { startTime, endTime, panelUserIds, feedbackDue, stage } = req.body || {};
    if (!startTime || !endTime) return bad(res, 'startTime and endTime are required');

    const existing = await prisma.interview.findUnique({
      where: { id },
      include: {
        panel: { select: { employeeId: true } },
        application: { include: { candidate: true, job: true } },
      },
    });
    if (!existing) return bad(res, 'Interview not found', 404);
    if (existing.cancelledAt) return bad(res, 'Cannot reschedule a cancelled interview');

    // ── Validate the new window (same rules as scheduleInterview) ────
    const start = new Date(startTime);
    const end   = new Date(endTime);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) return bad(res, 'Invalid startTime or endTime');
    if (end <= start) return bad(res, 'endTime must be after startTime');
    const now = new Date();
    if (start < new Date(now.getTime() - 5 * 60 * 1000)) return bad(res, 'startTime cannot be in the past');
    const durationMin = (end.getTime() - start.getTime()) / 60000;
    if (durationMin < 5) return bad(res, 'Interview must be at least 5 minutes long');
    if (durationMin > 8 * 60) return bad(res, 'Interview cannot exceed 8 hours');

    // Panel: use the supplied list if present, else keep the existing panel.
    const panelProvided = panelUserIds !== undefined && panelUserIds !== null;
    const panels: number[] = panelProvided
      ? (Array.isArray(panelUserIds)
          ? panelUserIds.map(Number)
          : String(panelUserIds).split(',').map((s) => Number(s.trim()))
        ).filter((n) => Number.isFinite(n))
      : existing.panel.map((p) => p.employeeId);
    if (!panels.length) return bad(res, 'At least one panel member is required');

    // ── Guard: never drop a panel member who has already SUBMITTED feedback ──
    // Removing them would orphan a real evaluation. HR must keep them on the
    // panel, or start a fresh interview round instead.
    if (panelProvided) {
      const removed = existing.panel.map((p) => p.employeeId).filter((eid) => !panels.includes(eid));
      if (removed.length) {
        const withFeedback = await prisma.interviewFeedback.findMany({
          where: { interviewId: id, panelUserId: { in: removed }, status: 'SUBMITTED' },
          select: { panelUserId: true, name: true },
        });
        if (withFeedback.length) {
          const names = withFeedback.map((f) => f.name || `#${f.panelUserId}`).join(', ');
          return bad(
            res,
            `Cannot remove panel member(s) who have already submitted feedback: ${names}. ` +
            `Keep them on the panel, or schedule a new interview round.`,
          );
        }
      }
    }

    // Candidate can't be double-booked — reject overlap with their OTHER
    // (non-cancelled) interviews, e.g. sibling sessions of the same round.
    const candBusy = await candidateOverlaps(existing.applicationId, start, end, id);
    if (candBusy.length) {
      return res.status(409).json({
        warning: true,
        message: 'The candidate already has another interview during this time.',
        conflicts: candidateConflictList(candBusy),
      });
    }

    // ── Overlap check — exclude THIS interview and any cancelled rows ──
    const overlapsRaw = await prisma.interview.findMany({
      where: {
        id: { not: id },
        cancelledAt: null,
        startTime: { lt: end },
        endTime:   { gt: start },
        OR: [
          { panel: { some: { employeeId: { in: panels } } } },
          { panelUserIds: { not: null } },
        ],
      },
      include: {
        panel: { select: { employeeId: true } },
        application: {
          include: {
            candidate: { select: { name: true } },
            job: { select: { title: true } },
          },
        },
      },
    });
    const overlaps = overlapsRaw.filter((o) => {
      const ids = readInterviewPanelIds(o);
      return ids.some((pid) => panels.includes(pid));
    });
    if (overlaps.length > 0) {
      const conflicts = overlaps.map((o) => {
        const startT = new Date(o.startTime).toLocaleString();
        const endT = new Date(o.endTime).toLocaleString();
        return `🕒 A panel member is already scheduled for "${o.application.job.title}" with candidate "${o.application.candidate.name}" from ${startT} to ${endT}`;
      });
      return res.status(409).json({
        warning: true,
        message: 'Some panel members already have interviews scheduled during this time.',
        conflicts,
      });
    }

    // ── Apply the move (+ swap panel when a new list was supplied) ────
    const panelEmployees = await prisma.employee.findMany({
      where: { id: { in: panels } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    const panelNames = panelEmployees.map((e) => `${e.firstName} ${e.lastName}`).join(', ');

    const updated = await prisma.$transaction(async (tx) => {
      if (panelProvided) {
        await tx.interviewPanelMember.deleteMany({ where: { interviewId: id } });
      }
      const itv = await tx.interview.update({
        where: { id },
        data: {
          startTime: start,
          endTime: end,
          ...(stage ? { stage } : {}),
          panelUserIds: panels.join(','),
          ...(feedbackDue !== undefined ? { feedbackDue: feedbackDue ? new Date(feedbackDue) : null } : {}),
          ...(panelProvided ? { panel: { create: panels.map((employeeId) => ({ employeeId })) } } : {}),
        },
      });
      // Time changed → every panel member must re-acknowledge availability.
      await tx.interviewPanelMember.updateMany({
        where: { interviewId: id },
        data: { ackStatus: 'PENDING', ackReason: null, ackAt: null },
      });
      await logApplicationAction(tx, existing.applicationId, 'INTERVIEW_RESCHEDULED', {
        note: `${existing.stage} moved to ${start.toLocaleString()} (panel: ${panelNames})`,
        performedBy: (req as any).user?.empId ?? null,
      });
      return itv;
    }, { maxWait: 10000, timeout: 30000 });

    // ── Re-notify candidate + panel (best-effort) ────────────────────
    const emailArgs = {
      candidateName: existing.application.candidate.name,
      jobTitle: existing.application.job.title,
      stage: stage || existing.stage,
      startTime: start.toLocaleString(),
      endTime: end.toLocaleString(),
      panelNames,
      hospitalName: config.branding.hospitalName,
      hospitalAddress: config.branding.hospitalAddress,
      googleLocationUrl: config.branding.hospitalGoogleMap,
    };
    let mailStatus: 'sent' | 'failed' | 'skipped' = 'skipped';
    if (existing.application.candidate.email) {
      try {
        await sendInterviewMail({ ...emailArgs, jobTitle: publicJobTitle(emailArgs.jobTitle), to: existing.application.candidate.email });
        mailStatus = 'sent';
      } catch (e) {
        mailStatus = 'failed';
        console.error('[rescheduleInterview] candidate email failed:', e);
      }
    }
    const inApp =
      `🔁 Interview rescheduled: ${emailArgs.stage} with ${emailArgs.candidateName} ` +
      `(${emailArgs.jobTitle}) is now on ${start.toLocaleString()}.`;
    for (const p of panelEmployees) {
      try { await createNotification(p.id, inApp); } catch (e) { console.error('[rescheduleInterview] notify failed', e); }
      if (p.email) {
        try {
          await sendInterviewMail({
            ...emailArgs,
            to: p.email,
            recipientType: 'PANELIST',
            recipientName: `${p.firstName} ${p.lastName}`.trim(),
          });
        } catch (e) { console.error('[rescheduleInterview] panel email failed', e); }
      }
    }

    res.json({ ...updated, mailStatus });
  });

  /**
   * POST /interviews/:id/cancel  { reason? }
   * Soft-cancels a scheduled interview (kept for audit, excluded from overlap
   * checks and the overdue-feedback reminder). Notifies candidate + panel.
   */
  cancelInterview = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { reason } = req.body || {};

    const existing = await prisma.interview.findUnique({
      where: { id },
      include: {
        panel: { select: { employeeId: true } },
        application: { include: { candidate: true, job: true } },
      },
    });
    if (!existing) return bad(res, 'Interview not found', 404);
    if (existing.cancelledAt) return bad(res, 'Interview is already cancelled');

    const updated = await prisma.$transaction(async (tx) => {
      const itv = await tx.interview.update({
        where: { id },
        data: { cancelledAt: new Date(), cancelReason: reason?.trim() || null },
      });
      await logApplicationAction(tx, existing.applicationId, 'INTERVIEW_CANCELLED', {
        note: `${existing.stage} on ${new Date(existing.startTime).toLocaleString()} cancelled${reason?.trim() ? `: ${reason.trim()}` : ''}`,
        performedBy: (req as any).user?.empId ?? null,
      });
      return itv;
    }, { maxWait: 10000, timeout: 30000 });

    // Notify candidate + panel (best-effort).
    const when = new Date(existing.startTime).toLocaleString();
    if (existing.application.candidate.email) {
      try {
        await transporter.sendMail({
          from: config.smtp.from,
          to: existing.application.candidate.email,
          subject: `Interview cancelled – ${publicJobTitle(existing.application.job.title)}`,
          text:
            `Dear ${existing.application.candidate.name},\n\n` +
            `Your ${existing.stage} interview scheduled for ${when} has been cancelled. ` +
            `Our team will reach out with next steps if applicable.\n\nRegards,\nHR Team`,
        });
      } catch (e) { console.error('[cancelInterview] candidate email failed:', e); }
    }
    const panelIds = existing.panel.map((p) => p.employeeId);
    const inApp = `❌ Interview cancelled: ${existing.stage} with ${existing.application.candidate.name} (${existing.application.job.title}) — was ${when}.`;
    for (const empId of panelIds) {
      try { await createNotification(empId, inApp); } catch (e) { console.error('[cancelInterview] notify failed', e); }
    }

    res.json(updated);
  });

  /**
   * GET /recruiting/panel-availability
   * Query: panelUserIds (CSV or repeated), durationMin (default 60),
   *        fromDate (YYYY-MM-DD, default today), days (default 7),
   *        dayStartHour (default 9), dayEndHour (default 18), stepMin (default 30)
   * Opt-in helper: returns upcoming slots where EVERY listed panel member is
   * free of other (non-cancelled) interviews, so the recruiter can pick a day
   * the whole panel can attend. Interview-clash only — does not yet factor in
   * leave / shift rosters.
   */
  panelAvailability = asyncHandler(async (req, res) => {
    const raw = req.query.panelUserIds;
    const panels: number[] = (Array.isArray(raw) ? raw.flatMap((v) => String(v).split(',')) : String(raw ?? '').split(','))
      .map((s) => Number(String(s).trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!panels.length) return bad(res, 'panelUserIds is required');

    const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
    const durationMin  = clamp(Number(req.query.durationMin) || 60, 15, 480);
    const days         = clamp(Number(req.query.days) || 7, 1, 30);
    const stepMin      = clamp(Number(req.query.stepMin) || 30, 15, 120);
    const dayStartHour = clamp(Number(req.query.dayStartHour) || 9, 0, 23);
    const dayEndHour   = clamp(Number(req.query.dayEndHour) || 18, 1, 24);
    if (dayEndHour <= dayStartHour) return bad(res, 'dayEndHour must be after dayStartHour');

    const rangeStart = req.query.fromDate
      ? new Date(`${String(req.query.fromDate)}T00:00:00`)
      : new Date();
    if (isNaN(rangeStart.getTime())) return bad(res, 'Invalid fromDate');
    rangeStart.setHours(0, 0, 0, 0);
    const rangeEnd = new Date(rangeStart);
    rangeEnd.setDate(rangeEnd.getDate() + days);

    // Pull every non-cancelled interview overlapping the window that involves
    // any of the requested panel members.
    const busyRows = await prisma.interview.findMany({
      where: {
        cancelledAt: null,
        startTime: { lt: rangeEnd },
        endTime:   { gt: rangeStart },
        OR: [
          { panel: { some: { employeeId: { in: panels } } } },
          { panelUserIds: { not: null } }, // legacy CSV fallback, re-checked below
        ],
      },
      select: { startTime: true, endTime: true, panelUserIds: true, panel: { select: { employeeId: true } } },
    });
    const busy = busyRows
      .filter((b) => readInterviewPanelIds(b).some((pid) => panels.includes(pid)))
      .map((b) => ({ start: b.startTime.getTime(), end: b.endTime.getTime() }));

    const now = Date.now();
    const slots: { start: string; end: string }[] = [];
    const MAX_SLOTS = 50;

    outer:
    for (let d = 0; d < days; d++) {
      const day = new Date(rangeStart);
      day.setDate(day.getDate() + d);
      // Step through the working window in `stepMin` increments (minutes-of-day).
      for (let m = dayStartHour * 60; m + durationMin <= dayEndHour * 60; m += stepMin) {
        const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, m, 0, 0);
        const end   = new Date(start.getTime() + durationMin * 60000);
        if (start.getTime() < now) continue;            // skip past slots
        const clash = busy.some((iv) => start.getTime() < iv.end && end.getTime() > iv.start);
        if (!clash) {
          slots.push({ start: start.toISOString(), end: end.toISOString() });
          if (slots.length >= MAX_SLOTS) break outer;
        }
      }
    }

    res.json({ durationMin, panelUserIds: panels, count: slots.length, slots });
  });

  /**
   * POST /recruiting/interviews/:id/panel-ack  { status: 'AVAILABLE'|'UNAVAILABLE', reason? }
   * The logged-in panel member confirms availability, or declines with a reason.
   * A decline notifies HR (and is audit-logged) so recruiters can cancel/reschedule.
   */
  panelAck = asyncHandler(async (req, res) => {
    const interviewId = Number(req.params.id);
    const { status, reason } = req.body || {};
    if (!isPanelAckStatus(status) || status === 'PENDING') {
      return bad(res, "status must be 'AVAILABLE' or 'UNAVAILABLE'");
    }
    if (status === 'UNAVAILABLE' && (!reason || !String(reason).trim())) {
      return bad(res, 'A reason is required when you decline');
    }

    const empId = Number((req as any).user?.empId ?? (req as any).user?.id ?? (req as any).user?.userId);
    if (!Number.isFinite(empId) || empId <= 0) return bad(res, 'Authenticated employee not resolved', 401);

    const interview = await prisma.interview.findUnique({
      where: { id: interviewId },
      include: {
        panel: { select: { id: true, employeeId: true } },
        application: { include: { candidate: { select: { name: true } }, job: { select: { title: true } } } },
      },
    });
    if (!interview) return bad(res, 'Interview not found', 404);
    if (interview.cancelledAt) return bad(res, 'This interview has been cancelled');

    const myRow = interview.panel.find((p) => p.employeeId === empId);
    if (!myRow) return bad(res, 'You are not on this interview panel', 403);

    const updated = await prisma.interviewPanelMember.update({
      where: { id: myRow.id },
      data: {
        ackStatus: status,
        ackReason: status === 'UNAVAILABLE' ? String(reason).trim() : null,
        ackAt: new Date(),
      },
    });

    // Decline → alert HR so they can cancel/reschedule, and leave an audit trail.
    if (status === 'UNAVAILABLE') {
      try {
        const me = await prisma.employee.findUnique({
          where: { id: empId },
          select: { firstName: true, lastName: true },
        });
        const meName = me ? `${me.firstName} ${me.lastName}`.trim() : `Employee #${empId}`;
        const when = new Date(interview.startTime).toLocaleString();
        const msg =
          `⚠️ ${meName} can't attend the ${interview.stage} interview with ` +
          `${interview.application.candidate.name} (${interview.application.job.title}) on ${when}. ` +
          `Reason: ${String(reason).trim()}. Consider rescheduling or cancelling.`;
        const hr = await prisma.employee.findMany({
          where: { departmentId: RECRUITING_DEFAULTS.hrDepartmentId, employmentStatus: 'ACTIVE' },
          select: { id: true },
        });
        for (const h of hr) { try { await createNotification(h.id, msg); } catch { /* per-recipient */ } }
        await logApplicationAction(prisma, interview.applicationId, 'PANEL_DECLINED', {
          note: `${meName} declined interview #${interviewId}: ${String(reason).trim()}`,
          performedBy: empId,
        });
      } catch (e) {
        console.error('[panelAck] decline notification failed:', e);
      }
    }

    res.json(updated);
  });

  /**
   * POST /recruiting/interviews/:id/split-member  { employeeId, startTime, endTime }
   * Moves ONE panel member out of this interview into their own session (same
   * round group) at a new time; everyone else stays on the original interview.
   * Auto-groups the original if it wasn't grouped. Refuses if the member already
   * submitted feedback, is the sole panellist, or has a clash at the new time.
   */
  splitPanelMember = asyncHandler(async (req, res) => {
    const interviewId = Number(req.params.id);
    const { employeeId, startTime, endTime } = req.body || {};
    const empId = Number(employeeId);
    if (!Number.isFinite(empId) || empId <= 0) return bad(res, 'employeeId is required');
    if (!startTime || !endTime) return bad(res, 'startTime and endTime are required');

    const start = new Date(startTime), end = new Date(endTime);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) return bad(res, 'Invalid startTime or endTime');
    if (end <= start) return bad(res, 'endTime must be after startTime');
    const now = new Date();
    if (start < new Date(now.getTime() - 5 * 60 * 1000)) return bad(res, 'startTime cannot be in the past');
    const durationMin = (end.getTime() - start.getTime()) / 60000;
    if (durationMin < 5) return bad(res, 'Interview must be at least 5 minutes long');
    if (durationMin > 8 * 60) return bad(res, 'Interview cannot exceed 8 hours');

    const existing = await prisma.interview.findUnique({
      where: { id: interviewId },
      include: {
        panel: { select: { id: true, employeeId: true } },
        application: { include: { candidate: true, job: true } },
      },
    });
    if (!existing) return bad(res, 'Interview not found', 404);
    if (existing.cancelledAt) return bad(res, 'Cannot split a cancelled interview');

    const memberRow = existing.panel.find((p) => p.employeeId === empId);
    if (!memberRow) return bad(res, 'That employee is not on this interview panel');
    if (existing.panel.length < 2) {
      return bad(res, 'This member is the only panellist — use Reschedule to move the whole interview instead.');
    }

    // Feedback guard — moving a member who already evaluated would orphan it.
    const submitted = await prisma.interviewFeedback.findFirst({
      where: { interviewId, panelUserId: empId, status: 'SUBMITTED' },
      select: { id: true },
    });
    if (submitted) {
      return bad(res, 'That member has already submitted feedback — their evaluation would be lost. Keep them on this session.');
    }

    // Candidate can't be double-booked — the moved member's new slot must not
    // clash with the candidate's other sessions (including the one that stays).
    const candBusy = await candidateOverlaps(existing.applicationId, start, end);
    if (candBusy.length) {
      return res.status(409).json({
        warning: true,
        message: "The candidate is already in a session then — pick a slot that doesn't clash.",
        conflicts: candidateConflictList(candBusy),
      });
    }

    // Overlap check for the member at the new time (exclude this interview + cancelled).
    const overlapsRaw = await prisma.interview.findMany({
      where: {
        id: { not: interviewId },
        cancelledAt: null,
        startTime: { lt: end },
        endTime: { gt: start },
        OR: [
          { panel: { some: { employeeId: empId } } },
          { panelUserIds: { not: null } },
        ],
      },
      select: {
        startTime: true, endTime: true, panelUserIds: true,
        panel: { select: { employeeId: true } },
        application: { select: { candidate: { select: { name: true } }, job: { select: { title: true } } } },
      },
    });
    const overlaps = overlapsRaw.filter((o) => readInterviewPanelIds(o).includes(empId));
    if (overlaps.length) {
      const conflicts = overlaps.map((o) => {
        const s = new Date(o.startTime).toLocaleString(), e = new Date(o.endTime).toLocaleString();
        return `🕒 Already booked for "${o.application.job.title}" with ${o.application.candidate.name} from ${s} to ${e}`;
      });
      return res.status(409).json({ warning: true, message: 'This member already has an interview during that time.', conflicts });
    }

    const emp = await prisma.employee.findUnique({
      where: { id: empId },
      select: { firstName: true, lastName: true, email: true },
    });

    const created = await prisma.$transaction(async (tx) => {
      // Anchor a group if the original wasn't grouped yet.
      let groupId = existing.sessionGroupId;
      if (!groupId) {
        await tx.interview.update({ where: { id: interviewId }, data: { sessionGroupId: interviewId } });
        groupId = interviewId;
      }

      // Remove the member from the original interview (junction row + legacy CSV).
      await tx.interviewPanelMember.delete({ where: { id: memberRow.id } });
      const remaining = existing.panel.filter((p) => p.employeeId !== empId).map((p) => p.employeeId);
      await tx.interview.update({ where: { id: interviewId }, data: { panelUserIds: remaining.join(',') } });

      // Create the member's own session in the same group.
      const itv = await tx.interview.create({
        data: {
          applicationId: existing.applicationId,
          stage: existing.stage,
          startTime: start,
          endTime: end,
          sessionGroupId: groupId,
          panelUserIds: String(empId),
          panel: { create: [{ employeeId: empId }] },
        },
      });

      return itv;
    }, { maxWait: 10000, timeout: 30000 });

    // Audit AFTER commit (not part of the atomic unit) — a slow remote DB was
    // pushing the interactive transaction past its timeout and rolling the whole
    // split back. logApplicationAction swallows its own errors.
    await logApplicationAction(prisma, existing.applicationId, 'PANEL_MEMBER_RESCHEDULED', {
      note: `${emp ? `${emp.firstName} ${emp.lastName}`.trim() : `#${empId}`} moved to own session (#${created.id}) on ${start.toLocaleString()}`,
      performedBy: (req as any).user?.empId ?? null,
    });

    // Notify the moved member + candidate about the new session (best-effort).
    const emailArgs = {
      candidateName: existing.application.candidate.name,
      jobTitle: existing.application.job.title,
      stage: existing.stage,
      startTime: start.toLocaleString(),
      endTime: end.toLocaleString(),
      panelNames: emp ? `${emp.firstName} ${emp.lastName}`.trim() : '',
      hospitalName: config.branding.hospitalName,
      hospitalAddress: config.branding.hospitalAddress,
      googleLocationUrl: config.branding.hospitalGoogleMap,
    };
    try {
      if (emp?.email) {
        await sendInterviewMail({ ...emailArgs, to: emp.email, recipientType: 'PANELIST', recipientName: emailArgs.panelNames });
      }
      if (existing.application.candidate.email) {
        await sendInterviewMail({ ...emailArgs, jobTitle: publicJobTitle(emailArgs.jobTitle), to: existing.application.candidate.email });
      }
    } catch (e) {
      console.error('[splitPanelMember] email failed:', e);
    }
    try {
      await createNotification(empId, `📅 Your session for the ${existing.stage} interview with ${existing.application.candidate.name} was moved to ${start.toLocaleString()}.`);
    } catch { /* non-fatal */ }

    res.json(created);
  });


  /** PATCH /interviews/:id/feedback  { result, feedbackUrl?, feedbackAt? } */
  recordInterviewFeedback = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { result, feedbackUrl, feedbackAt } = req.body || {};
    const itv = await prisma.interview.update({
      where: { id },
      data: { result, feedbackUrl: feedbackUrl ?? null, feedbackAt: feedbackAt ? new Date(feedbackAt) : new Date() },
    });

    // If this was the final interview and passed, you may choose to set application to INTERVIEWED here (or do it explicitly in UI)
    await prisma.application.update({
      where: { id: itv.applicationId },
      data: { status: ApplicationStatus.INTERVIEWED },
    });

    res.json(itv);
  });

  // ---------------- Offers ----------------

  /** POST /applications/:id/offer  -> creates a DRAFT offer if missing */
  createOffer = asyncHandler(async (req, res) => {
    const applicationId = Number(req.params.id);
    const app = await prisma.application.findUnique({ where: { id: applicationId }, include: { offer: true } });
    if (!app) return bad(res, 'Application not found', 404);
    if (app.offer) return res.json(app.offer); // already exists

    // Only allow for INTERVIEWED or later
    if (!ALLOWED_FOR_OFFER.has(app.status as ApplicationStatus)) {
      return bad(res, `Application must be in INTERVIEWED or later to create an offer (current ${app.status})`);
    }

    const offer = await prisma.offer.create({
      data: { applicationId, status: OfferStatus.DRAFT },
    });
    res.status(201).json(offer);
  });

  /**
   * POST /offers/:id/send
   * Body: { proposedJoinAt?, validUntil?, ctc?, joinLocation?, workMode?, customNotes?, cc?, bcc? }
   *
   * Persists offer-letter fields, transitions Offer → SENT and Application → OFFERED,
   * generates the offer-letter PDF, and emails it to the candidate (with optional
   * CC / BCC). Email failures are caught — the state transition still commits so
   * HR can re-send via GET /offers/:id/pdf or by calling this endpoint again.
   *
   * `validUntil` is the acceptance deadline and always ends up set — it defaults
   * to OFFER_VALIDITY_DAYS from now when the caller doesn't supply one, so no
   * offer can sit open indefinitely.
   */
  sendOffer = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const {
      proposedJoinAt,
      validUntil,
      ctc,
      joinLocation,
      workMode,
      customNotes,
      cc,
      bcc,
    } = req.body || {};

    // BGV gate override — a senior HR user can knowingly send the offer before
    // BGV is CLEAR, provided they give a reason. The bypass is logged on the
    // application audit trail so the decision is traceable.
    const bgvOverride = !!(req.body || {}).bgvOverride;
    const bgvOverrideReason = (req.body || {}).bgvOverrideReason as string | undefined;

    const offer = await prisma.offer.findUnique({
      where: { id },
      include: {
        application: {
          include: {
            candidate: true,
            job: { include: { department: { select: { name: true } } } },
            bgv: true,
          },
        },
      },
    });
    if (!offer) return bad(res, 'Offer not found', 404);
    if (!offerNext[offer.status].includes(OfferStatus.SENT)) {
      return bad(res, `Cannot move offer from ${offer.status} → SENT`);
    }

    // ── BGV gate ──────────────────────────────────────────────────────
    // The offer letter may only go out once background verification is CLEAR.
    // Anything else (not started / in progress / flagged / failed) blocks the
    // send unless a senior HR user overrides with a reason.
    const bgv = (offer.application as any).bgv;
    if (!bgv || bgv.status !== 'CLEAR') {
      const statusLabel = bgv ? bgv.status : 'NOT_INITIATED';
      if (!bgvOverride) {
        return bad(
          res,
          `Cannot send the offer — background verification is ${statusLabel}. ` +
          `Complete BGV (status must be CLEAR) first, or pass ` +
          `{ bgvOverride: true, bgvOverrideReason: '...' } to bypass.`,
        );
      }
      if (!bgvOverrideReason || !bgvOverrideReason.trim()) {
        return bad(res, 'bgvOverrideReason is required when bypassing the BGV gate');
      }
    }

    // Normalize CC / BCC inputs — accept either a CSV string or an array
    const toEmailList = (v: unknown): string[] => {
      if (!v) return [];
      const arr = Array.isArray(v) ? v : String(v).split(",");
      return arr
        .map((s) => String(s).trim())
        .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
    };
    const ccList  = toEmailList(cc);
    const bccList = toEmailList(bcc);

    const ctcNum = ctc !== undefined && ctc !== null && ctc !== ''
      ? Number(ctc) : (offer.ctc ?? null);
    if (ctc !== undefined && ctc !== null && ctc !== '' && Number.isNaN(Number(ctc))) {
      return bad(res, 'ctc must be a number');
    }

    const finalProposedJoinAt = proposedJoinAt
      ? new Date(proposedJoinAt)
      : offer.proposedJoinAt;

    // Acceptance deadline. Explicit value wins; otherwise keep what's already on
    // the offer; otherwise default. Never left null on a SENT offer — an offer
    // with no deadline was previously unexpirable, and one whose deadline was
    // read off proposedJoinAt stayed open for as long as the start date was far.
    const finalValidUntil = validUntil
      ? new Date(validUntil)
      : (offer.validUntil ?? new Date(Date.now() + OFFER_VALIDITY_DAYS * 86400000));
    if (validUntil && Number.isNaN(finalValidUntil.getTime())) {
      return bad(res, 'validUntil is not a valid date');
    }

    // Persist offer-letter inputs + flip status inside one transaction
    const updated = await prisma.$transaction(async (tx) => {
      const of = await tx.offer.update({
        where: { id },
        data: {
          status: OfferStatus.SENT,
          sentAt: new Date(),
          proposedJoinAt: finalProposedJoinAt,
          validUntil: finalValidUntil,
          ctc:          ctcNum,
          joinLocation: joinLocation ?? offer.joinLocation,
          workMode:     workMode     ?? offer.workMode,
          customNotes:  customNotes  ?? offer.customNotes,
          ccEmails:  ccList.length  ? ccList.join(',')  : offer.ccEmails,
          bccEmails: bccList.length ? bccList.join(',') : offer.bccEmails,
        },
      });
      await tx.application.update({
        where: { id: offer.applicationId },
        data:  { status: ApplicationStatus.OFFERED },
      });
      await logApplicationAction(tx, offer.applicationId, 'OFFER_SENT', {
        toStatus: ApplicationStatus.OFFERED,
        note: `Offer #${id} sent to ${offer.application.candidate.email}`,
        performedBy: actorEmpId(req),
      });
      // Audit any BGV-gate override so the decision is traceable forever.
      if ((!bgv || bgv.status !== 'CLEAR') && bgvOverride) {
        await logApplicationAction(tx, offer.applicationId, 'BGV_GATE_OVERRIDDEN', {
          note: `Offer sent despite BGV=${bgv ? bgv.status : 'NOT_INITIATED'}. Reason: ${bgvOverrideReason}`,
          performedBy: actorEmpId(req),
        });
      }
      return of;
    });

    // Provision a portal login for first-time candidates so they can log in to
    // view / sign the offer. Only returns a plaintext password the FIRST time;
    // null if the candidate already has credentials (e.g. from a prior test).
    let firstTimePassword: string | null = null;
    try {
      firstTimePassword = await ensureCandidatePortalCredential(
        offer.application.candidateId,
        offer.application.candidate.passwordHash,
      );
    } catch (credErr) {
      console.error('[sendOffer] credential provisioning failed:', credErr);
    }

    // Generate PDF + send email outside the transaction so SMTP latency doesn't
    // hold a DB connection; email failures shouldn't roll back the state change.
    let emailWarning: string | undefined;
    try {
      const letterData: OfferLetterData = {
        candidateName:  offer.application.candidate.name,
        candidateEmail: offer.application.candidate.email,
        // Letter shows the department on its own line — title is the bare designation.
        jobTitle:       designationFromJobTitle(offer.application.job.title, offer.application.job.department?.name),
        departmentName: offer.application.job.department?.name ?? null,
        ctc:            ctcNum,
        joinLocation:   updated.joinLocation,
        workMode:       updated.workMode,
        proposedJoinAt: updated.proposedJoinAt,
        customNotes:    updated.customNotes,
        companyName:    config.branding.companyName    || undefined,
        companyAddress: config.branding.companyAddress || undefined,
        hrName:         config.branding.hrSignatoryName  || undefined,
        hrTitle:        config.branding.hrSignatoryTitle || undefined,
      };
      const pdfBuffer = await generateOfferLetterPdf(letterData);

      await sendOfferLetterMail({
        to:  offer.application.candidate.email,
        cc:  ccList,
        bcc: bccList,
        candidateName: offer.application.candidate.name,
        jobTitle:      publicJobTitle(offer.application.job.title),
        proposedJoinAt: updated.proposedJoinAt,
        ctc:            ctcNum,
        joinLocation:   updated.joinLocation,
        pdfBuffer,
        // First-time login block — only populated when we just created the
        // candidate's password above (null on repeat sends).
        loginEmail:        offer.application.candidate.email,
        firstTimePassword: firstTimePassword,
        portalUrl:         config.candidatePortalUrl,
      });
    } catch (err: any) {
      console.error('[sendOffer] PDF/email failed:', err);
      emailWarning = `Offer marked as SENT but email delivery failed: ${err?.message || err}`;
    }

    res.json({ ...updated, ...(emailWarning ? { emailWarning } : {}) });
  });

  /** POST /offers/:id/view -> mark viewed */
  markOfferViewed = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
    if (!offer) return bad(res, 'Offer not found', 404);
    if (!candidateMayActOnOffer(req, res, offer.application.candidateId)) return;
    // Idempotent: transition SENT → VIEWED; if already viewed/beyond, no-op.
    if (offerNext[offer.status].includes(OfferStatus.VIEWED)) {
      const updated = await prisma.offer.update({ where: { id }, data: { status: OfferStatus.VIEWED, viewedAt: new Date() } });
      return res.json(updated);
    }
    return res.json(offer);
  });

  /** POST /offers/:id/sign -> SIGNED + Application OFFER_ACCEPTED */
  markOfferSigned = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
    if (!offer) return bad(res, 'Offer not found', 404);
    if (!candidateMayActOnOffer(req, res, offer.application.candidateId)) return;
    if (!offerNext[offer.status].includes(OfferStatus.SIGNED)) return bad(res, `Cannot move offer from ${offer.status} → SIGNED`);

    const app: any = offer.application;
    const advanceReferralBonus =
      app.referralType === 'INTERNAL'
      && app.referrerEmployeeId
      && app.referralBonusStatus === 'NOT_APPLICABLE';

    const actor = offerActor(req);

    const updated = await prisma.$transaction(async (tx) => {
      const of = await tx.offer.update({ where: { id }, data: { status: OfferStatus.SIGNED, signedAt: new Date() } });
      await tx.application.update({
        where: { id: offer.applicationId },
        data: {
          status: ApplicationStatus.OFFER_ACCEPTED,
          // Internal-referral bonus enters its waiting period now — cron promotes
          // it to PENDING_PROBATION on join and ELIGIBLE after the probation window.
          ...(advanceReferralBonus ? { referralBonusStatus: 'PENDING_JOIN' } : {}),
        },
      });
      // The single most consequential decision in the pipeline — it used to
      // leave no trace of who recorded it.
      await logApplicationAction(tx, offer.applicationId, 'OFFER_ACCEPTED', {
        fromStatus: offer.application.status,
        toStatus: ApplicationStatus.OFFER_ACCEPTED,
        note: `Offer #${id} accepted (${actor.label})`,
        performedBy: actor.empId,
      });
      return of;
    });

    await notifyHrOfOfferOutcome(offer.applicationId, 'ACCEPTED', actor.label);

    res.json(updated);
  });

  /** POST /offers/:id/decline  { reason? } -> DECLINED + Application OFFER_DECLINED */
  declineOffer = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { reason } = req.body || {};
    const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
    if (!offer) return bad(res, 'Offer not found', 404);
    if (!candidateMayActOnOffer(req, res, offer.application.candidateId)) return;
    if (!offerNext[offer.status].includes(OfferStatus.DECLINED)) return bad(res, `Cannot move offer from ${offer.status} → DECLINED`);

    const actor = offerActor(req);

    const updated = await prisma.$transaction(async (tx) => {
      const of = await tx.offer.update({ where: { id }, data: { status: OfferStatus.DECLINED, declinedAt: new Date(), declineReason: reason ?? null } });
      await tx.application.update({ where: { id: offer.applicationId }, data: { status: ApplicationStatus.OFFER_DECLINED } });
      await logApplicationAction(tx, offer.applicationId, 'OFFER_DECLINED', {
        fromStatus: offer.application.status,
        toStatus: ApplicationStatus.OFFER_DECLINED,
        note: `Offer #${id} declined (${actor.label})${reason ? `: ${reason}` : ''}`,
        performedBy: actor.empId,
      });
      return of;
    });

    await notifyHrOfOfferOutcome(offer.applicationId, 'DECLINED', actor.label, reason);

    res.json(updated);
  });

  /**
   * POST /offers/:id/withdraw -> WITHDRAWN
   * Also moves the Application out of OFFERED. Leaving it behind (as this used
   * to) stranded applications in OFFERED behind a dead offer, so every "awaiting
   * candidate response" count overstated the real pipeline.
   */
  withdrawOffer = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
    if (!offer) return bad(res, 'Offer not found', 404);
    if (!offerNext[offer.status].includes(OfferStatus.WITHDRAWN)) return bad(res, `Cannot move offer from ${offer.status} → WITHDRAWN`);

    const actor = offerActor(req);
    const updated = await prisma.$transaction(async (tx) => {
      const of = await tx.offer.update({ where: { id }, data: { status: OfferStatus.WITHDRAWN } });
      await syncApplicationToDeadOffer(tx, offer, 'OFFER_WITHDRAWN', `Offer #${id} withdrawn (${actor.label})`, actor.empId);
      return of;
    });
    res.json(updated);
  });

  /** POST /offers/:id/expire -> EXPIRED (also releases the Application) */
  expireOffer = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
    if (!offer) return bad(res, 'Offer not found', 404);
    if (!offerNext[offer.status].includes(OfferStatus.EXPIRED)) return bad(res, `Cannot move offer from ${offer.status} → EXPIRED`);

    const actor = offerActor(req);
    const updated = await prisma.$transaction(async (tx) => {
      const of = await tx.offer.update({ where: { id }, data: { status: OfferStatus.EXPIRED } });
      await syncApplicationToDeadOffer(tx, offer, 'OFFER_EXPIRED', `Offer #${id} expired (${actor.label})`, actor.empId);
      return of;
    });
    res.json(updated);
  });

  /**
   * POST /offers/:id/revise  { ctc?, joinLocation?, workMode?, customNotes?, proposedJoinAt? }
   * Offer-negotiation loop: reopen a DECLINED / EXPIRED / WITHDRAWN offer back to
   * DRAFT with amended terms so HR can re-send it (via POST /offers/:id/send).
   * The application is moved back to INTERVIEWED so a fresh offer can flow.
   */
  reviseOffer = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { ctc, joinLocation, workMode, customNotes, proposedJoinAt } = req.body || {};

    const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
    if (!offer) return bad(res, 'Offer not found', 404);
    if (!offerNext[offer.status].includes(OfferStatus.DRAFT)) {
      return bad(res, `Cannot revise an offer in status ${offer.status} — only DECLINED, EXPIRED or WITHDRAWN offers can be reopened.`);
    }
    if (ctc !== undefined && ctc !== null && ctc !== '' && Number.isNaN(Number(ctc))) {
      return bad(res, 'ctc must be a number');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const of = await tx.offer.update({
        where: { id },
        data: {
          status: OfferStatus.DRAFT,
          // Clear the prior lifecycle timestamps — this is a fresh round.
          sentAt: null,
          viewedAt: null,
          signedAt: null,
          declinedAt: null,
          declineReason: null,
          // Apply amended terms when supplied; keep prior values otherwise.
          ...(ctc !== undefined && ctc !== null && ctc !== '' ? { ctc: Number(ctc) } : {}),
          ...(joinLocation !== undefined ? { joinLocation } : {}),
          ...(workMode !== undefined ? { workMode } : {}),
          ...(customNotes !== undefined ? { customNotes } : {}),
          ...(proposedJoinAt !== undefined ? { proposedJoinAt: proposedJoinAt ? new Date(proposedJoinAt) : null } : {}),
        },
      });
      // Revive the application so a new offer can be sent.
      await tx.application.update({
        where: { id: offer.applicationId },
        data: { status: ApplicationStatus.INTERVIEWED },
      });
      await logApplicationAction(tx, offer.applicationId, 'OFFER_REVISED', {
        fromStatus: offer.application.status,
        toStatus: ApplicationStatus.INTERVIEWED,
        note: `Offer #${id} reopened for revision (was ${offer.status})`,
        performedBy: actorEmpId(req),
      });
      return of;
    });

    res.json(updated);
  });

  /**
   * GET /offers/:id/pdf
   * Streams the offer-letter PDF inline (preview) or as a download with `?download=1`.
   * Regenerates from the persisted offer fields each call — no PDF is stored on disk
   * unless you opt-in to FTP archival.
   */
  downloadOfferLetterPdf = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const offer: any = await prisma.offer.findUnique({
      where: { id },
      include: {
        application: {
          include: {
            candidate: true,
            job: { include: { department: { select: { name: true } } } },
          },
        },
      },
    });
    if (!offer) return bad(res, 'Offer not found', 404);
    // The letter carries the candidate's name, email and CTC. Without this the
    // route was authenticated but not authorised — any logged-in user could
    // fetch any other candidate's offer by guessing the id.
    if (!candidateMayActOnOffer(req, res, offer.application.candidateId)) return;

    const pdfBuffer = await generateOfferLetterPdf({
      candidateName:  offer.application.candidate.name,
      candidateEmail: offer.application.candidate.email,
      jobTitle:       designationFromJobTitle(offer.application.job.title, offer.application.job.department?.name),
      departmentName: offer.application.job.department?.name ?? null,
      ctc:            offer.ctc ?? null,
      joinLocation:   offer.joinLocation ?? null,
      workMode:       offer.workMode ?? null,
      proposedJoinAt: offer.proposedJoinAt ?? null,
      customNotes:    offer.customNotes ?? null,
      companyName:    config.branding.companyName    || undefined,
      companyAddress: config.branding.companyAddress || undefined,
      hrName:         config.branding.hrSignatoryName  || undefined,
      hrTitle:        config.branding.hrSignatoryTitle || undefined,
    });

    const safeName = offer.application.candidate.name.replace(/\s+/g, '_');
    const filename = `Offer-Letter-${safeName}.pdf`;
    const disposition = req.query.download ? 'attachment' : 'inline';

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length.toString());
    res.end(pdfBuffer);
  });

  /**
   * POST /offers/:id/preview  { proposedJoinAt?, ctc?, joinLocation?, workMode?, customNotes? }
   * Renders the offer-letter PDF from the SUPPLIED (unsaved) values — a true
   * preview-before-send. Falls back to any saved offer fields. Does not persist
   * or email anything.
   */
  previewOfferLetterPdf = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { proposedJoinAt, ctc, joinLocation, workMode, customNotes } = req.body || {};

    const offer: any = await prisma.offer.findUnique({
      where: { id },
      include: {
        application: {
          include: { candidate: true, job: { include: { department: { select: { name: true } } } } },
        },
      },
    });
    if (!offer) return bad(res, 'Offer not found', 404);

    const ctcNum = ctc !== undefined && ctc !== null && ctc !== '' ? Number(ctc) : (offer.ctc ?? null);

    const pdfBuffer = await generateOfferLetterPdf({
      candidateName:  offer.application.candidate.name,
      candidateEmail: offer.application.candidate.email,
      jobTitle:       designationFromJobTitle(offer.application.job.title, offer.application.job.department?.name),
      departmentName: offer.application.job.department?.name ?? null,
      ctc:            Number.isNaN(ctcNum as any) ? (offer.ctc ?? null) : ctcNum,
      joinLocation:   joinLocation ?? offer.joinLocation ?? null,
      workMode:       workMode ?? offer.workMode ?? null,
      proposedJoinAt: proposedJoinAt ? new Date(proposedJoinAt) : (offer.proposedJoinAt ?? null),
      customNotes:    customNotes ?? offer.customNotes ?? null,
      companyName:    config.branding.companyName    || undefined,
      companyAddress: config.branding.companyAddress || undefined,
      hrName:         config.branding.hrSignatoryName  || undefined,
      hrTitle:        config.branding.hrSignatoryTitle || undefined,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Offer-Letter-Preview.pdf"');
    res.setHeader('Content-Length', pdfBuffer.length.toString());
    res.end(pdfBuffer);
  });

  /** PATCH /offers/:id/schedule-join  { proposedJoinAt } */
  scheduleJoin = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { proposedJoinAt } = req.body || {};
    if (!proposedJoinAt) return bad(res, 'proposedJoinAt required');
    const offer = await prisma.offer.update({ where: { id }, data: { proposedJoinAt: new Date(proposedJoinAt) } });
    res.json(offer);
  });

  /** POST /offers/:id/mark-joined -> Application HIRED + JoinOutcome JOINED */
  // markJoined = asyncHandler(async (req, res) => {
  //   const id = Number(req.params.id);
  //   const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
  //   if (!offer) return bad(res, 'Offer not found', 404);

  //   const updated = await prisma.$transaction(async (tx) => {
  //     const of = await tx.offer.update({ where: { id }, data: { joinOutcome: JoinOutcome.JOINED } });
  //     await tx.application.update({ where: { id: offer.applicationId }, data: { status: ApplicationStatus.HIRED } });
  //     return of;
  //   });

  //   res.json(updated);
  // });


  markJoined = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    // HR can pass these in the body to override the placeholder defaults.
    // All optional — defaults applied if missing.
    const {
      dob,
      gender,
      employeeType,
      branchId,
      roleId,
      reportingManager,
      bloodGroup,
      age,
    } = req.body || {};

    // Validate dob if provided
    let parsedDob: Date | null = null;
    if (dob) {
      parsedDob = new Date(dob);
      if (isNaN(parsedDob.getTime())) {
        return bad(res, 'Invalid dob');
      }
      if (parsedDob > new Date()) {
        return bad(res, 'dob cannot be in the future');
      }
    }
    // Validate gender if provided
    const validGenders = ['MALE', 'FEMALE', 'OTHER'];
    if (gender && !validGenders.includes(String(gender).toUpperCase())) {
      return bad(res, `gender must be one of ${validGenders.join(', ')}`);
    }

    // bgvOverride lets a senior HR user knowingly bypass the BGV gate when
    // BGV is FAILED or still IN_PROGRESS. Override is logged on the application
    // audit trail so the decision is traceable.
    const bgvOverride = !!(req.body || {}).bgvOverride;
    const bgvOverrideReason = (req.body || {}).bgvOverrideReason as string | undefined;

    const offer: any = await prisma.offer.findUnique({
      where: { id },
      include: {
        application: {
          include: {
            candidate: true,
            job: { include: { department: { select: { name: true } } } },
            bgv: { include: { documents: true } },
          }
        }
      }
    });
    if (!offer) return bad(res, 'Offer not found', 404);

    // Don't allow re-marking if already done (avoids duplicate Employee rows)
    if (offer.joinOutcome === JoinOutcome.JOINED) {
      return bad(res, 'This offer is already marked as joined');
    }

    // BGV gate — refuse to mark joined when BGV is FAILED or still in progress
    // unless the caller explicitly overrides with a reason.
    const bgv = offer.application.bgv;
    if (bgv && (bgv.status === 'FAILED' || bgv.status === 'IN_PROGRESS' || bgv.status === 'FLAGGED')) {
      if (!bgvOverride) {
        return bad(
          res,
          `Cannot mark joined — BGV status is ${bgv.status}. ` +
          `Resolve the BGV first, or pass { bgvOverride: true, bgvOverrideReason: '...' } to bypass.`,
        );
      }
      if (!bgvOverrideReason || !bgvOverrideReason.trim()) {
        return bad(res, 'bgvOverrideReason is required when bypassing the BGV gate');
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      // 1. Update offer + application
      const of = await tx.offer.update({
        where: { id },
        data: { joinOutcome: JoinOutcome.JOINED }
      });

      await tx.application.update({
        where: { id: offer.applicationId },
        data: { status: ApplicationStatus.HIRED }
      });

      await logApplicationAction(tx, offer.applicationId, 'CANDIDATE_JOINED', {
        fromStatus: offer.application.status,
        toStatus: ApplicationStatus.HIRED,
        note: `Marked joined; offer #${id}`,
        performedBy: (req as any).user?.empId ?? null,
      });

      // Audit any BGV-gate override so the decision is traceable forever.
      if (bgv && bgvOverride) {
        await logApplicationAction(tx, offer.applicationId, 'BGV_GATE_OVERRIDDEN', {
          note: `Joined despite BGV=${bgv.status}. Reason: ${bgvOverrideReason}`,
          performedBy: (req as any).user?.empId ?? null,
        });
      }

      // 2. Auto-create Employee if not already exists
      const { candidate, job } = offer.application;
      // Race-safe code generation inside the SAME transaction
      const employeeCode = await generateEmployeeCode(tx);

      // Best-effort carry-forward of the candidate's free-text experience
      // ("5 years", "3+ yrs") → integer years. Unparseable → null.
      const expMatch = String(candidate.experience ?? '').match(/\d+/);
      const carriedExperience = expMatch ? Number(expMatch[0]) : null;

      // 🔹 STEP 1: resolve designation
      // The job title is "Executive (2-4 yrs) – Billing – Replacement"; using it
      // whole created a new junk designation per job. Reduce it to "Executive".
      const designationName = job.title?.trim()
        ? designationFromJobTitle(job.title, job.department?.name)
        : 'Employee';

      let designation = await tx.designation.findFirst({
        where: { name: designationName }
      });

      if (!designation) {
        designation = await tx.designation.create({
          data: {
            name: designationName,
            isActive: true
          }
        });
      }

      // Resolve gender enum value safely
      const genderValue: Gender = gender
        ? (Gender as any)[String(gender).toUpperCase()] ?? Gender.OTHER
        : Gender.OTHER;

      const employee = await tx.employee.create({
        data: {
          employeeCode,
          referenceCode: null,
          firstName: candidate.name.split(" ")[0],
          lastName: candidate.name.split(" ").slice(1).join(" ") || "",
          gender: genderValue,
          // dob: caller-supplied or null sentinel "unknown" (1970-01-01) so it's
          // obvious this needs to be filled in by HR later. NEVER use a fake DOB
          // that looks plausible (like 2000-01-01).
          dob: parsedDob ?? new Date("1970-01-01"),
          photoUrl: null,

          phone: candidate.phone || "",
          email: candidate.email,
          departmentId: job.departmentId,
          designationId: designation.id,

          branchId: Number(branchId) || RECRUITING_DEFAULTS.defaultBranchId,
          dateOfJoining: offer.proposedJoinAt || new Date(),
          employmentType: EmploymentType.PERMANENT,
          employmentStatus: EmploymentStatus.ACTIVE,
          // Caller can pass employeeType ("CLINICAL" / "NONCLINICAL" / etc.)
          // — falls back to a sensible default if not provided.
          employeeType: employeeType ? String(employeeType).toUpperCase() : "NONCLINICAL",

          roleId: Number(roleId) || RECRUITING_DEFAULTS.defaultEmployeeRoleId,

          reportingManager: reportingManager ? Number(reportingManager) : null,
          age: age ? Number(age) : null,
          bloodGroup: bloodGroup ? String(bloodGroup) : null,
          experience: carriedExperience,
        },

      });

      // 3. Create a login User for the new hire so they can access the system
      //    immediately (password = employeeCode, matching syncUsersFromEmployees).
      //    Without this, a joined candidate has no way in until a manual sync runs.
      const roleRow = await tx.role.findUnique({
        where: { id: employee.roleId },
        select: { name: true },
      });
      let username = `${employee.firstName}.${employee.lastName}`.toLowerCase().replace(/\s+/g, '');
      let suffix = 1;
      while (await tx.user.findUnique({ where: { username } })) {
        username = `${employee.firstName}.${employee.lastName}${suffix}`.toLowerCase().replace(/\s+/g, '');
        suffix++;
      }
      const userPasswordHash = await bcrypt.hash(employeeCode, 10);
      let user = null as any;
      if (roleRow) {
        user = await tx.user.create({
          data: {
            employeeCode,
            username,
            passwordHash: userPasswordHash,
            role: roleRow.name,
          },
        });
      } else {
        console.warn(`[markJoined] role ${employee.roleId} not found — skipping User creation for ${employeeCode}`);
      }

      // 4. Carry candidate artefacts forward onto the Employee record.
      //    Resume → Document; address → Address. (Qualification is free-text
      //    with no structured Employee target, so it is intentionally not copied.)
      if (candidate.resumeUrl) {
        await tx.document.create({
          data: {
            employeeId: employee.id,
            title: 'Resume',
            fileUrl: candidate.resumeUrl,
            type: 'RESUME',
            category: 'RECRUITMENT',
          },
        });
      }
      if (candidate.address && String(candidate.address).trim()) {
        // Free-text address → line1; structured parts unknown (blank = "not captured").
        await tx.address.create({
          data: {
            employeeId: employee.id,
            type: 'CURRENT',
            line1: String(candidate.address).trim(),
            city: '',
            state: '',
            zipCode: '',
            country: '',
          },
        });
      }

      // Carry the BGV supporting documents onto the employee record so verified
      // docs (Aadhaar, PAN, mark-sheets, relieving letters, …) aren't re-collected.
      // docType maps to the employee Document taxonomy (category via the shared map).
      const bgvDocs: any[] = offer.application.bgv?.documents ?? [];
      for (const d of bgvDocs) {
        await tx.document.create({
          data: {
            employeeId: employee.id,
            title: d.fileName || d.docType,
            fileUrl: d.fileUrl,
            type: String(d.docType ?? '').toUpperCase().trim() || 'OTHER',
            category: categoryForDocType(d.docType),
          },
        });
      }

      return { ...of, employee, user, username, tempPassword: employeeCode };
    }, { maxWait: 10000, timeout: 30000 });

    // Welcome email with login credentials — best-effort, outside the txn.
    if (updated.employee?.email && updated.username) {
      try {
        await sendJoiningWelcomeMail({
          to: updated.employee.email,
          employeeName: `${updated.employee.firstName} ${updated.employee.lastName}`.trim(),
          jobTitle: designationFromJobTitle(offer.application.job.title, offer.application.job.department?.name),
          username: updated.username,
          tempPassword: updated.tempPassword,
          dateOfJoining: updated.employee.dateOfJoining,
          companyName: config.branding.companyName || config.branding.hospitalName || undefined,
          portalUrl: config.candidatePortalUrl,
        });
      } catch (mailErr) {
        console.error('[markJoined] welcome email failed:', mailErr);
      }
    }

    res.json(updated);
  });


  /** POST /offers/:id/mark-no-show  { reason? } -> Application NO_SHOW + JoinOutcome NO_SHOW */
  markNoShow = asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { reason } = req.body || {};
    const offer = await prisma.offer.findUnique({ where: { id }, include: { application: true } });
    if (!offer) return bad(res, 'Offer not found', 404);

    const updated = await prisma.$transaction(async (tx) => {
      const of = await tx.offer.update({ where: { id }, data: { joinOutcome: JoinOutcome.NO_SHOW, noShowReason: reason ?? null } });
      await tx.application.update({ where: { id: offer.applicationId }, data: { status: ApplicationStatus.NO_SHOW } });
      return of;
    });

    res.json(updated);
  });

  // ---------------- Pipeline quick stats ----------------

  /** GET /recruiting/pipeline-stats */
  pipelineStats = asyncHandler(async (_req, res) => {
    const [
      // total requested headcount on OPEN jobs
      openHeadcountAgg,
      // seats already taken on those OPEN jobs
      filledSeats,
      // totals
      applicationsReceived,
      applied,
      shortlisted,
      interviewing,
      offered,
      offerDeclined,
      accepted,
      hired,
      rejected,
    ] = await Promise.all([
      prisma.job.aggregate({
        where: { status: JobStatus.OPEN },
        _sum: { headcount: true },
      }),

      prisma.application.count({
        where: {
          job: { status: JobStatus.OPEN },
          status: { in: [ApplicationStatus.OFFER_ACCEPTED, ApplicationStatus.HIRED] },
        },
      }),

      prisma.application.count(), // all applications ever received

      prisma.application.count({ where: { status: ApplicationStatus.APPLIED } }),
      prisma.application.count({ where: { status: ApplicationStatus.SHORTLISTED } }),
      prisma.application.count({
        where: { status: { in: [ApplicationStatus.INTERVIEW_SCHEDULED, ApplicationStatus.INTERVIEWED] } },
      }),
      prisma.application.count({ where: { status: ApplicationStatus.OFFERED } }),
      prisma.application.count({
        where: { status: ApplicationStatus.OFFER_DECLINED }, // or offer: { status: 'DECLINED' }
      }),
      prisma.application.count({ where: { status: ApplicationStatus.OFFER_ACCEPTED } }),
      prisma.application.count({ where: { status: ApplicationStatus.HIRED } }),
      prisma.application.count({ where: { status: ApplicationStatus.REJECTED } }),
    ]);

    const openHeadcount = openHeadcountAgg._sum.headcount ?? 0;
    const vacancies = Math.max(0, openHeadcount - filledSeats);

    res.json({
      vacancies,
      applicationsReceived,
      applied,
      shortlisted,
      interviewing,
      offered,
      offerDeclined,
      accepted,
      hired,
      rejected,
    });
  });


  // List published tests to pick from (UI dropdown)
  listPublishedTests = asyncHandler(async (_req, res) => {
    const tests = await prisma.evaluationTest.findMany({
      where: { isPublished: true, purpose: 'HIRING' },
      select: { id: true, name: true, duration: true, passingPercent: true, maxAttempts: true },
      orderBy: { name: 'asc' },
    });
    res.json(tests);
  });

  // Assign a test as an interview round
  assignTestToApplication = asyncHandler(async (req, res) => {
    const applicationId = Number(req.params.id);
    const { testId, testDate, deadlineDate, assignedBy } = req.body || {};

    if (!testId) return res.status(400).json({ error: 'testId is required' });

    // ── Validate test/deadline dates ────────────────────────────────
    const now = new Date();
    let parsedTestDate: Date | null = null;
    let parsedDeadline: Date | null = null;
    if (testDate) {
      parsedTestDate = new Date(testDate);
      if (isNaN(parsedTestDate.getTime())) {
        return res.status(400).json({ error: 'Invalid testDate' });
      }
      if (parsedTestDate < new Date(now.getTime() - 5 * 60 * 1000)) {
        return res.status(400).json({ error: 'testDate cannot be in the past' });
      }
    }
    if (deadlineDate) {
      parsedDeadline = new Date(deadlineDate);
      if (isNaN(parsedDeadline.getTime())) {
        return res.status(400).json({ error: 'Invalid deadlineDate' });
      }
      if (parsedDeadline < now) {
        return res.status(400).json({ error: 'deadlineDate cannot be in the past' });
      }
      if (parsedTestDate && parsedDeadline < parsedTestDate) {
        return res.status(400).json({ error: 'deadlineDate must be on/after testDate' });
      }
    }

    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      include: { candidate: true },
    });
    if (!app) return res.status(404).json({ error: 'Application not found' });

    // Which configured round this test is, so the progress view can match it
    // and the next round unlocks when the test is done.
    const testRound = await prisma.jobInterviewRound.findFirst({
      where: { jobId: app.jobId, type: 'TEST' },
      orderBy: { seq: 'asc' },
      select: { seq: true, name: true },
    });

    // Same rule as scheduling an interview: a round may be run ahead of its
    // turn, but the reason goes on the record.
    if (testRound) {
      const progress = await computeApplicationRounds(applicationId);
      const expected = progress?.nextSeq;
      if (expected != null && testRound.seq > expected && !String(req.body?.outOfOrderReason || '').trim()) {
        return res.status(400).json({
          error: `${testRound.name} is round ${testRound.seq}, after round ${expected} in this job's sequence. Give a reason to assign it out of order.`,
        });
      }
    }

    // Generate a secure random one-time password for first-time candidates.
    // The plain value is emailed once and never stored in plaintext.
    let plainPasswordForEmail: string | null = null;
    if (!app.candidate.passwordHash) {
      plainPasswordForEmail = generateRandomPassword(10);
      const hash = await bcrypt.hash(plainPasswordForEmail, 10);
      await prisma.candidate.update({
        where: { id: app.candidateId },
        data: { passwordHash: hash },
      });
    }

    const assigned = await prisma.candidateAssignedTest.create({
      data: {
        applicationId,
        candidateId: app.candidateId,
        testId: Number(testId),
        assignedBy: assignedBy || 0, // adjust to your auth
        testDate: parsedTestDate,
        deadlineDate: parsedDeadline,
        status: 'NotStarted',
      },
    });

    // optional: create an Interview round ("Test")
    let interview = null as any;
    if (parsedTestDate) {
      const start = new Date(parsedTestDate);
      const end   = new Date(parsedTestDate);
      // rough end time using test duration if available
      const t = await prisma.evaluationTest.findUnique({ where: { id: Number(testId) }, select: { duration: true } });
      if (t?.duration) end.setMinutes(end.getMinutes() + t.duration);

      interview = await prisma.interview.create({
        data: {
          applicationId,
          stage: testRound?.name || 'Test',
          roundSeq: testRound?.seq ?? null,
          startTime: start,
          endTime: end,
          candidateAssignedTestId: assigned.id,
        },
      });
    }

    // Notify candidate (and surface their login if first-time)
    let mailStatus: "sent" | "failed" | "skipped" = "skipped";
    let mailError: string | undefined;
    if (app.candidate.email) {
      try {
        const test = await prisma.evaluationTest.findUnique({
          where: { id: Number(testId) },
          select: { name: true, duration: true, passingPercent: true },
        });
        await sendCandidateTestMail({
          to: app.candidate.email,
          candidateName: app.candidate.name,
          testName: test?.name ?? 'Assessment',
          duration: test?.duration ?? 0,
          passingPercent: test?.passingPercent ?? 0,
          deadlineDate: parsedDeadline ?? null,
          loginEmail: app.candidate.email,
          // Only sent on first-time assign — null on subsequent assigns
          firstTimePassword: plainPasswordForEmail,
          // Deep link to the test list, with a fallback for deployments that
          // never set CANDIDATE_PORTAL_URL.
          portalUrl: candidatePortalLink('candidate-tests'),
        });
        mailStatus = "sent";
      } catch (e: any) {
        mailStatus = "failed";
        mailError = e?.message || 'email send failed';
        console.error('[assignTestToApplication] candidate email failed:', e);
      }
    }

    res.json({ assigned, interview, mailStatus, mailError });
  });

  // Get all assigned tests for an application
  listApplicationTests = asyncHandler(async (req, res) => {
    const applicationId = Number(req.params.id);
    const rows = await prisma.candidateAssignedTest.findMany({
      where: { applicationId },
      include: { test: { select: { name: true, duration: true, passingPercent: true } } },
      orderBy: { assignedAt: 'desc' },
    });
    res.json(rows);
  });

  // Mark a test as started (increments attempts, sets startedAt)
  startCandidateTest = asyncHandler(async (req, res) => {
    const applicationId = Number(req.params.id);
    const aid = Number(req.params.aid);

    const ct = await prisma.candidateAssignedTest.findFirst({ where: { id: aid, applicationId } });
    if (!ct) return res.status(404).json({ error: 'Assigned test not found' });

    const updated = await prisma.candidateAssignedTest.update({
      where: { id: aid },
      data: { status: 'InProgress', attempts: { increment: 1 }, startedAt: new Date() },
    });
    res.json(updated);
  });

  // Submit result
  //   submitCandidateTest = asyncHandler(async (req, res) => {
  //     const applicationId = Number(req.params.id);
  //     const aid = Number(req.params.aid);
  //     const { score, response } = req.body || {};

  //     const ct = await prisma.candidateAssignedTest.findFirst({ where: { id: aid, applicationId } });
  //     if (!ct) return res.status(404).json({ error: 'Assigned test not found' });

  //     const updated = await prisma.candidateAssignedTest.update({
  //       where: { id: aid },
  //       data: {
  //         status: 'Completed',
  //         completedAt: new Date(),
  //         score: typeof score === 'number' ? score : null,
  //         response: response ?? null,
  //       },
  //     });
  //     res.json(updated);
  //   });
  // ===== Catalog for candidate's "My Assigned Tests" page =====
  /** GET /candidate/:candidateId/tests  OR  /applications/:id/tests (if you prefer appId) */
  /**
   * GET /recruiting/candidate/:candidateId/offers
   * The candidate's own offers (one per application that has one), for the
   * candidate portal. Scoped to the logged-in candidate.
   */
  getCandidateOffers = asyncHandler(async (req, res) => {
    const candidateId = Number(req.params.candidateId);
    if (!Number.isFinite(candidateId)) return bad(res, 'candidateId is required');
    // A candidate may only read their own offers; among employees, only
    // recruiter-capable staff may read anyone's. (Previously every employee
    // token skipped this check entirely — same hole as the sign/decline one.)
    if (!candidateMayActOnOffer(req, res, candidateId)) return;

    const apps = await prisma.application.findMany({
      where: { candidateId },
      include: {
        offer: true,
        job: { include: { department: { select: { name: true } } } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const out = apps
      .filter((a) => a.offer)
      .map((a) => ({
        applicationId: a.id,
        // Candidate portal: department is its own field, and the opening type is internal.
        jobTitle: designationFromJobTitle(a.job.title, a.job.department?.name),
        departmentName: a.job.department?.name ?? null,
        offer: a.offer,
      }));
    res.json(out);
  });

  getCandidateAssignedTests = asyncHandler(async (req, res) => {
    const candidateId = Number(req.params.candidateId);
    // Pull `maxAttempts` in the same SELECT so we don't need a second query per row
    const rows = await prisma.candidateAssignedTest.findMany({
      where: { candidateId },
      include: {
        test: {
          select: {
            id: true, name: true, duration: true, passingPercent: true,
            randomization: true, maxAttempts: true,
          },
        },
      },
      orderBy: { assignedAt: 'desc' },
    });

    const out = rows.map((r) => ({
      ...r,
      canStart:
        (r.test?.maxAttempts ?? 1) > (r.attempts ?? 0) &&
        r.status !== 'Completed' &&
        r.status !== 'Cancelled',
    }));
    res.json(out);
  });

  // ===== Test to take: deliver questions safely (no answers) =====
  /** GET /candidate/tests/:assignedId */
  getAssignedTestDetail = asyncHandler(async (req, res) => {
    const aid = Number(req.params.assignedId);

    const assigned = await prisma.candidateAssignedTest.findUnique({
      where: { id: aid },
      include: {
        test: true, // only pull test, we’ll fetch questions separately
      },
    });
    if (!assigned) return res.status(404).json({ error: 'Assigned test not found' });

    // ✅ Fetch questions via QuestionBank
    const questions = await prisma.question.findMany({
      where: { questionBankId: assigned.test.questionBankId },
      include: { options: true },
    });

    // sanitize output
    const q = questions.map(q => ({
      id: q.id,
      text: q.text,
      type: q.type,
      weight: q.weight,
      options: q.options.map(o => ({ id: o.id, text: o.text })),
    }));

    res.json({
      assignedId: assigned.id,
      testId: assigned.test.id,
      name: assigned.test.name,
      duration: assigned.test.duration,
      maxAttempts: assigned.test.maxAttempts,
      passingPercent: assigned.test.passingPercent,
      questions: q,
    });
  });

  // ===== Start (attempt counter + startedAt) =====
  /** POST /candidate/tests/:assignedId/start */
  startCandidateAssignedTest = asyncHandler(async (req, res) => {
    const aid = Number(req.params.assignedId);
    const current = await prisma.candidateAssignedTest.findUnique({ where: { id: aid } });
    if (!current) return res.status(404).json({ error: 'Assigned test not found' });

    const test = await prisma.evaluationTest.findUnique({ where: { id: current.testId }, select: { maxAttempts: true } });
    const maxAttempts = test?.maxAttempts ?? 1;
    if ((current.attempts ?? 0) >= maxAttempts) {
      return res.status(400).json({ error: 'Max attempts reached' });
    }

    const updated = await prisma.candidateAssignedTest.update({
      where: { id: aid },
      data: { status: 'InProgress', attempts: { increment: 1 }, startedAt: new Date() },
    });
    res.json(updated);
  });
  /** POST /candidate/tests/:assignedId/submit  { answers: [{questionId, answer}] } */
  submitCandidateAssignedTest = asyncHandler(async (req, res) => {
    const aid = Number(req.params.assignedId);
    const { answers } = req.body || [];

    const assigned = await prisma.candidateAssignedTest.findUnique({
      where: { id: aid },
      include: {
        application: { include: { job: true, candidate: true } },
        test: true,
      },
    });
    if (!assigned) return res.status(404).json({ error: 'Assigned test not found' });

    // Reject submission past the deadline (small grace window for clock skew)
    if (assigned.deadlineDate && new Date() > new Date(assigned.deadlineDate.getTime() + 5 * 60 * 1000)) {
      return res.status(400).json({
        error: 'Submission window has closed',
        deadline: assigned.deadlineDate,
      });
    }

    // Block resubmission once already completed
    if (assigned.status === 'Completed') {
      return res.status(400).json({ error: 'This test has already been submitted' });
    }

    // --- score MCQs ---
    // Questions come from the test's bank — the same set the candidate was
    // shown by getAssignedTestDetail. The test.questions relation is keyed on
    // Question.evaluationTestId, which nothing in the app has ever set (0 of 57
    // rows), so scoring over it made totalWeight 0 and every submission 0%.
    const questions = await prisma.question.findMany({
      where: { questionBankId: assigned.test.questionBankId },
      include: { options: true },
    });

    const ansMap = new Map<number, any>();
    for (const a of answers || []) ansMap.set(Number(a.questionId), a.answer);

    let totalWeight = 0, earned = 0;
    for (const q of questions) {
      const w = q.weight ?? 1;
      totalWeight += w;
      if ((q.type || '').toUpperCase() === 'MCQ') {
        // The option flags are the source of truth. correctAnswerIds is never
        // written by the question editor, and where it is set it holds stale
        // ids — grading against it marked correct answers wrong.
        const correct = q.options.filter(o => o.isCorrect).map(o => o.id).sort((a, b) => a - b);
        const given = (Array.isArray(ansMap.get(q.id)) ? ansMap.get(q.id) : [ansMap.get(q.id)])
          .filter((x: any) => x != null).map((x: any) => Number(x)).sort((a: number, b: number) => a - b);
        const ok = correct.length === given.length && correct.every((v, i) => v === given[i]);
        if (ok) earned += w;
      }
      // Descriptive answers earn nothing until the evaluator marks them
      // (POST /candidate/tests/:assignedId/evaluate recomputes this score).
    }
    const percent = totalWeight ? Math.round((earned / totalWeight) * 100) : 0;

    // A paper with nothing to mark by hand is evaluated the moment it is
    // submitted, so it goes straight to "awaiting HR decision" instead of
    // waiting for marks that will never come.
    const needsManualMarking = questions.some((q) => (q.type || '').toUpperCase() !== 'MCQ');

    // Persist results — NO app status change here
    const updated = await prisma.candidateAssignedTest.update({
      where: { id: aid },
      data: {
        status: 'Completed',
        completedAt: new Date(),
        score: percent,
        response: JSON.stringify(answers ?? []),
        // reset/clear any prior evaluation + review
        evaluatedBy: null, evaluatedAt: needsManualMarking ? null : new Date(),
        reviewedAt: null, reviewedBy: null, reviewDecision: null, reviewNote: null,
      },
      include: { application: true },
    });

    // // Optional: add an "audit" interview row with pending review
    // await prisma.interview.create({
    //   data: {
    //     applicationId: updated.applicationId,
    //     stage: 'Test — Submitted',
    //     startTime: updated.startedAt ?? new Date(),
    //     endTime: new Date(),
    //     result: 'Pending review',
    //   },
    // }).catch(() => { });

    // Notify HR / job owner to review
    const hrUserId = assigned.application.job.createdBy ?? 0;
    // await prisma.notification.create({
    //   data: { employeeId: hrUserId, message: `Test submitted by ${assigned.application.candidate.name} — review needed`, channel: 'PUSH' as any }
    // }).catch(()=>{});

    // (Optional) candidate “thanks” mail
    // await sendEmail(assigned.application.candidate.email, `We received your ${assigned.test.name}`, `Thanks! Our team will review it.`);

    res.json({ ok: true, score: percent });
  });
  /**
   * GET /candidate/tests/:assignedId/overview
   *
   * The evaluator's view of one candidate's submission: every question with
   * what the candidate wrote (or picked) beside the reference answer. MCQs are
   * already graded; descriptive answers are not graded here and never compared
   * to the reference — a written answer won't match it, so HR scores them by
   * hand through /evaluate below.
   *
   * Deliberately mirrors getAssignedTestOverview (the employee equivalent) so
   * the two review dialogs stay interchangeable.
   */
  getCandidateTestOverview = asyncHandler(async (req, res) => {
    const aid = Number(req.params.assignedId);

    const assigned = await prisma.candidateAssignedTest.findUnique({ where: { id: aid } });
    if (!assigned) return res.status(404).json({ error: 'Assigned test not found' });

    const access = await candidateTestAccess((req as any).user, assigned.applicationId);
    if (!access.canMark) {
      return res.status(403).json({
        error: 'Only HR, the head of this job\'s department, or a panel member for this candidate can open the evaluation',
      });
    }

    const [test, application] = await Promise.all([
      prisma.evaluationTest.findUnique({
        where: { id: assigned.testId },
        select: { id: true, name: true, questionBankId: true, passingPercent: true },
      }),
      // Fetched separately: rows outlive a deleted application (see
      // listCandidateAssignedTests) and a required relation would throw.
      prisma.application.findUnique({
        where: { id: assigned.applicationId },
        select: { id: true, candidate: { select: { name: true, email: true } }, job: { select: { title: true } } },
      }),
    ]);
    if (!test) return res.status(404).json({ error: 'Test not found' });

    const questions = await prisma.question.findMany({
      where: { questionBankId: test.questionBankId },
      include: { options: true },
      orderBy: { id: 'asc' },
    });

    let answers: any[] = [];
    try {
      const parsed = assigned.response ? JSON.parse(assigned.response) : [];
      if (Array.isArray(parsed)) answers = parsed;
    } catch {
      // A malformed blob shouldn't hide the questions — show them unanswered.
      answers = [];
    }
    const byQuestion = new Map<number, any>(answers.map((a) => [Number(a.questionId), a]));

    let correct = 0, wrong = 0, unanswered = 0, autoGradable = 0, pendingManual = 0;

    const rows = questions.map((q, idx) => {
      const given = byQuestion.get(q.id);
      const type = (q.type || '').toUpperCase(); // 'MCQ' | 'DESCRIPTIVE'
      const correctIds = q.options.filter((o) => o.isCorrect).map((o) => o.id).sort((a, b) => a - b);

      const selectedIds: number[] = Array.isArray(given?.answer)
        ? given.answer.map(Number).sort((a: number, b: number) => a - b)
        : [];
      const writtenAnswer = !Array.isArray(given?.answer) ? (given?.answer ?? '') : '';

      let isCorrect: boolean | null = null;
      if (type === 'MCQ') {
        autoGradable++;
        if (!selectedIds.length) {
          unanswered++;
          isCorrect = false;
        } else {
          isCorrect = JSON.stringify(selectedIds) === JSON.stringify(correctIds);
          isCorrect ? correct++ : wrong++;
        }
      } else if (given?.manualScore === null || given?.manualScore === undefined) {
        pendingManual++;
      }

      return {
        no: idx + 1,
        questionId: q.id,
        text: q.text,
        weight: q.weight,
        type,
        // What the candidate gave
        selectedOptionIds: selectedIds,
        selectedOptionTexts: q.options.filter((o) => selectedIds.includes(o.id)).map((o) => o.text),
        rawAnswer: writtenAnswer,
        fileUrl: given?.fileUrl ?? null,
        // The reference, for the evaluator to read against it
        correctOptionIds: correctIds,
        correctOptionTexts: q.options.filter((o) => correctIds.includes(o.id)).map((o) => o.text),
        modelAnswer: q.modelAnswer ?? null,
        isCorrect, // null for descriptive — scored by hand
        manualScore: given?.manualScore ?? null,
        remarks: given?.remarks ?? null,
        markedBy: given?.markedBy ?? null,
        markedAt: given?.markedAt ?? null,
      };
    });

    // Resolve the two people the dialog names: whoever marked the written
    // answers and whoever took the PASS/FAIL decision.
    const staffIds = [assigned.evaluatedBy, assigned.reviewedBy].filter(
      (id): id is number => typeof id === 'number' && id > 0,
    );
    const staff = staffIds.length
      ? await prisma.employee.findMany({
          where: { id: { in: [...new Set(staffIds)] } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const nameOf = (id: number | null) => {
      const e = staff.find((s) => s.id === id);
      return e ? `${e.firstName} ${e.lastName}`.trim() : null;
    };

    res.json({
      assignedId: assigned.id,
      applicationId: assigned.applicationId,
      candidateName: application?.candidate?.name ?? '',
      candidateEmail: application?.candidate?.email ?? '',
      jobTitle: application?.job?.title ?? '',
      testId: test.id,
      testName: test.name,
      passingPercent: test.passingPercent,
      status: assigned.status,
      score: assigned.score,
      attempts: assigned.attempts,
      startedAt: assigned.startedAt,
      completedAt: assigned.completedAt,
      timeTakenSec:
        assigned.startedAt && assigned.completedAt
          ? Math.max(0, Math.round((assigned.completedAt.getTime() - assigned.startedAt.getTime()) / 1000))
          : null,
      evaluatedBy: assigned.evaluatedBy,
      evaluatedByName: nameOf(assigned.evaluatedBy),
      evaluatedAt: assigned.evaluatedAt,
      reviewDecision: assigned.reviewDecision,
      reviewNote: assigned.reviewNote,
      reviewedAt: assigned.reviewedAt,
      reviewedByName: nameOf(assigned.reviewedBy),
      // What this viewer is allowed to do, so the dialog doesn't have to
      // duplicate the role rules.
      viewer: { canMark: access.canMark, canDecide: access.canDecide },
      hasAnswers: answers.length > 0,
      totals: { total: questions.length, autoGradable, correct, wrong, unanswered, pendingManual },
      rows,
    });
  });

  /**
   * POST /candidate/tests/:assignedId/evaluate
   *   { evaluations: [{ questionId, manualScore, remarks? }] }
   *
   * Saves the evaluator's marks for descriptive answers and recomputes the
   * score. Submission only ever scored the MCQs while still counting every
   * question's weight in the total, so a test with a descriptive question
   * could never exceed its MCQ share until this ran.
   */
  evaluateCandidateTest = asyncHandler(async (req, res) => {
    const aid = Number(req.params.assignedId);
    const { evaluations } = req.body || {};
    if (!Array.isArray(evaluations) || !evaluations.length) {
      return res.status(400).json({ error: 'evaluations[] is required' });
    }

    const assigned = await prisma.candidateAssignedTest.findUnique({ where: { id: aid } });
    if (!assigned) return res.status(404).json({ error: 'Assigned test not found' });

    const access = await candidateTestAccess((req as any).user, assigned.applicationId);
    if (!access.canMark) {
      return res.status(403).json({
        error: 'Only HR, the head of this job\'s department, or a panel member for this candidate can mark this test',
      });
    }
    // The marker is whoever is logged in — never a value the client sends.
    const markerId = Number((req as any).user?.empId) || null;

    const test = await prisma.evaluationTest.findUnique({
      where: { id: assigned.testId },
      select: { questionBankId: true, passingPercent: true },
    });
    if (!test) return res.status(404).json({ error: 'Test not found' });

    const questions = await prisma.question.findMany({
      where: { questionBankId: test.questionBankId },
      include: { options: true },
    });
    const questionById = new Map(questions.map((q) => [q.id, q]));

    let answers: any[] = [];
    try {
      const parsed = assigned.response ? JSON.parse(assigned.response) : [];
      if (Array.isArray(parsed)) answers = parsed;
    } catch {
      answers = [];
    }

    // Merge the marks in, creating an entry for a question the candidate left
    // blank (an unanswered descriptive still needs a recorded zero).
    const rejected: { questionId: number; reason: string }[] = [];
    for (const e of evaluations) {
      const questionId = Number(e?.questionId);
      const q = questionById.get(questionId);
      if (!q) {
        rejected.push({ questionId, reason: 'not a question on this test' });
        continue;
      }
      if ((q.type || '').toUpperCase() === 'MCQ') {
        rejected.push({ questionId, reason: 'MCQ is graded automatically' });
        continue;
      }
      const max = q.weight ?? 1;
      const raw = Number(e?.manualScore);
      if (!Number.isFinite(raw) || raw < 0 || raw > max) {
        rejected.push({ questionId, reason: `manualScore must be between 0 and ${max}` });
        continue;
      }

      const markedAt = new Date().toISOString();
      const existing = answers.find((a) => Number(a.questionId) === questionId);
      if (existing) {
        existing.manualScore = raw;
        existing.remarks = e?.remarks ?? null;
        existing.markedBy = markerId;
        existing.markedAt = markedAt;
      } else {
        answers.push({
          questionId, answer: '', manualScore: raw,
          remarks: e?.remarks ?? null, markedBy: markerId, markedAt,
        });
      }
    }
    if (rejected.length === evaluations.length) {
      return res.status(400).json({ error: 'No usable evaluations', rejected });
    }

    // Recompute: MCQ marks earned automatically + the marks just given.
    const byQuestion = new Map<number, any>(answers.map((a) => [Number(a.questionId), a]));
    let totalWeight = 0, earned = 0;
    for (const q of questions) {
      const w = q.weight ?? 1;
      totalWeight += w;
      const given = byQuestion.get(q.id);
      if ((q.type || '').toUpperCase() === 'MCQ') {
        const correctIds = q.options.filter((o) => o.isCorrect).map((o) => o.id).sort((a, b) => a - b);
        const selected = Array.isArray(given?.answer)
          ? given.answer.map(Number).sort((a: number, b: number) => a - b)
          : [];
        if (selected.length && JSON.stringify(selected) === JSON.stringify(correctIds)) earned += w;
      } else if (typeof given?.manualScore === 'number') {
        earned += given.manualScore;
      }
    }
    const percent = totalWeight ? Math.round((earned / totalWeight) * 100) : 0;

    const updated = await prisma.candidateAssignedTest.update({
      where: { id: aid },
      data: {
        response: JSON.stringify(answers),
        score: percent,
        evaluatedBy: markerId,
        evaluatedAt: new Date(),
      },
      select: { id: true, score: true, evaluatedAt: true },
    });

    res.json({
      ok: true,
      score: updated.score,
      evaluatedAt: updated.evaluatedAt,
      earned,
      totalWeight,
      // The decision stays HR's explicit call — this only reports where the
      // recomputed score sits against the pass mark.
      meetsPassMark: test.passingPercent === null ? null : percent >= test.passingPercent,
      rejected,
    });
  });

  /** POST /applications/:id/tests/:aid/review  { decision:'PASS'|'FAIL', note?:string } */
  reviewCandidateTest = asyncHandler(async (req, res) => {
    const applicationId = Number(req.params.id);
    const aid = Number(req.params.aid);
    const { decision, note } = req.body || {};
    if (!['PASS', 'FAIL'].includes(decision)) return res.status(400).json({ error: 'decision must be PASS or FAIL' });

    // Only HR decides, and the decision is attributed to whoever is logged in —
    // `reviewedBy` used to be read from the request body and defaulted to 0, so
    // the record never said who passed or failed the candidate.
    const access = await candidateTestAccess((req as any).user, applicationId);
    if (!access.canDecide) {
      return res.status(403).json({ error: 'Only HR can set the PASS / FAIL decision on a test' });
    }
    const reviewerId = Number((req as any).user?.empId) || null;

    const updated = await prisma.candidateAssignedTest.update({
      where: { id: aid },
      data: {
        reviewedBy: reviewerId,
        reviewedAt: new Date(),
        reviewDecision: decision,
        reviewNote: note ?? null,
      },
      include: {
        application: { include: { candidate: true, job: true } },
        test: true,
      },
    });

    // Notify candidate of decision
    try {
      //   await prisma.notification.create({
      //     data: {
      //       employeeId: updated.application.job.createdBy ?? 0,
      //       message: `You marked ${updated.application.candidate.name}'s test as ${decision}`,
      //       channel: 'PUSH' as any
      //     }
      //   });
      // await sendEmail(updated.application.candidate.email, `Your ${updated.test.name} review`, decision==='PASS'?'You passed review.':'Thanks, not shortlisted this time.');
    } catch { }

    res.json({ ok: true });
  });
  /** GET /tests/review-queue?dept=&jobId= */
  getTestReviewQueue = asyncHandler(async (req, res) => {
    const { jobId } = req.query || {};
    const where: any = { status: 'Completed', reviewedAt: null };
    if (jobId) where.application = { jobId: Number(jobId) };

    const rows = await prisma.candidateAssignedTest.findMany({
      where,
      include: {
        application: { include: { candidate: true, job: true } },
        test: { select: { name: true, duration: true } },
      },
      orderBy: { completedAt: 'desc' },
      take: 100,
    });
    res.json(rows);
  });

  /**
   * GET /tests/assigned — every candidate test assignment, newest first.
   *
   * The Assigned Tests screen listed EMPLOYEE assignments only; a candidate's
   * test was visible solely inside their own interview row, so nobody could
   * see who had been assigned what. Filters: status, jobId, q (candidate name
   * / email / test name).
   */
  listCandidateAssignedTests = asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize ?? 20)));
    const { status, jobId, q } = req.query as Record<string, string | undefined>;

    const where: any = {};

    // Not recruiter-only: a department head or panel member has to reach the
    // Evaluate button somehow, and this list is the only way in. They see the
    // candidates they are allowed to mark — their departments' jobs, plus the
    // ones they sit on a panel for — and nobody else's.
    const user = (req as any).user;
    if (!isRecruiterCapable(user)) {
      const employeeId = Number(user?.empId);
      if (!Number.isFinite(employeeId) || employeeId <= 0) {
        return res.status(403).json({ error: 'Not allowed to view candidate tests' });
      }
      const [departmentIds, panelled] = await Promise.all([
        headedDepartmentIds(employeeId),
        prisma.interviewPanelMember.findMany({
          where: { employeeId },
          select: { interview: { select: { applicationId: true } } },
        }),
      ]);
      const panelApplicationIds = panelled.map((p) => p.interview.applicationId);

      if (!departmentIds.length && !panelApplicationIds.length) {
        return res.json({ data: [], total: 0, page, pageSize, totalPages: 0 });
      }
      // AND, not OR: the search filter below owns `where.OR`, and the scope
      // must survive alongside it rather than be replaced by it.
      where.AND = [{
        OR: [
          ...(departmentIds.length ? [{ application: { job: { departmentId: { in: departmentIds } } } }] : []),
          ...(panelApplicationIds.length ? [{ applicationId: { in: [...new Set(panelApplicationIds)] } }] : []),
        ],
      }];
    }

    if (status) where.status = status;
    if (jobId) where.application = { jobId: Number(jobId) };
    if (q && q.trim()) {
      const term = q.trim();
      where.OR = [
        { application: { candidate: { name: { contains: term } } } },
        { application: { candidate: { email: { contains: term } } } },
        { test: { name: { contains: term } } },
      ];
    }

    const [rows, total] = await Promise.all([
      prisma.candidateAssignedTest.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
      }),
      prisma.candidateAssignedTest.count({ where }),
    ]);

    // Application and test are fetched separately rather than `include`d: both
    // relations are required in the schema, but rows survive their application
    // being deleted (2 such rows exist in dev), and Prisma refuses to return a
    // required relation as null — that one bad row would 500 the whole list.
    const [applications, tests] = await Promise.all([
      prisma.application.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.applicationId))] } },
        select: {
          id: true,
          status: true,
          candidate: { select: { id: true, name: true, email: true, phone: true } },
          job: { select: { id: true, title: true, department: { select: { name: true } } } },
        },
      }),
      prisma.evaluationTest.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.testId))] } },
        select: { id: true, name: true, duration: true, passingPercent: true },
      }),
    ]);
    const appById = new Map(applications.map((a) => [a.id, a]));
    const testById = new Map(tests.map((t) => [t.id, t]));

    // Names for the two people the Result column credits.
    const staffIds = [...new Set(rows.flatMap((r) => [r.evaluatedBy, r.reviewedBy]))]
      .filter((id): id is number => typeof id === 'number' && id > 0);
    const staff = staffIds.length
      ? await prisma.employee.findMany({
          where: { id: { in: staffIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const nameOf = (id: number | null) => {
      const e = staff.find((s) => s.id === id);
      return e ? `${e.firstName} ${e.lastName}`.trim() : null;
    };

    // Flattened for the table — the screen shouldn't dig through three levels
    // of relation to show a candidate's name.
    const data = rows.map((r) => {
      const app = appById.get(r.applicationId);
      const test = testById.get(r.testId);
      return {
      id: r.id,
      applicationId: r.applicationId,
      candidateId: r.candidateId,
      candidateName: app?.candidate?.name ?? '',
      candidateEmail: app?.candidate?.email ?? '',
      candidatePhone: app?.candidate?.phone ?? '',
      jobId: app?.job?.id ?? null,
      jobTitle: app?.job?.title ?? '',
      department: app?.job?.department?.name ?? '',
      applicationStatus: app?.status ?? null,
      testId: r.testId,
      testName: test?.name ?? '',
      duration: test?.duration ?? null,
      passingPercent: test?.passingPercent ?? null,
      status: r.status,
      attempts: r.attempts,
      score: r.score,
      assignedAt: r.assignedAt,
      testDate: r.testDate,
      deadlineDate: r.deadlineDate,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
      evaluatedAt: r.evaluatedAt,
      evaluatedByName: nameOf(r.evaluatedBy),
      reviewDecision: r.reviewDecision,
      reviewedAt: r.reviewedAt,
      reviewedByName: nameOf(r.reviewedBy),
      };
    });

    res.json({ data, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
  });

  getApplicationSummary = asyncHandler(async (req, res) => {
    try {
      const app = await prisma.application.findUnique({
        where: { id: Number(req.params.id) },
        include: {
          candidate: true,
          job: true,
          interviews: {
            include: {
              InterviewFeedback: true,
              InterviewHRReview: true,
            },
            orderBy: { startTime: 'asc' },
          },
          CandidateAssignedTest: {
            include: { test: true },
          },
          offer: true,
        },
      });

      if (!app) {
        return res.status(404).json({ error: 'Application not found' });
      }

      res.json(app);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load application summary' });
    }
  });
}

// POST /api/interviews/:id/feedback
export const upsertFeedback = asyncHandler(async (req, res) => {
  const interviewId = Number(req.params.id);

  // NEW: take panelId from the client (e.g., from localStorage on the frontend)
  const panelId = Number(req.body.panelId);
  if (!Number.isFinite(panelId)) {
    return bad(res, 'panelId (number) is required', 400);
  }

  const {
    name, designation, jobSkills, jobKnowledge, attitude, communication,
    notes, signature, submit
  } = req.body;

  // Fetch interview & authorize: panelId must belong to this interview
  const itv = await prisma.interview.findUnique({
    where: { id: interviewId },
    include: {
      panel: { select: { employeeId: true } },
      application: { include: { candidate: true } },
    },
  });
  if (!itv) return bad(res, 'Interview not found', 404);

  // Read panel via junction-first helper (falls back to legacy CSV automatically)
  const allowedPanelIds = readInterviewPanelIds(itv);

  if (!allowedPanelIds.includes(panelId)) {
    return bad(res, 'Not in panel', 403);
  }

  // A SUBMITTED evaluation stays editable while the interview is still running
  // (panellists often submit mid-interview and then want to adjust a score).
  // Once the interview has ENDED it is final — view only. A DRAFT, or feedback
  // that was never submitted, always stays open so overdue feedback can still
  // be collected after the fact.
  const existingFb = await prisma.interviewFeedback.findUnique({
    where: { interviewId_panelUserId: { interviewId, panelUserId: panelId } },
    select: { status: true },
  });
  const interviewEnded = new Date() >= new Date(itv.endTime);
  if (existingFb?.status === 'SUBMITTED' && interviewEnded) {
    return bad(res, 'This interview has ended — your submitted feedback can no longer be changed.', 409);
  }

  // OPTIONAL: also require the logged-in user to match the chosen panel slot.
  // If you want to allow HR to submit on behalf of panelists, remove this.
  // if (req.user.id !== panelId) return bad(res, 'Cannot submit for another panelist', 403);

  // Compute average from provided scores. A question left null is "not
  // applicable" for this candidate and is left out of the average entirely.
  const scores = [jobSkills, jobKnowledge, attitude, communication]
    .map(n => (typeof n === 'number' ? n : null))
    .filter((n): n is number => n != null);
  if (submit && !scores.length) {
    return bad(res, 'Rate at least one question before submitting. Questions that don\'t apply can be left as N/A.', 400);
  }
  const average = scores.length
    ? +(scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1)
    : null;

  const status = submit ? 'SUBMITTED' : 'DRAFT';

  const fb = await prisma.interviewFeedback.upsert({
    where: { interviewId_panelUserId: { interviewId, panelUserId: panelId } }, // <-- use panelId
    update: {
      name, designation, jobSkills, jobKnowledge, attitude, communication,
      average, notes, signature,
      status,
      submittedAt: submit ? new Date() : null,
    },
    create: {
      interviewId,
      panelUserId: panelId, // <-- use panelId
      name, designation,
      jobSkills, jobKnowledge, attitude, communication,
      average, notes, signature,
      status,
      submittedAt: submit ? new Date() : null,
    },
  });

  if (submit) {
    const candidateName = itv.application?.candidate?.name || 'Candidate';

    // get panel member name from Employee
    const panelEmp = await prisma.employee.findUnique({
      where: { id: panelId },
      select: { firstName: true, lastName: true }
    });

    const panelName = panelEmp
      ? `${panelEmp.firstName} ${panelEmp.lastName}`
      : name || `Panel #${panelId}`;

    // fetch HR employees
    const hrUsers = await prisma.employee.findMany({
      where: {
        departmentId: RECRUITING_DEFAULTS.hrDepartmentId,
        roleId: RECRUITING_DEFAULTS.defaultHrRoleId,
        employmentStatus: 'ACTIVE'
      },
      select: { id: true }
    });

    const hrIds = hrUsers.map(u => u.id);

    if (hrIds.length) {
      for (const hrId of hrIds) {
        await createNotification(
          hrId,
          `${panelName} submitted interview feedback for ${candidateName}.`
        );
      }
    }
  }

  res.json(fb);
});
/**
 * Generate the next employee code (e.g. EMP015).
 *
 * Race-safe: must be called inside a Prisma transaction. Reads + retry-creates
 * within the same transaction client so two parallel hires can't produce
 * duplicate codes. On unique-key violation (P2002) we re-read max and bump.
 */
/**
 * Cron-callable: mark unsigned offers as EXPIRED once their `proposedJoinAt`
 * has passed. Safe to call repeatedly. Returns the number of expired rows.
 *
 * Wire this up in your scheduler (e.g. node-cron) to run daily:
 *
 *   import cron from "node-cron";
 *   import { expireStaleOffers } from "./api/recruiting/recruiting.controller";
 *   cron.schedule("0 2 * * *", () => expireStaleOffers().catch(console.error));
 */
export async function expireStaleOffers(): Promise<{ expired: number; released: number }> {
  const now = new Date();

  // Eligible: SENT or VIEWED (not yet signed/declined/withdrawn) AND the
  // acceptance deadline has passed. This used to key off `proposedJoinAt`, the
  // JOINING date — so an offer with a distant start stayed acceptable for
  // months, and one with no start date never expired at all. `validUntil` is
  // always set on send, so neither hole remains.
  const due = await prisma.offer.findMany({
    where: {
      status: { in: [OfferStatus.SENT, OfferStatus.VIEWED] },
      validUntil: { not: null, lt: now },
    },
    select: { id: true, applicationId: true, application: { select: { status: true } } },
  });
  if (!due.length) return { expired: 0, released: 0 };

  let expired = 0;
  let released = 0;

  for (const offer of due) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.offer.update({ where: { id: offer.id }, data: { status: OfferStatus.EXPIRED } });
        // Release the application too, so it stops being counted as "awaiting
        // candidate response" behind an offer that is no longer live.
        await syncApplicationToDeadOffer(
          tx,
          offer,
          'OFFER_EXPIRED',
          `Offer #${offer.id} expired automatically (acceptance deadline passed)`,
          null, // system action — no acting employee
        );
      });
      expired++;
      if (offer.application?.status === ApplicationStatus.OFFERED) released++;
    } catch (e) {
      console.error(`[expireStaleOffers] offer #${offer.id} failed`, e);
    }
  }

  if (expired > 0) {
    console.log(`[expireStaleOffers] expired ${expired} stale offer(s), released ${released} application(s)`);
  }
  return { expired, released };
}

/**
 * Remind panel members who still owe interview feedback past its due date.
 * An interview is "chaseable" when it has already happened (startTime in the
 * past), is not cancelled, and has a feedbackDue that has elapsed. For each,
 * we notify every panel member who has NOT submitted (status !== SUBMITTED).
 * Idempotent to run daily — it keeps nudging until feedback lands.
 */
export async function remindOverdueInterviewFeedback(): Promise<{ interviews: number; reminders: number }> {
  const now = new Date();
  const overdue = await prisma.interview.findMany({
    where: {
      cancelledAt: null,
      startTime: { lt: now },
      feedbackDue: { not: null, lt: now },
    },
    include: {
      panel: { select: { employeeId: true } },
      InterviewFeedback: { select: { panelUserId: true, status: true } },
      application: {
        include: {
          candidate: { select: { name: true } },
          job: { select: { title: true } },
        },
      },
    },
  });

  let reminders = 0;
  let interviewsWithPending = 0;

  for (const itv of overdue) {
    const submitted = new Set(
      itv.InterviewFeedback
        .filter((f) => f.status === 'SUBMITTED')
        .map((f) => f.panelUserId),
    );
    const pendingPanelists = itv.panel
      .map((p) => p.employeeId)
      .filter((empId) => !submitted.has(empId));

    if (!pendingPanelists.length) continue;
    interviewsWithPending++;

    const employees = await prisma.employee.findMany({
      where: { id: { in: pendingPanelists } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });

    const when = new Date(itv.startTime).toLocaleString();
    const inApp =
      `⏰ Feedback overdue: please submit your evaluation for the ${itv.stage} interview ` +
      `with ${itv.application.candidate.name} (${itv.application.job.title}) held on ${when}.`;

    for (const emp of employees) {
      try {
        await createNotification(emp.id, inApp);
        reminders++;
      } catch (e) {
        console.error(`[remindOverdueInterviewFeedback] notify failed for emp ${emp.id}:`, e);
      }
      if (emp.email) {
        try {
          await transporter.sendMail({
            from: config.smtp.from,
            to: emp.email,
            subject: `Interview feedback overdue – ${itv.application.job.title}`,
            text:
              `Hi ${emp.firstName} ${emp.lastName},\n\n` +
              `Your feedback for the ${itv.stage} interview with ${itv.application.candidate.name} ` +
              `(${itv.application.job.title}) held on ${when} is overdue.\n\n` +
              `Please log in and submit your evaluation.\n\nRegards,\nHR Team`,
          });
        } catch (e) {
          console.error(`[remindOverdueInterviewFeedback] email failed for emp ${emp.id}:`, e);
        }
      }
    }
  }

  if (reminders > 0) {
    console.log(`[remindOverdueInterviewFeedback] ${interviewsWithPending} interview(s), ${reminders} reminder(s)`);
  }
  return { interviews: interviewsWithPending, reminders };
}

// ───────────────────────────────────────────────────────────────────
// Recruitment: Consent / References / BGV / Referral-bonus exports
// ───────────────────────────────────────────────────────────────────

/**
 * POST /applications/:id/consent  { type: 'REFERENCES' | 'BGV' | 'BOTH' }
 * Records the candidate's DPDP-Act consent before HR contacts referees /
 * initiates background verification. Idempotent — repeated calls just
 * refresh the timestamp.
 */
export const recordConsent = asyncHandler(async (req: Request, res: Response) => {
  const applicationId = Number(req.params.id);
  const { type } = req.body || {};
  if (!['REFERENCES', 'BGV', 'BOTH'].includes(String(type))) {
    return bad(res, "type must be 'REFERENCES', 'BGV', or 'BOTH'");
  }
  const now = new Date();
  const data: any = {};
  if (type === 'REFERENCES' || type === 'BOTH') data.referencesConsentAt = now;
  if (type === 'BGV'        || type === 'BOTH') data.bgvConsentAt        = now;

  const updated = await prisma.application.update({
    where: { id: applicationId },
    data,
    select: { id: true, referencesConsentAt: true, bgvConsentAt: true },
  } as any);
  res.json(updated);
});

// ─── References ────────────────────────────────────────────────────

/** GET /applications/:id/references */
export const listReferences = asyncHandler(async (req: Request, res: Response) => {
  const applicationId = Number(req.params.id);
  const rows = await (prisma as any).candidateReference.findMany({
    where: { applicationId },
    orderBy: { createdAt: 'asc' },
  });
  res.json(rows);
});

/** POST /applications/:id/references — body matches CandidateReference fields */
export const addReference = asyncHandler(async (req: Request, res: Response) => {
  const applicationId = Number(req.params.id);
  const { refereeName, refereeRelation, refereeCompany, refereeEmail, refereePhone } = req.body || {};
  if (!refereeName)     return bad(res, 'refereeName required');
  if (!refereeRelation) return bad(res, 'refereeRelation required');

  const row = await (prisma as any).candidateReference.create({
    data: {
      applicationId, refereeName, refereeRelation,
      refereeCompany: refereeCompany ?? null,
      refereeEmail:   refereeEmail   ?? null,
      refereePhone:   refereePhone   ?? null,
    },
  });
  res.status(201).json(row);
});

/** PATCH /references/:id — edit referee details (only while PENDING) */
export const updateReference = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const existing = await (prisma as any).candidateReference.findUnique({ where: { id } });
  if (!existing) return bad(res, 'Reference not found', 404);
  if (existing.checkStatus !== 'PENDING') {
    return bad(res, 'Cannot edit referee details after the check has started');
  }
  const { refereeName, refereeRelation, refereeCompany, refereeEmail, refereePhone } = req.body || {};
  const row = await (prisma as any).candidateReference.update({
    where: { id },
    data: {
      ...(refereeName     !== undefined ? { refereeName }     : {}),
      ...(refereeRelation !== undefined ? { refereeRelation } : {}),
      ...(refereeCompany  !== undefined ? { refereeCompany }  : {}),
      ...(refereeEmail    !== undefined ? { refereeEmail }    : {}),
      ...(refereePhone    !== undefined ? { refereePhone }    : {}),
    },
  });
  res.json(row);
});

/** DELETE /references/:id */
export const deleteReference = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  await (prisma as any).candidateReference.delete({ where: { id } });
  res.json({ ok: true });
});

/**
 * POST /references/:id/check  { status, feedback?, rating? }
 * HR records the outcome of contacting the referee.
 */
export const recordReferenceCheck = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { status, feedback, rating } = req.body || {};
  const VALID = ['PENDING', 'IN_PROGRESS', 'DONE', 'UNREACHABLE', 'FLAGGED'];
  if (!VALID.includes(String(status))) return bad(res, `status must be one of ${VALID.join(',')}`);

  const ref: any = await (prisma as any).candidateReference.findUnique({
    where: { id }, include: { application: true },
  });
  if (!ref) return bad(res, 'Reference not found', 404);
  if (!ref.application.referencesConsentAt) {
    return bad(res, 'Candidate consent for reference checks has not been recorded');
  }

  const ratingNum = rating !== undefined && rating !== null && rating !== '' ? Number(rating) : null;
  if (ratingNum !== null && (Number.isNaN(ratingNum) || ratingNum < 1 || ratingNum > 5)) {
    return bad(res, 'rating must be a number 1-5');
  }

  const updated = await (prisma as any).candidateReference.update({
    where: { id },
    data: {
      checkStatus: status,
      feedback: feedback ?? ref.feedback,
      rating:   ratingNum ?? ref.rating,
      checkedBy: actorEmpId(req),
      checkedAt: status === 'PENDING' ? null : new Date(),
    },
  });
  res.json(updated);
});

// ─── Background Verification ───────────────────────────────────────

const DEFAULT_BGV_CHECK_TYPES: string[] = [
  'IDENTITY', 'EDUCATION', 'EMPLOYMENT', 'ADDRESS', 'CRIMINAL',
];

/**
 * POST /applications/:id/bgv  { vendor?, vendorRef?, checkTypes?: string[] }
 * Initiates background verification. Creates the BGV row + a default set of
 * checks (one per type). Idempotent: returns existing BGV if already started.
 */
export const initiateBgv = asyncHandler(async (req: Request, res: Response) => {
  const applicationId = Number(req.params.id);
  const { vendor, vendorRef, checkTypes } = req.body || {};

  const app: any = await prisma.application.findUnique({ where: { id: applicationId } });
  if (!app) return bad(res, 'Application not found', 404);
  if (!app.bgvConsentAt) return bad(res, 'Candidate consent for BGV has not been recorded');

  const existing = await (prisma as any).backgroundVerification.findUnique({
    where: { applicationId },
    include: { checks: true, documents: true },
  });
  if (existing) return res.json(existing);

  const types: string[] = Array.isArray(checkTypes) && checkTypes.length
    ? checkTypes : DEFAULT_BGV_CHECK_TYPES;
  const VALID_TYPES = ['EDUCATION','EMPLOYMENT','CRIMINAL','ADDRESS','IDENTITY','DRUG','REFERENCE','CREDIT'];
  for (const t of types) {
    if (!VALID_TYPES.includes(t)) return bad(res, `Invalid check type ${t}`);
  }

  const bgv = await prisma.$transaction(async (tx) => {
    const row = await (tx as any).backgroundVerification.create({
      data: {
        applicationId,
        status:      'IN_PROGRESS',
        vendor:      vendor      ?? 'Internal HR',
        vendorRef:   vendorRef   ?? null,
        initiatedBy: actorEmpId(req),
        initiatedAt: new Date(),
        checks: { create: types.map((type) => ({ type })) },
      },
      include: { checks: true, documents: true },
    });
    await logApplicationAction(tx, applicationId, 'BGV_INITIATED', {
      note: `BGV started with ${types.length} check(s) [${types.join(', ')}]`,
      performedBy: actorEmpId(req),
    });
    return row;
  });
  res.status(201).json(bgv);
});

/** GET /applications/:id/bgv */
export const getBgv = asyncHandler(async (req: Request, res: Response) => {
  const applicationId = Number(req.params.id);
  const bgv = await (prisma as any).backgroundVerification.findUnique({
    where: { applicationId },
    include: {
      checks:    { orderBy: { type: 'asc' } },
      documents: { orderBy: { receivedAt: 'desc' } },
    },
  });
  if (!bgv) return res.json(null);
  res.json(bgv);
});

/**
 * PATCH /bgv/:bgvId/checks/:checkId  { status, evidenceUrl?, note? }
 * HR updates a single check.
 */
export const updateBgvCheck = asyncHandler(async (req: Request, res: Response) => {
  const bgvId   = Number(req.params.bgvId);
  const checkId = Number(req.params.checkId);
  const { status, evidenceUrl, note } = req.body || {};
  const VALID = ['PENDING','CLEAR','DISCREPANCY','DISCREPANCY_RESOLVED','FAILED','SKIPPED'];
  if (status && !VALID.includes(String(status))) {
    return bad(res, `status must be one of ${VALID.join(',')}`);
  }
  const check: any = await (prisma as any).bgvCheck.findUnique({ where: { id: checkId } });
  if (!check || check.bgvId !== bgvId) return bad(res, 'Check not found', 404);

  const updated = await (prisma as any).bgvCheck.update({
    where: { id: checkId },
    data: {
      ...(status      !== undefined ? { status }      : {}),
      ...(evidenceUrl !== undefined ? { evidenceUrl } : {}),
      ...(note        !== undefined ? { note }        : {}),
    },
  });
  res.json(updated);
});

// Word documents are not accepted as BGV uploads — evidence and reports are
// kept as PDF or images. Both the reported mime type and the extension are
// checked: browsers send application/msword for a .docx renamed to .doc, so
// blocking one form without the other is trivially bypassed.
const WORD_MIME = /^application\/(msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.|vnd\.ms-word)/i;
const WORD_EXT = /\.(docx?|docm|dotx?|dotm)$/i;

/** Error message when `file` is a Word document, else null. */
function wordDocRejection(file: FormidableFile): string | null {
  const mime = file.mimetype || '';
  const name = file.originalFilename || '';
  if (WORD_MIME.test(mime) || WORD_EXT.test(name)) {
    return 'Word documents are not accepted. Upload a PDF or an image instead.';
  }
  return null;
}

/**
 * POST /bgv/:bgvId/checks/:checkId/evidence  (multipart, field: file)
 * Uploads a proof file for one BGV check and stores it as the check's
 * evidenceUrl (local disk under /uploads/bgv). Replaces the paste-a-URL flow.
 */
export const uploadBgvCheckEvidence = asyncHandler(async (req: Request, res: Response) => {
  const bgvId   = Number(req.params.bgvId);
  const checkId = Number(req.params.checkId);
  const check: any = await (prisma as any).bgvCheck.findUnique({ where: { id: checkId } });
  if (!check || check.bgvId !== bgvId) return bad(res, 'Check not found', 404);

  const form = formidable({ multiples: false, maxFileSize: 15 * 1024 * 1024 });
  form.parse(req, async (err, _fields, files) => {
    if (err) {
      console.error('[uploadBgvCheckEvidence] parse error:', err);
      return res.status(400).json({ error: 'File upload failed' });
    }
    try {
      const fileField = files.file as FormidableFile | FormidableFile[] | undefined;
      const file = Array.isArray(fileField) ? fileField[0] : fileField;
      if (!file) return res.status(400).json({ error: 'file is required' });
      const rejected = wordDocRejection(file);
      if (rejected) {
        try { fs.unlinkSync(file.filepath); } catch { /* temp cleanup best-effort */ }
        return res.status(400).json({ error: rejected });
      }

      const safe = (file.originalFilename || 'evidence').replace(/[^\w.\-]+/g, '_');
      const remotePath = `/public_html/bgv/${Date.now()}_${safe}`;
      await saveLocal(file.filepath, remotePath);
      const url = publicUrl(remotePath);
      try { fs.unlinkSync(file.filepath); } catch { /* temp cleanup best-effort */ }

      const updated = await (prisma as any).bgvCheck.update({
        where: { id: checkId },
        data: { evidenceUrl: url },
      });
      res.json(updated);
    } catch (e) {
      console.error('[uploadBgvCheckEvidence] failed:', e);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
});

/**
 * POST /bgv/:id/report  (multipart, field: file)
 * Uploads the consolidated final BGV report and stores it as the BGV's
 * reportUrl. Does NOT finalise — Complete BGV still computes the overall status.
 */
export const uploadBgvReport = asyncHandler(async (req: Request, res: Response) => {
  const bgvId = Number(req.params.id);
  const bgv = await (prisma as any).backgroundVerification.findUnique({ where: { id: bgvId } });
  if (!bgv) return bad(res, 'BGV not found', 404);

  const form = formidable({ multiples: false, maxFileSize: 20 * 1024 * 1024 });
  form.parse(req, async (err, _fields, files) => {
    if (err) {
      console.error('[uploadBgvReport] parse error:', err);
      return res.status(400).json({ error: 'File upload failed' });
    }
    try {
      const fileField = files.file as FormidableFile | FormidableFile[] | undefined;
      const file = Array.isArray(fileField) ? fileField[0] : fileField;
      if (!file) return res.status(400).json({ error: 'file is required' });
      const rejected = wordDocRejection(file);
      if (rejected) {
        try { fs.unlinkSync(file.filepath); } catch { /* temp cleanup best-effort */ }
        return res.status(400).json({ error: rejected });
      }

      const safe = (file.originalFilename || 'bgv-report').replace(/[^\w.\-]+/g, '_');
      const remotePath = `/public_html/bgv/${Date.now()}_${safe}`;
      await saveLocal(file.filepath, remotePath);
      const url = publicUrl(remotePath);
      try { fs.unlinkSync(file.filepath); } catch { /* temp cleanup best-effort */ }

      const updated = await (prisma as any).backgroundVerification.update({
        where: { id: bgvId },
        data: { reportUrl: url },
      });
      res.json(updated);
    } catch (e) {
      console.error('[uploadBgvReport] failed:', e);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
});

/**
 * POST /bgv/:bgvId/checks/:checkId/resolve  { resolutionNote }
 * Marks a DISCREPANCY check as DISCREPANCY_RESOLVED with audit trail.
 */
export const resolveBgvDiscrepancy = asyncHandler(async (req: Request, res: Response) => {
  const bgvId   = Number(req.params.bgvId);
  const checkId = Number(req.params.checkId);
  const { resolutionNote } = req.body || {};
  if (!resolutionNote) return bad(res, 'resolutionNote required');

  const check: any = await (prisma as any).bgvCheck.findUnique({ where: { id: checkId } });
  if (!check || check.bgvId !== bgvId) return bad(res, 'Check not found', 404);
  if (check.status !== 'DISCREPANCY') {
    return bad(res, `Cannot resolve a check in status ${check.status}`);
  }

  const updated = await (prisma as any).bgvCheck.update({
    where: { id: checkId },
    data: {
      status: 'DISCREPANCY_RESOLVED',
      resolutionNote,
      resolvedBy: actorEmpId(req),
      resolvedAt: new Date(),
    },
  });
  res.json(updated);
});

/**
 * POST /bgv/:id/complete  { reportUrl?, overallNote? }
 * Recomputes overall BGV status from individual checks:
 *   - any FAILED       → FAILED
 *   - any DISCREPANCY  → FLAGGED
 *   - all CLEAR/DISCREPANCY_RESOLVED/SKIPPED → CLEAR
 *   - otherwise        → IN_PROGRESS (caller is told to wait)
 */
export const completeBgv = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { reportUrl, overallNote } = req.body || {};
  const bgv: any = await (prisma as any).backgroundVerification.findUnique({
    where: { id }, include: { checks: true },
  });
  if (!bgv) return bad(res, 'BGV not found', 404);

  const statuses: string[] = bgv.checks.map((c: any) => c.status);
  let overall: string;
  if (statuses.includes('FAILED'))            overall = 'FAILED';
  else if (statuses.includes('DISCREPANCY'))  overall = 'FLAGGED';
  else if (statuses.every((s) => s === 'CLEAR' || s === 'DISCREPANCY_RESOLVED' || s === 'SKIPPED')) overall = 'CLEAR';
  else return bad(res, 'Some checks are still PENDING — cannot finalise BGV yet');

  const updated = await prisma.$transaction(async (tx) => {
    const row = await (tx as any).backgroundVerification.update({
      where: { id },
      data: {
        status: overall,
        completedAt: new Date(),
        reportUrl:   reportUrl   ?? bgv.reportUrl,
        overallNote: overallNote ?? bgv.overallNote,
      },
    });
    await logApplicationAction(tx, bgv.applicationId, `BGV_${overall}`, {
      note: overallNote ?? `BGV finalised as ${overall}`,
      performedBy: actorEmpId(req),
    });
    return row;
  });
  res.json(updated);
});

/** POST /bgv/:id/documents  { docType, fileName, fileUrl } */
export const addBgvDocument = asyncHandler(async (req: Request, res: Response) => {
  const bgvId = Number(req.params.id);
  const bgv = await (prisma as any).backgroundVerification.findUnique({ where: { id: bgvId } });
  if (!bgv) return bad(res, 'BGV not found', 404);

  // Multipart: HR uploads the actual file (stored on local disk under /uploads,
  // same path as the résumé). A pasted `fileUrl` is still accepted as a fallback.
  const form = formidable({ multiples: false, maxFileSize: 15 * 1024 * 1024 });
  form.parse(req, async (err, fields, files) => {
    if (err) {
      console.error('[addBgvDocument] parse error:', err);
      return res.status(400).json({ error: 'File upload failed' });
    }
    try {
      const pick = (v: any) => (Array.isArray(v) ? v[0] : v);
      const docType = String(pick(fields.docType) ?? '').trim();
      let fileName = String(pick(fields.fileName) ?? '').trim();
      let fileUrl = String(pick(fields.fileUrl) ?? '').trim();
      if (!docType) return res.status(400).json({ error: 'docType is required' });

      const fileField = files.file as FormidableFile | FormidableFile[] | undefined;
      const file = Array.isArray(fileField) ? fileField[0] : fileField;
      if (file) {
        const rejected = wordDocRejection(file);
        if (rejected) {
          try { fs.unlinkSync(file.filepath); } catch { /* temp cleanup best-effort */ }
          return res.status(400).json({ error: rejected });
        }
        const safe = (file.originalFilename || 'document').replace(/[^\w.\-]+/g, '_');
        const remotePath = `/public_html/bgv/${Date.now()}_${safe}`;
        await saveLocal(file.filepath, remotePath);
        fileUrl = publicUrl(remotePath);
        if (!fileName) fileName = file.originalFilename || safe;
        try { fs.unlinkSync(file.filepath); } catch { /* temp cleanup best-effort */ }
      }

      if (!fileUrl) return res.status(400).json({ error: 'Upload a file, or provide a fileUrl' });
      if (!fileName) fileName = docType;

      const doc = await (prisma as any).bgvDocument.create({
        data: { bgvId, docType, fileName, fileUrl, uploadedBy: actorEmpId(req) },
      });
      res.status(201).json(doc);
    } catch (e) {
      console.error('[addBgvDocument] failed:', e);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
});

/** GET /bgv/:id/documents */
export const listBgvDocuments = asyncHandler(async (req: Request, res: Response) => {
  const bgvId = Number(req.params.id);
  const rows = await (prisma as any).bgvDocument.findMany({
    where: { bgvId }, orderBy: { receivedAt: 'desc' },
  });
  res.json(rows);
});

/** DELETE /bgv/documents/:docId */
export const deleteBgvDocument = asyncHandler(async (req: Request, res: Response) => {
  const docId = Number(req.params.docId);
  await (prisma as any).bgvDocument.delete({ where: { id: docId } });
  res.json({ ok: true });
});

// ─── Referral-bonus eligibility cron ───────────────────────────────

/**
 * processReferralBonusEligibility — run daily.
 * Walks two pots:
 *   1. PENDING_JOIN apps where the candidate has actually JOINED → flip to PENDING_PROBATION
 *      (with the new employee's `dateOfJoining` as the start of the probation clock).
 *   2. PENDING_PROBATION apps whose probation window (env REFERRAL_PROBATION_DAYS,
 *      default 90) has elapsed → flip to ELIGIBLE (HR can then mark PAID manually).
 *
 * Idempotent — safe to call multiple times.
 */
export async function processReferralBonusEligibility(): Promise<{ joined: number; eligible: number }> {
  const probationDays = config.recruiting.referralProbationDays;

  // Pot 1: candidate joined → start probation clock
  const pendingJoin: any[] = await (prisma as any).application.findMany({
    where: {
      referralType: 'INTERNAL',
      referralBonusStatus: 'PENDING_JOIN',
      status: 'HIRED',
    },
    select: { id: true },
  });
  let joinedCount = 0;
  for (const a of pendingJoin) {
    await (prisma as any).application.update({
      where: { id: a.id },
      data: { referralBonusStatus: 'PENDING_PROBATION' },
    });
    joinedCount++;
  }

  // Pot 2: probation elapsed → eligible
  const cutoff = new Date(Date.now() - probationDays * 24 * 60 * 60 * 1000);
  const pendingProbation: any[] = await (prisma as any).application.findMany({
    where: {
      referralType: 'INTERNAL',
      referralBonusStatus: 'PENDING_PROBATION',
      status: 'HIRED',
      // Use the offer's signedAt as a proxy for join date — simpler than joining
      // the Employee table here; HR can override on the UI if needed.
      offer: { signedAt: { lt: cutoff } },
    },
    select: { id: true },
  });
  let eligibleCount = 0;
  for (const a of pendingProbation) {
    await (prisma as any).application.update({
      where: { id: a.id },
      data: { referralBonusStatus: 'ELIGIBLE' },
    });
    eligibleCount++;
  }

  if (joinedCount || eligibleCount) {
    console.log(`[referralBonus] joined→probation=${joinedCount}, probation→eligible=${eligibleCount}`);
  }
  return { joined: joinedCount, eligible: eligibleCount };
}

/** POST /applications/:id/referral-bonus  { status, amount?, note? } — manual HR action */
export const updateReferralBonus = asyncHandler(async (req: Request, res: Response) => {
  const applicationId = Number(req.params.id);
  const { status, amount, note } = req.body || {};
  const VALID = ['NOT_APPLICABLE','PENDING_JOIN','PENDING_PROBATION','ELIGIBLE','PAID','FORFEITED'];
  if (status && !VALID.includes(String(status))) {
    return bad(res, `status must be one of ${VALID.join(',')}`);
  }
  const data: any = {};
  if (status !== undefined) data.referralBonusStatus = status;
  if (amount !== undefined && amount !== null && amount !== '') {
    const n = Number(amount);
    if (Number.isNaN(n)) return bad(res, 'amount must be a number');
    data.referralBonusAmount = n;
  }
  if (note   !== undefined) data.referralBonusNote   = note;
  if (status === 'PAID')    data.referralBonusPaidAt = new Date();

  const updated = await (prisma as any).application.update({
    where: { id: applicationId }, data,
  });
  res.json(updated);
});

async function generateEmployeeCode(tx: any = prisma): Promise<string> {
  const prefix      = config.employeeCode.prefix || 'EMP';
  const startNumber = parseInt(config.employeeCode.start || '1', 10);

  // Find the highest existing numeric suffix among employee codes that
  // start with our prefix. Doing this inside the same `tx` ensures we
  // see uncommitted inserts from concurrent hires.
  const all = await tx.employee.findMany({
    where: { employeeCode: { startsWith: prefix } },
    select: { employeeCode: true },
  });
  let maxNum = startNumber - 1;
  for (const e of all) {
    const numPart = parseInt((e.employeeCode || '').replace(/\D/g, ''), 10);
    if (Number.isFinite(numPart) && numPart > maxNum) maxNum = numPart;
  }
  return `${prefix}${String(maxNum + 1).padStart(3, '0')}`;
}

// POST /api/interviews/:id/hr-review
export const saveHrReview = asyncHandler(async (req, res) => {
  const interviewId = Number(req.params.id);
  const { presentSalary, payslip, expectedSalary, grossOffer, conclusion, remarks, reviewerUserId, expectedDoj, noticePeriod } = req.body;

  const review = await prisma.interviewHRReview.upsert({
    where: { interviewId },
    update: {
      presentSalary, payslip, expectedSalary, grossOffer,
      conclusion, remarks,
      reviewerUserId: reviewerUserId,
      reviewedAt: new Date(),
      expectedDoj, noticePeriod

    },
    create: {
      interviewId,
      presentSalary, payslip, expectedSalary, grossOffer,
      conclusion, remarks,
      reviewerUserId: reviewerUserId,
      reviewedAt: new Date(),
      expectedDoj, noticePeriod
    },
  });

  // keep Interview in sync (optional)
  await prisma.interview.update({
    where: { id: interviewId },
    data: { result: conclusion || null, feedbackAt: new Date() },
  });

  // (optional) bump Application status to INTERVIEWED
  const itv = await prisma.interview.findUnique({ where: { id: interviewId }, select: { applicationId: true } });
  if (itv) {
    await prisma.application.update({
      where: { id: itv.applicationId },
      data: { status: ApplicationStatus.INTERVIEWED },
    });
  }

  res.json(review);
});
// GET /api/interviews/:id/summary
export const getSummary = asyncHandler(async (req, res) => {
  const interviewId = Number(req.params.id);

  const [itv, feedbacks, hr] = await Promise.all([
    prisma.interview.findUnique({
      where: { id: interviewId },
      include: { application: { include: { candidate: true, job: true } } },
    }),
    prisma.interviewFeedback.findMany({ where: { interviewId }, orderBy: { panelUserId: 'asc' } }),
    prisma.interviewHRReview.findUnique({ where: { interviewId } }),
  ]);
  if (!itv) return bad(res, 'Interview not found', 404);

  const panelAvg = feedbacks.length
    ? +(feedbacks
      .map(f => f.average)
      .filter((x): x is number => typeof x === 'number')
      .reduce((a, b) => a + b, 0) / feedbacks.length).toFixed(1)
    : null;

  res.json({ interview: itv, feedbacks, panelAvg, hr });
});
// recruitingRouter.get('/interview', listInterviews);
// GET /recruiting/interview
// export const listInterviews = asyncHandler(async (req, res) => {
//   const items = await prisma.interview.findMany({
//     orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
//     include: {
//       application: {
//         select: {
//           id: true,
//           candidate: { select: { id: true, name: true, email: true, phone: true, experience: true, qualification: true } },
//           job: { select: { id: true, title: true, department: { select: { id: true, name: true } } } }
//         }
//       },
//       candidateAssignedTest: {   // ✅ add this
//         select: {
//           id: true,
//           status: true,
//           score: true,
//           reviewedAt: true,
//           reviewDecision: true,
//           completedAt: true,
//           test: { select: { id: true, name: true } }
//         }
//       },

//       // ⬇️ bring HR review (one record max)
//       InterviewHRReview: {
//         select: {
//           presentSalary: true,
//           payslip: true,
//           expectedSalary: true,
//           grossOffer: true,
//           conclusion: true,
//           remarks: true,
//           reviewerUserId: true,
//           reviewedAt: true,
//         }
//       },

//       // ⬇️ bring all panel feedback rows (you can filter to SUBMITTED if you like)
//       InterviewFeedback: {
//         where: { status: 'SUBMITTED' },           // drop this line if you want drafts too
//         orderBy: { submittedAt: 'desc' },
//         select: {
//           id: true,
//           panelUserId: true,
//           name: true,
//           designation: true,
//           jobSkills: true,
//           jobKnowledge: true,
//           attitude: true,
//           communication: true,
//           average: true,
//           notes: true,
//           status: true,
//           submittedAt: true,
//         }
//       },
//     },
//   });

//   res.json(items);
// });
export const listInterviews = asyncHandler(async (req, res) => {
  const page = Number(req.query.page ?? 1);
  const pageSize = Math.min(50, Number(req.query.pageSize ?? 10));
  const skip = (page - 1) * pageSize;

  const where: any = {}; // empty: no filters

  const [items, total] = await Promise.all([
    prisma.interview.findMany({
      skip,
      take: pageSize,
      orderBy: [{ startTime: "desc" }, { id: "desc" }],
      include: {
        // Structured panel members — lets the reschedule UI prefill / keep the
        // panel and drives the availability check + shows each member's ack.
        panel: {
          select: {
            employeeId: true,
            ackStatus: true,
            ackReason: true,
            ackAt: true,
            employee: { select: { firstName: true, lastName: true } },
          },
        },
        application: {
          select: {
            id: true,
            // resumeUrl: the evaluation form opened from here shows the résumé
            // beside the form (same as the panelist list, listEmployeeInterviews).
            candidate: { select: { id: true, name: true, email: true, phone: true, experience: true, qualification: true, resumeUrl: true } },
            job: { select: { id: true, title: true, department: { select: { id: true, name: true } } } }
          }
        },

        candidateAssignedTest: {
          select: {
            id: true,
            status: true,
            score: true,
            reviewedAt: true,
            reviewDecision: true,
            completedAt: true,
            test: { select: { id: true, name: true } }
          }
        },

        InterviewHRReview: {
          select: {
            presentSalary: true,
            payslip: true,
            expectedSalary: true,
            grossOffer: true,
            conclusion: true,
            remarks: true,
            reviewerUserId: true,
            reviewedAt: true,
          }
        },

        InterviewFeedback: {
          where: { status: "SUBMITTED" },
          orderBy: { submittedAt: "desc" },
          select: {
            id: true,
            panelUserId: true,
            name: true,
            designation: true,
            jobSkills: true,
            jobKnowledge: true,
            attitude: true,
            communication: true,
            average: true,
            notes: true,
            status: true,
            submittedAt: true,
          }
        }
      }
    }),

    prisma.interview.count({ where })
  ]);

  res.json({
    data: items,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  });
});


export const listEmployeeInterviews = asyncHandler(async (req, res) => {
  const { employeeId } = req.params;

  if (!employeeId) {
    res.status(400);
    throw new Error('Employee ID is required');
  }

  const empId = Number(employeeId);
  if (!Number.isFinite(empId)) {
    return res.status(400).json({ error: 'employeeId must be a number' });
  }

  // Match interviews where this employee is on the panel — junction-first,
  // legacy-CSV fallback to catch any rows that haven't been backfilled.
  const all = await prisma.interview.findMany({
    where: {
      OR: [
        { panel: { some: { employeeId: empId } } },
        // Legacy CSV — still buggy on its own (could match "13" via "3"),
        // so we re-filter with an exact-match check below.
        { panelUserIds: { contains: empId.toString() } },
      ],
    },
    orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
    include: {
      panel: { select: { employeeId: true, ackStatus: true, ackReason: true, ackAt: true } },
      application: {
        select: {
          id: true,
          candidate: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
              experience: true,
              qualification: true,
              resumeUrl: true
            },
          },
          job: {
            select: {
              id: true,
              title: true,
              department: {
                select: { id: true, name: true },
              },
            },
          },
        },
      },
      candidateAssignedTest: {
        select: {
          id: true,
          status: true,
          score: true,
          reviewedAt: true,
          reviewDecision: true,
          completedAt: true,
          test: { select: { id: true, name: true } },
        },
      },
      InterviewHRReview: {
        select: {
          presentSalary: true,
          payslip: true,
          expectedSalary: true,
          grossOffer: true,
          conclusion: true,
          remarks: true,
          reviewerUserId: true,
          reviewedAt: true,
        },
      },
      InterviewFeedback: {
        where: { status: 'SUBMITTED' },
        orderBy: { submittedAt: 'desc' },
        select: {
          id: true,
          panelUserId: true,
          name: true,
          designation: true,
          jobSkills: true,
          jobKnowledge: true,
          attitude: true,
          communication: true,
          average: true,
          notes: true,
          status: true,
          submittedAt: true,
        },
      },
    },
  });

  // Exact-match re-filter to drop false positives from the legacy CSV branch
  const items = all.filter((i) => readInterviewPanelIds(i).includes(empId));

  res.json(items);
});

export async function sendInterviewMail(props: any) {
  const {
    to,
    candidateName,
    jobTitle,
    stage,
    startTime,
    endTime,
    hospitalName,
    hospitalAddress,
    googleLocationUrl,
    panelNames,
    mode,
    meetingLink,
  } = props;

  // Convert to CSV if array
  const recipients = Array.isArray(to) ? to.join(", ") : to;

  // Online interview → show the Meet link; offline → show the venue.
  const isOnline = String(mode || 'OFFLINE').toUpperCase() === 'ONLINE' && !!meetingLink;
  const locationText = isOnline
    ? `Join online (video call):\n${meetingLink}`
    : `Venue:\n${hospitalName}\n${hospitalAddress}\n\nGoogle Maps:\n${googleLocationUrl}`;
  const locationHtml = isOnline
    ? `<h3>💻 Join Online</h3>
  <p><a href="${meetingLink}" target="_blank">${meetingLink}</a></p>
  <p style="font-size:12px;color:#666;">Click the link at the scheduled time to join the video interview.</p>`
    : `<h3>📍 Venue</h3>
  <p><b>${hospitalName}</b><br>${hospitalAddress}</p>
  <p><a href="${googleLocationUrl}" target="_blank">📌 View Location on Google Maps</a></p>`;

  const text = `
Interview Scheduled

Candidate Name: ${candidateName}
Job Title: ${jobTitle}
Stage: ${stage}

Start Time: ${startTime}
End Time: ${endTime}

Panel Members: ${panelNames}

${locationText}

Best Regards,
HR Team
`;

  const html = `
  <h2>Interview Scheduled</h2>
  <p>Dear <b>${candidateName}</b>,</p>

  <p>Your interview has been scheduled for the position of <b>${jobTitle}</b>.</p>

  <h3>📅 Interview Details</h3>
  <ul>
    <li><b>Stage:</b> ${stage}</li>
    <li><b>Start Time:</b> ${startTime}</li>
    <li><b>End Time:</b> ${endTime}</li>
    <li><b>Panel:</b> ${panelNames}</li>
    <li><b>Mode:</b> ${isOnline ? 'Online (video)' : 'In-person'}</li>
  </ul>

  ${locationHtml}

  <br>
  <p>Best Regards,<br>HR Team</p>
  `;

  await transporter.sendMail({
    from: config.smtp.from,
    to: recipients,
    subject: `Interview Scheduled – ${jobTitle}`,
    text,
    html,
  });
}

// ─────────────────────────────────────────────────────────────────────
// Random password generator for first-time candidate logins.
// 10 chars, mixed alphanumeric, no ambiguous chars (no I/l/O/0/1).
// ─────────────────────────────────────────────────────────────────────
export function generateRandomPassword(length = 10): string {
  const charset = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += charset[Math.floor(Math.random() * charset.length)];
  }
  return out;
}

/**
 * Link to the candidate portal for emails, optionally deep-linked to a page.
 *
 * CANDIDATE_PORTAL_URL is the portal's own host where it's served separately.
 * A deployment that never set it (the client's did not) still has the app's
 * public URL, and a link there beats the "contact HR for the link" we were
 * sending instead. Returns '' only when neither is configured.
 */
export function candidatePortalLink(page = ''): string {
  const base = (config.candidatePortalUrl || config.appPublicUrl || '').replace(/\/+$/, '');
  if (!base) return '';
  return page ? `${base}/${page.replace(/^\/+/, '')}` : base;
}

// ─────────────────────────────────────────────────────────────────────
// Email candidate when a test is assigned to them.
// Carries the portal link for EVERY assignment (the candidate cannot attend
// the assessment without it) plus, first time only, their login credentials.
// ─────────────────────────────────────────────────────────────────────
export async function sendCandidateTestMail(props: {
  to: string;
  candidateName: string;
  testName: string;
  duration: number;          // minutes
  passingPercent: number;
  deadlineDate: Date | null;
  loginEmail: string;
  firstTimePassword: string | null;
  portalUrl: string;
}) {
  const {
    to, candidateName, testName, duration, passingPercent,
    deadlineDate, loginEmail, firstTimePassword, portalUrl,
  } = props;

  const deadlineStr = deadlineDate
    ? new Date(deadlineDate).toLocaleString()
    : "No specific deadline";

  const credentialsBlock = firstTimePassword
    ? `
Your candidate portal login (please change after first login):
  Email:    ${loginEmail}
  Password: ${firstTimePassword}
`
    : "";

  // The link goes to every candidate, not just first-timers: a repeat
  // assignment used to arrive with no way to reach the assessment at all.
  const portalBlock = portalUrl
    ? `
Attend your assessment here: ${portalUrl}
Sign in with your registered email (${loginEmail}).
`
    : `
Please sign in to the candidate portal with your registered email
(${loginEmail}) to attend the assessment. Contact HR if you need the link.
`;

  const text = `
Hi ${candidateName},

You have been assigned a new assessment as part of your application.

Test: ${testName}
Duration: ${duration} minutes
Passing score: ${passingPercent}%
Deadline: ${deadlineStr}
${credentialsBlock}${portalBlock}
Please complete the test before the deadline.

Best regards,
HR Team
`;

  const credsHtml = firstTimePassword
    ? `
<h3>🔐 Candidate Portal Login</h3>
<ul>
  <li><b>Email:</b> ${loginEmail}</li>
  <li><b>Password:</b> ${firstTimePassword}</li>
</ul>
<p><i>This is a one-time password — please change it after your first login.</i></p>
`
    : "";

  // Always present, whether or not credentials are being sent with this mail.
  const portalHtml = portalUrl
    ? `
<p style="margin:18px 0;">
  <a href="${portalUrl}" target="_blank"
     style="background:#2563eb;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;display:inline-block;font-weight:600;">
    Attend assessment
  </a>
</p>
<p style="font-size:12px;color:#555;">
  Or paste this link into your browser: <a href="${portalUrl}" target="_blank">${portalUrl}</a><br>
  Sign in with your registered email (<b>${loginEmail}</b>).
</p>
`
    : `
<p>Please sign in to the candidate portal with your registered email
(<b>${loginEmail}</b>) to attend the assessment. Contact HR if you need the link.</p>
`;

  const html = `
<h2>New Assessment Assigned</h2>
<p>Hi <b>${candidateName}</b>,</p>
<p>You have been assigned a new assessment as part of your application.</p>

<h3>📝 Test Details</h3>
<ul>
  <li><b>Test:</b> ${testName}</li>
  <li><b>Duration:</b> ${duration} minutes</li>
  <li><b>Passing score:</b> ${passingPercent}%</li>
  <li><b>Deadline:</b> ${deadlineStr}</li>
</ul>

${credsHtml}
${portalHtml}

<p>Please complete the test before the deadline.</p>

<br>
<p>Best regards,<br>HR Team</p>
`;

  await transporter.sendMail({
    from: config.smtp.from,
    to,
    subject: `Assessment Assigned – ${testName}`,
    text,
    html,
  });
}

/**
 * Welcome / onboarding email sent to a newly-joined hire when mark-joined
 * creates their Employee + login. Carries the first-time credentials.
 */
export async function sendJoiningWelcomeMail(props: {
  to: string;
  employeeName: string;
  jobTitle: string;
  username: string;
  tempPassword: string;
  dateOfJoining?: Date | null;
  companyName?: string;
  portalUrl?: string;
}) {
  const { to, employeeName, jobTitle, username, tempPassword, dateOfJoining, companyName, portalUrl } = props;
  const dojStr = dateOfJoining
    ? new Date(dateOfJoining).toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' })
    : 'your confirmed joining date';
  const org = companyName || 'the team';

  const text = `
Dear ${employeeName},

Welcome to ${org}! We're delighted to have you join us as ${jobTitle}.
Your date of joining is ${dojStr}.

Your login (please change the password after first sign-in):
  Username: ${username}
  Password: ${tempPassword}
${portalUrl ? `\nPortal: ${portalUrl}\n` : ''}
If you have any questions before your start date, please reach out to HR.

Warm regards,
${companyName ? `${companyName} — HR Team` : 'HR Team'}
`;

  const html = `
<h2 style="color:#1f3a93;">Welcome aboard 🎉</h2>
<p>Dear <b>${employeeName}</b>,</p>
<p>Welcome to <b>${org}</b>! We're delighted to have you join us as
<b>${jobTitle}</b>. Your date of joining is <b>${dojStr}</b>.</p>
<h3>🔐 Your Login</h3>
<ul>
  <li><b>Username:</b> ${username}</li>
  <li><b>Password:</b> ${tempPassword}</li>
</ul>
<p><i>Please change your password after your first sign-in.</i></p>
${portalUrl ? `<p><a href="${portalUrl}" target="_blank">Open the portal</a></p>` : ''}
<p>If you have any questions before your start date, please reach out to HR.</p>
<br>
<p>Warm regards,<br>${companyName ? `${companyName} — HR Team` : 'HR Team'}</p>
`;

  await transporter.sendMail({
    from: config.smtp.from,
    to,
    subject: `Welcome to ${org} – ${jobTitle}`,
    text,
    html,
  });
}

/**
 * Polite rejection email to a candidate whose application was moved to
 * REJECTED. Deliberately does not disclose the internal reject reason.
 */
export async function sendApplicationRejectionMail(props: {
  to: string;
  candidateName: string;
  jobTitle: string;
  companyName?: string;
}) {
  const { to, candidateName, jobTitle, companyName } = props;
  const from = companyName ? `the ${companyName} team` : "the hiring team";

  const text = `
Dear ${candidateName},

Thank you for your interest in the ${jobTitle} position and for the time you
invested in the process.

After careful consideration, we have decided not to move forward with your
application at this time. This decision was not easy, and it does not diminish
your skills and experience.

We will keep your details on file and encourage you to apply for future
openings that match your profile. We wish you all the best in your search.

Warm regards,
${companyName ? `${companyName} — HR Team` : "HR Team"}
`;

  const html = `
<p>Dear <b>${candidateName}</b>,</p>
<p>Thank you for your interest in the <b>${jobTitle}</b> position and for the
time you invested in the process.</p>
<p>After careful consideration, we have decided not to move forward with your
application at this time. This decision was not easy, and it does not diminish
your skills and experience.</p>
<p>We will keep your details on file and encourage you to apply for future
openings that match your profile. We wish you all the best in your search.</p>
<br>
<p>Warm regards,<br>${companyName ? `${companyName} — HR Team` : "HR Team"}</p>
`;

  await transporter.sendMail({
    from: config.smtp.from,
    to,
    subject: `Update on your application – ${jobTitle}`,
    text,
    html,
  });
}

/**
 * Send the generated offer letter PDF to the candidate (with optional
 * CC / BCC recipients). The PDF buffer is attached as `Offer-Letter-<name>.pdf`.
 *
 * Caller is responsible for generating the PDF — keeping these concerns
 * separate so the same PDF can be downloaded via GET /offers/:id/pdf without
 * re-sending an email.
 */
export async function sendOfferLetterMail(props: {
  to: string;
  cc?: string[];
  bcc?: string[];
  candidateName: string;
  jobTitle: string;
  proposedJoinAt?: Date | null;
  ctc?: number | null;
  joinLocation?: string | null;
  pdfBuffer: Buffer;
  filename?: string;
  // Optional first-time portal login — sent only when the candidate had no
  // password yet (so an offer-only candidate can log in to sign).
  loginEmail?: string;
  firstTimePassword?: string | null;
  portalUrl?: string;
}) {
  const {
    to, cc, bcc, candidateName, jobTitle,
    proposedJoinAt, ctc, joinLocation, pdfBuffer, filename,
    loginEmail, firstTimePassword, portalUrl,
  } = props;

  // Portal-login blocks — rendered only for first-time candidates.
  const credentialsText = firstTimePassword
    ? `
Your candidate portal login (please change after first login):
  Email:    ${loginEmail}
  Password: ${firstTimePassword}

Portal: ${portalUrl || '[contact HR for the link]'}
`
    : "";
  const credentialsHtml = firstTimePassword
    ? `
<h3 style="color:#1f3a93;">🔐 Candidate Portal Login</h3>
<ul>
  <li><b>Email:</b> ${loginEmail}</li>
  <li><b>Password:</b> ${firstTimePassword}</li>
</ul>
<p><i>This is a one-time password — please change it after your first login.</i></p>
${portalUrl ? `<p><a href="${portalUrl}" target="_blank">Open candidate portal</a></p>` : ""}
`
    : "";

  const joinStr = proposedJoinAt
    ? new Date(proposedJoinAt).toLocaleDateString("en-IN", {
        year: "numeric", month: "long", day: "numeric",
      })
    : "the date discussed";

  const ctcStr = typeof ctc === "number"
    ? new Intl.NumberFormat("en-IN", {
        style: "currency", currency: "INR", maximumFractionDigits: 0,
      }).format(ctc)
    : null;

  const text = `
Dear ${candidateName},

Congratulations! We are pleased to extend an offer for the position of ${jobTitle}.

Proposed join date: ${joinStr}${joinLocation ? `\nJoining location: ${joinLocation}` : ""}${ctcStr ? `\nAnnual CTC: ${ctcStr}` : ""}
${credentialsText}
Please find your detailed offer letter attached. Kindly review it and confirm
your acceptance through the candidate portal at the earliest.

We look forward to welcoming you to the team.

Best regards,
HR Team
`;

  const html = `
<h2 style="color:#1f3a93;">Offer of Employment</h2>
<p>Dear <b>${candidateName}</b>,</p>
<p>Congratulations! We are pleased to extend an offer for the position of
<b>${jobTitle}</b>.</p>

<table style="border-collapse:collapse;font-size:14px;margin:12px 0;">
  <tr><td style="padding:4px 12px 4px 0;"><b>Proposed join date:</b></td><td>${joinStr}</td></tr>
  ${joinLocation ? `<tr><td style="padding:4px 12px 4px 0;"><b>Joining location:</b></td><td>${joinLocation}</td></tr>` : ""}
  ${ctcStr ? `<tr><td style="padding:4px 12px 4px 0;"><b>Annual CTC:</b></td><td>${ctcStr}</td></tr>` : ""}
</table>

${credentialsHtml}

<p>Please find your detailed offer letter attached as a PDF. Kindly review it
and confirm your acceptance through the candidate portal at the earliest.</p>

<p>We look forward to welcoming you to the team.</p>

<br>
<p>Best regards,<br>HR Team</p>
`;

  await transporter.sendMail({
    from: config.smtp.from,
    to,
    cc:  cc  && cc.length  ? cc  : undefined,
    bcc: bcc && bcc.length ? bcc : undefined,
    subject: `Offer of Employment – ${jobTitle}`,
    text,
    html,
    attachments: [
      {
        filename: filename || `Offer-Letter-${candidateName.replace(/\s+/g, "_")}.pdf`,
        content: pdfBuffer,
        contentType: "application/pdf",
      },
    ],
  });
}