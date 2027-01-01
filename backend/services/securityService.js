const { query } = require('../config/database');
const { getClientIp, isLoopbackIp } = require('../utils/securityConfig');

const MAX_FAILED_ACCOUNT_ATTEMPTS = 5;
const ACCOUNT_LOCK_MINUTES = 15;
const MAX_FAILED_IP_ATTEMPTS = 12;
const IP_AUTOBLOCK_MINUTES = 30;
const BLOCKED_CACHE_TTL_MS = 15 * 1000;
const FLUSH_INTERVAL_MS = 8 * 1000;
const MAX_TRACKED_IPS = 2000;

let blockedCache = new Map(); // ip -> { reason, expires_at, source }
let blockedCacheLoadedAt = 0;
let schemaUnavailableWarned = false;

// In-memory rolling tracker for continuous IP monitoring (flushed asynchronously to DB)
const pendingIpStats = new Map(); // ip -> stats
const ipFailedWindow = new Map(); // ip -> [timestamps]
const ipAccountsSeen = new Map(); // ip -> Set<string>
let flushTimer = null;

function isSchemaMissingErr(err) {
  return err?.code === 'ER_NO_SUCH_TABLE' || err?.code === 'ER_BAD_FIELD_ERROR' || err?.code === 'ER_BAD_DB_ERROR';
}

function logDbWarnOnce(label, err) {
  if (isSchemaMissingErr(err)) {
    if (!schemaUnavailableWarned) {
      schemaUnavailableWarned = true;
      console.warn(`[SecurityService] ${label}: security tables not initialized yet.`);
    }
    return;
  }
  console.warn(`[SecurityService] ${label}:`, err?.message || err);
}

async function refreshBlockedIps(force = false) {
  const now = Date.now();
  if (!force && now - blockedCacheLoadedAt < BLOCKED_CACHE_TTL_MS) {
    return blockedCache;
  }
  try {
    const rows = await query(
      `SELECT ip_address, reason, source, expires_at,
              CASE WHEN expires_at IS NULL THEN NULL ELSE TIMESTAMPDIFF(SECOND, NOW(), expires_at) END AS ttl_seconds
       FROM blocked_ips
       WHERE expires_at IS NULL OR expires_at > NOW()`
    );
    const next = new Map();
    for (const r of rows) {
      next.set(r.ip_address, {
        reason: r.reason,
        source: r.source,
        expires_at: r.ttl_seconds !== null && r.ttl_seconds !== undefined
          ? new Date(now + Math.max(0, Number(r.ttl_seconds)) * 1000)
          : null,
      });
    }
    blockedCache = next;
    blockedCacheLoadedAt = now;
  } catch (err) {
    blockedCacheLoadedAt = now;
    logDbWarnOnce('refreshBlockedIps', err);
  }
  return blockedCache;
}

function getBlockedEntrySync(ip) {
  if (!ip) return null;
  const entry = blockedCache.get(ip);
  if (!entry) return null;
  if (entry.expires_at && new Date(entry.expires_at).getTime() <= Date.now()) {
    blockedCache.delete(ip);
    return null;
  }
  return entry;
}

function setBlockedIpCacheForTest(ip, entry) {
  if (!entry) blockedCache.delete(ip);
  else blockedCache.set(ip, entry);
  blockedCacheLoadedAt = Date.now();
}

function computeIpRiskScore({ failedLogins = 0, distinctAccounts = 0, requestCount = 0, isBlocked = false }) {
  let score = 0;
  if (isBlocked) score += 80;
  if (failedLogins >= 10) score += 45;
  else if (failedLogins >= 5) score += 28;
  else if (failedLogins >= 2) score += 12;

  if (distinctAccounts >= 5) score += 35;
  else if (distinctAccounts >= 3) score += 20;

  if (requestCount >= 500) score += 15;
  return Math.min(100, score);
}

