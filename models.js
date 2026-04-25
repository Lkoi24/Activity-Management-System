/**
 * Models — Class Diagram implementation (MySQL version)
 * All classes updated to use async MySQL database
 * New features: username, password validation, organizer-can't-register-own-event,
 *               add participants by username when creating event
 */

require('dotenv').config();
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const jwt    = require('jsonwebtoken');
const { db } = require('./database');

const JWT_SECRET = process.env.JWT_SECRET || 'ems-secret-key-2026';

// ============================================================
// PASSWORD VALIDATION
// ============================================================
function validatePassword(password) {
  if (!password || password.length < 8)
    throw new Error('Password must be at least 8 characters');
  if (!/[A-Z]/.test(password))
    throw new Error('Password must contain at least one uppercase letter');
  if (!/[a-z]/.test(password))
    throw new Error('Password must contain at least one lowercase letter');
  if (!/[0-9]/.test(password))
    throw new Error('Password must contain at least one number');
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password))
    throw new Error('Password must contain at least one special character (!@#$%...)');
}

function validateUsername(username) {
  if (!username || username.length < 3)
    throw new Error('Username must be at least 3 characters');
  if (username.length > 30)
    throw new Error('Username cannot exceed 30 characters');
  if (!/^[a-zA-Z0-9_]+$/.test(username))
    throw new Error('Username can only contain letters, numbers, and underscores');
}

// ============================================================
// USER (base class)
// ============================================================
class User {
  constructor({ user_ID, username, name, email, password, role, createdAt }) {
    this.user_ID   = user_ID   || uuidv4();
    this.username  = username;
    this.name      = name;
    this.email     = email;
    this.password  = password;
    this.role      = role || 'guest';
    this.createdAt = createdAt || new Date().toISOString().slice(0, 19).replace('T', ' ');
  }

  login() { /* handled by AuthService */ }

  toPublic() {
    const { password, ...pub } = this;
    return pub;
  }
}

class Admin extends User {
  constructor(data) {
    super({ ...data, role: 'admin' });
  }
}

// ============================================================
// ORGANIZER (extends User)
// ============================================================
class Organizer extends User {
  constructor(data) {
    super({ ...data, role: 'organizer' });
    // organizer_ID is not stored in DB — use user_ID instead
  }

  async reviewGuestList(event_ID) {
    return db.query(
      'SELECT r.*, u.name, u.username, u.email FROM registrations r JOIN users u ON r.guest_ID = u.user_ID WHERE r.event_ID = ?',
      [event_ID]
    );
  }

  async generateReport(event_ID) {
    const event = await db.findOne('events', { event_ID });
    const regs  = await db.findMany('registrations', { event_ID });
    const activeRegs = regs.filter((registration) => registration.status !== 'cancelled');
    const attended  = activeRegs.filter((registration) => ['present', 'attended'].includes(registration.status)).length;
    const absent    = activeRegs.filter((registration) => registration.status === 'absent').length;
    const cancelled = regs.filter((registration) => registration.status === 'cancelled').length;
    return {
      event,
      totalRegistered: activeRegs.length,
      totalAttended:   attended,
      totalAbsent:     absent,
      attendanceRate:  activeRegs.length ? Math.round((attended / activeRegs.length) * 100) : 0,
      cancelled
    };
  }

  async sendNotification({ event_ID, content, notificationType }) {
    const regs = await db.query(
      "SELECT * FROM registrations WHERE event_ID = ? AND status != 'cancelled'",
      [event_ID]
    );
    const sent = [];
    for (const r of regs) {
      const notif = new Notification({ user_ID: r.guest_ID, content, notificationType: notificationType || 'general' });
      await notif.save();
      sent.push(notif);
    }
    return sent;
  }

  async assignAssistants({ event_ID, assistantUsernames = [] }) {
    const cleanUsernames = [...new Set(
      (assistantUsernames || []).map((username) => String(username || '').trim()).filter(Boolean)
    )];
    if (!cleanUsernames.length) return [];

    const event = await db.findOne('events', { event_ID });
    if (!event) throw new Error('Event not found');
    if (event.organizerID !== this.user_ID) throw new Error('Forbidden');

    const placeholders = cleanUsernames.map(() => '?').join(', ');
    const users = await db.query(
      `SELECT user_ID, username, name, role FROM users WHERE username IN (${placeholders})`,
      cleanUsernames
    );

    const foundByUsername = new Map(users.map((user) => [user.username, user]));
    const missing = cleanUsernames.filter((username) => !foundByUsername.has(username));
    if (missing.length) throw new Error(`Assistant username not found: ${missing.join(', ')}`);

    const assignments = [];
    for (const username of cleanUsernames) {
      const assistant = foundByUsername.get(username);
      if (assistant.user_ID === this.user_ID) continue;
      // Guests (role='guest') are strictly blocked. Only organizers and participants (assistants) allowed.
      if (!['organizer', 'participant'].includes(assistant.role)) {
        throw new Error(`Cannot assign "${assistant.username}" — only Organizer or Assistant accounts are allowed. Guest accounts are strictly blocked.`);
      }

      const existing = await db.findOne('event_assistants', {
        event_ID,
        assistant_ID: assistant.user_ID
      });
      if (existing) {
        assignments.push(existing);
        continue;
      }

      const assignment = new EventAssistant({
        event_ID,
        assistant_ID: assistant.user_ID,
        assignedBy: this.user_ID
      });
      await assignment.save();
      assignments.push({ ...assignment, username: assistant.username, name: assistant.name });
    }

    return assignments;
  }
}

