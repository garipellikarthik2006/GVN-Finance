const https = require('https');
const { URL } = require('url');

/**
 * Zero-dependency lightweight Sentry HTTP Envelope reporter.
 * Sends unhandled 5xx exceptions to Sentry when SENTRY_DSN is configured (zero SDK RAM overhead).
 */
function parseSentryDsn(dsn) {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const publicKey = u.username;
    const projectId = u.pathname.replace(/^\//, '');
    if (!publicKey || !projectId) return null;
    return {
      endpoint: `${u.protocol}//${u.host}/api/${projectId}/envelope/`,
      publicKey,
      dsn,
    };
  } catch {
    return null;
  }
}

function captureException(err, context = {}) {
  const parsed = parseSentryDsn(process.env.SENTRY_DSN);
  if (!parsed || !err) return;

  const eventId = require('crypto').randomBytes(16).toString('hex');
  const envelopeHeader = JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString(), dsn: parsed.dsn });
  const itemHeader = JSON.stringify({ type: 'event' });
  const payload = JSON.stringify({
    event_id: eventId,
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    environment: process.env.NODE_ENV || 'development',
    exception: {
      values: [{ type: err.name || 'Error', value: String(err.message || err).slice(0, 500) }],
    },
    extra: context,
  });

  const body = `${envelopeHeader}\n${itemHeader}\n${payload}\n`;
  const target = new URL(parsed.endpoint);
  const req = https.request({
    hostname: target.hostname,
    port: target.port || 443,
    path: target.pathname,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-sentry-envelope',
      'Content-Length': Buffer.byteLength(body),
      'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${parsed.publicKey}`,
    },
  });
  req.on('error', () => { /* non-fatal */ });
  req.setTimeout(4000, () => req.destroy());
  req.write(body);
  req.end();
}

module.exports = {
  isSentryConfigured: () => Boolean(parseSentryDsn(process.env.SENTRY_DSN)),
  captureException,
};