function recordIpHit(req, { failedLogin = false, authSuccess = false, actorRole = null, actorId = null, accountKey = null } = {}) {
  const ip = getClientIp(req);
  if (!ip) return;

  const entry = pendingIpStats.get(ip) || {
    requestCount: 0,
    failedLoginCount: 0,
    authSuccessCount: 0,
    lastPath: null,
    userAgent: null,
    lastActorRole: null,
    lastActorId: null,
  };

  entry.requestCount += 1;
  if (failedLogin) entry.failedLoginCount += 1;
  if (authSuccess) entry.authSuccessCount += 1;
  entry.lastPath = String(req.originalUrl || req.url || '').split('?')[0].slice(0, 255);
  entry.userAgent = String(req.headers?.['user-agent'] || '').slice(0, 255) || entry.userAgent;
  if (actorRole) entry.lastActorRole = actorRole;
  if (actorId) entry.lastActorId = Number(actorId);
  pendingIpStats.set(ip, entry);

  if (accountKey) {
    let seen = ipAccountsSeen.get(ip);
    if (!seen) {
      seen = new Set();
      ipAccountsSeen.set(ip, seen);
    }
    if (seen.size < 100) {
      seen.add(String(accountKey).toLowerCase());
    }
  }

  if (failedLogin) {
    const now = Date.now();
    const cutoff = now - 15 * 60 * 1000;
    const list = (ipFailedWindow.get(ip) || []).filter((t) => t > cutoff);
    list.push(now);
    ipFailedWindow.set(ip, list);

    if (!isLoopbackIp(ip) && list.length >= MAX_FAILED_IP_ATTEMPTS && !getBlockedEntrySync(ip)) {
      blockIp({
        ipAddress: ip,
        reason: `Auto-blocked after ${list.length} failed login attempts within 15 minutes.`,
        source: 'auto_bruteforce',
        durationMinutes: IP_AUTOBLOCK_MINUTES,
      }).catch(() => {});
      logSecurityEvent({
        eventType: 'AUTO_IP_BLOCKED',
        severity: 'critical',
        actorRole: 'anonymous',
        ipAddress: ip,
        userAgent: entry.userAgent,
        details: { failed_attempts_15m: list.length, duration_minutes: IP_AUTOBLOCK_MINUTES },
      }).catch(() => {});
    }
  }

  if (!flushTimer) {
    flushTimer = setInterval(() => {
      flushIpActivity().catch(() => {});
    }, FLUSH_INTERVAL_MS);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }
}