// ============================================================
// PARTICIPANT (extends User)
// ============================================================
class Participant extends User {
  constructor(data) {
    super({ ...data, role: 'participant' });
    // participant_ID is not stored in DB — use user_ID instead
  }

  async takeAttendance(registration_ID, attendanceStatus = 'present') {
    if (!['registered', 'present', 'absent'].includes(attendanceStatus)) {
      throw new Error('Attendance status must be registered, present, or absent');
    }
    return db.update('registrations', registration_ID, {
      status: attendanceStatus,
      attendedAt: attendanceStatus === 'present'
        ? new Date().toISOString().slice(0,19).replace('T',' ')
        : null
    });
  }
}

// ============================================================
// GUEST (extends User)
// ============================================================
class Guest extends User {
  constructor(data) {
    super({ ...data, role: data.role || 'guest' });
    // guest_ID is not stored in DB — use user_ID instead
  }

  async registerForEvent({ event_ID, guest_ID }) {
    const event = await db.findOne('events', { event_ID });
    if (!event) throw new Error('Event not found');
    if (event.status === 'cancelled') throw new Error('This event has been cancelled');
    if (event.status === 'completed') throw new Error('This event is already completed');

    // Organizer cannot register for their own event
    if (event.organizerID === guest_ID)
      throw new Error('Organizers cannot register for their own events');

    const assistantAssignment = await db.findOne('event_assistants', {
      event_ID,
      assistant_ID: guest_ID
    });
    if (assistantAssignment)
      throw new Error('Assigned assistants cannot register as guests for the same event');

    // Check duplicate
    const existing = await db.query(
      "SELECT * FROM registrations WHERE event_ID = ? AND guest_ID = ? AND status != 'cancelled' LIMIT 1",
      [event_ID, guest_ID]
    );
    if (existing.length) throw new Error('You are already registered for this event');

    // Check capacity
    if (event.capacity) {
      const [{ cnt }] = await db.query(
        "SELECT COUNT(*) as cnt FROM registrations WHERE event_ID = ? AND status != 'cancelled'",
        [event_ID]
      );
      if (cnt >= event.capacity) throw new Error('Event is at full capacity');
    }

    const reg = new Registration({ event_ID, guest_ID });
    return reg.save();
  }

  async cancelRegistration(registration_ID) {
    const reg = await db.findOne('registrations', { registration_ID });
    if (!reg) throw new Error('Registration not found');
    return db.update('registrations', registration_ID, {
      status: 'cancelled',
      cancelledAt: new Date().toISOString().slice(0,19).replace('T',' ')
    });
  }

  async viewEventDetails(event_ID) {
    return db.findOne('events', { event_ID });
  }
}

// ============================================================
// EVENT
// ============================================================
class Event {
  constructor({ event_ID, eventName, eventType, category, mode, date, startDateTime, endDateTime, location, description, capacity, organizerID, status, createdAt }) {
    this.event_ID    = event_ID    || uuidv4();
    this.eventName   = eventName;
    this.eventType   = eventType   || 'course';
    this.category    = category    || 'technology';
    this.mode        = mode        || 'in_person';
    this.date        = date;
    this.startDateTime = startDateTime || null;
    this.endDateTime = endDateTime || null;
    this.location    = location    || '';
    this.description = description || '';
    this.capacity    = capacity    || null;
    this.organizerID = organizerID;
    this.status      = status      || 'active';
    this.createdAt   = createdAt   || new Date().toISOString().slice(0,19).replace('T',' ');
  }

  async getDetails() {
    return db.findOne('events', { event_ID: this.event_ID });
  }

  static async createEvent(data) {
    const ev = new Event(data);
    await db.insert('events', ev);
    return ev;
  }

  async updateEvent(updates) {
    return db.update('events', this.event_ID, updates);
  }

  async editEvent(updates) {
    return this.updateEvent(updates);
  }

  async save() {
    await db.insert('events', this);
    return this;
  }
}

