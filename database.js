/**
 * EventManagementDB — MySQL implementation
 * Replaces JSON file storage with persistent MySQL database
 */

require('dotenv').config();
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

let pool = null;

async function ensureIndex(table, indexName, definition) {
  const db = await getPool();
  const [rows] = await db.execute(
    'SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1',
    [table, indexName]
  );
  if (!rows.length) {
    await db.execute(`CREATE INDEX ${indexName} ON ${table} (${definition})`);
  }
}

async function ensureColumn(table, columnName, definition) {
  const db = await getPool();
  const [rows] = await db.execute(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1',
    [table, columnName]
  );
  if (!rows.length) {
    await db.execute(`ALTER TABLE ${table} ADD COLUMN ${columnName} ${definition}`);
  }
}

async function ensureEnumDefinition(table, columnName, definition) {
  const db = await getPool();
  const [rows] = await db.execute(
    'SELECT COLUMN_TYPE FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1',
    [table, columnName]
  );
  if (!rows.length) return;
  const currentType = String(rows[0].COLUMN_TYPE || '').toLowerCase();
  const expectedType = String(definition || '').toLowerCase().split(' default')[0];
  if (!currentType.includes(expectedType)) {
    await db.execute(`ALTER TABLE ${table} MODIFY COLUMN ${columnName} ${definition}`);
  }
}

async function seedDefaultAdmin() {
  const db = await getPool();
  const adminUsername = process.env.DEFAULT_ADMIN_USERNAME || 'admin';
  const adminPassword = process.env.DEFAULT_ADMIN_PASSWORD || 'Admin@12345';
  const adminEmail = process.env.DEFAULT_ADMIN_EMAIL || 'admin@ems.local';
  const adminName = process.env.DEFAULT_ADMIN_NAME || 'System Admin';

  const [existing] = await db.execute(
    'SELECT user_ID FROM users WHERE username = ? OR email = ? LIMIT 1',
    [adminUsername, adminEmail]
  );
  if (existing.length) return;

  const password = await bcrypt.hash(adminPassword, 12);
  await db.execute(
    `INSERT INTO users (user_ID, username, name, email, password, role)
     VALUES (UUID(), ?, ?, ?, ?, 'admin')`,
    [adminUsername, adminName, adminEmail, password]
  );
  console.log(`[Seed] Default admin created: ${adminUsername}`);
}

async function getPool() {
  if (pool) return pool;
  pool = mysql.createPool({
    host:               process.env.DB_HOST     || 'localhost',
    port:               parseInt(process.env.DB_PORT || '3306'),
    user:               process.env.DB_USER     || 'root',
    password:           process.env.DB_PASSWORD || '',
    database:           process.env.DB_NAME     || 'event_management',
    waitForConnections: true,
    connectionLimit:    10,
    queueLimit:         0,
    charset:            'utf8mb4',
    timezone:           '+00:00',
    // PERF: Keep connections alive to avoid reconnect latency
    enableKeepAlive:    true,
    keepAliveInitialDelay: 10000,
    // PERF: Fail fast rather than hang
    connectTimeout:     5000,
  });
  return pool;
}

