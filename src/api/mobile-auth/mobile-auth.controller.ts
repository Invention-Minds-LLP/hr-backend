// controllers/mobileAuth.controller.ts
import { Request, Response } from 'express';
import { prisma } from '../../lib/prisma';
import { otpService } from '../../services/otp.service';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { sendOtpSms } from '../sms/sms.controller';
import { sendWhatsAppTemplate } from '../leave/leave.controller';
import { sendEmailOtp } from '../../utils/sendEmailOtp';
import { resolveAttendanceMode } from '../../lib/attendanceMode';
import { getEmployeeAccess } from '../../lib/employeeAccess';
import { SecurityError, requiresMfa, verifyMfaCode } from '../../lib/accountSecurity';
import { config } from '../../config';

/*
 * Mobile sign-in: phone → (phone OTP) → identity → email OTP → final check
 * (employee code + blood group, plus the Google Authenticator code for staff
 * who need it on the web). Every step checks on the server that the steps
 * before it were completed, so a client can't skip ahead by calling a later
 * endpoint directly.
 *
 * Sessions: a 1-hour access token plus a 60-day refresh token. The refresh
 * token is stored only as a SHA-256 hash, honours revocation (logout, password
 * reset, termination, "revoke access") and is re-checked against the
 * employee's status on every refresh. It is not rotated: the app and its
 * background location task share one stored token, and rotating it would let
 * one sign the other out.
 */

const ACCESS_TTL = '1h';
const REFRESH_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const UA_MOBILE = 'mobile-app';
const UA_MOBILE_MFA = 'mobile-app (authenticator)';

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
/** 6-digit login code from a cryptographic source. */
const newOtp = () => String(crypto.randomInt(100000, 1000000));

/** Raw token to the app, hash to the DB. */
async function createMobileRefreshToken(userId: number, withMfa: boolean): Promise<string> {
    const raw = crypto.randomBytes(48).toString('hex');
    await prisma.refreshToken.create({
        data: {
            userId,
            token: sha256(raw),
            expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
            userAgent: withMfa ? UA_MOBILE_MFA : UA_MOBILE,
        }
    });
    return raw;
}

/** Finds a mobile refresh token by hash; legacy rows (raw value) are upgraded to a hash on first use. */
async function findMobileRefreshToken(raw: string) {
    const hashed = await prisma.refreshToken.findUnique({ where: { token: sha256(raw) }, include: { user: true } });
    if (hashed) return hashed;
    const legacy = await prisma.refreshToken.findUnique({ where: { token: raw }, include: { user: true } });
    if (!legacy) return null;
    await prisma.refreshToken.update({ where: { id: legacy.id }, data: { token: sha256(raw) } }).catch(() => { });
    return legacy;
}

/**
 * Load a mobile sign-in session and reject unknown / expired ones (15 min TTL).
 * Every step after phone/init goes through this so a bad sessionId is a clean
 * 401, never a crash.
 */
async function liveSession(sessionId: unknown, res: Response) {
    if (typeof sessionId !== 'string' || !sessionId) {
        res.status(401).json({ message: 'Session not found' });
        return null;
    }
    const session = await prisma.mobileAuthSession.findUnique({
        where: { id: sessionId },
        include: { employee: true }
    });
    if (!session) {
        res.status(401).json({ message: 'Session not found' });
        return null;
    }
    if (session.expiresAt < new Date()) {
        res.status(401).json({ message: 'Session expired. Please start again.' });
        return null;
    }
    return session;
}

/** Phone step done (or skipped by this backend's config). */
const phoneOk = (s: { phoneVerified: boolean }) => s.phoneVerified || config.flags.skipPhoneOtp;

/** Ends a sign-in attempt: the user starts again (and gets a new phone code). */
async function abandon(sessionId: string) {
    wrongAnswers.delete(sessionId);
    await prisma.mobileAuthSession.deleteMany({ where: { id: sessionId } }).catch(() => { });
}

