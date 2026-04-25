/**
 * Event Management System — Express Server (MySQL version)
 * All routes updated to async/await for MySQL
 */

require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const path    = require('path');
const crypto  = require('crypto');
const bcrypt  = require('bcryptjs');
const { db, initDB } = require('./database');
const {
  AuthService, Organizer, Guest, Participant,
  Event, Registration, Notification, NotificationBatch, EventFeedback,
  UserRepository, EventRepository, EventAssistantRepository, NotificationBatchRepository, EventFeedbackRepository, RegistRepository, NotifiRepository
} = require('./models');
const { authMiddleware, organizerOnly, adminOnly, organizerOrAdmin } = require('./middleware');
const { isEmailConfigured, getEmailStatus, sendEmails } = require('./emailService');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

async function isAttendanceManager(user, event_ID) {
  if (!user || !event_ID) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'organizer') {
    const event = await EventRepository.findById(event_ID);
    return !!event && event.organizerID === user.user_ID;
  }
  const assignment = await EventAssistantRepository.findOne({
    event_ID,
    assistant_ID: user.user_ID
  });
  return !!assignment;
}

function isCompletedEvent(event) {
  return !!event && getLifecycleStatus(event) === 'ended';
}

async function deleteEventCompletely(event_ID) {
  await db.query('DELETE FROM notifications WHERE event_ID = ?', [event_ID]);
  await db.query('DELETE FROM event_assistants WHERE event_ID = ?', [event_ID]);
  await db.query('DELETE FROM registrations WHERE event_ID = ?', [event_ID]);
  await db.query('DELETE FROM event_feedback WHERE event_ID = ?', [event_ID]);
  await db.query('DELETE FROM notification_batches WHERE event_ID = ?', [event_ID]);
  await db.delete('events', event_ID);
}

function isPastEvent(dateValue) {
  if (!dateValue) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const eventDate = new Date(dateValue);
  eventDate.setHours(0, 0, 0, 0);
  return eventDate < today;
}

function buildEventShareLink(req, event_ID) {
  const host = req.get('host');
  const protocol = req.protocol || 'http';
  return `${protocol}://${host}/?event=${encodeURIComponent(event_ID)}`;
}

function createOtpCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function toSqlDateTime(date) {
  return new Date(date).toISOString().slice(0, 19).replace('T', ' ');
}

function padDatePart(value) {
  return String(value).padStart(2, '0');
}

function formatLocalDateTimeParts(year, month, day, hour, minute, second) {
  return `${year}-${padDatePart(month)}-${padDatePart(day)} ${padDatePart(hour)}:${padDatePart(minute)}:${padDatePart(second)}`;
}

function formatDateTimeFromLocalDate(date) {
  return formatLocalDateTimeParts(
    date.getFullYear(),
    date.getMonth() + 1,
    date.getDate(),
    date.getHours(),
    date.getMinutes(),
    date.getSeconds()
  );
}

function formatDateTimeFromUtcDate(date) {
  return formatLocalDateTimeParts(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds()
  );
}

function normalizeEventDateTimeString(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const normalized = value.trim().replace('T', ' ');
    const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (match) {
      const [, year, month, day, hour, minute, second = '00'] = match;
      return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
    }
  }
  return null;
}

function normalizeStoredEventDateTimeValue(value) {
  const normalized = normalizeEventDateTimeString(value);
  if (normalized) return normalized;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return formatDateTimeFromUtcDate(value);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return formatDateTimeFromLocalDate(date);
}

function toLocalSqlDateTime(dateInput) {
  const normalized = normalizeEventDateTimeString(dateInput);
  if (normalized) return normalized;
  const date = new Date(dateInput);
  if (!Number.isFinite(date.getTime())) return null;
  return formatDateTimeFromLocalDate(date);
}

function parseDateTime(dateInput) {
  if (!dateInput) return null;
  if (dateInput instanceof Date && Number.isFinite(dateInput.getTime())) {
    return new Date(
      dateInput.getUTCFullYear(),
      dateInput.getUTCMonth(),
      dateInput.getUTCDate(),
      dateInput.getUTCHours(),
      dateInput.getUTCMinutes(),
      dateInput.getUTCSeconds(),
      dateInput.getUTCMilliseconds()
    );
  }
  if (typeof dateInput === 'string') {
    const normalized = normalizeEventDateTimeString(dateInput);
    if (normalized) {
      const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
      if (match) {
        const [, year, month, day, hour, minute, second] = match;
        return new Date(
          Number(year),
          Number(month) - 1,
          Number(day),
          Number(hour),
          Number(minute),
          Number(second)
        );
      }
    }
  }
  const date = new Date(dateInput);
  return Number.isFinite(date.getTime()) ? date : null;
}

function resolveEventWindow(event) {
  const start = parseDateTime(event?.startDateTime) || parseDateTime(event?.date ? `${event.date}T09:00:00` : null);
  let end = parseDateTime(event?.endDateTime);
  if (!end && start) {
    end = new Date(start.getTime() + (60 * 60 * 1000));
  }
  return { start, end };
}

function getLifecycleStatus(event, now = new Date()) {
  if (!event) return 'upcoming';
  if (event.status === 'cancelled') return 'cancelled';
  if (event.status === 'completed') return 'ended';
  const { start, end } = resolveEventWindow(event);
  if (end && now >= end) return 'ended';
  if (start && now >= start) return 'ongoing';
  if (start) {
    const timeUntilStart = start.getTime() - now.getTime();
    if (timeUntilStart > 0 && timeUntilStart <= 2 * 60 * 60 * 1000) {
      return 'starting_soon';
    }
  }
  return 'upcoming';
}

function decorateEvent(event) {
  if (!event) return event;
  const normalizedStartDateTime = normalizeStoredEventDateTimeValue(event.startDateTime);
  const normalizedEndDateTime = normalizeStoredEventDateTimeValue(event.endDateTime);
  const normalizedDate = normalizeStoredEventDateTimeValue(event.date)?.slice(0, 10)
    || (typeof event.date === 'string' ? event.date.slice(0, 10) : null)
    || (event.date instanceof Date ? formatDateTimeFromUtcDate(event.date).slice(0, 10) : null);
  const normalizedEvent = {
    ...event,
    date: normalizedDate || event.date,
    startDateTime: normalizedStartDateTime,
    endDateTime: normalizedEndDateTime
  };
  const { start, end } = resolveEventWindow(normalizedEvent);
  return {
    ...normalizedEvent,
    startDateTime: normalizedStartDateTime || (start ? toLocalSqlDateTime(start) : null),
    endDateTime: normalizedEndDateTime || (end ? toLocalSqlDateTime(end) : null),
    lifecycleStatus: getLifecycleStatus(normalizedEvent)
  };
}

