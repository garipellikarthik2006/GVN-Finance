const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { logAudit } = require('../utils/auditLogger');
const { getClientIp, isLoopbackIp, maskIdNumber } = require('../utils/securityConfig');
const { decryptBorrowerRow } = require('../utils/cryptoVault');
const { addToBlacklist } = require('../services/blacklistService');
const { isValidIpAddress, sanitizeString, requireFields } = require('../utils/validator');
const securityService = require('../services/securityService');

// GET /api/security/overview
const getSecurityOverview = asyncHandler(async (req, res) => {
  await securityService.flushIpActivity();
  await securityService.refreshBlockedIps(true);

  const [
    eventStatsRows,
    ipStatsRows,
    blockedCountRows,
    flaggedBorrowers,
    lockedBorrowers,
    recentEvents,
  ] = await Promise.all([
    query(`
      SELECT
        COUNT(*) AS total_events,
        SUM(CASE WHEN severity IN ('high','critical') AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) AS high_alerts_24h,
        SUM(CASE WHEN event_type IN ('LOGIN_FAILED','BRUTE_FORCE_LOCKOUT') AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) AS failed_logins_24h,
        SUM(CASE WHEN event_type IN ('DUPLICATE_ID_ATTEMPT','SAME_IP_MULTI_ACCOUNT','KYC_ID_CHANGED','IDOR_ATTEMPT','INVALID_FILE_SIGNATURE') THEN 1 ELSE 0 END) AS fraud_events_total
      FROM security_events
    `),
    query(`
      SELECT COUNT(*) AS total_ips,
             SUM(CASE WHEN is_flagged = 1 THEN 1 ELSE 0 END) AS flagged_ips
      FROM ip_activity
    `),
    query('SELECT COUNT(*) AS active_blocks FROM blocked_ips WHERE expires_at IS NULL OR expires_at > NOW()'),
    query(`
      SELECT id, borrower_code, full_name, email, mobile, id_type, id_number,
             status, face_match_status, face_match_score,
             kyc_risk_flag, kyc_risk_reason, registration_ip, last_login_ip, locked_until, created_at
      FROM borrowers
      WHERE kyc_risk_flag = 1 OR face_match_status = 'Mismatch' OR status = 'blocked'
      ORDER BY updated_at DESC
      LIMIT 50
    `),
    query(`
      SELECT id, borrower_code, full_name, email, mobile, status,
             failed_login_attempts, locked_until, last_login_ip
      FROM borrowers
      WHERE locked_until IS NOT NULL AND locked_until > NOW()
      ORDER BY locked_until DESC
      LIMIT 50
    `),
    query('SELECT * FROM security_events ORDER BY created_at DESC, id DESC LIMIT 10'),
  ]);

  const es = eventStatsRows[0] || {};
  const ips = ipStatsRows[0] || {};
  const bc = blockedCountRows[0] || {};

  res.json({
    success: true,
    your_ip: getClientIp(req),
    summary: {
      total_events: Number(es.total_events || 0),
      high_alerts_24h: Number(es.high_alerts_24h || 0),
      failed_logins_24h: Number(es.failed_logins_24h || 0),
      fraud_events_total: Number(es.fraud_events_total || 0),
      monitored_ips: Number(ips.total_ips || 0),
      flagged_ips: Number(ips.flagged_ips || 0),
      blocked_ips: Number(bc.active_blocks || 0),
      flagged_borrowers: flaggedBorrowers.length,
      locked_borrowers: lockedBorrowers.length,
    },
    flagged_borrowers: flaggedBorrowers.map((b) => {
      const plain = decryptBorrowerRow(b);
      return { ...plain, id_number: maskIdNumber(plain.id_number) };
    }),
    locked_borrowers: lockedBorrowers,
    recent_events: recentEvents,
  });
});

