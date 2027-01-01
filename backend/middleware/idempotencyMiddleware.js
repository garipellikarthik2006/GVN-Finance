const crypto = require('crypto');
const { query } = require('../config/database');

/**
 * Optional Idempotency-Key header middleware for payment, checkout, and disbursement mutations.
 * Replays stored response if the exact same key + actor + route + payload repeats within 24 hours.
 */
function idempotencyGuard(req, res, next) {
  const rawKey = String(req.get('idempotency-key') || '').trim();
  if (!rawKey) return next();
  if (rawKey.length < 8 || rawKey.length > 120) {
    return res.status(400).json({ success: false, message: 'Idempotency-Key header must be 8–120 characters.' });
  }

  const actorRole = req.user?.role || 'anonymous';
  const actorId = Number(req.user?.id || 0);
  const routePath = String(req.originalUrl || req.path || '').split('?')[0].slice(0, 160);
  const reqHash = crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex');

  query(
    `SELECT request_hash, status_code, response_body
     FROM idempotency_keys
     WHERE idempotency_key = ? AND actor_role = ? AND actor_id = ? AND route_path = ? AND expires_at > NOW()
     LIMIT 1`,
    [rawKey, actorRole, actorId, routePath]
  )
    .then((rows) => {
      if (rows.length > 0) {
        const hit = rows[0];
        if (hit.request_hash !== reqHash) {
          return res.status(409).json({
            success: false,
            message: 'Idempotency-Key was already used with a different request payload.',
          });
        }
        res.setHeader('X-Idempotent-Replay', 'true');
        const body = typeof hit.response_body === 'string' ? JSON.parse(hit.response_body) : hit.response_body;
        return res.status(Number(hit.status_code || 200)).json(body);
      }

      const origJson = res.json.bind(res);
      res.json = (payload) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          query(
            `INSERT IGNORE INTO idempotency_keys (
               idempotency_key, actor_role, actor_id, route_path, request_hash, status_code, response_body, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 24 HOUR))`,
            [rawKey, actorRole, actorId, routePath, reqHash, res.statusCode, JSON.stringify(payload || {})]
          ).catch(() => {});
        }
        return origJson(payload);
      };
      return next();
    })
    .catch(() => next());
}

module.exports = { idempotencyGuard };