function normalizeOtpCode(value) {
  const arabicIndic = '٠١٢٣٤٥٦٧٨٩';
  const easternArabicIndic = '۰۱۲۳۴۵۶۷۸۹';
  return String(value || '')
    .trim()
    .replace(/[٠-٩]/g, (digit) => String(arabicIndic.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String(easternArabicIndic.indexOf(digit)));
}

async function sendPasswordResetOtp(user) {
  if (!isEmailConfigured()) {
    throw new Error('SMTP is not configured yet');
  }

  const code = createOtpCode();
  const otpHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const otp_ID = crypto.randomUUID();

  await db.query('DELETE FROM password_reset_otps WHERE user_ID = ? AND usedAt IS NULL', [user.user_ID]);
  await db.query(
    `INSERT INTO password_reset_otps (otp_ID, user_ID, otpHash, expiresAt, createdAt)
     VALUES (?, ?, ?, ?, ?)`,
    [otp_ID, user.user_ID, otpHash, toSqlDateTime(expiresAt), toSqlDateTime(new Date())]
  );

  const emailResult = await sendEmails({
    recipients: [user.email],
    subject: 'Your Event System verification code',
    html: `<div dir="auto"><p>Hello ${user.name},</p><p>Your verification code is <strong>${code}</strong>.</p><p>This code expires in 10 minutes.</p></div>`,
    text: `Hello ${user.name}, your verification code is ${code}. It expires in 10 minutes.`
  });

  if (!emailResult.enabled || emailResult.sent < 1) {
    throw new Error(emailResult.errors?.[0] || 'Failed to send verification code');
  }
}

// ============================================================
// AUTH ROUTES
// ============================================================

// POST /api/auth/register
app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, name, email, password, role } = req.body;
    if (!username || !name || !email || !password)
      return res.status(400).json({ error: 'All fields are required' });
    const result = await AuthService.register({ username, name, email, password, role: role || 'guest' });
    res.status(201).json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// POST /api/auth/login  — accepts email OR username
app.post('/api/auth/login', async (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password)
      return res.status(400).json({ error: 'Enter your email/username and password' });
    const result = await AuthService.login({ identifier, password });
    res.json(result);
  } catch (e) { res.status(401).json({ error: e.message }); }
});

// POST /api/auth/logout
app.post('/api/auth/logout', authMiddleware, (req, res) => {
  res.json(AuthService.logout());
});

// GET /api/auth/me
app.get('/api/auth/me', authMiddleware, async (req, res) => {
  const { password: _, ...pub } = req.user;
  res.json(pub);
});