// Wrong answers at the identity / final checks, per sign-in attempt. Typos
// are allowed (imported blood groups are often spelled differently), but the
// answers are small sets (8 blood groups), so after MAX_WRONG_ANSWERS the
// attempt ends. In memory: an attempt lives 15 minutes and a restart only
// resets the count for attempts already started.
const MAX_WRONG_ANSWERS = 5;
const wrongAnswers = new Map<string, number>();

/** Records a wrong answer; returns true when the attempt has now been ended. */
async function wrongAnswer(sessionId: string): Promise<boolean> {
    const n = (wrongAnswers.get(sessionId) ?? 0) + 1;
    if (n >= MAX_WRONG_ANSWERS) {
        await abandon(sessionId);
        return true;
    }
    wrongAnswers.set(sessionId, n);
    // Drop the counter once the attempt would have expired anyway.
    setTimeout(() => wrongAnswers.delete(sessionId), 16 * 60 * 1000).unref?.();
    return false;
}

const TOO_MANY = 'Too many incorrect answers. Please start again.';

const stepError = (res: Response) =>
    res.status(401).json({ message: 'Please complete the earlier sign-in steps first.' });

export const mobilePhoneInit = async (req: Request, res: Response) => {
    const { phone } = req.body;

    // PLAY STORE REVIEW AUTO LOGIN — only for a dedicated, non-privileged test
    // account. It skips every check, so it must never sign in HR, Management,
    // Operations or a manager, even if PLAY_REVIEW_PHONE is pointed at one.
    if (
        config.playReview.mode &&
        config.playReview.phone &&
        phone === config.playReview.phone
    ) {
        const employee = await prisma.employee.findFirst({
            where: { phone },
            include: {
                designation: true,
                role: { select: { name: true } },
                Branch: { select: { attendanceMode: true } },
                Department: { select: { name: true } }
            }
        });

        if (!employee) {
            return res.status(404).json({ message: 'Review employee not found' });
        }
        const privileged =
            [1, 3, 4].includes(Number(employee.roleId)) ||
            requiresMfa({ departmentId: employee.departmentId, roleId: employee.roleId, departmentName: employee.Department?.name });
        if (privileged) {
            console.error('[mobile-auth] PLAY_REVIEW_PHONE points at a privileged employee; review login refused');
            return res.status(403).json({ message: 'Review login is not available for this account' });
        }

        const user = await prisma.user.findUnique({
            where: { employeeCode: employee.employeeCode }
        });

        if (!user) {
            return res.status(404).json({ message: 'Review user not found' });
        }

        const empRoleName = employee.role?.name ?? user.role;

        const accessToken = jwt.sign(
            {
                userId: user.id,
                empId: employee.id,
                role: empRoleName,
                reviewMode: true
            },
            config.jwtSecret,
            { expiresIn: ACCESS_TTL }
        );

        const refreshToken = await createMobileRefreshToken(user.id, false);

        return res.json({
            autoLogin: true,
            reviewMode: true,

            // tokens
            accessToken,
            refreshToken,

            // user info
            username: user.username,
            employeeCode: user.employeeCode,
            id: user.id,
            role: empRoleName,

            // employee info
            empId: employee.id,
            deptId: employee.departmentId,
            designation: employee.designation?.name || '',
            photoUrl: employee.photoUrl || null,
            roleId: employee.roleId,
            attendanceMode: resolveAttendanceMode(employee)
        });
    }


    const employee = await prisma.employee.findFirst({ where: { phone } });
    if (!employee) {
        return res.status(404).json({ message: 'Phone not registered' });
    }

    const session = await prisma.mobileAuthSession.create({
        data: {
            employeeId: employee.id,
            expiresAt: new Date(Date.now() + 15 * 60 * 1000)
        }
    });

    // Per-client (MOBILE_SKIP_PHONE_OTP in .env): IM skips the phone-OTP step and
    // goes phone → identity confirmation → email OTP. No phone OTP is sent.
    if (config.flags.skipPhoneOtp) {
        return res.json({ sessionId: session.id, next: 'IDENTITY_CONFIRMATION' });
    }

    const otp = newOtp();
    await otpService.generate(phone, otp);

    // OTP channel is per-client by which provider they own (OTP_CHANNEL in .env):
    // IM → WhatsApp (its creds + template), JMRH → SMS (its creds).
    // Provider responses are not logged: they can echo the message, i.e. the code.
    if (config.flags.otpChannel === 'whatsapp') {
        await sendWhatsAppTemplate({
            to: phone,
            templateId: config.whatsapp.otpTemplateId,
            placeholders: [otp], // assumes template body {{1}} = OTP code
        });
    } else {
        await sendOtpSms({
            patientName: employee.firstName,
            otp,
            service: 'Mobile Login',
            phoneNumber: phone
        });
    }

    res.json({ sessionId: session.id });
};
export const mobilePhoneVerify = async (req: Request, res: Response) => {
    const { sessionId, otp } = req.body;

    const session = await liveSession(sessionId, res);
    if (!session) return;

    const valid = await otpService.verify(session.employee.phone, otp);
    if (!valid) {
        return res.status(401).json({ message: 'Invalid OTP' });
    }

    await prisma.mobileAuthSession.update({
        where: { id: sessionId },
        data: { phoneVerified: true }
    });

    res.json({ next: 'IDENTITY_CONFIRMATION' });
};
export const mobileConfirmIdentity = async (req: Request, res: Response) => {
    const { sessionId, firstName, departmentId } = req.body;

    const session = await liveSession(sessionId, res);
    if (!session) return;
    if (!phoneOk(session)) return stepError(res);

    if (
        session.employee.firstName !== firstName ||
        session.employee.departmentId !== departmentId
    ) {
        const ended = await wrongAnswer(sessionId);
        return res.status(401).json({ message: ended ? TOO_MANY : 'Identity mismatch' });
    }

    await prisma.mobileAuthSession.update({
        where: { id: sessionId },
        data: { identityOk: true }
    });

    res.json({ next: 'EMAIL_OTP' });
};
export const getMobileClientInfo = async (_req: Request, res: Response) => {
    res.json({
        clientName: config.branding.mobileClientName
    });
};