// GET /api/security/events
const listSecurityEvents = asyncHandler(async (req, res) => {
  const { severity = '', event_type = '', search = '', limit = 50, offset = 0 } = req.query;
  const where = [];
  const params = [];

  if (severity && ['low', 'medium', 'high', 'critical'].includes(severity)) {
    where.push('severity = ?');
    params.push(severity);
  }
  if (event_type) {
    where.push('event_type = ?');
    params.push(sanitizeString(event_type, 80));
  }
  if (search && search.trim()) {
    const like = `%${search.trim()}%`;
    where.push('(event_type LIKE ? OR COALESCE(identifier, "") LIKE ? OR COALESCE(ip_address, "") LIKE ? OR CAST(COALESCE(details, "") AS CHAR) LIKE ?)');
    params.push(like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const [rows, countRows, typesRows] = await Promise.all([
    query(
      `SELECT * FROM security_events ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ${safeLimit} OFFSET ${safeOffset}`,
      params
    ),
    query(`SELECT COUNT(*) AS total FROM security_events ${whereSql}`, params),
    query('SELECT DISTINCT event_type FROM security_events ORDER BY event_type ASC'),
  ]);

  res.json({
    success: true,
    rows,
    total: Number(countRows[0]?.total || 0),
    limit: safeLimit,
    offset: safeOffset,
    event_types: typesRows.map((r) => r.event_type),
  });
});

// GET /api/security/ips
const listIpActivity = asyncHandler(async (req, res) => {
  await securityService.flushIpActivity();
  await securityService.refreshBlockedIps(true);

  const { flagged = '', search = '', limit = 100, offset = 0 } = req.query;
  const where = [];
  const params = [];

  if (flagged === 'true' || flagged === '1') {
    where.push('ia.is_flagged = 1');
  }
  if (search && search.trim()) {
    const like = `%${search.trim()}%`;
    where.push('(ia.ip_address LIKE ? OR COALESCE(ia.last_path, "") LIKE ? OR COALESCE(ia.user_agent, "") LIKE ?)');
    params.push(like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const [rows, countRows, blockedRows] = await Promise.all([
    query(
      `SELECT ia.*,
              bi.reason AS block_reason,
              bi.source AS block_source,
              bi.expires_at AS block_expires_at,
              CASE WHEN bi.id IS NOT NULL AND (bi.expires_at IS NULL OR bi.expires_at > NOW()) THEN 1 ELSE 0 END AS is_blocked
       FROM ip_activity ia
       LEFT JOIN blocked_ips bi ON bi.ip_address = ia.ip_address
       ${whereSql}
       ORDER BY is_blocked DESC, ia.is_flagged DESC, ia.risk_score DESC, ia.last_seen_at DESC
       LIMIT ${safeLimit} OFFSET ${safeOffset}`,
      params
    ),
    query(`SELECT COUNT(*) AS total FROM ip_activity ia ${whereSql}`, params),
    query('SELECT * FROM blocked_ips WHERE expires_at IS NULL OR expires_at > NOW() ORDER BY created_at DESC'),
  ]);

  res.json({
    success: true,
    rows,
    blocked_ips: blockedRows,
    total: Number(countRows[0]?.total || 0),
    your_ip: getClientIp(req),
  });
});

// POST /api/security/ips/block
const blockIpHandler = asyncHandler(async (req, res) => {
  requireFields(req.body, ['ip_address']);
  const ip = sanitizeString(req.body.ip_address, 45);
  const reason = sanitizeString(req.body.reason || 'Manually blocked by administrator', 500);
  const durationMinutes = req.body.duration_minutes ? Number(req.body.duration_minutes) : null;

  if (!isValidIpAddress(ip)) {
    throw new AppError('Please enter a valid IPv4 or IPv6 address.', 400);
  }
  const adminIp = getClientIp(req);
  if (isLoopbackIp(ip) || (adminIp && ip === adminIp)) {
    throw new AppError('Safety protection: you cannot block localhost or your own current admin IP address.', 400);
  }

  const record = await securityService.blockIp({
    ipAddress: ip,
    reason,
    blockedBy: req.user.id,
    source: 'manual',
    durationMinutes: durationMinutes && Number.isFinite(durationMinutes) && durationMinutes > 0 ? durationMinutes : null,
  });

  await securityService.logSecurityEvent({
    eventType: 'IP_BLOCKED',
    severity: 'high',
    actorRole: 'admin',
    actorId: req.user.id,
    req,
    details: { blocked_ip: ip, reason, duration_minutes: durationMinutes || 'permanent' },
  });
  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'BLOCK_IP',
    entityType: 'ip_address',
    details: { ip_address: ip, reason, duration_minutes: durationMinutes || 'permanent' },
    req,
  });

  res.status(201).json({ success: true, message: `IP ${ip} has been blocked.`, blocked: record });
});

// DELETE /api/security/ips/:ip
const unblockIpHandler = asyncHandler(async (req, res) => {
  const ip = sanitizeString(decodeURIComponent(req.params.ip || ''), 45);
  if (!ip) throw new AppError('IP address is required.', 400);

  await securityService.unblockIp(ip);
  await securityService.logSecurityEvent({
    eventType: 'IP_UNBLOCKED',
    severity: 'medium',
    actorRole: 'admin',
    actorId: req.user.id,
    req,
    details: { unblocked_ip: ip },
  });
  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'UNBLOCK_IP',
    entityType: 'ip_address',
    details: { ip_address: ip },
    req,
  });

  res.json({ success: true, message: `IP ${ip} has been unblocked.` });
});