// ============================================================
// EVENT ASSISTANT
// ============================================================
class EventAssistant {
  constructor({ assignment_ID, event_ID, assistant_ID, assignedBy, assignmentRole, assignedAt }) {
    this.assignment_ID  = assignment_ID || uuidv4();
    this.event_ID       = event_ID;
    this.assistant_ID   = assistant_ID;
    this.assignedBy     = assignedBy;
    this.assignmentRole = assignmentRole || 'attendance_tracker';
    this.assignedAt     = assignedAt || new Date().toISOString().slice(0, 19).replace('T', ' ');
  }

  async save() {
    await db.insert('event_assistants', this);
    return this;
  }
}

// ============================================================
// REGISTRATION
// ============================================================
class Registration {
  constructor({ registration_ID, event_ID, guest_ID, registrationDate, status }) {
    this.registration_ID  = registration_ID  || uuidv4();
    this.event_ID         = event_ID;
    this.guest_ID         = guest_ID;
    this.registrationDate = registrationDate || new Date().toISOString().slice(0,19).replace('T',' ');
    this.status           = status           || 'registered';
  }

  async registration() { return this.save(); }

  async cancelRegistration() {
    return db.update('registrations', this.registration_ID, {
      status: 'cancelled',
      cancelledAt: new Date().toISOString().slice(0,19).replace('T',' ')
    });
  }

  async save() {
    await db.insert('registrations', this);
    return this;
  }
}

// ============================================================
// NOTIFICATION
// ============================================================
class Notification {
  constructor({ notification_ID, user_ID, content, notificationType, sentDate, read, batch_ID, event_ID, sentBy, channel }) {
    this.notification_ID  = notification_ID || uuidv4();
    this.user_ID          = user_ID;
    this.content          = content;
    this.notificationType = notificationType || 'general';
    this.sentDate         = sentDate || new Date().toISOString().slice(0,19).replace('T',' ');
    this.read             = read ? 1 : 0;
    this.batch_ID         = batch_ID || null;
    this.event_ID         = event_ID || null;
    this.sentBy           = sentBy || null;
    this.channel          = channel || 'in_app';
  }

  async send()    { return this.save(); }
  isRead()        { return this.read === 1; }

  async markRead() {
    return db.update('notifications', this.notification_ID, { read: 1 });
  }

  async save() {
    await db.insert('notifications', this);
    return this;
  }
}

// ============================================================
// NOTIFICATION BATCH
// ============================================================
class NotificationBatch {
  constructor({ batch_ID, organizer_ID, event_ID, content, notificationType, emailSync, emailSubject, recipientScope, targetUser_ID, createdAt }) {
    this.batch_ID = batch_ID || uuidv4();
    this.organizer_ID = organizer_ID;
    this.event_ID = event_ID || null;
    this.content = content;
    this.notificationType = notificationType || 'general';
    this.emailSync = emailSync ? 1 : 0;
    this.emailSubject = emailSubject || null;
    this.recipientScope = recipientScope || 'event';
    this.targetUser_ID = targetUser_ID || null;
    this.createdAt = createdAt || new Date().toISOString().slice(0,19).replace('T',' ');
  }

  async save() {
    await db.insert('notification_batches', this);
    return this;
  }
}

// ============================================================
// EVENT FEEDBACK
// ============================================================
class EventFeedback {
  constructor({ feedback_ID, event_ID, user_ID, registration_ID, rating, review, createdAt, updatedAt }) {
    this.feedback_ID = feedback_ID || uuidv4();
    this.event_ID = event_ID;
    this.user_ID = user_ID;
    this.registration_ID = registration_ID || null;
    this.rating = rating;
    this.review = review || '';
    this.createdAt = createdAt || new Date().toISOString().slice(0,19).replace('T',' ');
    this.updatedAt = updatedAt || new Date().toISOString().slice(0,19).replace('T',' ');
  }

  async save() {
    await db.insert('event_feedback', this);
    return this;
  }
}

