const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { query, withTransaction } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { generateBorrowerCode } = require('../utils/generateLoanId');
const { logAudit } = require('../utils/auditLogger');
const { getJwtSecret, getClientIp, isLoopbackIp, normalizeIdNumber } = require('../utils/securityConfig');
const securityService = require('../services/securityService');
const { verifyUploadedFileSignature } = require('../middleware/uploadMiddleware');
const faceMatchService = require('../services/faceMatchService');
const {
  sanitizeString,
  isValidEmail,
  isDisposableEmail,
  validateStrongPassword,
  validateIdNumber,
  isValidPhone,
  normalizePhone,
  requireFields,
  assertNonNegativeNumber,
} = require('../utils/validator');

function signToken(payload) {
  const secret = getJwtSecret();
  const expiresIn = process.env.JWT_EXPIRES_IN || '12h';
  const jti = crypto.randomBytes(12).toString('hex');
  return jwt.sign({ ...payload, jti }, secret, { expiresIn });
}

function unlinkSafe(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

// POST /api/auth/register (Borrower public registration ONLY - no public lender registration)
const registerBorrower = asyncHandler(async (req, res) => {
  requireFields(req.body, [
    'full_name', 'dob', 'mobile', 'email', 'password',
    'residential_address', 'occupation', 'monthly_income',
    'id_type', 'id_number', 'emergency_contact_name', 'emergency_contact_phone',
  ]);

  const fullName = sanitizeString(req.body.full_name, 140);
  const dob = sanitizeString(req.body.dob, 20);
  const rawMobile = sanitizeString(req.body.mobile, 24);
  const email = sanitizeString(req.body.email, 160).toLowerCase();
  const password = String(req.body.password);
  const address = sanitizeString(req.body.residential_address, 600);
  const occupation = sanitizeString(req.body.occupation, 120);
  const monthlyIncome = assertNonNegativeNumber(req.body.monthly_income, 'Monthly income');
  const idType = sanitizeString(req.body.id_type, 40);
  const idNumber = sanitizeString(req.body.id_number, 64);
  const ecName = sanitizeString(req.body.emergency_contact_name, 120);
  const rawEcPhone = sanitizeString(req.body.emergency_contact_phone, 24);
  const ecRelation = sanitizeString(req.body.emergency_contact_relation || 'Family', 60);

  if (!isValidEmail(email)) {
    unlinkSafe(req.file?.path);
    throw new AppError('Please provide a valid email address.', 400);
  }
  if (isDisposableEmail(email)) {
    unlinkSafe(req.file?.path);
    securityService.logSecurityEvent({
      eventType: 'DISPOSABLE_EMAIL_BLOCKED',
      severity: 'medium',
      actorRole: 'anonymous',
      identifier: email,
      req,
    }).catch(() => {});
    throw new AppError('Temporary or disposable email addresses are not permitted for lending accounts.', 400);
  }
  if (!isValidPhone(rawMobile) || !isValidPhone(rawEcPhone)) {
    unlinkSafe(req.file?.path);
    throw new AppError('Please provide valid 10-15 digit phone numbers.', 400);
  }
  const mobile = normalizePhone(rawMobile);
  const ecPhone = normalizePhone(rawEcPhone);
  const pwCheck = validateStrongPassword(password);
  if (!pwCheck.valid) {
    unlinkSafe(req.file?.path);
    throw new AppError(pwCheck.message, 400);
  }
  const idCheck = validateIdNumber(idType, idNumber);
  if (!idCheck.valid) {
    unlinkSafe(req.file?.path);
    throw new AppError(idCheck.message, 400);
  }
  const normalizedId = idCheck.normalized || normalizeIdNumber(idNumber);

  const existing = await query(
    'SELECT id FROM borrowers WHERE email = ? OR mobile = ? LIMIT 1',
    [email, mobile]
  );
  if (existing.length > 0) {
    unlinkSafe(req.file?.path);
    throw new AppError('A borrower account with this email or mobile number already exists.', 409);
  }

  // Block duplicate government ID numbers across borrower accounts (anti-fake-account protection)
  const dupIdRows = await query(
    "SELECT id, borrower_code FROM borrowers WHERE UPPER(REPLACE(REPLACE(REPLACE(id_number, ' ', ''), '-', ''), '_', '')) = ? LIMIT 1",
    [normalizedId]
  );
  if (dupIdRows.length > 0) {
    unlinkSafe(req.file?.path);
    securityService.logSecurityEvent({
      eventType: 'DUPLICATE_ID_ATTEMPT',
      severity: 'high',
      actorRole: 'anonymous',
      identifier: email,
      req,
      details: { id_type: idType, existing_borrower_code: dupIdRows[0].borrower_code },
    }).catch(() => {});
    throw new AppError('An account with this government ID number is already registered.', 409);
  }

  const regIp = getClientIp(req);
  let kycRiskFlag = 0;
  let kycRiskReason = null;
  if (!isLoopbackIp(regIp)) {
    const sameIpRows = await query(
      'SELECT COUNT(*) AS cnt FROM borrowers WHERE registration_ip = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)',
      [regIp]
    ).catch(() => [{ cnt: 0 }]);
    const sameIpCount = Number(sameIpRows[0]?.cnt || 0);
    if (sameIpCount >= 2) {
      kycRiskFlag = 1;
      kycRiskReason = `Multiple accounts (${sameIpCount + 1}) registered from the same IP address within 30 days.`;
      securityService.logSecurityEvent({
        eventType: 'SAME_IP_MULTI_ACCOUNT',
        severity: 'high',
        actorRole: 'anonymous',
        identifier: email,
        ipAddress: regIp,
        req,
        details: { prior_accounts_from_ip: sameIpCount },
      }).catch(() => {});
    }
  }

  let selfieConfidence = null;
  if (req.file) {
    const sigCheck = verifyUploadedFileSignature(req.file.path, req.file.mimetype);
    if (!sigCheck.valid) {
      unlinkSafe(req.file.path);
      securityService.logSecurityEvent({
        eventType: 'INVALID_FILE_SIGNATURE',
        severity: 'high',
        actorRole: 'anonymous',
        identifier: email,
        req,
        details: { context: 'register_selfie', reason: sigCheck.reason, mime: req.file.mimetype },
      }).catch(() => {});
      throw new AppError(sigCheck.reason, 400);
    }
    const faceCheck = await faceMatchService.verifySelfiePresence(req.file.path, req.file.mimetype);
    if (!faceCheck.valid) {
      unlinkSafe(req.file.path);
      throw new AppError(faceCheck.reason, 400);
    }
    selfieConfidence = faceCheck.confidence;
  }

  const borrowerCode = await generateBorrowerCode();
  const passwordHash = await bcrypt.hash(password, 12);
  const facePhotoPath = req.file ? req.file.path : null;
  const faceScanVerified = facePhotoPath ? 1 : 0;
  const faceScannedAt = facePhotoPath ? new Date() : null;

  const created = await withTransaction(async (conn) => {
    const [result] = await conn.execute(
      `INSERT INTO borrowers (
        borrower_code, full_name, dob, mobile, email, password_hash,
        residential_address, occupation, monthly_income, id_type, id_number,
        emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
        face_photo_path, face_scan_verified, face_scanned_at,
        registration_ip, last_login_ip, kyc_risk_flag, kyc_risk_reason, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
      [
        borrowerCode, fullName, dob, mobile, email, passwordHash,
        address, occupation, monthlyIncome, idType, normalizedId,
        ecName, ecPhone, ecRelation,
        facePhotoPath, faceScanVerified, faceScannedAt,
        regIp, regIp, kycRiskFlag, kycRiskReason,
      ]
    );
    await logAudit({
      actorRole: 'borrower',
      actorId: result.insertId,
      action: 'BORROWER_REGISTERED',
      entityType: 'borrower',
      entityId: result.insertId,
      details: {
        borrower_code: borrowerCode,
        email,
        face_scan_verified: Boolean(faceScanVerified),
        selfie_confidence: selfieConfidence,
        kyc_risk_flag: Boolean(kycRiskFlag),
      },
      req,
    }, conn);
    return result.insertId;
  });

  const token = signToken({ id: created, role: 'borrower', email, tv: 0 });
  securityService.recordIpHit(req, { authSuccess: true, actorRole: 'borrower', actorId: created, accountKey: email });

  const notificationService = require('../services/notificationService');
  await notificationService.createNotification({
    recipientRole: 'borrower',
    recipientId: created,
    type: 'system',
    title: `Welcome to GVN Finance (${borrowerCode})`,
    message: `Hello ${fullName},\n\nYour borrower account (${borrowerCode}) has been created successfully. You can now submit loan requests, upload collateral & KYC documents, and track repayments online.`,
    emailTo: email,
    sendEmail: true,
  });

  res.status(201).json({
    success: true,
    message: 'Registration successful. Welcome to GVN Finance.',
    token,
    user: {
      id: created,
      role: 'borrower',
      borrower_code: borrowerCode,
      full_name: fullName,
      email,
      mobile,
    },
  });
});

// POST /api/auth/login/borrower
const loginBorrower = asyncHandler(async (req, res) => {
  requireFields(req.body, ['identifier', 'password']);
  const identifier = sanitizeString(req.body.identifier, 160).toLowerCase();
  const password = String(req.body.password);

  const normalizedPhone = normalizePhone(req.body.identifier);
  const rows = await query(
    'SELECT * FROM borrowers WHERE LOWER(email) = ? OR mobile = ? OR REPLACE(mobile, " ", "") = ? LIMIT 1',
    [identifier, sanitizeString(req.body.identifier, 24), normalizedPhone]
  );
  if (rows.length === 0) {
    await securityService.recordFailedLogin('borrowers', null, identifier, req, 'borrower');
    throw new AppError('Invalid credentials.', 401);
  }

  const borrower = rows[0];
  if (borrower.status === 'blocked') {
    await securityService.recordFailedLogin('borrowers', borrower.id, identifier, req, 'borrower');
    throw new AppError('Your account is suspended. Please contact the lender.', 403);
  }
  if (borrower.locked_until && new Date(borrower.locked_until).getTime() > Date.now()) {
    const minsLeft = Math.max(1, Math.ceil((new Date(borrower.locked_until).getTime() - Date.now()) / 60000));
    throw new AppError(`Account temporarily locked due to repeated failed attempts. Try again in ${minsLeft} minute(s).`, 423);
  }

  const valid = await bcrypt.compare(password, borrower.password_hash);
  if (!valid) {
    const failInfo = await securityService.recordFailedLogin('borrowers', borrower.id, identifier, req, 'borrower');
    if (failInfo.locked) {
      throw new AppError('Account temporarily locked for 15 minutes after repeated failed sign-in attempts.', 423);
    }
    throw new AppError('Invalid credentials.', 401);
  }

  await securityService.recordSuccessfulLogin('borrowers', borrower, req, 'borrower');
  await logAudit({
    actorRole: 'borrower',
    actorId: borrower.id,
    action: 'BORROWER_LOGIN',
    entityType: 'borrower',
    entityId: borrower.id,
    req,
  });

  const token = signToken({
    id: borrower.id,
    role: 'borrower',
    email: borrower.email,
    tv: Number(borrower.token_version || 0),
  });

  res.json({
    success: true,
    token,
    user: {
      id: borrower.id,
      role: 'borrower',
      borrower_code: borrower.borrower_code,
      full_name: borrower.full_name,
      email: borrower.email,
      mobile: borrower.mobile,
      status: borrower.status,
    },
  });
});

// POST /api/auth/login/lender (Single authorized lender/owner login)
const loginLender = asyncHandler(async (req, res) => {
  requireFields(req.body, ['email', 'password']);
  const email = sanitizeString(req.body.email, 160).toLowerCase();
  const password = String(req.body.password);

  const rows = await query('SELECT * FROM admins WHERE LOWER(email) = ? LIMIT 1', [email]);
  if (rows.length === 0) {
    await securityService.recordFailedLogin('admins', null, email, req, 'admin');
    throw new AppError('Invalid lender credentials.', 401);
  }

  const admin = rows[0];
  if (admin.locked_until && new Date(admin.locked_until).getTime() > Date.now()) {
    const minsLeft = Math.max(1, Math.ceil((new Date(admin.locked_until).getTime() - Date.now()) / 60000));
    throw new AppError(`Lender account temporarily locked due to repeated failed attempts. Try again in ${minsLeft} minute(s).`, 423);
  }

  const valid = await bcrypt.compare(password, admin.password_hash);
  if (!valid) {
    const failInfo = await securityService.recordFailedLogin('admins', admin.id, email, req, 'admin');
    if (failInfo.locked) {
      throw new AppError('Lender account temporarily locked for 15 minutes after repeated failed attempts.', 423);
    }
    throw new AppError('Invalid lender credentials.', 401);
  }

  await securityService.recordSuccessfulLogin('admins', admin, req, 'admin');
  await logAudit({
    actorRole: 'admin',
    actorId: admin.id,
    action: 'LENDER_LOGIN',
    entityType: 'admin',
    entityId: admin.id,
    req,
  });

  const token = signToken({
    id: admin.id,
    role: 'admin',
    email: admin.email,
    tv: Number(admin.token_version || 0),
  });

  res.json({
    success: true,
    token,
    user: {
      id: admin.id,
      role: 'admin',
      full_name: admin.full_name,
      email: admin.email,
      phone: admin.phone,
      business_name: admin.business_name,
    },
  });
});

// GET /api/auth/me
const getCurrentUser = asyncHandler(async (req, res) => {
  if (req.user.role === 'admin') {
    const [admin] = await query(
      `SELECT id, full_name, email, phone, business_name, reminder_hour, reminder_minute,
              timezone, email_reminders_enabled, daily_digest_enabled, default_interest_rate, last_login_at
       FROM admins WHERE id = ?`,
      [req.user.id]
    );
    return res.json({ success: true, user: { ...admin, role: 'admin' } });
  }

  const [borrower] = await query(
    `SELECT id, borrower_code, full_name, dob, mobile, email, residential_address,
            occupation, monthly_income, id_type, id_number,
            emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
            bank_account_holder, bank_account_number, bank_ifsc, bank_name, upi_id,
            face_scan_verified, face_scanned_at,
            CASE WHEN face_photo_path IS NOT NULL THEN 1 ELSE 0 END AS has_face_photo,
            status, last_login_at, created_at
     FROM borrowers WHERE id = ?`,
    [req.user.id]
  );
  return res.json({ success: true, user: { ...borrower, role: 'borrower' } });
});

// POST /api/auth/forgot-password
const requestPasswordReset = asyncHandler(async (req, res) => {
  requireFields(req.body, ['email', 'role']);
  const email = sanitizeString(req.body.email, 160).toLowerCase();
  const role = req.body.role === 'admin' ? 'admin' : 'borrower';
  const table = role === 'admin' ? 'admins' : 'borrowers';

  const rows = await query(`SELECT id, full_name, email FROM ${table} WHERE LOWER(email) = ? LIMIT 1`, [email]);
  // Always return uniform response to avoid user enumeration
  if (rows.length > 0) {
    const rawToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    await query(
      `UPDATE ${table} SET reset_token_hash = ?, reset_token_expires_at = DATE_ADD(NOW(), INTERVAL 30 MINUTE) WHERE id = ?`,
      [tokenHash, rows[0].id]
    );
    const notificationService = require('../services/notificationService');
    await notificationService.sendEmailSafe({
      to: rows[0].email,
      subject: 'GVN Finance Password Reset Instructions',
      title: 'Password Reset Request',
      category: 'SECURITY',
      highlightCode: rawToken,
      text: `Hello ${rows[0].full_name},\n\nUse this secure reset token within 30 minutes to set a new password:\n\n${rawToken}\n\nIf you did not request this, please ignore this email.`,
    });
  }

  res.json({
    success: true,
    message: 'If an account matches that email address, password reset instructions have been issued.',
  });
});

// POST /api/auth/reset-password
const resetPassword = asyncHandler(async (req, res) => {
  requireFields(req.body, ['token', 'new_password', 'role']);
  const rawToken = sanitizeString(req.body.token, 128);
  const newPassword = String(req.body.new_password);
  const role = req.body.role === 'admin' ? 'admin' : 'borrower';
  const table = role === 'admin' ? 'admins' : 'borrowers';

  const pwCheck = validateStrongPassword(newPassword);
  if (!pwCheck.valid) {
    throw new AppError(pwCheck.message, 400);
  }

  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const rows = await query(
    `SELECT id FROM ${table} WHERE reset_token_hash = ? AND reset_token_expires_at > NOW() LIMIT 1`,
    [tokenHash]
  );

  if (rows.length === 0) {
    throw new AppError('Invalid or expired password reset token.', 400);
  }

  const passwordHash = await bcrypt.hash(newPassword, 12);
  await query(
    `UPDATE ${table}
     SET password_hash = ?, reset_token_hash = NULL, reset_token_expires_at = NULL,
         token_version = token_version + 1, failed_login_attempts = 0, locked_until = NULL
     WHERE id = ?`,
    [passwordHash, rows[0].id]
  );

  await logAudit({
    actorRole: role,
    actorId: rows[0].id,
    action: 'PASSWORD_RESET',
    entityType: role,
    entityId: rows[0].id,
    req,
  });

  res.json({ success: true, message: 'Password updated successfully. You can now log in.' });
});

// PUT /api/auth/settings (Lender settings)
const updateLenderSettings = asyncHandler(async (req, res) => {
  const {
    full_name, phone, business_name, reminder_hour, reminder_minute,
    timezone, email_reminders_enabled, daily_digest_enabled, default_interest_rate,
  } = req.body;

  const hour = reminder_hour !== undefined ? Math.min(Math.max(Number(reminder_hour), 0), 23) : undefined;
  const minute = reminder_minute !== undefined ? Math.min(Math.max(Number(reminder_minute), 0), 59) : undefined;

  await query(
    `UPDATE admins SET
      full_name = COALESCE(?, full_name),
      phone = COALESCE(?, phone),
      business_name = COALESCE(?, business_name),
      reminder_hour = COALESCE(?, reminder_hour),
      reminder_minute = COALESCE(?, reminder_minute),
      timezone = COALESCE(?, timezone),
      email_reminders_enabled = COALESCE(?, email_reminders_enabled),
      daily_digest_enabled = COALESCE(?, daily_digest_enabled),
      default_interest_rate = COALESCE(?, default_interest_rate)
     WHERE id = ?`,
    [
      full_name ? sanitizeString(full_name, 120) : null,
      phone ? sanitizeString(phone, 24) : null,
      business_name ? sanitizeString(business_name, 160) : null,
      hour !== undefined && Number.isFinite(hour) ? hour : null,
      minute !== undefined && Number.isFinite(minute) ? minute : null,
      timezone ? sanitizeString(timezone, 64) : null,
      email_reminders_enabled !== undefined ? (email_reminders_enabled ? 1 : 0) : null,
      daily_digest_enabled !== undefined ? (daily_digest_enabled ? 1 : 0) : null,
      default_interest_rate !== undefined ? Number(default_interest_rate) : null,
      req.user.id,
    ]
  );

  // Reschedule cron if timing changed
  const reminderJob = require('../jobs/reminderJob');
  await reminderJob.rescheduleFromSettings();

  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'UPDATE_LENDER_SETTINGS',
    entityType: 'admin',
    entityId: req.user.id,
    details: { reminder_hour: hour, reminder_minute: minute, timezone },
    req,
  });

  res.json({ success: true, message: 'Lender settings updated successfully.' });
});

// GET /api/auth/email-status (Admin only)
const getEmailStatusHandler = asyncHandler(async (req, res) => {
  const notificationService = require('../services/notificationService');
  const status = await notificationService.verifyEmailConnection();
  res.json({ success: true, email: status });
});

// POST /api/auth/test-email (Admin only)
const sendTestEmailHandler = asyncHandler(async (req, res) => {
  const notificationService = require('../services/notificationService');
  const targetEmail = sanitizeString(req.body?.to || req.user.email || '', 160).toLowerCase();
  if (!isValidEmail(targetEmail)) {
    throw new AppError('Please provide a valid recipient email address.', 400);
  }
  const result = await notificationService.sendTestEmail({
    to: targetEmail,
    recipientName: req.user.full_name || 'Lender',
  });
  res.json({
    success: true,
    message: `Test email sent successfully to ${targetEmail} (Message ID: ${result.messageId}).`,
    result,
  });
});

// POST /api/auth/logout (Server-side JWT session revocation)
const logoutHandler = asyncHandler(async (req, res) => {
  const table = req.user.role === 'admin' ? 'admins' : 'borrowers';
  await query(`UPDATE ${table} SET token_version = token_version + 1 WHERE id = ?`, [req.user.id]);
  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'SESSION_LOGOUT',
    entityType: req.user.role,
    entityId: req.user.id,
    req,
  });
  await securityService.logSecurityEvent({
    eventType: 'TOKEN_REVOKED',
    severity: 'low',
    actorRole: req.user.role,
    actorId: req.user.id,
    identifier: req.user.email,
    req,
    details: { reason: 'user_logout' },
  });
  res.json({ success: true, message: 'Signed out and active sessions revoked.' });
});

module.exports = {
  registerBorrower,
  loginBorrower,
  loginLender,
  logoutHandler,
  getCurrentUser,
  requestPasswordReset,
  resetPassword,
  updateLenderSettings,
  getEmailStatusHandler,
  sendTestEmailHandler,
};
