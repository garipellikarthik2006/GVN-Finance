const { query } = require('../config/database');
const { getClientIp } = require('./securityConfig');

async function logAudit({
  actorRole = 'system',
  actorId = null,
  action,
  entityType,
  entityId = null,
  details = null,
  req = null,
}, connection = null) {
  try {
    const ip = getClientIp(req);
    const ua = req ? (req.headers['user-agent'] || '').slice(0, 255) : null;
    const payload = details ? JSON.stringify(details) : null;
    const sql = `
      INSERT INTO audit_logs (actor_role, actor_id, action, entity_type, entity_id, details, ip_address, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const params = [actorRole, actorId, action, entityType, entityId, payload, ip, ua];
    if (connection) {
      await connection.execute(sql, params);
    } else {
      await query(sql, params);
    }
  } catch (err) {
    console.error('Audit logging failed (non-fatal):', err.message);
  }
}

module.exports = { logAudit };
