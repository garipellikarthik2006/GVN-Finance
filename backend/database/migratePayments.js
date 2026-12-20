const { query } = require('../config/database');

/**
 * Idempotent schema migration for Online Payments, AutoPay Mandates, and Online Payouts.
 * Safe to run on an already-initialized MySQL database without dropping existing data.
 */
async function ensureOnlinePaymentSchema() {
  // 1. Create autopay_mandates table
  await query(`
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
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 2. Create payment_orders table
  await query(`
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
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // 3. Add payout columns to loans if missing
  const loanCols = await query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'loans'`
  );
  const existingLoanCols = new Set(loanCols.map((c) => c.COLUMN_NAME));

  if (!existingLoanCols.has('payout_mode')) {
    await query("ALTER TABLE loans ADD COLUMN payout_mode ENUM('manual','online_gateway') NOT NULL DEFAULT 'manual' AFTER disbursed_at");
  }
  if (!existingLoanCols.has('payout_status')) {
    await query("ALTER TABLE loans ADD COLUMN payout_status ENUM('Not Initiated','Initiated','Completed','Failed') NOT NULL DEFAULT 'Not Initiated' AFTER payout_mode");
  }
  if (!existingLoanCols.has('payout_gateway_ref')) {
    await query('ALTER TABLE loans ADD COLUMN payout_gateway_ref VARCHAR(100) NULL AFTER payout_status');
  }
  if (!existingLoanCols.has('autopay_mandate_id')) {
    await query('ALTER TABLE loans ADD COLUMN autopay_mandate_id INT UNSIGNED NULL AFTER payout_gateway_ref');
  }

  // 4. Expand transactions.payment_method ENUM to include online_gateway and autopay
  await query(
    "ALTER TABLE transactions MODIFY COLUMN payment_method ENUM('cash','upi','bank_transfer','cheque','card','online_gateway','autopay','other') NOT NULL DEFAULT 'upi'"
  );

  // 5. Add bank account & UPI payout fields to borrowers if missing
  const brwCols = await query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'borrowers'`
  );
  const existingBrwCols = new Set(brwCols.map((c) => c.COLUMN_NAME));
  if (!existingBrwCols.has('bank_account_holder')) {
    await query('ALTER TABLE borrowers ADD COLUMN bank_account_holder VARCHAR(140) NULL AFTER emergency_contact_relation');
  }
  if (!existingBrwCols.has('bank_account_number')) {
    await query('ALTER TABLE borrowers ADD COLUMN bank_account_number VARCHAR(40) NULL AFTER bank_account_holder');
  }
  if (!existingBrwCols.has('bank_ifsc')) {
    await query('ALTER TABLE borrowers ADD COLUMN bank_ifsc VARCHAR(20) NULL AFTER bank_account_number');
  }
  if (!existingBrwCols.has('bank_name')) {
    await query('ALTER TABLE borrowers ADD COLUMN bank_name VARCHAR(120) NULL AFTER bank_ifsc');
  }
  if (!existingBrwCols.has('upi_id')) {
    await query('ALTER TABLE borrowers ADD COLUMN upi_id VARCHAR(120) NULL AFTER bank_name');
  }
  if (!existingBrwCols.has('face_photo_path')) {
    await query('ALTER TABLE borrowers ADD COLUMN face_photo_path VARCHAR(500) NULL AFTER upi_id');
  }
  if (!existingBrwCols.has('face_scan_verified')) {
    await query('ALTER TABLE borrowers ADD COLUMN face_scan_verified TINYINT(1) NOT NULL DEFAULT 0 AFTER face_photo_path');
  }
  if (!existingBrwCols.has('face_scanned_at')) {
    await query('ALTER TABLE borrowers ADD COLUMN face_scanned_at DATETIME NULL AFTER face_scan_verified');
  }
  if (!existingBrwCols.has('face_match_status')) {
    await query("ALTER TABLE borrowers ADD COLUMN face_match_status ENUM('Not Checked','Matched','Needs Review','Mismatch','No ID Face') NOT NULL DEFAULT 'Not Checked' AFTER face_scanned_at");
  }
  if (!existingBrwCols.has('face_match_score')) {
    await query('ALTER TABLE borrowers ADD COLUMN face_match_score DECIMAL(5,2) NULL AFTER face_match_status');
  }
  if (!existingBrwCols.has('face_match_details')) {
    await query('ALTER TABLE borrowers ADD COLUMN face_match_details JSON NULL AFTER face_match_score');
  }
  if (!existingBrwCols.has('face_matched_at')) {
    await query('ALTER TABLE borrowers ADD COLUMN face_matched_at DATETIME NULL AFTER face_match_details');
  }
}

if (require.main === module) {
  ensureOnlinePaymentSchema()
    .then(() => {
      console.log('Online Payment & AutoPay schema migration complete.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err.message);
      process.exit(1);
    });
}

module.exports = { ensureOnlinePaymentSchema };