// PATCH /api/auth/profile
app.patch('/api/auth/profile', authMiddleware, async (req, res) => {
  try {
    const allowed = ['name', 'email', 'username'];
    const updates = {};
    for (const k of allowed) if (req.body[k]) updates[k] = req.body[k];
    if (updates.username) {
      const taken = await db.findOne('users', { username: updates.username });
      if (taken && taken.user_ID !== req.user.user_ID)
        return res.status(400).json({ error: 'Username already taken' });
    }
    await db.update('users', req.user.user_ID, updates);
    const updated = await UserRepository.findUserBy_ID(req.user.user_ID);
    const { password: _, ...pub } = updated;
    res.json(pub);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/auth/change-password', authMiddleware, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const result = await AuthService.changePassword({
      user: req.user,
      auth: req.auth,
      currentPassword,
      newPassword
    });
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/auth/forgot-password/request', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Registered email is required' });

    const user = await db.findOne('users', { email });
    if (!user) {
      return res.status(400).json({ error: 'البريد غير مسجل مسبقاً يرجى التحقق' });
    }

    await sendPasswordResetOtp(user);
    res.json({ message: 'Verification code sent to your email.' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/auth/forgot-password/verify', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const otp = normalizeOtpCode(req.body.otp);
    if (!email || !otp) return res.status(400).json({ error: 'Email and verification code are required' });

    const user = await db.findOne('users', { email });
    if (!user) return res.status(400).json({ error: 'Invalid verification request' });

    const otpRows = await db.query(
      `SELECT * FROM password_reset_otps
       WHERE user_ID = ? AND usedAt IS NULL
       ORDER BY createdAt DESC
       LIMIT 1`,
      [user.user_ID]
    );
    const otpRecord = otpRows[0];
    if (!otpRecord) return res.status(400).json({ error: 'Verification code is invalid or expired' });

    const expiryTime = new Date(otpRecord.expiresAt).getTime();
    if (!Number.isFinite(expiryTime) || expiryTime < Date.now()) {
      return res.status(400).json({ error: 'Verification code is invalid or expired' });
    }

    const valid = await bcrypt.compare(otp, otpRecord.otpHash);
    if (!valid) return res.status(400).json({ error: 'Verification code is invalid or expired' });

    await db.query(
      'UPDATE password_reset_otps SET usedAt = ? WHERE otp_ID = ?',
      [toSqlDateTime(new Date()), otpRecord.otp_ID]
    );

    const token = AuthService.issueToken(user, { passwordResetVerified: true });
    res.json({
      token,
      user: AuthService.sanitizeUser(user),
      passwordResetRequired: true
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/auth/check-username/:username
app.get('/api/auth/check-username/:username', async (req, res) => {
  const existing = await db.findOne('users', { username: req.params.username });
  res.json({ available: !existing });
});

// GET /api/users/search?q=username  — for organizer to add participants by username
app.get('/api/users/search', authMiddleware, async (req, res) => {
  if (!['organizer', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.json([]);
    const users = await db.query(
      "SELECT user_ID, username, name, email, role FROM users WHERE username LIKE ? OR name LIKE ? OR email LIKE ? ORDER BY username ASC LIMIT 10",
      [`%${q}%`, `%${q}%`, `%${q}%`]
    );
    res.json(users);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/admin/users', authMiddleware, adminOnly, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const filterClause = q
      ? `WHERE u.username LIKE ? OR u.name LIKE ? OR u.email LIKE ? OR u.role LIKE ?`
      : '';
    const params = q ? Array(4).fill(`%${q}%`) : [];
    const users = await db.query(
      `
        SELECT
          u.user_ID,
          u.username,
          u.name,
          u.email,
          u.role,
          u.createdAt,
          COUNT(DISTINCT r.registration_ID) AS registrationsCount,
          COUNT(DISTINCT e.event_ID) AS organizedEventsCount,
          COUNT(DISTINCT ea.assignment_ID) AS assignedEventsCount,
          COUNT(DISTINCT CASE WHEN n.\`read\` = 0 THEN n.notification_ID END) AS unreadNotifications
        FROM users u
        LEFT JOIN registrations r ON r.guest_ID = u.user_ID
        LEFT JOIN events e ON e.organizerID = u.user_ID
        LEFT JOIN event_assistants ea ON ea.assistant_ID = u.user_ID
        LEFT JOIN notifications n ON n.user_ID = u.user_ID
        ${filterClause}
        GROUP BY u.user_ID
        ORDER BY u.createdAt DESC
      `,
      params
    );
    res.json(users);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/users/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const profileRows = await db.query(
      `
        SELECT
          u.user_ID,
          u.username,
          u.name,
          u.email,
          u.role,
          u.createdAt,
          COUNT(DISTINCT r.registration_ID) AS registrationsCount,
          COUNT(DISTINCT e.event_ID) AS organizedEventsCount,
          COUNT(DISTINCT ea.assignment_ID) AS assignedEventsCount,
          COUNT(DISTINCT CASE WHEN n.\`read\` = 0 THEN n.notification_ID END) AS unreadNotifications
        FROM users u
        LEFT JOIN registrations r ON r.guest_ID = u.user_ID
        LEFT JOIN events e ON e.organizerID = u.user_ID
        LEFT JOIN event_assistants ea ON ea.assistant_ID = u.user_ID
        LEFT JOIN notifications n ON n.user_ID = u.user_ID
        WHERE u.user_ID = ?
        GROUP BY u.user_ID
      `,
      [req.params.id]
    );
    if (!profileRows.length) return res.status(404).json({ error: 'User not found' });

    const [recentRegistrations, organizedEvents, assignedEvents] = await Promise.all([
      db.query(
        `SELECT r.registration_ID, r.status, r.registrationDate, e.eventName, e.date
         FROM registrations r
         JOIN events e ON e.event_ID = r.event_ID
         WHERE r.guest_ID = ?
         ORDER BY r.registrationDate DESC
         LIMIT 5`,
        [req.params.id]
      ),
      db.query(
        `SELECT event_ID, eventName, date, status
         FROM events
         WHERE organizerID = ?
         ORDER BY createdAt DESC
         LIMIT 5`,
        [req.params.id]
      ),
      db.query(
        `SELECT e.event_ID, e.eventName, e.date, ea.assignmentRole, ea.assignedAt
         FROM event_assistants ea
         JOIN events e ON e.event_ID = ea.event_ID
         WHERE ea.assistant_ID = ?
         ORDER BY ea.assignedAt DESC
         LIMIT 5`,
        [req.params.id]
      )
    ]);

    res.json({
      profile: profileRows[0],
      recentRegistrations,
      organizedEvents,
      assignedEvents
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/users/:id/activity', authMiddleware, adminOnly, async (req, res) => {
  try {
    const activity = await db.query(
      `
        SELECT * FROM (
          SELECT 'registration' AS activityType, r.registrationDate AS activityAt,
                 CONCAT('Registered for ', e.eventName) AS title,
                 r.status AS activityStatus
          FROM registrations r
          JOIN events e ON e.event_ID = r.event_ID
          WHERE r.guest_ID = ?
          UNION ALL
          SELECT 'organized_event' AS activityType, e.createdAt AS activityAt,
                 CONCAT('Created event ', e.eventName) AS title,
                 e.status AS activityStatus
          FROM events e
          WHERE e.organizerID = ?
          UNION ALL
          SELECT 'assistant_assignment' AS activityType, ea.assignedAt AS activityAt,
                 CONCAT('Assigned to ', e.eventName) AS title,
                 ea.assignmentRole AS activityStatus
          FROM event_assistants ea
          JOIN events e ON e.event_ID = ea.event_ID
          WHERE ea.assistant_ID = ?
          UNION ALL
          SELECT 'notification' AS activityType, n.sentDate AS activityAt,
                 n.content AS title,
                 n.notificationType AS activityStatus
          FROM notifications n
          WHERE n.user_ID = ?
        ) activity
        ORDER BY activityAt DESC
        LIMIT 20
      `,
      [req.params.id, req.params.id, req.params.id, req.params.id]
    );
    res.json(activity);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/users/:id/notify', authMiddleware, adminOnly, async (req, res) => {
  try {
    const targetUser = await db.findOne('users', { user_ID: req.params.id });
    if (!targetUser) return res.status(404).json({ error: 'User not found' });

    const { content, notificationType, emailSync, emailSubject } = req.body;
    if (!content) return res.status(400).json({ error: 'Notification content is required' });

    const batch = new NotificationBatch({
      organizer_ID: req.user.user_ID,
      content,
      notificationType: notificationType || 'system',
      emailSync: !!emailSync,
      emailSubject: emailSubject || null,
      recipientScope: 'specific',
      targetUser_ID: targetUser.user_ID
    });
    await batch.save();

    const notification = new Notification({
      user_ID: targetUser.user_ID,
      content,
      notificationType: notificationType || 'system',
      batch_ID: batch.batch_ID,
      sentBy: req.user.user_ID,
      channel: emailSync ? 'email_sync' : 'in_app'
    });
    await notification.save();

    let email = { enabled: isEmailConfigured(), sent: 0, skipped: 1 };
    if (emailSync) {
      email = await sendEmails({
        recipients: [targetUser.email],
        subject: emailSubject || 'System notification',
        html: `<div dir="auto"><p>${content}</p></div>`,
        text: content
      });
    }

    res.json({ message: 'Notification sent', email });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/email/status', authMiddleware, async (req, res) => {
  const status = await getEmailStatus();
  res.json(status);
});

// ============================================================
// EVENT ROUTES
// ============================================================

// GET /api/events
app.get('/api/events', authMiddleware, async (req, res) => {
  try {
    const events = await db.query(`
      SELECT e.*,
        COALESCE(reg.registrationCount, 0) as registrationCount,
        u.name as organizerName, u.username as organizerUsername,
        CASE WHEN ea.assistant_ID IS NULL THEN 0 ELSE 1 END as isAssistant
      FROM events e
      LEFT JOIN (
        SELECT event_ID, COUNT(*) as registrationCount
        FROM registrations
        WHERE status != 'cancelled'
        GROUP BY event_ID
      ) reg ON reg.event_ID = e.event_ID
      LEFT JOIN users u ON u.user_ID = e.organizerID
      LEFT JOIN event_assistants ea
        ON ea.event_ID = e.event_ID
       AND ea.assistant_ID = ?
      ORDER BY e.date ASC
    `, [req.user.user_ID]);
    res.json(events.map(decorateEvent));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/events/public/:id  — public endpoint for share links (no auth needed for data)
app.get('/api/events/public/:id', async (req, res) => {
  res.set('Cache-Control', 'public, max-age=30'); // 30s cache for share links
  try {
    const ev = await db.query(`
      SELECT e.*, u.name as organizerName,
        COALESCE(reg.registrationCount, 0) as registrationCount
      FROM events e
      LEFT JOIN (
        SELECT event_ID, COUNT(*) as registrationCount
        FROM registrations
        WHERE status != 'cancelled'
        GROUP BY event_ID
      ) reg ON reg.event_ID = e.event_ID
      LEFT JOIN users u ON u.user_ID = e.organizerID
      WHERE e.event_ID = ?
    `, [req.params.id]);
    if (!ev.length) return res.status(404).json({ error: 'Event not found' });
    res.json(decorateEvent(ev[0]));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/events/:id
app.get('/api/events/:id', authMiddleware, async (req, res) => {
  try {
    const ev = await db.query(`
      SELECT e.*,
        COALESCE(reg.registrationCount, 0) as registrationCount,
        u.name as organizerName,
        u.username as organizerUsername,
        CASE WHEN ea.assistant_ID IS NULL THEN 0 ELSE 1 END as isAssistant
      FROM events e
      LEFT JOIN (
        SELECT event_ID, COUNT(*) as registrationCount
        FROM registrations
        WHERE status != 'cancelled'
        GROUP BY event_ID
      ) reg ON reg.event_ID = e.event_ID
      LEFT JOIN users u ON u.user_ID = e.organizerID
      LEFT JOIN event_assistants ea
        ON ea.event_ID = e.event_ID
       AND ea.assistant_ID = ?
      WHERE e.event_ID = ?
    `, [req.user.user_ID, req.params.id]);
    if (!ev.length) return res.status(404).json({ error: 'Event not found' });
    const assistants = await db.query(`
      SELECT ea.assignment_ID, ea.assignmentRole, ea.assignedAt,
             u.user_ID, u.username, u.name, u.email
      FROM event_assistants ea
      JOIN users u ON u.user_ID = ea.assistant_ID
      WHERE ea.event_ID = ?
      ORDER BY ea.assignedAt ASC
    `, [req.params.id]);
    ev[0].assistants = assistants;
    res.json(decorateEvent(ev[0]));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/events — Event.createEvent()
app.post('/api/events', authMiddleware, organizerOnly, async (req, res) => {
  try {
    const {
      eventName, eventType, category, mode, startDateTime, endDateTime, location, description, capacity,
      participantUsernames, assistantUsernames, addAssistants
    } = req.body;
    if (!eventName || !startDateTime || !endDateTime)
      return res.status(400).json({ error: 'Event name, start date/time, and end date/time are required' });

    const normalizedStartDateTime = toLocalSqlDateTime(startDateTime);
    const normalizedEndDateTime = toLocalSqlDateTime(endDateTime);
    if (!normalizedStartDateTime || !normalizedEndDateTime) {
      return res.status(400).json({ error: 'Invalid event date or time' });
    }
    if (new Date(normalizedEndDateTime) <= new Date(normalizedStartDateTime)) {
      return res.status(400).json({ error: 'End date/time must be after start date/time' });
    }

    const ev = await Event.createEvent({
      eventName,
      eventType,
      category,
      mode,
      date: normalizedStartDateTime.slice(0, 10),
      startDateTime: normalizedStartDateTime,
      endDateTime: normalizedEndDateTime,
      location: mode === 'online' ? '' : location,
      description,
      capacity: capacity ? parseInt(capacity) : null,
      organizerID: req.user.user_ID
    });

    // Notify all users about new event
    const allUsers = await db.query('SELECT user_ID FROM users WHERE user_ID != ?', [req.user.user_ID]);
    for (const u of allUsers) {
      const n = new Notification({ user_ID: u.user_ID, content: `New event: "${eventName}" on ${normalizedStartDateTime.slice(0, 10)}`, notificationType: 'new_event' });
      await n.save();
    }

    // Auto-register participants by username if provided
    if (participantUsernames && participantUsernames.length) {
      for (const uname of participantUsernames) {
        const user = await db.findOne('users', { username: uname });
        if (user && user.user_ID !== req.user.user_ID) {
          try {
            const reg = new Registration({ event_ID: ev.event_ID, guest_ID: user.user_ID });
            await reg.save();
            // Notify them
            const n = new Notification({
              user_ID: user.user_ID,
              content: `You have been added to event: "${eventName}" on ${normalizedStartDateTime.slice(0, 10)}`,
              notificationType: 'registration'
            });
            await n.save();
          } catch (_) { /* skip duplicates */ }
        }
      }
    }

    if (addAssistants && assistantUsernames && assistantUsernames.length) {
      const org = new Organizer(req.user);
      const assignments = await org.assignAssistants({
        event_ID: ev.event_ID,
        assistantUsernames
      });

      for (const assignment of assignments) {
        const n = new Notification({
          user_ID: assignment.assistant_ID,
          content: `You were added as an attendance assistant for "${eventName}" on ${normalizedStartDateTime.slice(0, 10)}`,
          notificationType: 'assistant_assignment',
          event_ID: ev.event_ID,
          sentBy: req.user.user_ID
        });
        await n.save();
      }
    }

    res.status(201).json(decorateEvent(ev));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/assistant-events
app.get('/api/assistant-events', authMiddleware, async (req, res) => {
  try {
    const events = await db.query(`
      SELECT e.*, ea.assignmentRole, ea.assignedAt,
             u.name as organizerName, u.username as organizerUsername,
             COALESCE(reg.registrationCount, 0) as registrationCount
      FROM event_assistants ea
      JOIN events e ON e.event_ID = ea.event_ID
      JOIN users u ON u.user_ID = e.organizerID
      LEFT JOIN (
        SELECT event_ID, COUNT(*) as registrationCount
        FROM registrations
        WHERE status != 'cancelled'
        GROUP BY event_ID
      ) reg ON reg.event_ID = e.event_ID
      WHERE ea.assistant_ID = ?
      ORDER BY e.date ASC
    `, [req.user.user_ID]);
    res.json(events.map(decorateEvent));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/events/:id
app.patch('/api/events/:id', authMiddleware, organizerOnly, async (req, res) => {
  try {
    const ev = await EventRepository.findById(req.params.id);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    if (ev.organizerID !== req.user.user_ID) return res.status(403).json({ error: 'Forbidden' });
    const allowed = ['eventName','eventType','category','mode','date','startDateTime','endDateTime','location','description','capacity','status'];
    const updates = {};
    for (const k of allowed) if (req.body[k] !== undefined) updates[k] = req.body[k];
    if (updates.startDateTime !== undefined) {
      updates.startDateTime = toLocalSqlDateTime(updates.startDateTime);
      if (!updates.startDateTime) return res.status(400).json({ error: 'Invalid start date/time' });
      updates.date = updates.startDateTime.slice(0, 10);
    }
    if (updates.endDateTime !== undefined) {
      updates.endDateTime = toLocalSqlDateTime(updates.endDateTime);
      if (!updates.endDateTime) return res.status(400).json({ error: 'Invalid end date/time' });
    }
    const effectiveStart = updates.startDateTime || ev.startDateTime;
    const effectiveEnd = updates.endDateTime || ev.endDateTime;
    if (effectiveStart && effectiveEnd && new Date(effectiveEnd) <= new Date(effectiveStart)) {
      return res.status(400).json({ error: 'End date/time must be after start date/time' });
    }
    if ((updates.mode || ev.mode) === 'online') {
      updates.location = '';
    }
    const updated = await db.update('events', req.params.id, updates);
    if (req.body.addAssistants === true) {
      const org = new Organizer(req.user);
      const desiredUsernames = [...new Set((req.body.assistantUsernames || []).map((username) => String(username || '').trim()).filter(Boolean))];
      const currentAssignments = await db.query(`
        SELECT ea.assignment_ID, u.username
        FROM event_assistants ea
        JOIN users u ON u.user_ID = ea.assistant_ID
        WHERE ea.event_ID = ?
      `, [req.params.id]);
      const desiredSet = new Set(desiredUsernames);
      for (const assignment of currentAssignments) {
        if (!desiredSet.has(assignment.username)) {
          await db.delete('event_assistants', assignment.assignment_ID);
        }
      }
      const assignments = await org.assignAssistants({
        event_ID: req.params.id,
        assistantUsernames: desiredUsernames
      });
      for (const assignment of assignments) {
        const exists = await db.query(
          'SELECT notification_ID FROM notifications WHERE user_ID = ? AND notificationType = ? AND content LIKE ? ORDER BY sentDate DESC LIMIT 1',
          [assignment.assistant_ID, 'assistant_assignment', `%${updated.eventName || ev.eventName}%`]
        );
        if (!exists.length) {
          const notif = new Notification({
            user_ID: assignment.assistant_ID,
            content: `You were added as an attendance assistant for "${updated.eventName || ev.eventName}" on ${(updated.date || ev.date)}`,
            notificationType: 'assistant_assignment',
            event_ID: req.params.id,
            sentBy: req.user.user_ID
          });
          await notif.save();
        }
      }
    }
    if (req.body.addAssistants === false) {
      const currentAssignments = await EventAssistantRepository.findByEvent_ID(req.params.id);
      for (const assignment of currentAssignments) {
        await db.delete('event_assistants', assignment.assignment_ID);
      }
    }
    res.json(decorateEvent(updated));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.patch('/api/events/:id/complete', authMiddleware, organizerOnly, async (req, res) => {
  try {
    const ev = await EventRepository.findById(req.params.id);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    if (ev.organizerID !== req.user.user_ID) return res.status(403).json({ error: 'Forbidden' });
    const updated = await db.update('events', req.params.id, { status: 'completed' });
    res.json(updated);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// DELETE /api/events/:id
app.delete('/api/events/:id', authMiddleware, async (req, res) => {
  try {
    const ev = await EventRepository.findById(req.params.id);
    if (!ev) return res.status(404).json({ error: 'Event not found' });
    if (req.user.role === 'admin') {
      await deleteEventCompletely(req.params.id);
      return res.json({ message: 'Event deleted permanently' });
    }
    if (req.user.role !== 'organizer' || ev.organizerID !== req.user.user_ID) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    await db.update('events', req.params.id, { status: 'cancelled' });
    res.json({ message: 'Event cancelled' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ============================================================
// REGISTRATION ROUTES
// ============================================================

// POST /api/registrations — Guest.registerForEvent()
app.post('/api/registrations', authMiddleware, async (req, res) => {
  try {
    const { event_ID } = req.body;
    const event = await EventRepository.findById(event_ID);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const lifecycleStatus = getLifecycleStatus(event);
    if (['ended', 'cancelled'].includes(lifecycleStatus)) {
      return res.status(400).json({ error: 'Registration is closed for this event' });
    }
    const guest = new Guest(req.user);
    const reg   = await guest.registerForEvent({ event_ID, guest_ID: req.user.user_ID });
    // Notify organizer
    const ev = event;
    if (ev) {
      const n = new Notification({
        user_ID: ev.organizerID,
        content: `${req.user.name} (@${req.user.username}) registered for: ${ev.eventName}`,
        notificationType: 'registration'
      });
      await n.save();
    }
    res.status(201).json(reg);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// DELETE /api/registrations/:id
app.delete('/api/registrations/:id', authMiddleware, async (req, res) => {
  try {
    const guest  = new Guest(req.user);
    const result = await guest.cancelRegistration(req.params.id);
    res.json(result || { message: 'Registration cancelled' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/registrations/my
app.get('/api/registrations/my', authMiddleware, async (req, res) => {
  try {
    const regs = await db.query(`
      SELECT r.*, e.eventName, e.date, e.startDateTime, e.endDateTime, e.location, e.status as eventStatus
      FROM registrations r
      JOIN events e ON e.event_ID = r.event_ID
      WHERE r.guest_ID = ?
      ORDER BY r.registrationDate DESC
    `, [req.user.user_ID]);
    res.json(regs.map((registration) => ({
      ...registration,
      eventStatus: getLifecycleStatus({
        status: registration.eventStatus,
        date: registration.date,
        startDateTime: registration.startDateTime,
        endDateTime: registration.endDateTime
      })
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/events/:id/registrations — Organizer.reviewGuestList()
app.get('/api/events/:id/registrations', authMiddleware, async (req, res) => {
  try {
    const canManage = await isAttendanceManager(req.user, req.params.id);
    if (!canManage) return res.status(403).json({ error: 'Forbidden' });
    const regs = await db.query(`
      SELECT r.*, u.name, u.username, u.email
      FROM registrations r
      JOIN users u ON u.user_ID = r.guest_ID
      WHERE r.event_ID = ?
      ORDER BY
        CASE
          WHEN r.status = 'registered' THEN 0
          WHEN r.status IN ('present', 'attended') THEN 1
          WHEN r.status = 'absent' THEN 2
          ELSE 3
        END,
        r.registrationDate DESC
    `, [req.params.id]);
    res.json(regs.map((reg) => ({ ...reg, canTrackAttendance: reg.status !== 'cancelled' })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/registrations/:id/attend — Participant.takeAttendance()
app.patch('/api/registrations/:id/attend', authMiddleware, async (req, res) => {
  try {
    const registration = await db.findOne('registrations', { registration_ID: req.params.id });
    if (!registration) return res.status(404).json({ error: 'Registration not found' });

    const canManage = await isAttendanceManager(req.user, registration.event_ID);
    if (!canManage) return res.status(403).json({ error: 'Forbidden' });

    const attendanceStatus = req.body.status || 'present';
    const nextStatus = registration.status === attendanceStatus ? 'registered' : attendanceStatus;
    const p      = new Participant(req.user);
    const result = await p.takeAttendance(req.params.id, nextStatus);
    res.json(result);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /api/events/:id/report — Organizer.generateReport()
app.get('/api/events/:id/report', authMiddleware, organizerOrAdmin, async (req, res) => {
  try {
    const event = await EventRepository.findById(req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (req.user.role === 'organizer' && event.organizerID !== req.user.user_ID) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const org    = new Organizer(req.user);
    const report = await org.generateReport(req.params.id);
    const [ratingStats] = await db.query(
      'SELECT COUNT(*) as totalReviews, ROUND(AVG(rating), 1) as averageRating FROM event_feedback WHERE event_ID = ?',
      [req.params.id]
    );
    report.averageRating = Number(ratingStats.averageRating || 0);
    report.totalReviews = ratingStats.totalReviews || 0;
    res.json(report);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/events/:id/feedback', authMiddleware, async (req, res) => {
  try {
    const event = await EventRepository.findById(req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const feedback = await db.query(`
      SELECT f.*, u.name, u.username
      FROM event_feedback f
      JOIN users u ON u.user_ID = f.user_ID
      WHERE f.event_ID = ?
      ORDER BY f.createdAt DESC
    `, [req.params.id]);
    const registration = await db.query(
      'SELECT * FROM registrations WHERE event_ID = ? AND guest_ID = ? AND status != \'cancelled\' LIMIT 1',
      [req.params.id, req.user.user_ID]
    );
    const existing = await EventFeedbackRepository.findByUserAndEvent(req.params.id, req.user.user_ID);
    const averageRating = feedback.length
      ? Number((feedback.reduce((sum, item) => sum + Number(item.rating || 0), 0) / feedback.length).toFixed(1))
      : 0;

    res.json({
      event_ID: req.params.id,
      averageRating,
      totalReviews: feedback.length,
      items: feedback,
      myFeedback: existing,
      canReview: registration.length > 0 && isCompletedEvent(event)
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/events/:id/feedback', authMiddleware, async (req, res) => {
  try {
    const event = await EventRepository.findById(req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (!isCompletedEvent(event)) return res.status(400).json({ error: 'Feedback is available only after the event is marked completed' });

    const rating = parseInt(req.body.rating, 10);
    const review = String(req.body.review || '').trim();
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating must be between 1 and 5' });
    }

    const registration = await db.query(
      'SELECT * FROM registrations WHERE event_ID = ? AND guest_ID = ? AND status != \'cancelled\' LIMIT 1',
      [req.params.id, req.user.user_ID]
    );
    if (!registration.length) return res.status(403).json({ error: 'Only registered guests can leave feedback' });

    const existing = await EventFeedbackRepository.findByUserAndEvent(req.params.id, req.user.user_ID);
    if (existing) {
      const updated = await db.update('event_feedback', existing.feedback_ID, {
        rating,
        review,
        updatedAt: new Date().toISOString().slice(0, 19).replace('T', ' ')
      });
      const organizerNotification = new Notification({
        user_ID: event.organizerID,
        content: `${req.user.name} (@${req.user.username}) updated feedback for: ${event.eventName}`,
        notificationType: 'feedback',
        event_ID: event.event_ID,
        sentBy: req.user.user_ID
      });
      await organizerNotification.save();
      return res.json(updated);
    }

    const feedback = new EventFeedback({
      event_ID: req.params.id,
      user_ID: req.user.user_ID,
      registration_ID: registration[0].registration_ID,
      rating,
      review
    });
    await feedback.save();
    const organizerNotification = new Notification({
      user_ID: event.organizerID,
      content: `${req.user.name} (@${req.user.username}) left a ${rating}-star review for: ${event.eventName}${review ? ` — ${review}` : ''}`,
      notificationType: 'feedback',
      event_ID: event.event_ID,
      sentBy: req.user.user_ID
    });
    await organizerNotification.save();
    res.status(201).json(feedback);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ============================================================
// NOTIFICATION ROUTES
// ============================================================

// GET /api/notifications
app.get('/api/notifications', authMiddleware, async (req, res) => {
  try {
    const notifs = await db.query(
      'SELECT * FROM notifications WHERE user_ID = ? ORDER BY sentDate DESC',
      [req.user.user_ID]
    );
    res.json(notifs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/notifications/send
app.post('/api/notifications/send', authMiddleware, organizerOrAdmin, async (req, res) => {
  try {
    if (req.user.role === 'admin') {
      const {
        content, notificationType, emailSync, emailSubject,
        recipientScope = 'global', targetUsername
      } = req.body;
      if (!content) return res.status(400).json({ error: 'Notification content is required' });

      let recipients = [];
      let targetUser = null;

      if (recipientScope === 'specific') {
        if (!targetUsername) return res.status(400).json({ error: 'Target username is required' });
        targetUser = await db.findOne('users', { username: targetUsername });
        if (!targetUser) return res.status(404).json({ error: 'User not found' });
        recipients = [{ user_ID: targetUser.user_ID, email: targetUser.email, name: targetUser.name }];
      } else {
        recipients = await db.query(
          'SELECT user_ID, email, name FROM users WHERE user_ID != ? ORDER BY createdAt DESC',
          [req.user.user_ID]
        );
      }

      const batch = new NotificationBatch({
        organizer_ID: req.user.user_ID,
        event_ID: null,
        content,
        notificationType: notificationType || 'system',
        emailSync: !!emailSync,
        emailSubject: emailSubject || null,
        recipientScope: recipientScope === 'specific' ? 'specific' : 'global',
        targetUser_ID: targetUser?.user_ID || null
      });
      await batch.save();

      await Promise.all(recipients.map(async (recipient) => {
        const notification = new Notification({
          user_ID: recipient.user_ID,
          content,
          notificationType: notificationType || 'system',
          batch_ID: batch.batch_ID,
          sentBy: req.user.user_ID,
          channel: emailSync ? 'email_sync' : 'in_app'
        });
        await notification.save();
      }));

      let emailResult = { enabled: isEmailConfigured(), sent: 0, skipped: recipients.length };
      if (emailSync) {
        emailResult = await sendEmails({
          recipients: recipients.map((recipient) => recipient.email),
          subject: emailSubject || 'System notification',
          html: `<div dir="auto"><p>${content}</p></div>`,
          text: content
        });
      }

      return res.json({
        sent: recipients.length,
        batch_ID: batch.batch_ID,
        email: emailResult,
        message: `${recipients.length} notification(s) sent`
      });
    }

    const { event_ID, content, notificationType, emailSync, emailSubject } = req.body;
    const event = await EventRepository.findById(event_ID);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (event.organizerID !== req.user.user_ID) return res.status(403).json({ error: 'Forbidden' });

    const recipients = await db.query(`
      SELECT r.guest_ID as user_ID, u.email, u.name
      FROM registrations r
      JOIN users u ON u.user_ID = r.guest_ID
      WHERE r.event_ID = ? AND r.status != 'cancelled'
    `, [event_ID]);

    const batch = new NotificationBatch({
      organizer_ID: req.user.user_ID,
      event_ID,
      content,
      notificationType,
      emailSync: !!emailSync,
      emailSubject: emailSubject || null
    });
    await batch.save();

    await Promise.all(recipients.map(async (recipient) => {
      const notification = new Notification({
        user_ID: recipient.user_ID,
        content,
        notificationType: notificationType || 'general',
        batch_ID: batch.batch_ID,
        event_ID,
        sentBy: req.user.user_ID,
        channel: emailSync ? 'email_sync' : 'in_app'
      });
      await notification.save();
    }));

    let emailResult = { enabled: isEmailConfigured(), sent: 0, skipped: recipients.length };
    if (emailSync) {
      emailResult = await sendEmails({
        recipients: recipients.map((recipient) => recipient.email),
        subject: emailSubject || `${event.eventName} notification`,
        html: `<div dir="rtl"><p>${content}</p><p><strong>${event.eventName}</strong> - ${event.date}</p></div>`,
        text: content
      });
    }

    res.json({
      sent: recipients.length,
      batch_ID: batch.batch_ID,
      email: emailResult,
      message: `${recipients.length} notification(s) sent`
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/notifications/sent', authMiddleware, organizerOrAdmin, async (req, res) => {
  try {
    const batches = await db.query(req.user.role === 'admin' ? `
      SELECT nb.*,
             u.username as targetUsername,
             COUNT(n.notification_ID) as notificationCount
      FROM notification_batches nb
      LEFT JOIN users u ON u.user_ID = nb.targetUser_ID
      LEFT JOIN notifications n ON n.batch_ID = nb.batch_ID
      WHERE nb.organizer_ID = ?
      GROUP BY nb.batch_ID
      ORDER BY nb.createdAt DESC
    ` : `
      SELECT nb.*,
             e.eventName,
             COUNT(n.notification_ID) as notificationCount
      FROM notification_batches nb
      JOIN events e ON e.event_ID = nb.event_ID
      LEFT JOIN notifications n ON n.batch_ID = nb.batch_ID
      WHERE nb.organizer_ID = ?
      GROUP BY nb.batch_ID
      ORDER BY nb.createdAt DESC
    `, [req.user.user_ID]);
    res.json(batches);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/notifications/sent/:batchId', authMiddleware, organizerOrAdmin, async (req, res) => {
  try {
    const batch = await NotificationBatchRepository.findById(req.params.batchId);
    if (!batch) return res.status(404).json({ error: 'Notification batch not found' });
    if (batch.organizer_ID !== req.user.user_ID) return res.status(403).json({ error: 'Forbidden' });
    await db.query('DELETE FROM notifications WHERE batch_ID = ?', [req.params.batchId]);
    await db.delete('notification_batches', req.params.batchId);
    res.json({ message: 'Sent notification deleted' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// PATCH /api/notifications/:id/read
app.patch('/api/notifications/:id/read', authMiddleware, async (req, res) => {
  try {
    await NotifiRepository.markRead(req.params.id);
    res.json({ message: 'Marked as read' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// DELETE /api/notifications/:id
app.delete('/api/notifications/:id', authMiddleware, async (req, res) => {
  try {
    await NotifiRepository.delete(req.params.id);
    res.json({ message: 'Notification deleted' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ============================================================
// DASHBOARD STATS
// ============================================================
app.get('/api/stats', authMiddleware, async (req, res) => {
  try {
    const user = req.user;
    if (user.role === 'admin') {
      const [stats] = await db.query(`
        SELECT
          (SELECT COUNT(*) FROM users) as totalUsers,
          (SELECT COUNT(*) FROM events WHERE status != 'cancelled') as totalEvents,
          (SELECT COUNT(*) FROM registrations WHERE status != 'cancelled') as totalRegistered,
          (SELECT COUNT(*) FROM registrations WHERE status IN ('present', 'attended')) as totalAttended,
          (SELECT COUNT(*) FROM notifications WHERE user_ID = ? AND \`read\` = 0) as unreadNotifs,
          (SELECT COUNT(*) FROM event_feedback) as totalFeedback
      `, [user.user_ID]);
      return res.json({
        totalEvents: stats.totalEvents,
        totalRegistered: stats.totalRegistered,
        totalAttended: stats.totalAttended,
        attendanceRate: stats.totalRegistered ? Math.round((stats.totalAttended / stats.totalRegistered) * 100) : 0,
        unreadNotifs: stats.unreadNotifs,
        assignedEventsCount: 0
      });
    }
    if (user.role === 'organizer') {
      const [stats] = await db.query(`
        SELECT
          (SELECT COUNT(*) FROM events WHERE organizerID = ?) as totalEvents,
          (SELECT COUNT(*)
             FROM registrations r
             JOIN events e ON e.event_ID = r.event_ID
            WHERE e.organizerID = ? AND r.status != 'cancelled') as totalRegistered,
          (SELECT COUNT(*)
             FROM registrations r
             JOIN events e ON e.event_ID = r.event_ID
            WHERE e.organizerID = ? AND r.status IN ('present', 'attended')) as totalAttended,
          (SELECT COUNT(*) FROM notifications WHERE user_ID = ? AND \`read\` = 0) as unreadNotifs,
          0 as assignedEventsCount
      `, [user.user_ID, user.user_ID, user.user_ID, user.user_ID]);
      return res.json({
        totalEvents: stats.totalEvents,
        totalRegistered: stats.totalRegistered,
        totalAttended: stats.totalAttended,
        attendanceRate: stats.totalRegistered ? Math.round((stats.totalAttended / stats.totalRegistered) * 100) : 0,
        unreadNotifs: stats.unreadNotifs,
        assignedEventsCount: 0
      });
    }

    const [stats] = await db.query(`
      SELECT
        (SELECT COUNT(*) FROM events WHERE status = 'active') as totalEvents,
        (SELECT COUNT(*) FROM registrations WHERE guest_ID = ? AND status != 'cancelled') as totalRegistered,
        (SELECT COUNT(*) FROM registrations WHERE guest_ID = ? AND status IN ('present', 'attended')) as totalAttended,
        (SELECT COUNT(*) FROM notifications WHERE user_ID = ? AND \`read\` = 0) as unreadNotifs,
        (SELECT COUNT(*) FROM event_assistants WHERE assistant_ID = ?) as assignedEventsCount
    `, [user.user_ID, user.user_ID, user.user_ID, user.user_ID]);
    res.json({
      totalEvents: stats.totalEvents,
      totalRegistered: stats.totalRegistered,
      totalAttended: stats.totalAttended,
      attendanceRate: stats.totalRegistered ? Math.round((stats.totalAttended / stats.totalRegistered) * 100) : 0,
      unreadNotifs: stats.unreadNotifs,
      assignedEventsCount: stats.assignedEventsCount
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/dashboard/summary', authMiddleware, async (req, res) => {
  try {
    const [stats, events, notifications, assignedEvents] = await Promise.all([
      new Promise(async (resolve, reject) => {
        try {
          const response = await db.query(
            req.user.role === 'admin'
              ? `
                SELECT
                  (SELECT COUNT(*) FROM events WHERE status != 'cancelled') as totalEvents,
                  (SELECT COUNT(*) FROM registrations WHERE status != 'cancelled') as totalRegistered,
                  (SELECT COUNT(*) FROM registrations WHERE status IN ('present', 'attended')) as totalAttended,
                  (SELECT COUNT(*) FROM notifications WHERE user_ID = ? AND \`read\` = 0) as unreadNotifs,
                  0 as assignedEventsCount
              `
              : req.user.role === 'organizer'
              ? `
                SELECT
                  (SELECT COUNT(*) FROM events WHERE organizerID = ?) as totalEvents,
                  (SELECT COUNT(*) FROM registrations r JOIN events e ON e.event_ID = r.event_ID WHERE e.organizerID = ? AND r.status != 'cancelled') as totalRegistered,
                  (SELECT COUNT(*) FROM registrations r JOIN events e ON e.event_ID = r.event_ID WHERE e.organizerID = ? AND r.status IN ('present', 'attended')) as totalAttended,
                  (SELECT COUNT(*) FROM notifications WHERE user_ID = ? AND \`read\` = 0) as unreadNotifs,
                  0 as assignedEventsCount
              `
              : `
                SELECT
                  (SELECT COUNT(*) FROM events WHERE status = 'active') as totalEvents,
                  (SELECT COUNT(*) FROM registrations WHERE guest_ID = ? AND status != 'cancelled') as totalRegistered,
                  (SELECT COUNT(*) FROM registrations WHERE guest_ID = ? AND status IN ('present', 'attended')) as totalAttended,
                  (SELECT COUNT(*) FROM notifications WHERE user_ID = ? AND \`read\` = 0) as unreadNotifs,
                  (SELECT COUNT(*) FROM event_assistants WHERE assistant_ID = ?) as assignedEventsCount
              `,
            [req.user.user_ID, req.user.user_ID, req.user.user_ID, req.user.user_ID]
          );
          resolve(response[0]);
        } catch (error) {
          reject(error);
        }
      }),
      db.query(`
        SELECT e.*,
               COALESCE(reg.registrationCount, 0) as registrationCount,
               u.name as organizerName, u.username as organizerUsername,
               CASE WHEN ea.assistant_ID IS NULL THEN 0 ELSE 1 END as isAssistant
        FROM events e
        LEFT JOIN (
          SELECT event_ID, COUNT(*) as registrationCount
          FROM registrations
          WHERE status != 'cancelled'
          GROUP BY event_ID
        ) reg ON reg.event_ID = e.event_ID
        LEFT JOIN users u ON u.user_ID = e.organizerID
        LEFT JOIN event_assistants ea
          ON ea.event_ID = e.event_ID
         AND ea.assistant_ID = ?
        WHERE (
          (? = 'admin')
          OR
          (? = 'organizer' AND e.organizerID = ?)
          OR
          (? != 'organizer' AND e.status != 'cancelled')
        )
        ORDER BY e.date ASC
        LIMIT 5
      `, [req.user.user_ID, req.user.role, req.user.role, req.user.user_ID, req.user.role]),
      db.query(`
        SELECT * FROM notifications
        WHERE user_ID = ?
        ORDER BY sentDate DESC
        LIMIT 5
      `, [req.user.user_ID]),
      db.query(`
        SELECT e.*, ea.assignmentRole, ea.assignedAt,
               u.name as organizerName, u.username as organizerUsername,
               COALESCE(reg.registrationCount, 0) as registrationCount
        FROM event_assistants ea
        JOIN events e ON e.event_ID = ea.event_ID
        JOIN users u ON u.user_ID = e.organizerID
        LEFT JOIN (
          SELECT event_ID, COUNT(*) as registrationCount
          FROM registrations
          WHERE status != 'cancelled'
          GROUP BY event_ID
        ) reg ON reg.event_ID = e.event_ID
        WHERE ea.assistant_ID = ?
        ORDER BY e.date ASC
        LIMIT 5
      `, [req.user.user_ID])
    ]);

    res.json({
      stats: {
        totalEvents: stats.totalEvents,
        totalRegistered: stats.totalRegistered,
        totalAttended: stats.totalAttended,
        attendanceRate: stats.totalRegistered ? Math.round((stats.totalAttended / stats.totalRegistered) * 100) : 0,
        unreadNotifs: stats.unreadNotifs,
        assignedEventsCount: stats.assignedEventsCount
      },
      events: events.map(decorateEvent),
      notifications,
      assignedEvents: assignedEvents.map(decorateEvent)
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/organizer/analytics', authMiddleware, organizerOrAdmin, async (req, res) => {
  try {
    const eventStats = await db.query(`
      SELECT
        e.event_ID,
        e.eventName,
        e.date,
        COALESCE(reg.totalRegistered, 0) as totalRegistered,
        COALESCE(reg.totalAttended, 0) as totalAttended,
        CASE
          WHEN COALESCE(reg.totalRegistered, 0) = 0 THEN 0
          ELSE ROUND((COALESCE(reg.totalAttended, 0) / reg.totalRegistered) * 100)
        END as attendanceRate,
        COALESCE(feedback.averageRating, 0) as averageRating,
        COALESCE(feedback.feedbackCount, 0) as feedbackCount
      FROM events e
      LEFT JOIN (
        SELECT
          event_ID,
          COUNT(CASE WHEN status != 'cancelled' THEN 1 END) as totalRegistered,
          COUNT(CASE WHEN status IN ('present', 'attended') THEN 1 END) as totalAttended
        FROM registrations
        GROUP BY event_ID
      ) reg ON reg.event_ID = e.event_ID
      LEFT JOIN (
        SELECT
          event_ID,
          ROUND(AVG(rating), 1) as averageRating,
          COUNT(*) as feedbackCount
        FROM event_feedback
        GROUP BY event_ID
      ) feedback ON feedback.event_ID = e.event_ID
      WHERE (? = 'admin' OR e.organizerID = ?)
      ORDER BY e.date DESC
    `, [req.user.role, req.user.user_ID]);

    const recentFeedback = await db.query(`
      SELECT
        f.*,
        e.eventName,
        u.name,
        u.username
      FROM event_feedback f
      JOIN events e ON e.event_ID = f.event_ID
      JOIN users u ON u.user_ID = f.user_ID
      WHERE (? = 'admin' OR e.organizerID = ?)
      ORDER BY f.createdAt DESC
      LIMIT 10
    `, [req.user.role, req.user.user_ID]);

    res.json({
      events: eventStats,
      recentFeedback,
      summary: {
        averageAttendanceRate: eventStats.length
          ? Math.round(eventStats.reduce((sum, event) => sum + Number(event.attendanceRate || 0), 0) / eventStats.length)
          : 0,
        averageRating: eventStats.length
          ? Number((eventStats.reduce((sum, event) => sum + Number(event.averageRating || 0), 0) / eventStats.length).toFixed(1))
          : 0,
        feedbackCount: eventStats.reduce((sum, event) => sum + Number(event.feedbackCount || 0), 0)
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ============================================================
// DEV UTILITY: Test data cleanup
// DELETE /dev/cleanup-test-data  (organizer only — deletes OWN test events)
// ============================================================
app.delete('/api/dev/cleanup-test-data', authMiddleware, organizerOnly, async (req, res) => {
  try {
    // Find all events created by this organizer that have "test" in name (case-insensitive)
    // or were created in the last 24h with 0 real registrations — conservative approach:
    // only deletes events the organizer explicitly created that have no attendees yet
    const testEvents = await db.query(`
      SELECT e.event_ID FROM events e
      LEFT JOIN registrations r
        ON r.event_ID = e.event_ID AND r.status IN ('present', 'attended')
      WHERE e.organizerID = ?
        AND (LOWER(e.eventName) LIKE '%test%'
             OR LOWER(e.eventName) LIKE '%تجربة%'
             OR LOWER(e.eventName) LIKE '%اختبار%'
             OR e.createdAt >= DATE_SUB(NOW(), INTERVAL 24 HOUR))
        AND r.registration_ID IS NULL
      GROUP BY e.event_ID
    `, [req.user.user_ID]);

    let deleted = 0;
    for (const ev of testEvents) {
      // Cascade: delete registrations, notifications, assistants, then event
      await db.query('DELETE FROM notifications WHERE event_ID = ?', [ev.event_ID]);
      await db.query('DELETE FROM event_assistants WHERE event_ID = ?', [ev.event_ID]);
      await db.query('DELETE FROM registrations WHERE event_ID = ?', [ev.event_ID]);
      await db.query('DELETE FROM event_feedback WHERE event_ID = ?', [ev.event_ID]);
      await db.query('DELETE FROM notification_batches WHERE event_ID = ?', [ev.event_ID]);
      await db.delete('events', ev.event_ID);
      deleted++;
    }
    res.json({ deleted, message: `Deleted ${deleted} test event(s) and their associated data` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// SERVE FRONTEND
// ============================================================
app.get('/{*path}', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ============================================================
// START
// ============================================================
initDB().then(() => {
  app.listen(PORT, () => {
    console.log(`EMS running at http://localhost:${PORT}`);
  });
}).catch(err => {
  console.error('Failed to connect to MySQL:', err.message);
  console.error('Make sure MySQL is running and .env is configured correctly');
  process.exit(1);
});

module.exports = app;