// POST /api/security/borrowers/:id/unlock
const unlockBorrowerHandler = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const rows = await query('SELECT id, full_name FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (rows.length === 0) throw new AppError('Borrower not found.', 404);

  await query('UPDATE borrowers SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?', [borrowerId]);
  await securityService.logSecurityEvent({
    eventType: 'ACCOUNT_UNLOCKED',
    severity: 'medium',
    actorRole: 'admin',
    actorId: req.user.id,
    req,
    details: { borrower_id: borrowerId, borrower_name: rows[0].full_name },
  });
  res.json({ success: true, message: `Account unlocked for ${rows[0].full_name}.` });
});

// POST /api/security/borrowers/:id/revoke-sessions
const revokeBorrowerSessionsHandler = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const rows = await query('SELECT id, full_name FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (rows.length === 0) throw new AppError('Borrower not found.', 404);

  await query('UPDATE borrowers SET token_version = token_version + 1 WHERE id = ?', [borrowerId]);
  await securityService.logSecurityEvent({
    eventType: 'TOKEN_REVOKED',
    severity: 'high',
    actorRole: 'admin',
    actorId: req.user.id,
    req,
    details: { borrower_id: borrowerId, borrower_name: rows[0].full_name, reason: 'admin_force_logout' },
  });
  res.json({ success: true, message: `All active sessions revoked for ${rows[0].full_name}.` });
});

// POST /api/security/borrowers/:id/clear-flag
const clearBorrowerFlagHandler = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const rows = await query('SELECT id, full_name FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (rows.length === 0) throw new AppError('Borrower not found.', 404);

  await query('UPDATE borrowers SET kyc_risk_flag = 0, kyc_risk_reason = NULL WHERE id = ?', [borrowerId]);
  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'CLEAR_KYC_RISK_FLAG',
    entityType: 'borrower',
    entityId: borrowerId,
    req,
  });
  res.json({ success: true, message: `Fraud/KYC risk flag cleared for ${rows[0].full_name}.` });
});

// GET /api/security/blacklist
const listBlacklistHandler = asyncHandler(async (req, res) => {
  const { identifier_type = '', search = '' } = req.query;
  const where = [];
  const params = [];

  if (identifier_type) {
    where.push('identifier_type = ?');
    params.push(sanitizeString(identifier_type, 32));
  }
  if (search && search.trim()) {
    const like = `%${search.trim()}%`;
    where.push('(masked_preview LIKE ? OR reason LIKE ? OR COALESCE(source_borrower_code, "") LIKE ?)');
    params.push(like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await query(
    `SELECT id, identifier_type, masked_preview, reason, source_borrower_code, added_by, created_at
     FROM defaulter_blacklist ${whereSql}
     ORDER BY created_at DESC LIMIT 200`,
    params
  );
  res.json({ success: true, rows, total: rows.length });
});

// POST /api/security/blacklist
const addBlacklistHandler = asyncHandler(async (req, res) => {
  requireFields(req.body, ['identifier_type', 'value']);
  const type = sanitizeString(req.body.identifier_type, 32);
  const value = sanitizeString(req.body.value, 160);
  const reason = sanitizeString(req.body.reason || 'Manually blacklisted by administrator', 500);
  const sourceCode = req.body.source_borrower_code ? sanitizeString(req.body.source_borrower_code, 32) : null;

  const allowedTypes = ['aadhaar', 'pan', 'id_number', 'email', 'mobile', 'bank_account', 'upi_id'];
  if (!allowedTypes.includes(type)) {
    throw new AppError('Invalid identifier type for blacklist.', 400);
  }

  const entry = await addToBlacklist({
    type,
    value,
    reason,
    sourceBorrowerCode: sourceCode,
    addedBy: req.user.id,
  });
  if (!entry) throw new AppError('Identifier value cannot be empty.', 400);

  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'BLACKLIST_ADD',
    entityType: 'defaulter_blacklist',
    details: { identifier_type: entry.identifier_type, masked_preview: entry.masked_preview, reason },
    req,
  });
  await securityService.logSecurityEvent({
    eventType: 'BLACKLIST_ADDED',
    severity: 'high',
    actorRole: 'admin',
    actorId: req.user.id,
    req,
    details: { identifier_type: entry.identifier_type, masked_preview: entry.masked_preview, reason },
  });

  res.status(201).json({
    success: true,
    message: `Added ${entry.identifier_type} (${entry.masked_preview}) to the hashed defaulter blacklist.`,
    entry: {
      identifier_type: entry.identifier_type,
      masked_preview: entry.masked_preview,
      reason: entry.reason,
    },
  });
});

