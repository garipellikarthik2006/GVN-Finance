const nodemailer = require('nodemailer');
const { query } = require('../config/database');

let transporter = null;
let transporterKey = '';

function normalizeSmtpHost(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host) return '';
  if (host.toLowerCase() === 'gmail.com') return 'smtp.gmail.com';
  return host;
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getSmtpConfig() {
  const host = normalizeSmtpHost(process.env.SMTP_HOST);
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = String(process.env.SMTP_SECURE).toLowerCase() === 'true' || port === 465;
  const user = String(process.env.SMTP_USER || '').trim();
  const pass = String(process.env.SMTP_PASS || '').trim();
  const from = String(process.env.SMTP_FROM || '').trim() || (user ? `"GVN Finance" <${user}>` : '"GVN Finance Alerts" <alerts@gvnfinance.local>');
  return { host, port, secure, user, pass, from };
}

function getTransporter() {
  const cfg = getSmtpConfig();
  if (!cfg.host || !cfg.user || !cfg.pass) {
    return null;
  }
  const cacheKey = `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.user}`;
  if (transporter && transporterKey === cacheKey) return transporter;

  transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 8000,
  });
  transporterKey = cacheKey;
  return transporter;
}

function buildEmailHtml({ title, category = 'Notification', message, highlightCode = null, footerNote = null }) {
  const safeTitle = escapeHtml(title || 'GVN Finance Notification');
  const safeCategory = escapeHtml(category);
  const safeMessage = escapeHtml(message || '').replace(/\n/g, '<br>');
  const safeCode = highlightCode ? escapeHtml(highlightCode) : null;
  const safeFooter = escapeHtml(footerNote || 'Automated notification from GVN Finance — Smart Lending & Collateral Management System.');

  return `
    <div style="margin:0;padding:24px;background:#F4F6FA;font-family:'Inter',Arial,sans-serif;color:#1E293B;">
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px;margin:0 auto;background:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #E2E8F0;">
        <tr>
          <td style="background:#0B1120;padding:22px 28px;border-bottom:3px solid #315CFD;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#93C5FD;">GVN FINANCE • ${safeCategory}</div>
            <div style="font-size:20px;font-weight:800;color:#FFFFFF;margin-top:6px;">${safeTitle}</div>
          </td>
        </tr>
        <tr>
          <td style="padding:26px 28px;font-size:14.5px;line-height:1.65;color:#334155;">
            <p style="margin:0 0 16px;">${safeMessage}</p>
            ${safeCode ? `
              <div style="margin:18px 0;padding:14px 16px;background:#EFF4FF;border:1px dashed #315CFD;border-radius:10px;font-family:'Courier New',monospace;font-size:14px;font-weight:700;color:#1E3A8A;word-break:break-all;">
                ${safeCode}
              </div>
            ` : ''}
          </td>
        </tr>
        <tr>
          <td style="padding:16px 28px;background:#F8FAFC;border-top:1px solid #E2E8F0;font-size:12px;color:#64748B;">
            ${safeFooter}
          </td>
        </tr>
      </table>
    </div>
  `;
}

function maskEmail(addr) {
  const s = String(addr || '').trim();
  const at = s.indexOf('@');
  if (at <= 1) return s ? '***' : '';
  return `${s.slice(0, 2)}***${s.slice(at)}`;
}

function getEmailConfigStatus() {
  const httpProvider = getHttpEmailProvider();
  const cfg = getSmtpConfig();
  if (httpProvider) {
    return {
      configured: true,
      transport: httpProvider.provider,
      host: httpProvider.provider === 'resend' ? 'api.resend.com (HTTPS 443)' : 'api.brevo.com (HTTPS 443)',
      port: 443,
      secure: true,
      user_masked: maskEmail(httpProvider.senderEmail || httpProvider.from),
      from: httpProvider.from || `${httpProvider.senderName} <${httpProvider.senderEmail}>`,
    };
  }
  return {
    configured: Boolean(cfg.host && cfg.user && cfg.pass),
    transport: 'smtp',
    host: cfg.host || null,
    port: cfg.port,
    secure: cfg.secure,
    user_masked: maskEmail(cfg.user),
    from: cfg.from,
  };
}

