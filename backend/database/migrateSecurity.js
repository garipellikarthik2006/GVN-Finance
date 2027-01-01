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
    ['payout_otp_hash', 'payout_otp_hash VARCHAR(64) NULL AFTER totp_enabled_at'],
    ['payout_otp_expires_at', 'payout_otp_expires_at DATETIME NULL AFTER payout_otp_hash'],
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
    ['mobile_verified', 'mobile_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER aadhaar_verified_at'],
    ['mobile_verified_at', 'mobile_verified_at DATETIME NULL AFTER mobile_verified'],
    ['pan_number', 'pan_number VARCHAR(255) NULL AFTER mobile_verified_at'],
    ['pan_hash', 'pan_hash VARCHAR(64) NULL AFTER pan_number'],
    ['pan_verified', 'pan_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER pan_hash'],
    ['pan_verified_name', 'pan_verified_name VARCHAR(160) NULL AFTER pan_verified'],
    ['pan_verified_at', 'pan_verified_at DATETIME NULL AFTER pan_verified_name'],
    ['bank_verified', 'bank_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER pan_verified_at'],
    ['bank_verified_name', 'bank_verified_name VARCHAR(160) NULL AFTER bank_verified'],
    ['bank_name_match_score', 'bank_name_match_score DECIMAL(5,2) NULL AFTER bank_verified_name'],
    ['bank_verified_at', 'bank_verified_at DATETIME NULL AFTER bank_name_match_score'],
    ['bank_details_changed_at', 'bank_details_changed_at DATETIME NULL AFTER bank_verified_at'],
    ['address_verified', 'address_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER bank_details_changed_at'],
    ['address_proof_doc_id', 'address_proof_doc_id INT UNSIGNED NULL AFTER address_verified'],
    ['emergency_contact_verified', 'emergency_contact_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER address_proof_doc_id'],
    ['emergency_contact_verified_at', 'emergency_contact_verified_at DATETIME NULL AFTER emergency_contact_verified'],
    ['liveness_verified', 'liveness_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER emergency_contact_verified_at'],
    ['liveness_details', 'liveness_details JSON NULL AFTER liveness_verified'],
    ['device_fingerprint', 'device_fingerprint VARCHAR(64) NULL AFTER liveness_details'],
    ['credit_bureau_score', 'credit_bureau_score SMALLINT UNSIGNED NULL AFTER device_fingerprint'],
    ['credit_bureau_provider', 'credit_bureau_provider VARCHAR(40) NULL AFTER credit_bureau_score'],
    ['credit_bureau_status', 'credit_bureau_status VARCHAR(40) NULL AFTER credit_bureau_provider'],
    ['credit_bureau_checked_at', 'credit_bureau_checked_at DATETIME NULL AFTER credit_bureau_status'],
    ['credit_bureau_report_json', 'credit_bureau_report_json JSON NULL AFTER credit_bureau_checked_at'],
    ['offline_ekyc_verified', 'offline_ekyc_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER credit_bureau_report_json'],
    ['offline_ekyc_provider', 'offline_ekyc_provider VARCHAR(40) NULL AFTER offline_ekyc_verified'],
    ['offline_ekyc_details', 'offline_ekyc_details JSON NULL AFTER offline_ekyc_provider'],
  ]);

  await addCols('collaterals', [
    ['custody_locker_id', 'custody_locker_id VARCHAR(80) NULL AFTER inspection_status'],
    ['seal_number', 'seal_number VARCHAR(80) NULL AFTER custody_locker_id'],
    ['lien_type', "lien_type ENUM('none','sealed_pouch','rto_form_34','original_deed_custody','hypothecation','other') NOT NULL DEFAULT 'none' AFTER seal_number"],
    ['lien_reference', 'lien_reference VARCHAR(120) NULL AFTER lien_type'],
    ['custody_verified_at', 'custody_verified_at DATETIME NULL AFTER lien_reference'],
    ['custody_notes', 'custody_notes VARCHAR(500) NULL AFTER custody_verified_at'],
  ]);

  await addCols('loans', [
    ['ltv_ratio', 'ltv_ratio DECIMAL(6,2) NULL AFTER autopay_mandate_id'],
    ['processing_fee', 'processing_fee DECIMAL(15,2) NOT NULL DEFAULT 0.00 AFTER ltv_ratio'],
    ['apr_percent', 'apr_percent DECIMAL(7,3) NULL AFTER processing_fee'],
    ['late_penalty_rate', 'late_penalty_rate DECIMAL(6,3) NOT NULL DEFAULT 2.000 AFTER apr_percent'],
    ['total_penalty_charged', 'total_penalty_charged DECIMAL(15,2) NOT NULL DEFAULT 0.00 AFTER late_penalty_rate'],
    ['esign_status', "esign_status ENUM('Not Initiated','Pending','Signed','Failed') NOT NULL DEFAULT 'Not Initiated' AFTER total_penalty_charged"],
    ['esign_provider', 'esign_provider VARCHAR(40) NULL AFTER esign_status'],
    ['esign_ref', 'esign_ref VARCHAR(120) NULL AFTER esign_provider'],
    ['estamp_serial', 'estamp_serial VARCHAR(120) NULL AFTER esign_ref'],
    ['esign_signed_at', 'esign_signed_at DATETIME NULL AFTER estamp_serial'],
    ['recovery_stage', "recovery_stage ENUM('none','pre_due_reminder','overdue_notice','late_penalty_applied','legal_demand_notice','guarantor_notice','escalated_arbitration') NOT NULL DEFAULT 'none' AFTER esign_signed_at"],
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
  if (!existingIdx.has('idx_borrowers_pan_hash')) {
    await query('ALTER TABLE borrowers ADD KEY idx_borrowers_pan_hash (pan_hash)');
  }
  if (!existingIdx.has('idx_borrowers_device_fp')) {
    await query('ALTER TABLE borrowers ADD KEY idx_borrowers_device_fp (device_fingerprint)');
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

  const extraTables = [
    `CREATE TABLE IF NOT EXISTS refresh_tokens (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      token_hash CHAR(64) NOT NULL,
      family_id CHAR(36) NOT NULL,
      user_role ENUM('admin','borrower') NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      replaced_by_hash CHAR(64) NULL,
      revoked_at DATETIME NULL,
      expires_at DATETIME NOT NULL,
      ip_address VARCHAR(45) NULL,
      user_agent VARCHAR(255) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_refresh_token_hash (token_hash),
      KEY idx_refresh_family (family_id),
      KEY idx_refresh_user (user_role, user_id),
      KEY idx_refresh_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS otp_verifications (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      purpose ENUM('mobile','emergency_contact','guarantor','payout_2fa') NOT NULL,
      user_role ENUM('admin','borrower','guarantor') NOT NULL,
      user_id INT UNSIGNED NOT NULL,
      target_value VARCHAR(160) NOT NULL,
      otp_hash CHAR(64) NOT NULL,
      attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
      expires_at DATETIME NOT NULL,
      verified_at DATETIME NULL,
      status ENUM('Pending','Verified','Expired','Locked') NOT NULL DEFAULT 'Pending',
      ip_address VARCHAR(45) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_otp_lookup (purpose, user_role, user_id, status),
      KEY idx_otp_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS device_activity (
      fingerprint_hash CHAR(64) NOT NULL,
      request_count BIGINT UNSIGNED NOT NULL DEFAULT 1,
      distinct_accounts_count INT UNSIGNED NOT NULL DEFAULT 0,
      accounts_seen_json JSON NULL,
      last_ip VARCHAR(45) NULL,
      user_agent VARCHAR(255) NULL,
      is_flagged TINYINT(1) NOT NULL DEFAULT 0,
      first_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (fingerprint_hash),
      KEY idx_dev_flagged (is_flagged, last_seen_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS loan_guarantors (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      borrower_id INT UNSIGNED NOT NULL,
      application_id INT UNSIGNED NULL,
      loan_id INT UNSIGNED NULL,
      full_name VARCHAR(140) NOT NULL,
      relationship VARCHAR(60) NOT NULL,
      mobile VARCHAR(24) NOT NULL,
      email VARCHAR(160) NULL,
      id_type ENUM('aadhaar','pan','passport','driving_license','voter_id','other') NOT NULL DEFAULT 'aadhaar',
      id_number_enc VARCHAR(255) NOT NULL,
      id_number_hash CHAR(64) NULL,
      residential_address VARCHAR(500) NOT NULL,
      monthly_income DECIMAL(15,2) NOT NULL DEFAULT 0.00,
      mobile_verified TINYINT(1) NOT NULL DEFAULT 0,
      kyc_status ENUM('Pending','Verified','Rejected') NOT NULL DEFAULT 'Pending',
      esign_status ENUM('Not Initiated','Pending','Signed') NOT NULL DEFAULT 'Not Initiated',
      notes VARCHAR(500) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_guarantors_borrower (borrower_id),
      KEY idx_guarantors_loan (loan_id),
      KEY idx_guarantors_app (application_id),
      KEY idx_guarantors_id_hash (id_number_hash)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS disbursement_approvals (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      loan_id INT UNSIGNED NULL,
      application_id INT UNSIGNED NULL,
      borrower_id INT UNSIGNED NOT NULL,
      amount DECIMAL(15,2) NOT NULL,
      maker_admin_id INT UNSIGNED NOT NULL,
      checker_admin_id INT UNSIGNED NULL,
      totp_verified TINYINT(1) NOT NULL DEFAULT 0,
      otp_method VARCHAR(32) NULL,
      ltv_ratio DECIMAL(6,2) NULL,
      status ENUM('Pending','Approved','Rejected') NOT NULL DEFAULT 'Approved',
      notes VARCHAR(500) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_disb_loan (loan_id),
      KEY idx_disb_borrower (borrower_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS recovery_actions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      loan_id INT UNSIGNED NOT NULL,
      borrower_id INT UNSIGNED NOT NULL,
      schedule_id INT UNSIGNED NULL,
      stage ENUM('pre_due_reminder','overdue_notice','late_penalty_applied','legal_demand_notice','guarantor_notice','escalated_arbitration') NOT NULL,
      penalty_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
      notice_reference VARCHAR(64) NULL,
      delivery_channel VARCHAR(32) NULL,
      notes TEXT NULL,
      created_by INT UNSIGNED NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_recovery_loan (loan_id),
      KEY idx_recovery_stage (stage)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS idempotency_keys (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      idempotency_key VARCHAR(120) NOT NULL,
      actor_role VARCHAR(24) NOT NULL,
      actor_id INT UNSIGNED NOT NULL,
      route_path VARCHAR(160) NOT NULL,
      request_hash CHAR(64) NOT NULL,
      status_code SMALLINT UNSIGNED NOT NULL,
      response_body JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_idempotency (idempotency_key, actor_role, actor_id, route_path),
      KEY idx_idem_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS user_consents (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      user_role ENUM('borrower','admin','anonymous') NOT NULL DEFAULT 'borrower',
      user_id INT UNSIGNED NULL,
      email VARCHAR(160) NULL,
      consent_type ENUM('dpdp_privacy','aadhaar_ekyc','credit_bureau','terms_fair_practices','sms_email_alerts') NOT NULL,
      policy_version VARCHAR(24) NOT NULL DEFAULT '2027-01',
      accepted TINYINT(1) NOT NULL DEFAULT 1,
      ip_address VARCHAR(45) NULL,
      user_agent VARCHAR(255) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_consents_user (user_role, user_id),
      KEY idx_consents_email (email),
      KEY idx_consents_type (consent_type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS grievances (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      ticket_code VARCHAR(32) NOT NULL,
      reporter_role ENUM('borrower','public','admin') NOT NULL DEFAULT 'public',
      reporter_id INT UNSIGNED NULL,
      full_name VARCHAR(140) NOT NULL,
      email VARCHAR(160) NOT NULL,
      mobile VARCHAR(24) NULL,
      category ENUM('privacy_dpdp','aadhaar_kyc','interest_fees','recovery_conduct','payment_dispute','security_fraud','other') NOT NULL DEFAULT 'other',
      description TEXT NOT NULL,
      status ENUM('Open','In Progress','Resolved','Closed') NOT NULL DEFAULT 'Open',
      resolution_notes TEXT NULL,
      resolved_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_grievance_ticket (ticket_code),
      KEY idx_grievance_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS data_erasure_requests (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      borrower_id INT UNSIGNED NOT NULL,
      request_type ENUM('erasure','correction','export') NOT NULL DEFAULT 'erasure',
      reason VARCHAR(500) NOT NULL,
      status ENUM('Pending','Approved','Deferred_Legal_Retention','Rejected','Completed') NOT NULL DEFAULT 'Pending',
      admin_notes VARCHAR(500) NULL,
      reviewed_by INT UNSIGNED NULL,
      reviewed_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_erasure_borrower (borrower_id),
      KEY idx_erasure_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ];
  for (const ddl of extraTables) {
    await query(ddl);
  }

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
      console.error('Security schema migration failed:', err.message || err.code || String(err));
      process.exit(1);
    });
}

module.exports = { ensureSecuritySchema };