async function initDB() {
  const db = await getPool();

  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      user_ID     VARCHAR(36)  PRIMARY KEY,
      username    VARCHAR(50)  UNIQUE NOT NULL,
      name        VARCHAR(100) NOT NULL,
      email       VARCHAR(150) UNIQUE NOT NULL,
      password    VARCHAR(255) NOT NULL,
      role        ENUM('admin','organizer','participant','guest') DEFAULT 'guest',
      createdAt   DATETIME DEFAULT CURRENT_TIMESTAMP
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await db.execute(`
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
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS registrations (
      registration_ID  VARCHAR(36) PRIMARY KEY,
      event_ID         VARCHAR(36) NOT NULL,
      guest_ID         VARCHAR(36) NOT NULL,
      registrationDate DATETIME    DEFAULT CURRENT_TIMESTAMP,
      status           ENUM('registered','attended','cancelled') DEFAULT 'registered',
      attendedAt       DATETIME    DEFAULT NULL,
      cancelledAt      DATETIME    DEFAULT NULL,
      FOREIGN KEY (event_ID) REFERENCES events(event_ID),
      FOREIGN KEY (guest_ID) REFERENCES users(user_ID),
      UNIQUE KEY unique_reg (event_ID, guest_ID)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS notifications (
      notification_ID  VARCHAR(36) PRIMARY KEY,
      user_ID          VARCHAR(36) NOT NULL,
      content          TEXT        NOT NULL,
      notificationType VARCHAR(50) DEFAULT 'general',
      sentDate         DATETIME    DEFAULT CURRENT_TIMESTAMP,
      \`read\`         TINYINT(1)  DEFAULT 0,
      FOREIGN KEY (user_ID) REFERENCES users(user_ID)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await db.execute(`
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
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await db.execute(`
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
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await db.execute(`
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
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS password_reset_otps (
      otp_ID       VARCHAR(36) PRIMARY KEY,
      user_ID      VARCHAR(36) NOT NULL,
      otpHash      VARCHAR(255) NOT NULL,
      expiresAt    DATETIME NOT NULL,
      usedAt       DATETIME DEFAULT NULL,
      createdAt    DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_ID) REFERENCES users(user_ID) ON DELETE CASCADE
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);

  await ensureColumn('notifications', 'batch_ID', 'VARCHAR(36) NULL');
  await ensureColumn('notifications', 'event_ID', 'VARCHAR(36) NULL');
  await ensureColumn('notifications', 'sentBy', 'VARCHAR(36) NULL');
  await ensureColumn('notifications', 'channel', "VARCHAR(20) DEFAULT 'in_app'");
  await ensureColumn('events', 'eventType', "VARCHAR(50) DEFAULT 'course'");
  await ensureColumn('events', 'category', "VARCHAR(50) DEFAULT 'technology'");
  await ensureColumn('events', 'mode', "ENUM('in_person','online') DEFAULT 'in_person'");
  await ensureColumn('events', 'startDateTime', 'DATETIME NULL');
  await ensureColumn('events', 'endDateTime', 'DATETIME NULL');
  await ensureColumn('notification_batches', 'recipientScope', "VARCHAR(20) DEFAULT 'event'");
  await ensureColumn('notification_batches', 'targetUser_ID', 'VARCHAR(36) NULL');
  await ensureEnumDefinition('users', 'role', "ENUM('admin','organizer','participant','guest') DEFAULT 'guest'");
  await ensureEnumDefinition('events', 'status', "ENUM('active','completed','cancelled') DEFAULT 'active'");
  await ensureEnumDefinition('registrations', 'status', "ENUM('registered','present','absent','attended','cancelled') DEFAULT 'registered'");
  await db.execute("ALTER TABLE notification_batches MODIFY COLUMN event_ID VARCHAR(36) NULL");

  await ensureIndex('users', 'idx_users_email', 'email');
  await ensureIndex('users', 'idx_users_username', 'username');
  await ensureIndex('events', 'idx_events_organizer_status_date', 'organizerID, status, date');
  await ensureIndex('events', 'idx_events_status_date', 'status, date');
  await ensureIndex('events', 'idx_events_status_popularity', 'status, createdAt');
  await ensureIndex('registrations', 'idx_registrations_event_status', 'event_ID, status');
  await ensureIndex('registrations', 'idx_registrations_guest_status', 'guest_ID, status');
  await ensureIndex('registrations', 'idx_registrations_event_date', 'event_ID, registrationDate');
  await ensureIndex('notifications', 'idx_notifications_user_read_date', 'user_ID, `read`, sentDate');
  await ensureIndex('notifications', 'idx_notifications_batch', 'batch_ID');
  await ensureIndex('notifications', 'idx_notifications_sentby_date', 'sentBy, sentDate');
  await ensureIndex('event_assistants', 'idx_event_assistants_assistant_event', 'assistant_ID, event_ID');
  await ensureIndex('event_assistants', 'idx_event_assistants_event', 'event_ID');
  await ensureIndex('notification_batches', 'idx_notification_batches_organizer_event', 'organizer_ID, event_ID, createdAt');
  await ensureIndex('notification_batches', 'idx_notification_batches_target_user', 'targetUser_ID, createdAt');
  await ensureIndex('event_feedback', 'idx_event_feedback_event', 'event_ID, createdAt');
  await ensureIndex('event_feedback', 'idx_event_feedback_user', 'user_ID, event_ID');
  await ensureIndex('password_reset_otps', 'idx_password_reset_user_expiry', 'user_ID, expiresAt');

  await seedDefaultAdmin();

  console.log('MySQL tables ready');
}

class EventManagementDB {
  async Users() {
    const p = await getPool();
    const [rows] = await p.execute('SELECT * FROM users');
    return rows;
  }

  async Events() {
    const p = await getPool();
    const [rows] = await p.execute('SELECT * FROM events');
    return rows;
  }

  async Registrations() {
    const p = await getPool();
    const [rows] = await p.execute('SELECT * FROM registrations');
    return rows;
  }

  async Notifications() {
    const p = await getPool();
    const [rows] = await p.execute('SELECT * FROM notifications');
    return rows;
  }

  async EventAssistants() {
    const p = await getPool();
    const [rows] = await p.execute('SELECT * FROM event_assistants');
    return rows;
  }

  async NotificationBatches() {
    const p = await getPool();
    const [rows] = await p.execute('SELECT * FROM notification_batches');
    return rows;
  }

  async EventFeedback() {
    const p = await getPool();
    const [rows] = await p.execute('SELECT * FROM event_feedback');
    return rows;
  }

  async insert(table, doc) {
    const p = await getPool();
    const cols = Object.keys(doc);
    const vals = Object.values(doc).map(v => v === true ? 1 : v === false ? 0 : v);
    const placeholders = cols.map(() => '?').join(', ');
    const colNames = cols.map(c => '`' + c + '`').join(', ');
    await p.execute('INSERT INTO ' + table + ' (' + colNames + ') VALUES (' + placeholders + ')', vals);
    return doc;
  }

  async update(table, id, updates) {
    const p = await getPool();
    const pkMap = { users:'user_ID', events:'event_ID', registrations:'registration_ID', notifications:'notification_ID', event_assistants:'assignment_ID', notification_batches:'batch_ID', event_feedback:'feedback_ID' };
    const pk = pkMap[table];
    const cols = Object.keys(updates);
    if (!cols.length) return null;
    const vals = [...Object.values(updates).map(v => v === true ? 1 : v === false ? 0 : v), id];
    const set = cols.map(c => '`' + c + '` = ?').join(', ');
    await p.execute('UPDATE ' + table + ' SET ' + set + ' WHERE `' + pk + '` = ?', vals);
    const [rows] = await p.execute('SELECT * FROM ' + table + ' WHERE `' + pk + '` = ?', [id]);
    return rows[0] || null;
  }

  async delete(table, id) {
    const p = await getPool();
    const pkMap = { users:'user_ID', events:'event_ID', registrations:'registration_ID', notifications:'notification_ID', event_assistants:'assignment_ID', notification_batches:'batch_ID', event_feedback:'feedback_ID' };
    const pk = pkMap[table];
    const [res] = await p.execute('DELETE FROM ' + table + ' WHERE `' + pk + '` = ?', [id]);
    return res.affectedRows > 0;
  }

  async findOne(table, conditions) {
    const p = await getPool();
    const cols = Object.keys(conditions);
    if (!cols.length) return null;
    const where = cols.map(c => '`' + c + '` = ?').join(' AND ');
    const vals = Object.values(conditions);
    const [rows] = await p.execute('SELECT * FROM ' + table + ' WHERE ' + where + ' LIMIT 1', vals);
    return rows[0] || null;
  }

  async findMany(table, conditions) {
    const p = await getPool();
    if (!conditions || !Object.keys(conditions).length) {
      const [rows] = await p.execute('SELECT * FROM ' + table);
      return rows;
    }
    const cols = Object.keys(conditions);
    const where = cols.map(c => '`' + c + '` = ?').join(' AND ');
    const vals = Object.values(conditions);
    const [rows] = await p.execute('SELECT * FROM ' + table + ' WHERE ' + where, vals);
    return rows;
  }

  async query(sql, params) {
    const p = await getPool();
    const [rows] = await p.execute(sql, params || []);
    return rows;
  }
}

const dbInstance = new EventManagementDB();
module.exports = { db: dbInstance, initDB };