// ============================================================
// AUTH SERVICE
// ============================================================
class AuthService {
  static issueToken(user, extraPayload = {}) {
    return jwt.sign(
      { user_ID: user.user_ID, role: user.role, ...extraPayload },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
  }

  static sanitizeUser(user) {
    const { password: _, ...pub } = user;
    return pub;
  }

  static async register({ username, name, email, password, role }) {
    // Validate
    validateUsername(username);
    validatePassword(password);

    // Check uniqueness
    const existingEmail    = await db.findOne('users', { email });
    if (existingEmail)    throw new Error('This email is already registered');
    const existingUsername = await db.findOne('users', { username });
    if (existingUsername) throw new Error('This username is already taken');

    const normalizedRole = role === 'assistant' ? 'participant' : role;

    const hashed = await bcrypt.hash(password, 12);
    let user;
    if (normalizedRole === 'admin')            user = new Admin({ username, name, email, password: hashed });
    else if (normalizedRole === 'organizer')   user = new Organizer({ username, name, email, password: hashed });
    else if (normalizedRole === 'participant') user = new Participant({ username, name, email, password: hashed });
    else                            user = new Guest({ username, name, email, password: hashed });

    await db.insert('users', user);
    const token = AuthService.issueToken(user);
    return { user: user.toPublic(), token };
  }

  static async login({ identifier, password }) {
    // identifier = email OR username
    let userData = await db.findOne('users', { email: identifier });
    if (!userData) userData = await db.findOne('users', { username: identifier });
    if (!userData) throw new Error('Invalid email/username or password');

    const valid = await bcrypt.compare(password, userData.password);
    if (!valid) throw new Error('Invalid email/username or password');

    const token = AuthService.issueToken(userData);
    return { user: AuthService.sanitizeUser(userData), token };
  }

  static logout() { return { message: 'Logged out successfully' }; }

  static verify(token) { return jwt.verify(token, JWT_SECRET); }

  static async changePassword({ user, auth, currentPassword, newPassword }) {
    if (!user) throw new Error('User not found');
    if (!newPassword) throw new Error('New password is required');
    validatePassword(newPassword);
    const bypassCurrentPassword = !!auth?.passwordResetVerified;
    if (!bypassCurrentPassword) {
      const valid = await bcrypt.compare(currentPassword || '', user.password);
      if (!valid) throw new Error('Current password is incorrect');
      if (currentPassword === newPassword) throw new Error('New password must be different from the current password');
    }

    const password = await bcrypt.hash(newPassword, 12);
    await db.update('users', user.user_ID, { password });
    const refreshedUser = await UserRepository.findUserBy_ID(user.user_ID);
    return {
      message: 'Password updated successfully',
      token: AuthService.issueToken(refreshedUser),
      user: AuthService.sanitizeUser(refreshedUser)
    };
  }
}

// ============================================================
// REPOSITORIES
// ============================================================
class UserRepository {
  static async findUserBy_ID(user_ID) { return db.findOne('users', { user_ID }); }
  static async saveUser(user)         { return db.insert('users', user); }
  static async deleteUser(user_ID)    { return db.delete('users', user_ID); }
}

class EventRepository {
  static async findById(event_ID) { return db.findOne('events', { event_ID }); }
  static async saveEvent(event)   { return db.insert('events', event); }
  static async deleteEvent(id)    { return db.delete('events', id); }
}

class EventAssistantRepository {
  static async findByEvent_ID(event_ID)       { return db.findMany('event_assistants', { event_ID }); }
  static async findByAssistant_ID(assistant_ID) { return db.findMany('event_assistants', { assistant_ID }); }
  static async findOne(conditions)            { return db.findOne('event_assistants', conditions); }
  static async saveAssignment(assignment)     { return db.insert('event_assistants', assignment); }
}

class NotificationBatchRepository {
  static async findById(batch_ID)           { return db.findOne('notification_batches', { batch_ID }); }
  static async findByOrganizer_ID(user_ID)  { return db.findMany('notification_batches', { organizer_ID: user_ID }); }
  static async save(batch)                  { return db.insert('notification_batches', batch); }
}

class EventFeedbackRepository {
  static async findByEvent_ID(event_ID)     { return db.findMany('event_feedback', { event_ID }); }
  static async findByUserAndEvent(event_ID, user_ID) { return db.findOne('event_feedback', { event_ID, user_ID }); }
  static async save(feedback)               { return db.insert('event_feedback', feedback); }
}

class RegistRepository {
  static async findByEvent_ID(event_ID) { return db.findMany('registrations', { event_ID }); }
  static async findByGuest_ID(guest_ID) { return db.findMany('registrations', { guest_ID }); }
  static async saveRegist(reg)          { return db.insert('registrations', reg); }
}

class NotifiRepository {
  static async findByUser_ID(user_ID)       { return db.findMany('notifications', { user_ID }); }
  static async markRead(notification_ID)    { return db.update('notifications', notification_ID, { read: 1 }); }
  static async save(notif)                  { return db.insert('notifications', notif); }
  static async delete(notification_ID)      { return db.delete('notifications', notification_ID); }
}

module.exports = {
  User, Admin, Organizer, Participant, Guest,
  Event, Registration, Notification,
  EventAssistant, NotificationBatch, EventFeedback,
  AuthService, validatePassword, validateUsername,
  UserRepository, EventRepository, EventAssistantRepository, NotificationBatchRepository, EventFeedbackRepository, RegistRepository, NotifiRepository
};
