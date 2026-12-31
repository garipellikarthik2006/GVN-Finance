const { query } = require('../config/database');

/**
 * Idempotent schema migration for Security Defense-in-Depth:
 * - blocked_ips (active IP firewall blocklist)
 * - security_events (fraud, brute-force, upload, IDOR, KYC, and disbursement alerts)
 * - ip_activity (continuous IP address monitoring & risk profiling)
 * - token_version, failed_login_attempts, locked_until, last_login_ip on admins/borrowers
 * - kyc_risk_flag, kyc_risk_reason, registration_ip on borrowers
 */
async function ensureSecuritySchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS blocked_ips (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      ip_address VARCHAR(45) NOT NULL,
      reason VARCHAR(500) NOT NULL,
      blocked_by INT UNSIGNED NULL,
      source ENUM('manual','auto_bruteforce','auto_threat') NOT NULL DEFAULT 'manual',
      expires_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_blocked_ip (ip_address),
      KEY idx_blocked_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS security_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      event_type VARCHAR(80) NOT NULL,
      severity ENUM('low','medium','high','critical') NOT NULL DEFAULT 'low',
      actor_role ENUM('admin','borrower','anonymous','system') NOT NULL DEFAULT 'anonymous',
      actor_id INT UNSIGNED NULL,
      identifier VARCHAR(160) NULL,
      ip_address VARCHAR(45) NULL,
      user_agent VARCHAR(255) NULL,
      details JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_sec_type (event_type),
      KEY idx_sec_severity (severity),
      KEY idx_sec_ip (ip_address),
      KEY idx_sec_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS ip_activity (
      ip_address VARCHAR(45) NOT NULL,
      first_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      request_count BIGINT UNSIGNED NOT NULL DEFAULT 1,
      failed_login_count INT UNSIGNED NOT NULL DEFAULT 0,
      auth_success_count INT UNSIGNED NOT NULL DEFAULT 0,
      last_actor_role VARCHAR(24) NULL,
      last_actor_id INT UNSIGNED NULL,
      last_path VARCHAR(255) NULL,
      user_agent VARCHAR(255) NULL,
      distinct_accounts_count INT UNSIGNED NOT NULL DEFAULT 0,
      risk_score TINYINT UNSIGNED NOT NULL DEFAULT 0,
      is_flagged TINYINT(1) NOT NULL DEFAULT 0,
      PRIMARY KEY (ip_address),
      KEY idx_ip_last_seen (last_seen_at),
      KEY idx_ip_flagged (is_flagged, risk_score)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  const addCols = async (tableName, colsSpec) => {
    const existingRows = await query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [tableName]
    );
    const existing = new Set(existingRows.map((c) => c.COLUMN_NAME));
    for (const [colName, ddl] of colsSpec) {
      if (!existing.has(colName)) {
        await query(`ALTER TABLE ${tableName} ADD COLUMN ${ddl}`);
      }
    }
  };

  await addCols('admins', [
    ['token_version', 'token_version INT UNSIGNED NOT NULL DEFAULT 0 AFTER default_interest_rate'],
    ['failed_login_attempts', 'failed_login_attempts INT UNSIGNED NOT NULL DEFAULT 0 AFTER token_version'],
    ['locked_until', 'locked_until DATETIME NULL AFTER failed_login_attempts'],
    ['last_login_ip', 'last_login_ip VARCHAR(45) NULL AFTER locked_until'],
  ]);

  await addCols('borrowers', [
    ['token_version', 'token_version INT UNSIGNED NOT NULL DEFAULT 0 AFTER status'],
    ['failed_login_attempts', 'failed_login_attempts INT UNSIGNED NOT NULL DEFAULT 0 AFTER token_version'],
    ['locked_until', 'locked_until DATETIME NULL AFTER failed_login_attempts'],
    ['last_login_ip', 'last_login_ip VARCHAR(45) NULL AFTER locked_until'],
    ['registration_ip', 'registration_ip VARCHAR(45) NULL AFTER last_login_ip'],
    ['kyc_risk_flag', 'kyc_risk_flag TINYINT(1) NOT NULL DEFAULT 0 AFTER registration_ip'],
    ['kyc_risk_reason', 'kyc_risk_reason VARCHAR(500) NULL AFTER kyc_risk_flag'],
  ]);
}

if (require.main === module) {
  require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });
  ensureSecuritySchema()
    .then(() => {
      console.log('Security schema migration complete.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Security schema migration failed:', err.message);
      process.exit(1);
    });
}

module.exports = { ensureSecuritySchema };