async function verifyEmailConnection() {
  const httpProvider = getHttpEmailProvider();
  const status = getEmailConfigStatus();
  if (httpProvider) {
    return { ...status, verified: true };
  }
  if (!status.configured) {
    return { ...status, verified: false, error: 'Set RESEND_API_KEY / BREVO_API_KEY (recommended on Render) or SMTP_HOST/SMTP_USER/SMTP_PASS in .env.' };
  }
  try {
    const mailer = getTransporter();
    await mailer.verify();
    return { ...status, verified: true };
  } catch (err) {
    return { ...status, verified: false, error: err.message };
  }
}

function getHttpEmailProvider() {
  const resendKey = String(process.env.RESEND_API_KEY || '').trim();
  if (resendKey) {
    return {
      provider: 'resend',
      apiKey: resendKey,
      from: String(process.env.RESEND_FROM || process.env.SMTP_FROM || 'GVN Finance <onboarding@resend.dev>').trim(),
    };
  }
  const brevoKey = String(process.env.BREVO_API_KEY || '').trim();
  if (brevoKey) {
    const rawFrom = String(process.env.BREVO_FROM || process.env.SMTP_FROM || process.env.SMTP_USER || '').trim();
    const angleMatch = rawFrom.match(/^"?([^"<]+)"?\s*<([^>]+)>$/);
    return {
      provider: 'brevo',
      apiKey: brevoKey,
      senderName: angleMatch ? angleMatch[1].trim() : 'GVN Finance',
      senderEmail: angleMatch ? angleMatch[2].trim() : rawFrom,
    };
  }
  return null;
}

