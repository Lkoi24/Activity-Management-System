/**
 * emailService.js — Cross-platform email using nodemailer
 * Replaces the Windows-only PowerShell implementation.
 */

let nodemailer;
try { nodemailer = require('nodemailer'); } catch (_) { nodemailer = null; }

function readSmtpConfig() {
  return {
    host: String(process.env.SMTP_HOST || '').trim(),
    port: Number(String(process.env.SMTP_PORT || '587').trim() || 587),
    user: String(process.env.SMTP_USER || '').trim(),
    pass: String(process.env.SMTP_PASS || '').trim(),
    from: String(process.env.EMAIL_FROM || '').trim(),
    secure:
      String(process.env.SMTP_SECURE || '').trim().toLowerCase() === 'true' ||
      Number(String(process.env.SMTP_PORT || '587').trim() || 587) === 465,
  };
}

function isEmailConfigured() {
  const smtp = readSmtpConfig();
  return !!(smtp.host && smtp.port && smtp.user && smtp.pass && smtp.from);
}

let _transporter = null;
function getTransporter() {
  if (_transporter) return _transporter;
  if (!nodemailer) return null;
  const smtp = readSmtpConfig();
  _transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
    pool: true,
    maxConnections: 5,
    rateDelta: 1000,
    rateLimit: 10,
  });
  return _transporter;
}

async function getEmailStatus() {
  if (!nodemailer) {
    return { configured: false, ready: false, message: 'Nodemailer is not installed' };
  }
  if (!isEmailConfigured()) {
    return { configured: false, ready: false, message: 'SMTP credentials are missing from .env' };
  }
  try {
    const transporter = getTransporter();
    await transporter.verify();
    return { configured: true, ready: true, message: 'SMTP connection verified successfully' };
  } catch (error) {
    return { configured: true, ready: false, message: error.message };
  }
}

async function sendEmails({ recipients, subject, html, text }) {
  const uniqueRecipients = [...new Set((recipients || []).filter(Boolean))];
  if (!uniqueRecipients.length) return { enabled: isEmailConfigured(), sent: 0, skipped: 0 };
  if (!isEmailConfigured()) {
    console.warn('[Email] SMTP not configured — skipping email send');
    return { enabled: false, sent: 0, skipped: uniqueRecipients.length };
  }

  const transporter = getTransporter();
  if (!transporter) {
    console.warn('[Email] nodemailer not available');
    return { enabled: false, sent: 0, skipped: uniqueRecipients.length };
  }

  try {
    await transporter.verify();
  } catch (err) {
    console.error('[Email] SMTP verification failed', err.message);
    return {
      enabled: false,
      sent: 0,
      skipped: uniqueRecipients.length,
      errors: [err.message]
    };
  }

  const smtp = readSmtpConfig();

  let sent = 0;
  const errors = [];
  const BATCH = 5;

  for (let i = 0; i < uniqueRecipients.length; i += BATCH) {
    const batch = uniqueRecipients.slice(i, i + BATCH);
    await Promise.all(batch.map(async (to) => {
      try {
        await transporter.sendMail({
          from:    smtp.from,
          to,
          subject: subject || 'Event Notification',
          html:    html || `<p>${text}</p>`,
          text:    text || '',
        });
        sent++;
      } catch (err) {
        errors.push(`${to}: ${err.message}`);
        console.error('[Email] Failed to send to', to, err.message);
      }
    }));
  }

  return {
    enabled: true,
    sent,
    skipped: uniqueRecipients.length - sent,
    errors: errors.length ? errors : undefined,
  };
}

module.exports = { isEmailConfigured, getEmailStatus, sendEmails };