async function flushIpActivity() {
  // Prune expired sliding-window entries and cap in-memory maps against unbounded growth
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [ip, list] of ipFailedWindow.entries()) {
    const recent = list.filter((t) => t > cutoff);
    if (recent.length === 0) ipFailedWindow.delete(ip);
    else ipFailedWindow.set(ip, recent);
  }
  while (ipFailedWindow.size > MAX_TRACKED_IPS) {
    ipFailedWindow.delete(ipFailedWindow.keys().next().value);
  }
  while (ipAccountsSeen.size > MAX_TRACKED_IPS) {
    ipAccountsSeen.delete(ipAccountsSeen.keys().next().value);
  }

  if (pendingIpStats.size === 0) return;
  const snapshot = [...pendingIpStats.entries()].slice(0, MAX_TRACKED_IPS);
  pendingIpStats.clear();

  for (const [ip, s] of snapshot) {
    try {
      const distinctCount = ipAccountsSeen.get(ip)?.size || 0;
      const isBlocked = Boolean(getBlockedEntrySync(ip));
      const risk = computeIpRiskScore({
        failedLogins: s.failedLoginCount,
        distinctAccounts: distinctCount,
        requestCount: s.requestCount,
        isBlocked,
      });
      const flagged = risk >= 35 ? 1 : 0;

      await query(
        `INSERT INTO ip_activity (
           ip_address, request_count, failed_login_count, auth_success_count,
           last_actor_role, last_actor_id, last_path, user_agent,
           distinct_accounts_count, risk_score, is_flagged
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           request_count = request_count + VALUES(request_count),
           failed_login_count = failed_login_count + VALUES(failed_login_count),
           auth_success_count = auth_success_count + VALUES(auth_success_count),
           last_actor_role = COALESCE(VALUES(last_actor_role), last_actor_role),
           last_actor_id = COALESCE(VALUES(last_actor_id), last_actor_id),
           last_path = COALESCE(VALUES(last_path), last_path),
           user_agent = COALESCE(VALUES(user_agent), user_agent),
           distinct_accounts_count = GREATEST(distinct_accounts_count, VALUES(distinct_accounts_count)),
           risk_score = LEAST(100, GREATEST(risk_score,
             (CASE WHEN failed_login_count + VALUES(failed_login_count) >= 10 THEN 45
                   WHEN failed_login_count + VALUES(failed_login_count) >= 5 THEN 28
                   WHEN failed_login_count + VALUES(failed_login_count) >= 2 THEN 12 ELSE 0 END)
             + (CASE WHEN GREATEST(distinct_accounts_count, VALUES(distinct_accounts_count)) >= 5 THEN 35
                     WHEN GREATEST(distinct_accounts_count, VALUES(distinct_accounts_count)) >= 3 THEN 20 ELSE 0 END)
             + (CASE WHEN request_count + VALUES(request_count) >= 500 THEN 15 ELSE 0 END)
           )),
           is_flagged = CASE WHEN GREATEST(risk_score, VALUES(risk_score)) >= 35 THEN 1 ELSE is_flagged END`,
        [
          ip,
          s.requestCount,
          s.failedLoginCount,
          s.authSuccessCount,
          s.lastActorRole,
          s.lastActorId,
          s.lastPath,
          s.userAgent,
          distinctCount,
          risk,
          flagged,
        ]
      );
    } catch (err) {
      logDbWarnOnce('flushIpActivity', err);
      break;
    }
  }
}