async function sendViaHttpApi(providerCfg, { to, subject, text, html }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    if (providerCfg.provider === 'resend') {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${providerCfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: providerCfg.from,
          to: [to],
          subject,
          text,
          html,
        }),
        signal: controller.signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { delivered: false, provider: 'resend', error: body?.message || `Resend HTTP ${res.status}` };
      }
      return { delivered: true, provider: 'resend', messageId: body?.id || null };
    }

    if (providerCfg.provider === 'brevo') {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': providerCfg.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: { name: providerCfg.senderName, email: providerCfg.senderEmail },
          to: [{ email: to }],
          subject,
          textContent: text,
          htmlContent: html,
        }),
        signal: controller.signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { delivered: false, provider: 'brevo', error: body?.message || `Brevo HTTP ${res.status}` };
      }
      return { delivered: true, provider: 'brevo', messageId: body?.messageId || null };
    }
    return { delivered: false, error: 'Unsupported HTTP email provider' };
  } catch (err) {
    return { delivered: false, provider: providerCfg.provider, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function sendEmailSafe({ to, subject, text, html = null, title = null, category = 'Notification', highlightCode = null, attachments = [] }) {
  if (!to) return { delivered: false, fallback: true };
  const renderedHtml = html || buildEmailHtml({ title: title || subject, category, message: text, highlightCode });

  // Prefer HTTPS email API (port 443) when configured — works on Render Free where SMTP 465/587 are blocked
  const httpProvider = getHttpEmailProvider();
  if (httpProvider && (!Array.isArray(attachments) || attachments.length === 0)) {
    const res = await sendViaHttpApi(httpProvider, { to, subject, text, html: renderedHtml });
    if (res.delivered) return res;
    console.error(`HTTP email (${httpProvider.provider}) delivery failed:`, res.error);
  }

  const mailer = getTransporter();
  if (!mailer) {
    console.log(`[DEV EMAIL FALLBACK] To: ${to} | Subject: ${subject}\n${text}`);
    return { delivered: false, fallback: true };
  }
  const cfg = getSmtpConfig();
  try {
    const info = await mailer.sendMail({
      from: cfg.from,
      to,
      subject,
      text,
      html: renderedHtml,
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
    });
    return { delivered: true, messageId: info.messageId };
  } catch (err) {
    console.error('Email delivery failed (non-fatal):', err.message);
    return { delivered: false, error: err.message };
  }
}

async function sendTestEmail({ to, recipientName = 'Lender' }) {
  const httpProvider = getHttpEmailProvider();
  if (httpProvider) {
    const subject = `GVN Finance — ${httpProvider.provider.toUpperCase()} Live Mail Verification`;
    const text = `Hello ${recipientName},\n\nYour GVN Finance HTTPS email integration (${httpProvider.provider.toUpperCase()}) is active on port 443.\n\nOTPs, password resets, loan approvals, and payment reminders will be delivered to real inboxes.`;
    const res = await sendViaHttpApi(httpProvider, {
      to,
      subject,
      text,
      html: buildEmailHtml({
        title: 'HTTPS Email Delivery Verified',
        category: 'System Test',
        message: text,
        highlightCode: `Provider: ${httpProvider.provider.toUpperCase()} (HTTPS 443)`,
      }),
    });
    if (!res.delivered) {
      throw new Error(res.error || `${httpProvider.provider} test email failed.`);
    }
    return { delivered: true, messageId: res.messageId || 'http-api', to, host: `api.${httpProvider.provider}.com`, port: 443 };
  }

  const check = await verifyEmailConnection();
  if (!check.verified) {
    throw new Error(check.error || 'SMTP verification failed.');
  }
  const cfg = getSmtpConfig();
  const mailer = getTransporter();
  const subject = 'GVN Finance — SMTP Live Mail Verification';
  const text = `Hello ${recipientName},\n\nYour GVN Finance SMTP mail integration is active and verified via ${cfg.host}:${cfg.port}.\n\nPassword resets, loan approvals, payment PDF receipts, and daily repayment reminders will now be delivered to real inboxes.`;
  const info = await mailer.sendMail({
    from: cfg.from,
    to,
    subject,
    text,
    html: buildEmailHtml({
      title: 'SMTP Email Delivery Verified',
      category: 'System Test',
      message: text,
      highlightCode: `Host: ${cfg.host}:${cfg.port} • TLS: ${cfg.secure ? 'SMTPS' : 'STARTTLS'}`,
    }),
  });
  return { delivered: true, messageId: info.messageId, to, host: cfg.host, port: cfg.port };
}

/**
 * Create an in-app notification with optional deduplication key & optional email dispatch.
 */
async function createNotification({
  recipientRole,
  recipientId,
  loanId = null,
  scheduleId = null,
  type = 'system',
  title,
  message,
  html = null,
  subject = null,
  dedupKey = null,
  emailTo = null,
  sendEmail = false,
  attachments = [],
}, connection = null) {
  const exec = (sql, params) => (connection ? connection.execute(sql, params) : query(sql, params));

  if (dedupKey) {
    const existing = await query('SELECT id FROM notifications WHERE dedup_key = ? LIMIT 1', [dedupKey]);
    if (existing.length > 0) {
      return { created: false, id: existing[0].id, duplicate: true };
    }
  }

  let emailSent = 0;
  let emailSentAt = null;
  if (sendEmail && emailTo) {
    const result = await sendEmailSafe({
      to: emailTo,
      subject: subject || `GVN Finance: ${title}`,
      title,
      category: String(type || 'system').replace(/_/g, ' ').toUpperCase(),
      text: message,
      html,
      attachments,
    });
    if (result.delivered) {
      emailSent = 1;
      emailSentAt = new Date();
    }
  }

  const sql = `
    INSERT IGNORE INTO notifications (
      recipient_role, recipient_id, loan_id, schedule_id,
      notification_type, title, message, dedup_key, email_sent, email_sent_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const params = [
    recipientRole,
    recipientId,
    loanId,
    scheduleId,
    type,
    title,
    message,
    dedupKey,
    emailSent,
    emailSentAt,
  ];

  const res = await exec(sql, params);
  const insertId = Array.isArray(res) ? res[0]?.insertId : res.insertId;
  return { created: Boolean(insertId), id: insertId || null, emailSent: Boolean(emailSent) };
}

async function getPrimaryAdmin() {
  const rows = await query('SELECT id, full_name, business_name, email, phone, email_reminders_enabled, daily_digest_enabled FROM admins ORDER BY id ASC LIMIT 1');
  return rows[0] || null;
}

module.exports = {
  buildEmailHtml,
  getEmailConfigStatus,
  verifyEmailConnection,
  sendEmailSafe,
  sendTestEmail,
  createNotification,
  getPrimaryAdmin,
};
