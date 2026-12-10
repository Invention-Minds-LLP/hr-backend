import { Request, Response } from "express";
// import { PrismaClient } from "@prisma/client";

// const prisma = new PrismaClient();
import { prisma } from "../../lib/prisma";
import { getEmployeeAccess } from "../../lib/employeeAccess";
import jwt from "jsonwebtoken";
import { config } from "../../config";
import type { AuthenticatedRequest } from "../../middleware/authMiddleware";

// --- SSE Client list (for live updates) ---
let clients: Client[] = [];

interface Client {
  employeeId: number;
  res: Response;
}

/** How long a stream ticket is usable. Long enough to open the EventSource
 *  immediately after fetching it, short enough that a ticket leaked via a
 *  proxy/access log is worthless by the time anyone reads it. */
const STREAM_TICKET_TTL_SECONDS = 60;

/** Keep-alive interval for open streams — well under nginx's 60s proxy_read_timeout. */
const SSE_HEARTBEAT_MS = 25 * 1000;

/**
 * Mint a one-minute ticket authorising an SSE subscription.
 *
 * EventSource cannot send request headers, so the stream itself can't carry a
 * Bearer token — which is why it used to trust `?employeeId=` and let anyone
 * subscribe to anyone. Instead the client calls THIS endpoint (a normal
 * authenticated request), and puts the resulting short-lived ticket in the
 * stream URL. The subscriber's identity is signed into the ticket, so the
 * query string is no longer trusted for anything.
 */
export const issueStreamTicket = (req: AuthenticatedRequest, res: Response) => {
  const empId = Number(req.user?.empId ?? 0);
  if (!empId) {
    return res.status(403).json({ message: "Forbidden: no employee on this session" });
  }

  const ticket = jwt.sign({ empId, purpose: "sse" }, config.jwtSecret, {
    expiresIn: STREAM_TICKET_TTL_SECONDS,
  });
  return res.json({ ticket, expiresIn: STREAM_TICKET_TTL_SECONDS });
};

/**
 * Server-Sent Events registration endpoint.
 * Clients connect here to receive real-time notifications.
 *
 * Authorised by the ticket from `issueStreamTicket` — never by the query
 * string. Note the ticket is validated once, at connect time: a stream already
 * open when an employee is deactivated survives until the client disconnects
 * (their next reconnect can't get a ticket, since that path is authenticated).
 */