export const mobileConfirmClient = async (req: Request, res: Response) => {
    const { sessionId, confirmed } = req.body;

    if (!confirmed) {
        // User said "No". deleteMany: an unknown/already-removed session is not an error.
        if (typeof sessionId === 'string' && sessionId) {
            await abandon(sessionId);
        }

        return res.status(400).json({
            message: 'Login cancelled by user'
        });
    }

    const session = await liveSession(sessionId, res);
    if (!session) return;
    // Confirming the organisation is the identity step only where the phone
    // step came first (or is configured off) — it can't stand in for it.
    if (!phoneOk(session)) return stepError(res);

    await prisma.mobileAuthSession.update({
        where: { id: sessionId },
        data: { identityOk: true }
    });

    res.json({ next: 'EMAIL_OTP' });
};

export const mobileEmailInit = async (req: Request, res: Response) => {
    const { sessionId, email } = req.body;

    const session = await liveSession(sessionId, res);
    if (!session) return;
    if (!phoneOk(session) || !session.identityOk) return stepError(res);

    if (!session.employee.email || session.employee.email !== email) {
        return res.status(401).json({ message: 'Email mismatch' });
    }

    const otp = newOtp();
    // Keyed by session as well as address, so codes for two sign-ins to the
    // same account can't be swapped.
    await otpService.generate(`mobile:${sessionId}:${email}`, otp);
    await sendEmailOtp({
        to: email,
        otp,
        employeeName: session.employee.firstName,
        purpose: 'Mobile Login'
    });


    res.json({ next: 'VERIFY_EMAIL_OTP' });
};
export const mobileEmailVerify = async (req: Request, res: Response) => {
    const { sessionId, otp } = req.body;

    const session = await liveSession(sessionId, res);
    if (!session) return;
    if (!phoneOk(session) || !session.identityOk) return stepError(res);
    if (!session.employee.email) {
        return res.status(400).json({ message: 'No email is on file for this employee. Please contact HR.' });
    }

    const valid = await otpService.verify(`mobile:${sessionId}:${session.employee.email}`, otp);
    if (!valid) return res.status(401).json({ message: 'Invalid OTP' });

    await prisma.mobileAuthSession.update({
        where: { id: sessionId },
        data: { emailVerified: true }
    });

    // Tell the app whether the final screen must ask for the authenticator code.
    const dept = await prisma.department.findUnique({ where: { id: session.employee.departmentId }, select: { name: true } });
    const mfaRequired = requiresMfa({
        departmentId: session.employee.departmentId,
        roleId: session.employee.roleId,
        departmentName: dept?.name,
    });

    res.json({ next: 'FINAL_VERIFICATION', mfaRequired });
};
export const mobileFinalizeLogin = async (req: Request, res: Response) => {
    const { sessionId, employeeCode, bloodGroup, mfaCode } = req.body;

    if (typeof sessionId !== 'string' || !sessionId) {
        return res.status(401).json({ message: 'Session not found' });
    }
    const session = await prisma.mobileAuthSession.findUnique({
        where: { id: sessionId },
        include: {
            employee: {
                include: {
                    designation: true,
                    Branch: { select: { attendanceMode: true } },
                    Department: { select: { name: true } }
                }
            }
        }
    });


    if (!session) {
        return res.status(401).json({ message: 'Session not found' });
    }
    if (session.expiresAt < new Date()) {
        return res.status(401).json({ message: 'Session expired. Please start again.' });
    }

    // Every earlier step must have been completed on the server — the app's
    // screens alone are not proof. Phone OTP may be skipped only when this
    // backend is configured to skip it (MOBILE_SKIP_PHONE_OTP=true).
    if (!phoneOk(session) || !session.emailVerified || !session.identityOk) {
        return res.status(401).json({ message: 'Please verify your phone/email code first' });
    }

    const employee = session.employee;
    if (
        employee.employeeCode !== employeeCode ||
        employee.bloodGroup !== bloodGroup
    ) {
        const ended = await wrongAnswer(sessionId);
        return res.status(401).json({ message: ended ? TOO_MANY : 'Verification failed' });
    }

    const access = await getEmployeeAccess(employee.id);
    if (!access.exists || !access.active) {
        await abandon(sessionId);
        return res.status(403).json({ message: 'Your account is inactive. Please contact HR.' });
    }

    const user = await prisma.user.findUnique({
        where: { employeeCode }
    });
    if (!user) {
        return res.status(401).json({ message: 'No login exists for this employee. Please contact HR.' });
    }

    // Google Authenticator for HR / Management / Operations, as on the web.
    // Checked whenever a code is sent; required once MOBILE_MFA_ENFORCED is on
    // (after the app version with the code field is live in the stores).
    const needsMfa = requiresMfa({
        departmentId: employee.departmentId,
        roleId: employee.roleId,
        departmentName: employee.Department?.name,
    });
    let mfaPassed = false;
    if (needsMfa) {
        const codeSent = mfaCode !== undefined && mfaCode !== null && String(mfaCode).trim() !== '';
        if (codeSent || config.flags.mobileMfaEnforced) {
            if (!user.totpEnabledAt) {
                return res.status(403).json({
                    message: 'Set up Google Authenticator by signing in on the web portal first, then sign in here.',
                    next: 'MFA_SETUP_ON_WEB',
                });
            }
            if (!codeSent) {
                return res.status(401).json({ message: 'Enter the 6-digit code from Google Authenticator.', next: 'MFA' });
            }
            try {
                await verifyMfaCode(user, mfaCode);
                mfaPassed = true;
            } catch (e) {
                await prisma.loginHistory.create({ data: { userId: user.id, userAgent: UA_MOBILE, success: false } }).catch(() => { });
                if (e instanceof SecurityError) {
                    const ended = await wrongAnswer(sessionId);
                    return res.status(e.status).json({ message: ended ? TOO_MANY : e.message, next: 'MFA' });
                }
                throw e;
            }
        }
    }

    // Get role from Employee table
    const empRole = await prisma.role.findUnique({ where: { id: employee.roleId }, select: { name: true } });
    const roleName = empRole?.name ?? user.role;

    const accessToken = jwt.sign(
        {
            userId: user.id,
            empId: employee.id,
            role: roleName
        },
        config.jwtSecret,
        { expiresIn: ACCESS_TTL }
    );

    const refreshToken = await createMobileRefreshToken(user.id, mfaPassed);

    wrongAnswers.delete(sessionId);
    await prisma.mobileAuthSession.delete({ where: { id: sessionId } });
    await prisma.loginHistory.create({ data: { userId: user.id, userAgent: UA_MOBILE, success: true } }).catch(() => { });
    await prisma.user.update({ where: { id: user.id }, data: { lastLogin: new Date() } }).catch(() => { });

    res.json({
        accessToken,
        refreshToken,

        // user details
        username: user.username,
        employeeCode: user.employeeCode,
        id: user.id,
        role: roleName,

        // employee details
        empId: employee.id,
        deptId: employee.departmentId,
        designation: employee.designation?.name || '',
        photoUrl: employee.photoUrl || null,
        roleId: employee.roleId,
        gender: employee.gender || '',
        attendanceMode: resolveAttendanceMode(employee)
    });

};
export const refreshAccessToken = async (req: Request, res: Response) => {
    const { refreshToken } = req.body ?? {};
    if (typeof refreshToken !== 'string' || !refreshToken) {
        return res.status(401).json({ message: 'Invalid refresh token' });
    }

    const stored = await findMobileRefreshToken(refreshToken);

    if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
        return res.status(401).json({ message: 'Invalid refresh token' });
    }

    const employee = await prisma.employee.findFirst({
        where: { employeeCode: stored.user.employeeCode },
        include: { role: { select: { name: true } }, Department: { select: { name: true } } }
    });

    const revoke = () => prisma.refreshToken
        .update({ where: { id: stored.id }, data: { revokedAt: new Date() } })
        .catch(() => { });

    if (!employee) {
        await revoke();
        return res.status(401).json({ message: 'Invalid refresh token' });
    }

    // Terminated / suspended / access revoked → the phone is signed out here,
    // within an hour, instead of keeping a working session for 60 days.
    const access = await getEmployeeAccess(employee.id);
    if (
        !access.exists ||
        !access.active ||
        (access.accessRevokedAt && stored.createdAt < access.accessRevokedAt)
    ) {
        await revoke();
        return res.status(401).json({ message: 'Your account is inactive. Please contact HR.' });
    }

    // Once Authenticator is required on mobile, sessions opened without it
    // (before the switch) for staff who need it are ended.
    if (config.flags.mobileMfaEnforced && stored.userAgent !== UA_MOBILE_MFA) {
        const needsMfa = requiresMfa({
            departmentId: employee.departmentId,
            roleId: employee.roleId,
            departmentName: employee.Department?.name,
        });
        if (needsMfa) {
            await revoke();
            return res.status(401).json({ message: 'Please sign in again with Google Authenticator.' });
        }
    }

    const accessToken = jwt.sign(
        {
            userId: stored.user.id,
            role: employee.role?.name ?? stored.user.role,
            empId: employee.id,
        },
        config.jwtSecret,
        { expiresIn: ACCESS_TTL }
    );

    res.json({ accessToken });
};