async function logSecurityEvent({
  eventType,
  severity = 'low',
  actorRole = 'anonymous',
  actorId = null,
  identifier = null,
  ipAddress = null,
  userAgent = null,
  details = null,
  req = null,
}) {
  try {
    const ip = ipAddress || getClientIp(req);
    const ua = userAgent || (req ? String(req.headers?.['user-agent'] || '').slice(0, 255) : null);
    const safeSeverity = ['low', 'medium', 'high', 'critical'].includes(severity) ? severity : 'low';
    const safeRole = ['admin', 'borrower', 'anonymous', 'system'].includes(actorRole) ? actorRole : 'anonymous';
    await query(
      `INSERT INTO security_events (event_type, severity, actor_role, actor_id, identifier, ip_address, user_agent, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(eventType || 'SECURITY_EVENT').slice(0, 80),
        safeSeverity,
        safeRole,
        actorId ? Number(actorId) : null,
        identifier ? String(identifier).slice(0, 160) : null,
        ip ? String(ip).slice(0, 45) : null,
        ua ? String(ua).slice(0, 255) : null,
        details ? JSON.stringify(details) : null,
      ]
    );
    // Fire real-time admin alert asynchronously on critical/security-alert events
    try {
      const securityAlertService = require('./securityAlertService');
      securityAlertService.dispatchSecurityAlert({
        eventType,
        severity: safeSeverity,
        actorRole: safeRole,
        identifier,
        ipAddress: ip,
        details,
      }).catch(() => {});
    } catch { /* ignore */ }
  } catch (err) {
    logDbWarnOnce('logSecurityEvent', err);
  }
}

async function trackDeviceFingerprint({ fingerprint, accountKey = null, req = null }) {
  const cleanFp = String(fingerprint || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '').slice(0, 64);
  if (cleanFp.length < 16) return { flagged: false, count: 0 };

  const ip = getClientIp(req);
  const ua = req ? String(req.headers?.['user-agent'] || '').slice(0, 255) : null;
  const maxAccounts = Math.max(1, Number(process.env.DEVICE_MAX_ACCOUNTS_30D || 2));

  try {
    const rows = await query('SELECT distinct_accounts_count, accounts_seen_json FROM device_activity WHERE fingerprint_hash = ? LIMIT 1', [cleanFp]);
    let seen = [];
    if (rows.length > 0 && rows[0].accounts_seen_json) {
      try {
        seen = typeof rows[0].accounts_seen_json === 'string'
          ? JSON.parse(rows[0].accounts_seen_json)
          : rows[0].accounts_seen_json;
      } catch { seen = []; }
    }
    if (!Array.isArray(seen)) seen = [];
    const keyHash = accountKey
      ? require('crypto').createHash('sha256').update(String(accountKey).toLowerCase()).digest('hex').slice(0, 16)
      : null;
    if (keyHash && !seen.includes(keyHash)) seen.push(keyHash);
    if (seen.length > 50) seen = seen.slice(-50);

    const flagged = seen.length > maxAccounts ? 1 : 0;
    await query(
      `INSERT INTO device_activity (fingerprint_hash, request_count, distinct_accounts_count, accounts_seen_json, last_ip, user_agent, is_flagged)
       VALUES (?, 1, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         request_count = request_count + 1,
         distinct_accounts_count = VALUES(distinct_accounts_count),
         accounts_seen_json = VALUES(accounts_seen_json),
         last_ip = COALESCE(VALUES(last_ip), last_ip),
         user_agent = COALESCE(VALUES(user_agent), user_agent),
         is_flagged = GREATEST(is_flagged, VALUES(is_flagged))`,
      [cleanFp, seen.length, JSON.stringify(seen), ip, ua, flagged]
    );

    if (flagged) {
      logSecurityEvent({
        eventType: 'DEVICE_VELOCITY_ALERT',
        severity: 'high',
        actorRole: 'anonymous',
        identifier: accountKey || null,
        ipAddress: ip,
        req,
        details: { fingerprint_prefix: cleanFp.slice(0, 12), distinct_accounts: seen.length, limit: maxAccounts },
      }).catch(() => {});
    }
    return { flagged: Boolean(flagged), count: seen.length, fingerprint: cleanFp };
  } catch (err) {
    logDbWarnOnce('trackDeviceFingerprint', err);
    return { flagged: false, count: 0, fingerprint: cleanFp };
  }
}

async function blockIp({ ipAddress, reason, blockedBy = null, source = 'manual', durationMinutes = null }) {
  const safeIp = String(ipAddress || '').trim().slice(0, 45);
  const safeReason = String(reason || 'Blocked by security policy').trim().slice(0, 500);
  const safeSource = ['manual', 'auto_bruteforce', 'auto_threat'].includes(source) ? source : 'manual';
  const mins = durationMinutes && Number(durationMinutes) > 0 ? Math.round(Number(durationMinutes)) : null;
  const expiresAt = mins ? new Date(Date.now() + mins * 60 * 1000) : null;

  await query(
    `INSERT INTO blocked_ips (ip_address, reason, blocked_by, source, expires_at)
     VALUES (?, ?, ?, ?, ${mins ? 'DATE_ADD(NOW(), INTERVAL ? MINUTE)' : 'NULL'})
     ON DUPLICATE KEY UPDATE
       reason = VALUES(reason),
       blocked_by = VALUES(blocked_by),
       source = VALUES(source),
       expires_at = VALUES(expires_at)`,
    mins ? [safeIp, safeReason, blockedBy, safeSource, mins] : [safeIp, safeReason, blockedBy, safeSource]
  );

  blockedCache.set(safeIp, { reason: safeReason, source: safeSource, expires_at: expiresAt });
  blockedCacheLoadedAt = Date.now();
  return { ip_address: safeIp, reason: safeReason, source: safeSource, expires_at: expiresAt };
}

async function unblockIp(ipAddress) {
  const safeIp = String(ipAddress || '').trim().slice(0, 45);
  await query('DELETE FROM blocked_ips WHERE ip_address = ?', [safeIp]);
  blockedCache.delete(safeIp);
  ipFailedWindow.delete(safeIp);
  return { ip_address: safeIp };
}

/**
 * Evaluate pre-disbursement KYC, biometric, and fraud signals before releasing loan funds.
 */
async function evaluateDisbursementSecurity(borrowerId, { principalAmount = 0, applicationId = null, loanId = null } = {}) {
  const [borrower] = await query(
    `SELECT id, full_name, status, face_scan_verified, face_match_status, face_match_score,
            kyc_risk_flag, kyc_risk_reason, bank_verified, bank_details_changed_at,
            CASE WHEN bank_details_changed_at IS NOT NULL
                 THEN TIMESTAMPDIFF(HOUR, bank_details_changed_at, NOW())
                 ELSE NULL END AS hours_since_bank_change,
            credit_bureau_score, mobile_verified, pan_verified, liveness_verified
     FROM borrowers WHERE id = ? LIMIT 1`,
    [borrowerId]
  );
  if (!borrower) {
    return { blocked: true, issues: ['Borrower account not found.'], hardBlock: true };
  }
  if (borrower.status === 'blocked') {
    return { blocked: true, issues: ['Borrower account is currently blocked/suspended.'], hardBlock: true };
  }

  const verifiedIdDocs = await query(
    `SELECT COUNT(*) AS cnt FROM borrower_documents
     WHERE borrower_id = ? AND document_type = 'identity_proof' AND verification_status = 'Verified'`,
    [borrowerId]
  );
  const dupOrRejected = await query(
    `SELECT COUNT(*) AS cnt FROM borrower_documents
     WHERE borrower_id = ? AND (is_duplicate = 1 OR verification_status = 'Rejected')`,
    [borrowerId]
  );

  const issues = [];
  const strictPublic = String(process.env.STRICT_PUBLIC_MODE || 'false').toLowerCase() === 'true';
  const requireMandate = strictPublic || String(process.env.REQUIRE_ACTIVE_MANDATE_FOR_DISBURSEMENT || 'false').toLowerCase() === 'true';
  const freezeHours = Math.max(0, Number(process.env.BANK_CHANGE_FREEZE_HOURS ?? 24));
  const guarantorThreshold = Math.max(0, Number(process.env.GUARANTOR_REQUIRED_THRESHOLD ?? 50000));

  if (Number(borrower.kyc_risk_flag) === 1) {
    issues.push(borrower.kyc_risk_reason || 'Account is flagged for suspicious KYC/IP activity.');
  }
  if (borrower.face_match_status === 'Mismatch') {
    issues.push(`Biometric face mismatch detected (${borrower.face_match_score ?? 0}% similarity).`);
  }
  if (Number(verifiedIdDocs[0]?.cnt || 0) === 0) {
    issues.push('No verified identity proof (Aadhaar/PAN/Passport) document on file yet.');
  }
  if (Number(dupOrRejected[0]?.cnt || 0) > 0) {
    issues.push(`${Number(dupOrRejected[0].cnt)} duplicate or rejected document(s) detected.`);
  }
  if (
    freezeHours > 0 &&
    borrower.hours_since_bank_change !== null &&
    borrower.hours_since_bank_change !== undefined &&
    Number(borrower.hours_since_bank_change) < freezeHours
  ) {
    const remainingHrs = Math.max(1, freezeHours - Number(borrower.hours_since_bank_change));
    issues.push(`Bank account cooling-off freeze active (${remainingHrs}h remaining after recent bank detail change).`);
  }
  if (borrower.credit_bureau_score !== null && borrower.credit_bureau_score !== undefined && Number(borrower.credit_bureau_score) < 550) {
    issues.push(`Low credit bureau score (${borrower.credit_bureau_score} < 550 minimum policy).`);
  }
  if (requireMandate) {
    const mandates = await query(
      "SELECT COUNT(*) AS cnt FROM autopay_mandates WHERE borrower_id = ? AND status = 'Active'",
      [borrowerId]
    );
    if (Number(mandates[0]?.cnt || 0) === 0) {
      issues.push('Active UPI AutoPay / e-NACH mandate is required prior to disbursement.');
    }
  }
  if (strictPublic && Number(principalAmount) >= guarantorThreshold && (applicationId || loanId)) {
    const gRows = await query(
      `SELECT COUNT(*) AS cnt FROM loan_guarantors
       WHERE borrower_id = ? AND (loan_id = ? OR application_id = ?) AND kyc_status = 'Verified'`,
      [borrowerId, loanId || 0, applicationId || 0]
    ).catch(() => [{ cnt: 0 }]);
    if (Number(gRows[0]?.cnt || 0) === 0) {
      issues.push(`A verified co-borrower/guarantor is required for loans >= ₹${guarantorThreshold.toLocaleString('en-IN')}.`);
    }
  }

  return {
    blocked: issues.length > 0,
    hardBlock: false,
    issues,
    borrower,
  };
}

async function recordFailedLogin(table, userId, identifier, req, role) {
  recordIpHit(req, { failedLogin: true, actorRole: role, actorId: userId, accountKey: identifier });
  if (userId) {
    await query(
      `UPDATE ${table}
       SET failed_login_attempts = failed_login_attempts + 1,
           locked_until = CASE
             WHEN failed_login_attempts + 1 >= ? THEN DATE_ADD(NOW(), INTERVAL ? MINUTE)
             ELSE locked_until
           END
       WHERE id = ?`,
      [MAX_FAILED_ACCOUNT_ATTEMPTS, ACCOUNT_LOCK_MINUTES, userId]
    ).catch((err) => logDbWarnOnce('recordFailedLogin', err));

    const [updated] = await query(
      `SELECT failed_login_attempts, (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked
       FROM ${table} WHERE id = ? LIMIT 1`,
      [userId]
    ).catch(() => []);

    const attempts = Number(updated?.failed_login_attempts || 1);
    const locked = Number(updated?.is_locked) === 1;
    await logSecurityEvent({
      eventType: locked ? 'BRUTE_FORCE_LOCKOUT' : 'LOGIN_FAILED',
      severity: locked ? 'critical' : (attempts >= 3 ? 'high' : 'medium'),
      actorRole: role,
      actorId: userId,
      identifier,
      req,
      details: { failed_attempts: attempts, locked_minutes: locked ? ACCOUNT_LOCK_MINUTES : 0 },
    });
    return { attempts, locked };
  }

  await logSecurityEvent({
    eventType: 'LOGIN_FAILED',
    severity: 'medium',
    actorRole: 'anonymous',
    identifier,
    req,
    details: { reason: 'unknown_account' },
  });
  return { attempts: 1, locked: false };
}

async function recordSuccessfulLogin(table, user, req, role) {
  const ip = getClientIp(req);
  recordIpHit(req, { authSuccess: true, actorRole: role, actorId: user.id, accountKey: user.email });

  const previousIp = user.last_login_ip || null;
  await query(
    `UPDATE ${table}
     SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW(), last_login_ip = ?
     WHERE id = ?`,
    [ip, user.id]
  ).catch((err) => logDbWarnOnce('recordSuccessfulLogin', err));

  if (previousIp && ip && previousIp !== ip) {
    await logSecurityEvent({
      eventType: 'NEW_IP_LOGIN',
      severity: role === 'admin' ? 'high' : 'medium',
      actorRole: role,
      actorId: user.id,
      identifier: user.email,
      req,
      details: { previous_ip: previousIp, new_ip: ip },
    });
  }
}

module.exports = {
  MAX_FAILED_ACCOUNT_ATTEMPTS,
  ACCOUNT_LOCK_MINUTES,
  MAX_FAILED_IP_ATTEMPTS,
  IP_AUTOBLOCK_MINUTES,
  refreshBlockedIps,
  getBlockedEntrySync,
  setBlockedIpCacheForTest,
  computeIpRiskScore,
  recordIpHit,
  flushIpActivity,
  logSecurityEvent,
  trackDeviceFingerprint,
  blockIp,
  unblockIp,
  evaluateDisbursementSecurity,
  recordFailedLogin,
  recordSuccessfulLogin,
};