// DELETE /api/security/blacklist/:id
const removeBlacklistHandler = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const rows = await query('SELECT id, identifier_type, masked_preview FROM defaulter_blacklist WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) throw new AppError('Blacklist entry not found.', 404);

  await query('DELETE FROM defaulter_blacklist WHERE id = ?', [id]);
  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'BLACKLIST_REMOVE',
    entityType: 'defaulter_blacklist',
    entityId: id,
    details: { identifier_type: rows[0].identifier_type, masked_preview: rows[0].masked_preview },
    req,
  });
  res.json({ success: true, message: 'Entry removed from defaulter blacklist.' });
});

// GET /api/security/readiness (Live Security, KYC, Infra & Compliance Readiness Matrix)
const getSecurityReadinessHandler = asyncHandler(async (req, res) => {
  const { validateProductionSecrets } = require('../utils/securityConfig');
  const smsService = require('../services/smsService');
  const kycProviderService = require('../services/kycProviderService');
  const creditBureauService = require('../services/creditBureauService');
  const esignService = require('../services/esignService');
  const storageService = require('../services/storageService');
  const securityAlertService = require('../services/securityAlertService');
  const errorMonitorService = require('../services/errorMonitorService');
  const secrets = validateProductionSecrets();
  const [admin2fa] = await query('SELECT totp_enabled FROM admins WHERE id = ? LIMIT 1', [req.user.id]);

  res.json({
    success: true,
    readiness: {
      code_controls: {
        admin_totp_2fa_enabled: Boolean(admin2fa?.totp_enabled),
        httponly_strict_cookies_rotation: true,
        strict_nonce_csp: true,
        aes256_pii_encryption: true,
        defaulter_hash_blacklist: true,
        device_fingerprinting: true,
        active_liveness_challenge: true,
        offline_ekyc_xml_qr_decoder: true,
        ltv_cap_collateral_custody: true,
        bank_change_cooling_off_freeze: true,
        guarantor_kyc_workflow: true,
        lawful_recovery_legal_notice_pdf: true,
        dpdp_consent_grievance_erasure: true,
        idempotency_keys: true,
      },
      production_config: {
        secrets,
        sms: smsService.getSmsStatus(),
        kyc_apis: kycProviderService.getKycProviderStatus(),
        credit_bureau: creditBureauService.getCreditBureauStatus(),
        esign: esignService.getEsignStatus(),
        storage: storageService.getStorageStatus(),
        alerts: securityAlertService.getAlertChannelsStatus(),
        sentry_configured: errorMonitorService.isSentryConfigured(),
      },
    },
  });
});

module.exports = {
  getSecurityOverview,
  listSecurityEvents,
  listIpActivity,
  blockIpHandler,
  unblockIpHandler,
  unlockBorrowerHandler,
  revokeBorrowerSessionsHandler,
  clearBorrowerFlagHandler,
  listBlacklistHandler,
  addBlacklistHandler,
  removeBlacklistHandler,
  getSecurityReadinessHandler,
};
