const https = require('https');
const { URL } = require('url');

const alertThrottleMap = new Map(); // key -> timestamp
const ALERT_THROTTLE_MS = 2 * 60 * 1000; // 2 min cooldown per event+ip

const ALWAYS_ALERT_EVENTS = new Set([
  'ADMIN_NEW_IP_LOGIN',
  'NEW_IP_LOGIN',
  'BRUTE_FORCE_LOCKOUT',
  'AUTO_IP_BLOCKED',
  'DUPLICATE_ID_ATTEMPT',
  'DUPLICATE_AADHAAR_FILE',
  'AADHAAR_TAMPER_DETECTED',
  'AADHAAR_FACE_MISMATCH',
  'DISBURSEMENT_OVERRIDE',
  'HIGH_VALUE_DISBURSEMENT',
  'INVALID_WEBHOOK_SIGNATURE',
  'WEBHOOK_AMOUNT_MISMATCH',
  'BLACKLISTED_USER_ATTEMPT',
  'REFRESH_TOKEN_REUSE_DETECTED',
  'DEVICE_VELOCITY_ALERT',
  'CSRF_ORIGIN_MISMATCH',
]);

function postJson(urlStr, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = JSON.stringify(payload);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data.slice(0, 300) }));
      }
    );
    req.setTimeout(6000, () => req.destroy(new Error('Alert webhook timed out')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function getAlertChannelsStatus() {
  return {
    telegram_configured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    whatsapp_configured: Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID && process.env.ADMIN_WHATSAPP_TO),
    webhook_configured: Boolean(process.env.SECURITY_ALERT_WEBHOOK_URL),
    email_configured: Boolean(
      process.env.BREVO_API_KEY || process.env.RESEND_API_KEY || (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)
    ),
  };
}

async function dispatchSecurityAlert({ eventType, severity, actorRole, identifier, ipAddress, details }) {
  if (severity !== 'critical' && !ALWAYS_ALERT_EVENTS.has(eventType)) return { sent: false, skipped: 'non_critical' };
  if (eventType === 'NEW_IP_LOGIN' && actorRole !== 'admin') return { sent: false, skipped: 'borrower_new_ip' };

  const throttleKey = `${eventType}:${ipAddress || 'none'}:${identifier || 'none'}`;
  const now = Date.now();
  if (now - (alertThrottleMap.get(throttleKey) || 0) < ALERT_THROTTLE_MS) {
    return { sent: false, skipped: 'throttled' };
  }
  alertThrottleMap.set(throttleKey, now);
  if (alertThrottleMap.size > 500) {
    alertThrottleMap.delete(alertThrottleMap.keys().next().value);
  }

  const text = [
    `[GVN FINANCE SECURITY ALERT]`,
    `Severity: ${String(severity || 'high').toUpperCase()}`,
    `Event: ${eventType}`,
    `Actor: ${actorRole || 'anonymous'}${identifier ? ` (${identifier})` : ''}`,
    `IP: ${ipAddress || 'unknown'}`,
    details ? `Details: ${typeof details === 'string' ? details : JSON.stringify(details).slice(0, 320)}` : '',
    `Time: ${new Date().toISOString()}`,
  ].filter(Boolean).join('\n');

  const deliveries = [];

  // 1. Telegram Bot API
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    try {
      const r = await postJson(
        `https://api.telegram.org/bot${encodeURIComponent(process.env.TELEGRAM_BOT_TOKEN)}/sendMessage`,
        { chat_id: process.env.TELEGRAM_CHAT_ID, text }
      );
      deliveries.push({ channel: 'telegram', ok: r.status >= 200 && r.status < 300 });
    } catch {
      deliveries.push({ channel: 'telegram', ok: false });
    }
  }

  // 2. WhatsApp Cloud API
  if (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID && process.env.ADMIN_WHATSAPP_TO) {
    try {
      const r = await postJson(
        `https://graph.facebook.com/v20.0/${encodeURIComponent(process.env.WHATSAPP_PHONE_ID)}/messages`,
        {
          messaging_product: 'whatsapp',
          to: String(process.env.ADMIN_WHATSAPP_TO).replace(/\D/g, ''),
          type: 'text',
          text: { body: text.slice(0, 1000) },
        },
        { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` }
      );
      deliveries.push({ channel: 'whatsapp', ok: r.status >= 200 && r.status < 300 });
    } catch {
      deliveries.push({ channel: 'whatsapp', ok: false });
    }
  }

  // 3. Generic Security Webhook (Slack / Discord / PagerDuty / n8n)
  if (process.env.SECURITY_ALERT_WEBHOOK_URL) {
    try {
      const r = await postJson(process.env.SECURITY_ALERT_WEBHOOK_URL, {
        text,
        event_type: eventType,
        severity,
        actor_role: actorRole,
        identifier,
        ip_address: ipAddress,
        details,
        timestamp: new Date().toISOString(),
      });
      deliveries.push({ channel: 'webhook', ok: r.status >= 200 && r.status < 300 });
    } catch {
      deliveries.push({ channel: 'webhook', ok: false });
    }
  }

  // 4. Email to Primary Admin
  const adminEmail = process.env.ADMIN_EMAIL || '';
  if (adminEmail && getAlertChannelsStatus().email_configured) {
    try {
      const notificationService = require('./notificationService');
      const res = await notificationService.sendEmailSafe({
        to: adminEmail,
        subject: `[${String(severity || 'HIGH').toUpperCase()}] GVN Finance Security Alert: ${eventType}`,
        title: `Security Alert: ${eventType}`,
        category: 'SECURITY ALERT',
        text,
      });
      deliveries.push({ channel: 'email', ok: Boolean(res?.delivered) });
    } catch {
      deliveries.push({ channel: 'email', ok: false });
    }
  }

  return { sent: deliveries.some((d) => d.ok), deliveries };
}

module.exports = {
  ALWAYS_ALERT_EVENTS,
  getAlertChannelsStatus,
  dispatchSecurityAlert,
};
