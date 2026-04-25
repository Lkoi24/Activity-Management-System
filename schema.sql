-- Event Management System — MySQL Schema
-- Run this ONCE before starting the server

CREATE DATABASE IF NOT EXISTS event_management
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE event_management;

-- Tables are auto-created by the server on first run (initDB)
-- But you can also run this manually:

CREATE TABLE IF NOT EXISTS users (
  user_ID     VARCHAR(36)  PRIMARY KEY,
  username    VARCHAR(50)  UNIQUE NOT NULL,
  name        VARCHAR(100) NOT NULL,
  email       VARCHAR(150) UNIQUE NOT NULL,
  password    VARCHAR(255) NOT NULL,
  role        ENUM('admin','organizer','participant','guest') DEFAULT 'guest',
  createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS events (
  event_ID    VARCHAR(36)  PRIMARY KEY,
  eventName   VARCHAR(200) NOT NULL,
  eventType   VARCHAR(50)  DEFAULT 'course',
  category    VARCHAR(50)  DEFAULT 'technology',
  mode        ENUM('in_person','online') DEFAULT 'in_person',
  date        DATE         NOT NULL,
  startDateTime DATETIME   DEFAULT NULL,
  endDateTime DATETIME     DEFAULT NULL,
  location    VARCHAR(200) DEFAULT '',
  description TEXT,
  capacity    INT          DEFAULT NULL,
  organizerID VARCHAR(36)  NOT NULL,
  status      ENUM('active','completed','cancelled') DEFAULT 'active',
  createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organizerID) REFERENCES users(user_ID)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS registrations (
  registration_ID  VARCHAR(36) PRIMARY KEY,
  event_ID         VARCHAR(36) NOT NULL,
  guest_ID         VARCHAR(36) NOT NULL,
  registrationDate DATETIME    DEFAULT CURRENT_TIMESTAMP,
  status           ENUM('registered','present','absent','attended','cancelled') DEFAULT 'registered',
  attendedAt       DATETIME    DEFAULT NULL,
  cancelledAt      DATETIME    DEFAULT NULL,
  FOREIGN KEY (event_ID) REFERENCES events(event_ID),
  FOREIGN KEY (guest_ID) REFERENCES users(user_ID),
  UNIQUE KEY unique_reg (event_ID, guest_ID)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
  notification_ID  VARCHAR(36) PRIMARY KEY,
  user_ID          VARCHAR(36) NOT NULL,
  content          TEXT        NOT NULL,
  notificationType VARCHAR(50) DEFAULT 'general',
  sentDate         DATETIME    DEFAULT CURRENT_TIMESTAMP,
  `read`           TINYINT(1)  DEFAULT 0,
  batch_ID         VARCHAR(36) DEFAULT NULL,
  event_ID         VARCHAR(36) DEFAULT NULL,
  sentBy           VARCHAR(36) DEFAULT NULL,
  channel          VARCHAR(20) DEFAULT 'in_app',
  FOREIGN KEY (user_ID) REFERENCES users(user_ID)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS event_assistants (
  assignment_ID   VARCHAR(36) PRIMARY KEY,
  event_ID        VARCHAR(36) NOT NULL,
  assistant_ID    VARCHAR(36) NOT NULL,
  assignedBy      VARCHAR(36) NOT NULL,
  assignmentRole  ENUM('attendance_tracker') DEFAULT 'attendance_tracker',
  assignedAt      DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (event_ID) REFERENCES events(event_ID) ON DELETE CASCADE,
  FOREIGN KEY (assistant_ID) REFERENCES users(user_ID) ON DELETE CASCADE,
  FOREIGN KEY (assignedBy) REFERENCES users(user_ID) ON DELETE CASCADE,
  UNIQUE KEY unique_event_assistant (event_ID, assistant_ID)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notification_batches (
  batch_ID          VARCHAR(36) PRIMARY KEY,
  organizer_ID      VARCHAR(36) NOT NULL,
  event_ID          VARCHAR(36) DEFAULT NULL,
  content           TEXT        NOT NULL,
  notificationType  VARCHAR(50) DEFAULT 'general',
  emailSync         TINYINT(1)  DEFAULT 0,
  emailSubject      VARCHAR(255) DEFAULT NULL,
  recipientScope    VARCHAR(20) DEFAULT 'event',
  targetUser_ID     VARCHAR(36) DEFAULT NULL,
  createdAt         DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organizer_ID) REFERENCES users(user_ID) ON DELETE CASCADE,
  FOREIGN KEY (event_ID) REFERENCES events(event_ID) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS event_feedback (
  feedback_ID       VARCHAR(36) PRIMARY KEY,
  event_ID          VARCHAR(36) NOT NULL,
  user_ID           VARCHAR(36) NOT NULL,
  registration_ID   VARCHAR(36) DEFAULT NULL,
  rating            INT NOT NULL,
  review            TEXT DEFAULT NULL,
  createdAt         DATETIME DEFAULT CURRENT_TIMESTAMP,
  updatedAt         DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (event_ID) REFERENCES events(event_ID) ON DELETE CASCADE,
  FOREIGN KEY (user_ID) REFERENCES users(user_ID) ON DELETE CASCADE,
  FOREIGN KEY (registration_ID) REFERENCES registrations(registration_ID) ON DELETE SET NULL,
  UNIQUE KEY unique_event_feedback (event_ID, user_ID)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS password_reset_otps (
  otp_ID       VARCHAR(36) PRIMARY KEY,
  user_ID      VARCHAR(36) NOT NULL,
  otpHash      VARCHAR(255) NOT NULL,
  expiresAt    DATETIME NOT NULL,
  usedAt       DATETIME DEFAULT NULL,
  createdAt    DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_ID) REFERENCES users(user_ID) ON DELETE CASCADE
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE INDEX idx_users_email ON users (email);
CREATE INDEX idx_users_username ON users (username);
CREATE INDEX idx_events_organizer_status_date ON events (organizerID, status, date);
CREATE INDEX idx_events_status_date ON events (status, date);
CREATE INDEX idx_events_status_popularity ON events (status, createdAt);
CREATE INDEX idx_registrations_event_status ON registrations (event_ID, status);
CREATE INDEX idx_registrations_guest_status ON registrations (guest_ID, status);
CREATE INDEX idx_registrations_event_date ON registrations (event_ID, registrationDate);
CREATE INDEX idx_notifications_user_read_date ON notifications (user_ID, `read`, sentDate);
CREATE INDEX idx_notifications_batch ON notifications (batch_ID);
CREATE INDEX idx_notifications_sentby_date ON notifications (sentBy, sentDate);
CREATE INDEX idx_event_assistants_assistant_event ON event_assistants (assistant_ID, event_ID);
CREATE INDEX idx_event_assistants_event ON event_assistants (event_ID);
CREATE INDEX idx_notification_batches_organizer_event ON notification_batches (organizer_ID, event_ID, createdAt);
CREATE INDEX idx_notification_batches_target_user ON notification_batches (targetUser_ID, createdAt);
CREATE INDEX idx_event_feedback_event ON event_feedback (event_ID, createdAt);
CREATE INDEX idx_event_feedback_user ON event_feedback (user_ID, event_ID);
CREATE INDEX idx_password_reset_user_expiry ON password_reset_otps (user_ID, expiresAt);