export const registerForNotifications = (req: Request, res: Response): void => {
  // Reject BEFORE flushing SSE headers so the client sees a real HTTP status
  // (EventSource fires onerror) instead of a 200 stream carrying an error event.
  const rawTicket = String(req.query.ticket || "");
  if (!rawTicket) {
    res.status(401).json({ message: "Unauthorized: stream ticket required" });
    return;
  }

  let employeeId: number;
  try {
    const payload = jwt.verify(rawTicket, config.jwtSecret) as any;
    if (payload?.purpose !== "sse") {
      // Refuse anything that isn't a purpose-built ticket — in particular a
      // full access token, which must never become a URL parameter.
      res.status(401).json({ message: "Unauthorized: invalid stream ticket" });
      return;
    }
    employeeId = Number(payload.empId ?? 0);
  } catch {
    res.status(401).json({ message: "Unauthorized: expired or invalid stream ticket" });
    return;
  }

  if (!employeeId) {
    res.status(401).json({ message: "Unauthorized: invalid stream ticket" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  // nginx buffers proxied responses by default, which would hold notifications
  // back until its buffer fills. This tells it to pass the stream straight through.
  res.setHeader("X-Accel-Buffering", "no");
  // CORS is handled by the global allowlist in index.ts. This used to hand-set
  // `Access-Control-Allow-Origin: *`, which overrode that allowlist and let any
  // site on the internet open the stream.

  res.flushHeaders();

  // Add client to the active list
  clients.push({ employeeId, res });
  console.log(`🔗 Employee ${employeeId} connected. Total clients: ${clients.length}`);

  // A proxy drops a connection it sees as idle (nginx: 60s by default), which
  // made every open tab reconnect about once a minute. An SSE comment line
  // (": …") keeps it busy and is ignored by EventSource.
  const heartbeat = setInterval(() => res.write(": ping\n\n"), SSE_HEARTBEAT_MS);

  // Handle disconnect
  req.on("close", () => {
    clearInterval(heartbeat);
    clients = clients.filter(c => c.res !== res);
    console.log(`❌ Employee ${employeeId} disconnected. Remaining: ${clients.length}`);
  });
};

/**
 * Notify all connected clients about a new notification.
 */
export const broadcastNotification = (notification: { employeeId: number | null; message: string }) => {
  if (!notification.employeeId) return; // 🧱 Skip invalid notifications

  console.log("📢 Broadcasting to employee:", notification.employeeId);

  clients.forEach(client => {

    if (client.employeeId === notification.employeeId) {
      console.log('   ✉️ Sending to employee:', client.employeeId);
      client.res.write(`event: notification\n`);
      client.res.write(`data: ${JSON.stringify(notification)}\n\n`);
    }
  });
};

// -------------------------
// CRUD CONTROLLERS
// -------------------------

/**
 * Pick a short, emoji-led title from the message content so notifications no
 * longer all show a generic "New Notification". Callers may pass an explicit
 * title to override this. Order matters — more specific keywords come first.
 */
export const deriveNotificationTitle = (message: string): string => {
  const m = (message || '').toLowerCase();
  const rules: [RegExp, string][] = [
    [/\bmeet\s+(the\s+)?hr\b|late by|late arrival|coming late/, '⏰ Attendance Alert'],
    [/self\s*rating|weekly self/, '⭐ Weekly Rating'],
    [/weekly|tracker|\btask(s)?\b/, '📅 Weekly Tracker'],
    [/intern/, '🎓 Internship'],
    [/leave/, '🌴 Leave Update'],
    [/appraisal/, '📊 Appraisal'],
    [/offer|candidate|recruit|interview|application|referral/, '📄 Recruitment'],
    [/incident/, '⚠️ Incident'],
    [/resign|notice period/, '📝 Resignation'],
    [/payroll|salary|stipend|incentive|\bloan\b|encash/, '💰 Payroll'],
    [/grievance|posh|complaint/, '🛡️ Grievance'],
    [/certificate/, '📜 Certificate'],
    [/survey/, '📋 Survey'],
    [/training/, '🎯 Training'],
    [/attendance|present|absent|regulari[sz]e|shift|biometric/, '🕒 Attendance'],
  ];
  for (const [re, title] of rules) if (re.test(m)) return title;
  return '🔔 HR Minds';
};

export const createNotification = async (employeeId: number, message: string, title?: string) => {
  try {
    // Don't write notifications for ex-employees / suspended / sabbatical.
    // They can't see them (auth gate blocks login) and storing them just
    // pollutes the DB + fires a wasted socket broadcast and push.
    const access = await getEmployeeAccess(employeeId);
    if (!access.active) {
      console.log(
        `[notify] skipping notification for emp ${employeeId} — status=${access.status ?? 'missing'}`,
      );
      return null;
    }

    const finalTitle = title || deriveNotificationTitle(message);

    const notification = await prisma.notification.create({
      data: {
        employeeId,
        title: finalTitle,
        message,
        isRead: false,
        channel: 'PUSH'
      },
    });

    // Immediately broadcast it to the correct employee
    broadcastNotification(notification);
    // 🔹 Mobile Push
    await sendPushNotification(employeeId, message, finalTitle);
    return notification;
  } catch (error) {
    console.error("❌ Failed to create notification:", error);
  }
};


// GET all notifications (optionally filtered by employeeId)
export const getNotifications = async (req: Request, res: Response) => {
  try {
    // Always the caller's own notifications; ?employeeId= is ignored (it let
    // anyone read anyone's feed).
    const employeeId = Number((req as any).user?.empId ?? 0);
    if (!employeeId) return res.json([]);

    const notifications = await prisma.notification.findMany({
      where: {
        employeeId,
        isRead: false,
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(notifications);
  } catch (error) {
    console.error("❌ Failed to fetch notifications:", error);
    res.status(500).json({ error: "Failed to fetch notifications" });
  }
};

// MARK notification as read
export const markAsRead = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const me = Number((req as any).user?.empId ?? 0);

    // Only your own notification.
    const result = await prisma.notification.updateMany({
      where: { id: Number(id), employeeId: me },
      data: { isRead: true },
    });
    if (result.count === 0) return res.status(404).json({ error: "Notification not found" });

    res.json({ id: Number(id), isRead: true });
  } catch (error) {
    res.status(500).json({ error: "Failed to mark notification as read" });
  }
};

// DELETE notification
export const deleteNotification = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const me = Number((req as any).user?.empId ?? 0);

    const result = await prisma.notification.deleteMany({
      where: { id: Number(id), employeeId: me },
    });
    if (result.count === 0) return res.status(404).json({ error: "Notification not found" });

    res.json({ message: "Notification deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: "Failed to delete notification" });
  }
};
export const saveDeviceToken = async (req: AuthenticatedRequest, res: Response) => {
  const { token, platform } = req.body;

  // Identity comes from the session, never the body. Previously this was an
  // unauthenticated upsert keyed on `token`, so anyone could re-point an
  // existing device token at a different employeeId and hijack their push feed.
  const employeeId = Number(req.user?.empId ?? 0);
  if (!employeeId) {
    return res.status(403).json({ error: 'Forbidden: no employee on this session' });
  }
  if (!token) {
    return res.status(400).json({ error: 'Missing data' });
  }

  await prisma.deviceToken.upsert({
    where: { token },
    update: { employeeId },
    create: { employeeId, token, platform }
  });

  res.json({ success: true });
};
export const removeDeviceToken = async (req: Request, res: Response) => {
  const { token } = req.body;

  if (!token) {
    return res.status(400).json({ error: "Token required" });
  }

  // Only unregister a token that belongs to the caller.
  const me = Number((req as any).user?.empId ?? 0);
  await prisma.deviceToken.deleteMany({
    where: { token, employeeId: me }
  });

  res.json({ success: true });
};


import admin from '../../lib/firebase';
import axios from 'axios';

// The Expo app (hrminds-expo, v1.1.0+) registers Expo push tokens through the
// same /notifications/device-token endpoint; the older Capacitor app registers
// FCM tokens. Both live in DeviceToken and are told apart by their prefix.
const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_BATCH = 100; // Expo accepts up to 100 messages per request
const isExpoToken = (t: string) => t.startsWith('ExponentPushToken[') || t.startsWith('ExpoPushToken[');

/** FCM per-token error codes that mean the token will never work again. */
const DEAD_FCM_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

type ExpoTicket = { status: 'ok' | 'error'; id?: string; message?: string; details?: { error?: string } };

async function sendExpoPush(tokens: string[], title: string, body: string) {
  for (let i = 0; i < tokens.length; i += EXPO_BATCH) {
    const chunk = tokens.slice(i, i + EXPO_BATCH);
    try {
      const r = await axios.post<{ data: ExpoTicket[] }>(
        EXPO_PUSH_URL,
        chunk.map((to) => ({
          to,
          title,
          body,
          data: { route: '/notifications' },
          sound: 'default',
          priority: 'high',
          channelId: 'alerts',
        })),
        {
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}),
          },
          timeout: 15_000,
        },
      );
      const tickets = r.data?.data ?? [];
      for (let j = 0; j < tickets.length; j++) {
        // Uninstalled app or rotated token — stop sending to it.
        if (tickets[j].status === 'error' && tickets[j].details?.error === 'DeviceNotRegistered') {
          await prisma.deviceToken.deleteMany({ where: { token: chunk[j] } });
        }
      }
    } catch (e) {
      console.error('[push] Expo send failed:', (e as Error).message);
    }
  }
}

export const sendPushNotification = async (
  employeeId: number,
  message: string,
  title?: string
) => {
  // Belt-and-braces — if someone calls this directly (bypassing
  // createNotification), still refuse to push to inactive accounts.
  const access = await getEmployeeAccess(employeeId);
  if (!access.active) {
    console.log(
      `[push] skipping push for emp ${employeeId} — status=${access.status ?? 'missing'}`,
    );
    return;
  }

  const tokens = await prisma.deviceToken.findMany({
    where: { employeeId }
  });

  if (!tokens.length) return;

  const finalTitle = title || deriveNotificationTitle(message);
  const expoTokens = tokens.filter(t => isExpoToken(t.token)).map(t => t.token);
  const fcmTokens = tokens.filter(t => !isExpoToken(t.token));

  if (expoTokens.length) {
    await sendExpoPush(expoTokens, finalTitle, message);
  }

  if (!fcmTokens.length) return;

  const payload = {
    notification: {
      title: finalTitle,
      body: message,
    },
    data: {
      route: '/notifications'
    }
  };

  const response = await admin.messaging().sendEachForMulticast({
    tokens: fcmTokens.map(t => t.token),
    ...payload
  });

  // Remove only tokens FCM reports as dead (app uninstalled / token rotated /
  // malformed). Transient failures (network, quota, server errors) keep the
  // token, so a hiccup no longer silently unsubscribes the employee from push.
  const deadTokens = response.responses
    .map((r, i) => (!r.success && r.error && DEAD_FCM_TOKEN_CODES.has(r.error.code) ? fcmTokens[i].token : null))
    .filter((t): t is string => !!t);

  if (deadTokens.length) {
    await prisma.deviceToken.deleteMany({ where: { token: { in: deadTokens } } });
  }
};
