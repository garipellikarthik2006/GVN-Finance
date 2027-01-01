-- ============================================================================
-- GVN Finance – Smart Lending & Collateral Management System
-- MySQL 8.0+ Normalized Relational Database Schema
-- Uses DECIMAL(15,2) for all monetary amounts, Foreign Keys, Indexes & InnoDB
-- ============================================================================

CREATE DATABASE IF NOT EXISTS loanvault_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE loanvault_db;

-- 1. ADMINS (Single Authorized Lender / Owner)
CREATE TABLE IF NOT EXISTS admins (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(160) NOT NULL,
  phone VARCHAR(24) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  business_name VARCHAR(160) NOT NULL DEFAULT 'GVN Finance',
  reminder_hour TINYINT UNSIGNED NOT NULL DEFAULT 8,
  reminder_minute TINYINT UNSIGNED NOT NULL DEFAULT 0,
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
  email_reminders_enabled TINYINT(1) NOT NULL DEFAULT 1,
  daily_digest_enabled TINYINT(1) NOT NULL DEFAULT 1,
  default_interest_rate DECIMAL(6,3) NOT NULL DEFAULT 2.000,
  token_version INT UNSIGNED NOT NULL DEFAULT 0,
  failed_login_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  last_login_ip VARCHAR(45) NULL,
  totp_enabled TINYINT(1) NOT NULL DEFAULT 0,
  totp_secret_enc VARCHAR(255) NULL,
  totp_pending_secret_enc VARCHAR(255) NULL,
  totp_recovery_codes_json JSON NULL,
  totp_enabled_at DATETIME NULL,
  payout_otp_hash VARCHAR(64) NULL,
  payout_otp_expires_at DATETIME NULL,
  reset_token_hash VARCHAR(255) NULL,
  reset_token_expires_at DATETIME NULL,
  last_login_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_admins_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. BORROWERS
CREATE TABLE IF NOT EXISTS borrowers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  borrower_code VARCHAR(24) NOT NULL,
  full_name VARCHAR(140) NOT NULL,
  dob DATE NOT NULL,
  mobile VARCHAR(24) NOT NULL,
  email VARCHAR(160) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  residential_address TEXT NOT NULL,
  occupation VARCHAR(120) NOT NULL,
  monthly_income DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  id_type ENUM('aadhaar','pan','passport','driving_license','voter_id','other') NOT NULL DEFAULT 'aadhaar',
  id_number VARCHAR(255) NOT NULL,
  id_number_hash VARCHAR(64) NULL,
  emergency_contact_name VARCHAR(120) NOT NULL,
  emergency_contact_phone VARCHAR(255) NOT NULL,
  emergency_contact_relation VARCHAR(60) NOT NULL DEFAULT 'Family',
  bank_account_holder VARCHAR(140) NULL,
  bank_account_number VARCHAR(255) NULL,
  bank_account_hash VARCHAR(64) NULL,
  bank_ifsc VARCHAR(20) NULL,
  bank_name VARCHAR(120) NULL,
  upi_id VARCHAR(255) NULL,
  face_photo_path VARCHAR(500) NULL,
  face_scan_verified TINYINT(1) NOT NULL DEFAULT 0,
  face_scanned_at DATETIME NULL,
  face_match_status ENUM('Not Checked','Matched','Needs Review','Mismatch','No ID Face') NOT NULL DEFAULT 'Not Checked',
  face_match_score DECIMAL(5,2) NULL,
  face_match_details JSON NULL,
  face_matched_at DATETIME NULL,
  status ENUM('active','inactive','blocked') NOT NULL DEFAULT 'active',
  token_version INT UNSIGNED NOT NULL DEFAULT 0,
  failed_login_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  locked_until DATETIME NULL,
  last_login_ip VARCHAR(45) NULL,
  registration_ip VARCHAR(45) NULL,
  kyc_risk_flag TINYINT(1) NOT NULL DEFAULT 0,
  kyc_risk_reason VARCHAR(500) NULL,
  email_verified TINYINT(1) NOT NULL DEFAULT 0,
  aadhaar_verified TINYINT(1) NOT NULL DEFAULT 0,
  aadhaar_verified_at DATETIME NULL,
  mobile_verified TINYINT(1) NOT NULL DEFAULT 0,
  mobile_verified_at DATETIME NULL,
  pan_number VARCHAR(255) NULL,
  pan_hash VARCHAR(64) NULL,
  pan_verified TINYINT(1) NOT NULL DEFAULT 0,
  pan_verified_name VARCHAR(160) NULL,
  pan_verified_at DATETIME NULL,
  bank_verified TINYINT(1) NOT NULL DEFAULT 0,
  bank_verified_name VARCHAR(160) NULL,
  bank_name_match_score DECIMAL(5,2) NULL,
  bank_verified_at DATETIME NULL,
  bank_details_changed_at DATETIME NULL,
  address_verified TINYINT(1) NOT NULL DEFAULT 0,
  address_proof_doc_id INT UNSIGNED NULL,
  emergency_contact_verified TINYINT(1) NOT NULL DEFAULT 0,
  emergency_contact_verified_at DATETIME NULL,
  liveness_verified TINYINT(1) NOT NULL DEFAULT 0,
  liveness_details JSON NULL,
  device_fingerprint VARCHAR(64) NULL,
  credit_bureau_score SMALLINT UNSIGNED NULL,
  credit_bureau_provider VARCHAR(40) NULL,
  credit_bureau_status VARCHAR(40) NULL,
  credit_bureau_checked_at DATETIME NULL,
  credit_bureau_report_json JSON NULL,
  offline_ekyc_verified TINYINT(1) NOT NULL DEFAULT 0,
  offline_ekyc_provider VARCHAR(40) NULL,
  offline_ekyc_details JSON NULL,
  reset_token_hash VARCHAR(255) NULL,
  reset_token_expires_at DATETIME NULL,
  last_login_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_borrowers_code (borrower_code),
  UNIQUE KEY uq_borrowers_email (email),
  UNIQUE KEY uq_borrowers_mobile (mobile),
  KEY idx_borrowers_status (status),
  KEY idx_borrowers_name (full_name),
  KEY idx_borrowers_id_hash (id_number_hash),
  KEY idx_borrowers_bank_hash (bank_account_hash),
  KEY idx_borrowers_pan_hash (pan_hash),
  KEY idx_borrowers_device_fp (device_fingerprint)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. LOAN APPLICATIONS
CREATE TABLE IF NOT EXISTS loan_applications (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  application_code VARCHAR(32) NOT NULL,
  borrower_id INT UNSIGNED NOT NULL,
  requested_amount DECIMAL(15,2) NOT NULL,
  loan_purpose VARCHAR(255) NOT NULL,
  preferred_duration_months SMALLINT UNSIGNED NOT NULL,
  proposed_interest_rate DECIMAL(6,3) NOT NULL DEFAULT 2.000,
  interest_method ENUM('simple_monthly','simple_annual','installment_emi','periodic') NOT NULL DEFAULT 'simple_monthly',
  preferred_repayment_frequency ENUM('monthly','weekly','biweekly','quarterly','lump_sum') NOT NULL DEFAULT 'monthly',
  collateral_category ENUM('gold','vehicle','property','other','none') NOT NULL DEFAULT 'gold',
  status ENUM('Pending','Under Review','Additional Information Required','Approved','Rejected') NOT NULL DEFAULT 'Pending',
  lender_notes TEXT NULL,
  rejection_reason TEXT NULL,
  submitted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME NULL,
  reviewed_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_applications_code (application_code),
  KEY idx_applications_borrower (borrower_id),
  KEY idx_applications_status (status),
  KEY idx_applications_submitted (submitted_at),
  CONSTRAINT fk_applications_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE CASCADE,
  CONSTRAINT fk_applications_reviewer FOREIGN KEY (reviewed_by) REFERENCES admins (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. BORROWER DOCUMENTS
CREATE TABLE IF NOT EXISTS borrower_documents (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  borrower_id INT UNSIGNED NOT NULL,
  application_id INT UNSIGNED NULL,
  loan_id INT UNSIGNED NULL,
  document_type ENUM(
    'identity_proof',
    'address_proof',
    'income_proof',
    'gold_document',
    'vehicle_rc',
    'property_document',
    'asset_photo',
    'other'
  ) NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  stored_filename VARCHAR(255) NOT NULL,
  file_path VARCHAR(500) NOT NULL,
  mime_type VARCHAR(120) NOT NULL,
  file_size INT UNSIGNED NOT NULL,
  file_hash CHAR(64) NOT NULL,
  is_duplicate TINYINT(1) NOT NULL DEFAULT 0,
  ocr_text LONGTEXT NULL,
  extracted_data JSON NULL,
  mismatched_fields JSON NULL,
  missing_fields JSON NULL,
  document_expiry_date DATE NULL,
  is_expired TINYINT(1) NOT NULL DEFAULT 0,
  verification_status ENUM('Needs Review','Verified','Rejected') NOT NULL DEFAULT 'Needs Review',
  verification_notes TEXT NULL,
  verified_by INT UNSIGNED NULL,
  verified_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_docs_borrower (borrower_id),
  KEY idx_docs_application (application_id),
  KEY idx_docs_loan (loan_id),
  KEY idx_docs_hash (file_hash),
  KEY idx_docs_status (verification_status),
  CONSTRAINT fk_docs_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE CASCADE,
  CONSTRAINT fk_docs_application FOREIGN KEY (application_id) REFERENCES loan_applications (id) ON DELETE SET NULL,
  CONSTRAINT fk_docs_verifier FOREIGN KEY (verified_by) REFERENCES admins (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. COLLATERALS
CREATE TABLE IF NOT EXISTS collaterals (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  borrower_id INT UNSIGNED NOT NULL,
  application_id INT UNSIGNED NULL,
  loan_id INT UNSIGNED NULL,
  collateral_type ENUM('gold','vehicle','property','other') NOT NULL,
  title VARCHAR(180) NOT NULL,
  estimated_value DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  appraised_value DECIMAL(15,2) NULL,
  gold_type VARCHAR(100) NULL,
  gold_weight_grams DECIMAL(10,3) NULL,
  gold_purity VARCHAR(40) NULL,
  vehicle_category VARCHAR(80) NULL,
  vehicle_reg_number VARCHAR(40) NULL,
  vehicle_manufacturer VARCHAR(80) NULL,
  vehicle_model VARCHAR(80) NULL,
  vehicle_rc_details VARCHAR(255) NULL,
  vehicle_insurance_info VARCHAR(255) NULL,
  property_type VARCHAR(80) NULL,
  property_location VARCHAR(255) NULL,
  property_description TEXT NULL,
  ownership_evidence_notes TEXT NULL,
  details JSON NULL,
  photo_paths JSON NULL,
  inspection_status ENUM('Pending','Inspected','Verified','Rejected') NOT NULL DEFAULT 'Pending',
  custody_locker_id VARCHAR(80) NULL,
  seal_number VARCHAR(80) NULL,
  lien_type ENUM('none','sealed_pouch','rto_form_34','original_deed_custody','hypothecation','other') NOT NULL DEFAULT 'none',
  lien_reference VARCHAR(120) NULL,
  custody_verified_at DATETIME NULL,
  custody_notes VARCHAR(500) NULL,
  valuation_notes TEXT NULL,
  inspected_by INT UNSIGNED NULL,
  inspected_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_collaterals_borrower (borrower_id),
  KEY idx_collaterals_application (application_id),
  KEY idx_collaterals_loan (loan_id),
  KEY idx_collaterals_type (collateral_type),
  KEY idx_collaterals_status (inspection_status),
  CONSTRAINT fk_collaterals_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE CASCADE,
  CONSTRAINT fk_collaterals_application FOREIGN KEY (application_id) REFERENCES loan_applications (id) ON DELETE SET NULL,
  CONSTRAINT fk_collaterals_inspector FOREIGN KEY (inspected_by) REFERENCES admins (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. LOANS
CREATE TABLE IF NOT EXISTS loans (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  loan_code VARCHAR(32) NOT NULL,
  application_id INT UNSIGNED NULL,
  borrower_id INT UNSIGNED NOT NULL,
  principal_amount DECIMAL(15,2) NOT NULL,
  interest_rate DECIMAL(6,3) NOT NULL,
  interest_method ENUM('simple_monthly','simple_annual','installment_emi','periodic') NOT NULL DEFAULT 'simple_monthly',
  duration_months SMALLINT UNSIGNED NOT NULL,
  repayment_frequency ENUM('monthly','weekly','biweekly','quarterly','lump_sum') NOT NULL DEFAULT 'monthly',
  total_interest_expected DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_payable DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  principal_paid DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  interest_paid DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_paid DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  principal_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  interest_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  start_date DATE NOT NULL,
  maturity_date DATE NOT NULL,
  next_due_date DATE NULL,
  agreement_accepted TINYINT(1) NOT NULL DEFAULT 0,
  agreement_accepted_at DATETIME NULL,
  disbursed_at DATETIME NULL,
  payout_mode ENUM('manual','online_gateway') NOT NULL DEFAULT 'manual',
  payout_status ENUM('Not Initiated','Initiated','Completed','Failed') NOT NULL DEFAULT 'Not Initiated',
  payout_gateway_ref VARCHAR(100) NULL,
  autopay_mandate_id INT UNSIGNED NULL,
  ltv_ratio DECIMAL(6,2) NULL,
  processing_fee DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  apr_percent DECIMAL(7,3) NULL,
  late_penalty_rate DECIMAL(6,3) NOT NULL DEFAULT 2.000,
  total_penalty_charged DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  esign_status ENUM('Not Initiated','Pending','Signed','Failed') NOT NULL DEFAULT 'Not Initiated',
  esign_provider VARCHAR(40) NULL,
  esign_ref VARCHAR(120) NULL,
  estamp_serial VARCHAR(120) NULL,
  esign_signed_at DATETIME NULL,
  recovery_stage ENUM('none','pre_due_reminder','overdue_notice','late_penalty_applied','legal_demand_notice','guarantor_notice','escalated_arbitration') NOT NULL DEFAULT 'none',
  status ENUM('Pending Activation','Active','Overdue','Settled','Defaulted','Closed') NOT NULL DEFAULT 'Pending Activation',
  lender_notes TEXT NULL,
  approved_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_loans_code (loan_code),
  KEY idx_loans_borrower (borrower_id),
  KEY idx_loans_application (application_id),
  KEY idx_loans_status (status),
  KEY idx_loans_next_due (next_due_date),
  CONSTRAINT fk_loans_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE RESTRICT,
  CONSTRAINT fk_loans_application FOREIGN KEY (application_id) REFERENCES loan_applications (id) ON DELETE SET NULL,
  CONSTRAINT fk_loans_approver FOREIGN KEY (approved_by) REFERENCES admins (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Add foreign keys from documents and collaterals to loans now that loans table exists
ALTER TABLE borrower_documents
  ADD CONSTRAINT fk_docs_loan FOREIGN KEY (loan_id) REFERENCES loans (id) ON DELETE SET NULL;

ALTER TABLE collaterals
  ADD CONSTRAINT fk_collaterals_loan FOREIGN KEY (loan_id) REFERENCES loans (id) ON DELETE SET NULL;

-- 7. PAYMENT SCHEDULES
CREATE TABLE IF NOT EXISTS payment_schedules (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  loan_id INT UNSIGNED NOT NULL,
  borrower_id INT UNSIGNED NOT NULL,
  installment_number SMALLINT UNSIGNED NOT NULL,
  payment_type ENUM('interest','principal','installment','settlement') NOT NULL DEFAULT 'installment',
  due_date DATE NOT NULL,
  principal_due DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  interest_due DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_due DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  amount_paid DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  remaining_due DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  status ENUM('Upcoming','Due Today','Overdue','Partial','Paid','Waived') NOT NULL DEFAULT 'Upcoming',
  paid_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_schedules_loan (loan_id),
  KEY idx_schedules_borrower (borrower_id),
  KEY idx_schedules_due_date (due_date),
  KEY idx_schedules_status (status),
  KEY idx_schedules_due_status (due_date, status),
  CONSTRAINT fk_schedules_loan FOREIGN KEY (loan_id) REFERENCES loans (id) ON DELETE CASCADE,
  CONSTRAINT fk_schedules_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. TRANSACTIONS (Immutable Financial Ledger)
CREATE TABLE IF NOT EXISTS transactions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  transaction_code VARCHAR(36) NOT NULL,
  borrower_id INT UNSIGNED NOT NULL,
  loan_id INT UNSIGNED NOT NULL,
  schedule_id INT UNSIGNED NULL,
  transaction_type ENUM(
    'loan_disbursement',
    'interest_received',
    'principal_repayment',
    'partial_payment',
    'full_settlement',
    'reversal'
  ) NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  principal_component DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  interest_component DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  transaction_date DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  payment_method ENUM('cash','upi','bank_transfer','cheque','card','online_gateway','autopay','other') NOT NULL DEFAULT 'upi',
  reference_number VARCHAR(100) NULL,
  description VARCHAR(500) NULL,
  reversed_transaction_id INT UNSIGNED NULL,
  receipt_path VARCHAR(500) NULL,
  recorded_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_transactions_code (transaction_code),
  KEY idx_tx_borrower (borrower_id),
  KEY idx_tx_loan (loan_id),
  KEY idx_tx_schedule (schedule_id),
  KEY idx_tx_type (transaction_type),
  KEY idx_tx_date (transaction_date),
  CONSTRAINT fk_tx_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE RESTRICT,
  CONSTRAINT fk_tx_loan FOREIGN KEY (loan_id) REFERENCES loans (id) ON DELETE RESTRICT,
  CONSTRAINT fk_tx_schedule FOREIGN KEY (schedule_id) REFERENCES payment_schedules (id) ON DELETE SET NULL,
  CONSTRAINT fk_tx_reversed FOREIGN KEY (reversed_transaction_id) REFERENCES transactions (id) ON DELETE RESTRICT,
  CONSTRAINT fk_tx_recorder FOREIGN KEY (recorded_by) REFERENCES admins (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. NOTIFICATIONS
CREATE TABLE IF NOT EXISTS notifications (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  recipient_role ENUM('admin','borrower') NOT NULL,
  recipient_id INT UNSIGNED NOT NULL,
  loan_id INT UNSIGNED NULL,
  schedule_id INT UNSIGNED NULL,
  notification_type ENUM(
    'new_application',
    'loan_approved',
    'loan_rejected',
    'docs_requested',
    'payment_due_tomorrow',
    'payment_due_today',
    'payment_overdue',
    'payment_received',
    'loan_settled',
    'daily_summary',
    'system'
  ) NOT NULL,
  title VARCHAR(180) NOT NULL,
  message TEXT NOT NULL,
  dedup_key VARCHAR(120) NULL,
  is_read TINYINT(1) NOT NULL DEFAULT 0,
  email_sent TINYINT(1) NOT NULL DEFAULT 0,
  email_sent_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_notifications_dedup (dedup_key),
  KEY idx_notifications_recipient (recipient_role, recipient_id, is_read),
  KEY idx_notifications_type (notification_type),
  KEY idx_notifications_created (created_at),
  CONSTRAINT fk_notifications_loan FOREIGN KEY (loan_id) REFERENCES loans (id) ON DELETE SET NULL,
  CONSTRAINT fk_notifications_schedule FOREIGN KEY (schedule_id) REFERENCES payment_schedules (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 10. VERIFICATION RECORDS
CREATE TABLE IF NOT EXISTS verification_records (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  entity_type ENUM('document','collateral','borrower','application') NOT NULL,
  entity_id INT UNSIGNED NOT NULL,
  borrower_id INT UNSIGNED NOT NULL,
  application_id INT UNSIGNED NULL,
  status ENUM('Verified','Needs Review','Rejected') NOT NULL,
  ocr_comparison_summary JSON NULL,
  notes TEXT NULL,
  verified_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_verifications_entity (entity_type, entity_id),
  KEY idx_verifications_borrower (borrower_id),
  KEY idx_verifications_application (application_id),
  CONSTRAINT fk_verifications_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE CASCADE,
  CONSTRAINT fk_verifications_application FOREIGN KEY (application_id) REFERENCES loan_applications (id) ON DELETE SET NULL,
  CONSTRAINT fk_verifications_admin FOREIGN KEY (verified_by) REFERENCES admins (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 11. AUDIT LOGS
CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  actor_role ENUM('admin','borrower','system') NOT NULL,
  actor_id INT UNSIGNED NULL,
  action VARCHAR(120) NOT NULL,
  entity_type VARCHAR(60) NOT NULL,
  entity_id INT UNSIGNED NULL,
  details JSON NULL,
  ip_address VARCHAR(45) NULL,
  user_agent VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_audit_actor (actor_role, actor_id),
  KEY idx_audit_entity (entity_type, entity_id),
  KEY idx_audit_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 12. AUTOPAY MANDATES (Borrower e-Mandate / UPI AutoPay Trust Gate)
CREATE TABLE IF NOT EXISTS autopay_mandates (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  mandate_code VARCHAR(36) NOT NULL,
  borrower_id INT UNSIGNED NOT NULL,
  provider ENUM('razorpay_emandate','upi_autopay','bank_nach','sandbox_autopay') NOT NULL DEFAULT 'upi_autopay',
  upi_id VARCHAR(120) NULL,
  bank_account_holder VARCHAR(140) NULL,
  bank_account_last4 VARCHAR(8) NULL,
  bank_ifsc VARCHAR(20) NULL,
  max_debit_amount DECIMAL(15,2) NOT NULL DEFAULT 50000.00,
  status ENUM('Pending','Active','Paused','Revoked') NOT NULL DEFAULT 'Pending',
  gateway_mandate_id VARCHAR(120) NULL,
  authorized_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_mandate_code (mandate_code),
  KEY idx_mandate_borrower_status (borrower_id, status),
  CONSTRAINT fk_mandate_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 13. ONLINE PAYMENT ORDERS (Checkout Orders & Gateway Verification)
CREATE TABLE IF NOT EXISTS payment_orders (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_code VARCHAR(40) NOT NULL,
  borrower_id INT UNSIGNED NOT NULL,
  loan_id INT UNSIGNED NOT NULL,
  schedule_id INT UNSIGNED NULL,
  amount DECIMAL(15,2) NOT NULL,
  currency VARCHAR(8) NOT NULL DEFAULT 'INR',
  gateway_provider ENUM('razorpay','sandbox') NOT NULL DEFAULT 'sandbox',
  gateway_order_id VARCHAR(120) NOT NULL,
  gateway_payment_id VARCHAR(120) NULL,
  gateway_signature VARCHAR(255) NULL,
  payment_channel ENUM('upi','card','netbanking','autopay','wallet') NOT NULL DEFAULT 'upi',
  status ENUM('Created','Paid','Failed','Cancelled') NOT NULL DEFAULT 'Created',
  paid_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_order_code (order_code),
  UNIQUE KEY uq_gateway_order (gateway_order_id),
  KEY idx_po_borrower (borrower_id),
  KEY idx_po_loan (loan_id),
  CONSTRAINT fk_po_borrower FOREIGN KEY (borrower_id) REFERENCES borrowers (id) ON DELETE CASCADE,
  CONSTRAINT fk_po_loan FOREIGN KEY (loan_id) REFERENCES loans (id) ON DELETE CASCADE,
  CONSTRAINT fk_po_schedule FOREIGN KEY (schedule_id) REFERENCES payment_schedules (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 14. BLOCKED IPS (Active IP Firewall Blocklist)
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 15. SECURITY EVENTS (Threat, Fraud, KYC & Access Alert Log)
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 16. IP ACTIVITY (Continuous IP Monitoring & Risk Scoring)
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 17. REGISTRATION VERIFICATIONS (Pending Aadhaar + Email OTP Sessions)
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 18. DEFAULTER & FRAUD HASH BLACKLIST (Stores HMAC-SHA256 hashes only — zero raw PII)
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 19. PAYMENT WEBHOOK EVENTS (Signed webhook audit & idempotency store)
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 20. REFRESH TOKENS (Rotating HttpOnly refresh token families with reuse detection)
CREATE TABLE IF NOT EXISTS refresh_tokens (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 21. OTP VERIFICATIONS (Mobile SMS, Reference Contact, Guarantor, Admin Payout 2FA)
CREATE TABLE IF NOT EXISTS otp_verifications (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 22. DEVICE ACTIVITY (Privacy-safe SHA-256 browser fingerprint velocity tracking)
CREATE TABLE IF NOT EXISTS device_activity (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 23. LOAN GUARANTORS / CO-BORROWERS
CREATE TABLE IF NOT EXISTS loan_guarantors (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 24. DISBURSEMENT APPROVALS (Maker-Checker & Payout 2FA audit trail)
CREATE TABLE IF NOT EXISTS disbursement_approvals (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 25. RECOVERY ACTIONS (Escalating lawful recovery workflow)
CREATE TABLE IF NOT EXISTS recovery_actions (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 26. IDEMPOTENCY KEYS (Prevent double-submission on payments & disbursements)
CREATE TABLE IF NOT EXISTS idempotency_keys (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 27. USER CONSENTS (DPDP Act 2023 & Aadhaar Act immutable consent logs)
CREATE TABLE IF NOT EXISTS user_consents (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 28. GRIEVANCES (DPDP & RBI Fair Practices Grievance Officer ticket log)
CREATE TABLE IF NOT EXISTS grievances (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 29. DATA ERASURE REQUESTS (DPDP Act 2023 right-to-erasure & correction)
CREATE TABLE IF NOT EXISTS data_erasure_requests (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
