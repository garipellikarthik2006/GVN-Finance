const { query } = require('../config/database');
const {
  isEncrypted,
  encryptField,
  decryptFieldSafe,
  blindIndex,
  normalizeIdentifierForHash,
} = require('../utils/cryptoVault');
const { normalizeIdNumber } = require('../utils/securityConfig');

/**
 * Idempotent schema migration for Security Defense-in-Depth + Phase 1 Hardening:
 * - blocked_ips (active IP firewall blocklist)
 * - security_events (fraud, brute-force, upload, IDOR, KYC, webhook, and disbursement alerts)
 * - ip_activity (continuous IP address monitoring & risk profiling)
 * - token_version, failed_login_attempts, locked_until, last_login_ip on admins/borrowers
 * - Admin 2FA (TOTP) columns on admins
 * - AES-256-GCM field widening + HMAC blind indexes on borrowers + legacy PII backfill
 * - defaulter_blacklist (HMAC-SHA256 hash-only blacklist)
 * - webhook_events (Razorpay webhook audit & idempotency)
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
    ['totp_enabled', 'totp_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER last_login_ip'],
    ['totp_secret_enc', 'totp_secret_enc VARCHAR(255) NULL AFTER totp_enabled'],
    ['totp_pending_secret_enc', 'totp_pending_secret_enc VARCHAR(255) NULL AFTER totp_secret_enc'],
    ['totp_recovery_codes_json', 'totp_recovery_codes_json JSON NULL AFTER totp_pending_secret_enc'],
    ['totp_enabled_at', 'totp_enabled_at DATETIME NULL AFTER totp_recovery_codes_json'],
  ]);

  // Widen encrypted borrower PII columns to VARCHAR(255) so AES-256-GCM ciphertext fits cleanly
  const widenSpecs = [
    ['id_number', 'VARCHAR(255) NOT NULL'],
    ['emergency_contact_phone', 'VARCHAR(255) NOT NULL'],
    ['bank_account_number', 'VARCHAR(255) NULL'],
    ['upi_id', 'VARCHAR(255) NULL'],
  ];
  const brwColLengths = await query(
    `SELECT COLUMN_NAME, CHARACTER_MAXIMUM_LENGTH
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'borrowers'`
  );
  const lengthMap = new Map(brwColLengths.map((r) => [r.COLUMN_NAME, Number(r.CHARACTER_MAXIMUM_LENGTH || 0)]));
  for (const [colName, colType] of widenSpecs) {
    if (lengthMap.has(colName) && lengthMap.get(colName) < 255) {
      await query(`ALTER TABLE borrowers MODIFY COLUMN ${colName} ${colType}`);
    }
  }

  await addCols('borrowers', [
    ['id_number_hash', 'id_number_hash VARCHAR(64) NULL AFTER id_number'],
    ['bank_account_hash', 'bank_account_hash VARCHAR(64) NULL AFTER bank_account_number'],
    ['token_version', 'token_version INT UNSIGNED NOT NULL DEFAULT 0 AFTER status'],
    ['failed_login_attempts', 'failed_login_attempts INT UNSIGNED NOT NULL DEFAULT 0 AFTER token_version'],
    ['locked_until', 'locked_until DATETIME NULL AFTER failed_login_attempts'],
    ['last_login_ip', 'last_login_ip VARCHAR(45) NULL AFTER locked_until'],
    ['registration_ip', 'registration_ip VARCHAR(45) NULL AFTER last_login_ip'],
    ['kyc_risk_flag', 'kyc_risk_flag TINYINT(1) NOT NULL DEFAULT 0 AFTER registration_ip'],
    ['kyc_risk_reason', 'kyc_risk_reason VARCHAR(500) NULL AFTER kyc_risk_flag'],
    ['email_verified', 'email_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER kyc_risk_reason'],
    ['aadhaar_verified', 'aadhaar_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER email_verified'],
    ['aadhaar_verified_at', 'aadhaar_verified_at DATETIME NULL AFTER aadhaar_verified'],
  ]);

  // Add blind-index keys if missing
  const idxRows = await query(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'borrowers'`
  );
  const existingIdx = new Set(idxRows.map((r) => r.INDEX_NAME));
  if (!existingIdx.has('idx_borrowers_id_hash')) {
    await query('ALTER TABLE borrowers ADD KEY idx_borrowers_id_hash (id_number_hash)');
  }
  if (!existingIdx.has('idx_borrowers_bank_hash')) {
    await query('ALTER TABLE borrowers ADD KEY idx_borrowers_bank_hash (bank_account_hash)');
  }

  await query(`
    CREATE TABLE IF NOT EXISTS defaulter_blacklist (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      identifier_type ENUM('id_number','aadhaar','pan','email','mobile','bank_account','upi_id') NOT NULL,
      identifier_hash CHAR(64) NOT NULL,
      masked_preview VARCHAR(64) NOT NULL,
      reason VARCHAR(500) NOT NULL,
      source_borrower_code VARCHAR(32) NULL,
      added_by INT UNSIGNED NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_blacklist_type_hash (identifier_type, identifier_hash),
      KEY idx_blacklist_hash (identifier_hash)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS webhook_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      provider VARCHAR(40) NOT NULL,
      event_id VARCHAR(120) NOT NULL,
      event_type VARCHAR(80) NOT NULL,
      signature_valid TINYINT(1) NOT NULL DEFAULT 0,
      status ENUM('Processed','Ignored','Failed') NOT NULL DEFAULT 'Processed',
      payload_hash CHAR(64) NOT NULL,
      notes VARCHAR(500) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_webhook_provider_event (provider, event_id),
      KEY idx_webhook_type (event_type),
      KEY idx_webhook_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Idempotent backfill: encrypt legacy plaintext borrower PII & populate HMAC blind indexes
  const borrowerRows = await query(
    `SELECT id, id_number, id_number_hash, emergency_contact_phone,
            bank_account_number, bank_account_hash, upi_id
     FROM borrowers`
  );
  let encryptedCount = 0;
  for (const row of borrowerRows) {
    const plainId = row.id_number ? decryptFieldSafe(row.id_number) : row.id_number;
    const plainEcPhone = row.emergency_contact_phone ? decryptFieldSafe(row.emergency_contact_phone) : row.emergency_contact_phone;
    const plainBank = row.bank_account_number ? decryptFieldSafe(row.bank_account_number) : row.bank_account_number;
    const plainUpi = row.upi_id ? decryptFieldSafe(row.upi_id) : row.upi_id;

    const desiredIdHash = plainId ? blindIndex(normalizeIdNumber(plainId), 'id_number') : null;
    const desiredBankHash = plainBank ? blindIndex(normalizeIdentifierForHash('bank_account', plainBank), 'bank_account') : null;

    const needsUpdate =
      (row.id_number && !isEncrypted(row.id_number)) ||
      (row.emergency_contact_phone && !isEncrypted(row.emergency_contact_phone)) ||
      (row.bank_account_number && !isEncrypted(row.bank_account_number)) ||
      (row.upi_id && !isEncrypted(row.upi_id)) ||
      (desiredIdHash && row.id_number_hash !== desiredIdHash) ||
      (desiredBankHash && row.bank_account_hash !== desiredBankHash);

    if (needsUpdate) {
      await query(
        `UPDATE borrowers
         SET id_number = ?, id_number_hash = ?,
             emergency_contact_phone = ?,
             bank_account_number = ?, bank_account_hash = ?,
             upi_id = ?
         WHERE id = ?`,
        [
          row.id_number ? encryptField(plainId) : row.id_number,
          desiredIdHash,
          row.emergency_contact_phone ? encryptField(plainEcPhone) : row.emergency_contact_phone,
          row.bank_account_number ? encryptField(plainBank) : row.bank_account_number,
          desiredBankHash,
          row.upi_id ? encryptField(plainUpi) : row.upi_id,
          row.id,
        ]
      );
      encryptedCount += 1;
    }
  }
  if (encryptedCount > 0) {
    console.log(`[SecurityMigration] Encrypted/indexed PII fields for ${encryptedCount} borrower record(s).`);
  }

  await query(`
    CREATE TABLE IF NOT EXISTS registration_verifications (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      verification_token VARCHAR(64) NOT NULL,
      email VARCHAR(160) NOT NULL,
      mobile VARCHAR(24) NOT NULL,
      id_number_norm VARCHAR(64) NOT NULL,
      otp_hash VARCHAR(64) NOT NULL,
      otp_attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
      otp_expires_at DATETIME NOT NULL,
      resend_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
      last_sent_at DATETIME NOT NULL,
      aadhaar_file_path VARCHAR(500) NOT NULL,
      aadhaar_original_name VARCHAR(255) NOT NULL,
      aadhaar_mime_type VARCHAR(100) NOT NULL,
      aadhaar_file_size INT UNSIGNED NOT NULL,
      aadhaar_file_hash VARCHAR(64) NOT NULL,
      face_photo_path VARCHAR(500) NULL,
      profile_payload JSON NOT NULL,
      verification_report JSON NOT NULL,
      ip_address VARCHAR(45) NULL,
      status ENUM('Pending','Verified','Expired','Locked') NOT NULL DEFAULT 'Pending',
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_reg_ver_token (verification_token),
      KEY idx_reg_ver_email (email),
      KEY idx_reg_ver_status (status, otp_expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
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
