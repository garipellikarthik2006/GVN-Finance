const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const qrcode = require('qrcode');
const { query, withTransaction } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const {
  setSessionCookie,
  setRefreshCookie,
  clearSessionCookie,
  parseCookies,
  REFRESH_COOKIE_NAME,
} = require('../middleware/authMiddleware');
const { generateBorrowerCode } = require('../utils/generateLoanId');
const { logAudit } = require('../utils/auditLogger');
const { getJwtSecret, getClientIp, isLoopbackIp, normalizeIdNumber } = require('../utils/securityConfig');
const { verifyAadhaarProfileMatch } = require('../utils/aadhaarVerifier');
const {
  encryptField,
  decryptFieldSafe,
  decryptBorrowerRow,
  blindIndex,
  generateTotpSecret,
  verifyTotpCode,
  buildOtpAuthUri,
  generateRecoveryCodes,
  consumeRecoveryCode,
} = require('../utils/cryptoVault');
const { checkRegistrationBlacklist } = require('../services/blacklistService');
const securityService = require('../services/securityService');
const verificationService = require('../services/verificationService');
const { runHeavyJob } = require('../services/heavyJobRunner');
const { verifyUploadedFileSignature, PRIVATE_UPLOAD_DIR } = require('../middleware/uploadMiddleware');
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
  const expiresIn = process.env.JWT_ACCESS_EXPIRES_IN || '20m';
  const jti = crypto.randomBytes(12).toString('hex');
  return jwt.sign({ ...payload, jti }, secret, { expiresIn });
}

function hashRefreshToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

async function issueRefreshCookie(res, req, { id, role, familyId = null }) {
  const rawRefresh = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashRefreshToken(rawRefresh);
  const fam = familyId || crypto.randomUUID();
  const days = Math.max(1, Number(process.env.JWT_REFRESH_DAYS || 7));
  const ip = getClientIp(req);
  const ua = req ? String(req.headers?.['user-agent'] || '').slice(0, 255) : null;
  await query(
    `INSERT INTO refresh_tokens (token_hash, family_id, user_role, user_id, expires_at, ip_address, user_agent)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY), ?, ?)`,
    [tokenHash, fam, role, id, days, ip, ua]
  ).catch((err) => console.warn('[Auth] refresh token insert skipped:', err.message));
  setRefreshCookie(res, rawRefresh, req);
  return { tokenHash, familyId: fam };
}

async function revokeAllRefreshTokens(role, userId) {
  await query(
    'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_role = ? AND user_id = ? AND revoked_at IS NULL',
    [role, userId]
  ).catch(() => {});
}

function unlinkSafe(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
}

function hashOtp(verificationToken, otp) {
  return crypto.createHash('sha256').update(`${verificationToken}:${String(otp).trim()}`).digest('hex');
}

function maskEmailAddress(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 1) return s ? '***' : '';
  return `${s.slice(0, 2)}${'*'.repeat(Math.min(Math.max(at - 2, 2), 6))}${s.slice(at)}`;
}

// POST /api/auth/register (Direct bypass disabled — requires Aadhaar + Email OTP verification)
const registerBorrower = asyncHandler(async (req, res) => {
  unlinkSafe(req.file?.path);
  if (req.files) {
    Object.values(req.files).flat().forEach((f) => unlinkSafe(f?.path));
  }
  securityService.logSecurityEvent({
    eventType: 'REGISTER_BYPASS_ATTEMPT',
    severity: 'high',
    actorRole: 'anonymous',
    identifier: sanitizeString(req.body?.email || '', 160).toLowerCase() || null,
    req,
  }).catch(() => {});
  throw new AppError(
    'Direct registration is disabled. Please upload your Aadhaar card and complete Email OTP verification via the registration form.',
    400,
    { requires_aadhaar_otp: true }
  );
});

// POST /api/auth/register/verify-aadhaar (Step 1: Verify Aadhaar card, profile match, tamper & selfie, then send Email OTP)
const verifyAadhaarAndSendOtp = asyncHandler(async (req, res) => {
  const aadhaarFile = req.files?.aadhaar_document?.[0] || null;
  const faceFile = req.files?.face_photo?.[0] || null;
  const cleanupFiles = () => {
    unlinkSafe(aadhaarFile?.path);
    unlinkSafe(faceFile?.path);
  };

  try {
    requireFields(req.body, [
      'full_name', 'dob', 'mobile', 'email', 'password',
      'residential_address', 'occupation', 'monthly_income',
      'id_number', 'emergency_contact_name', 'emergency_contact_phone',
    ]);

    if (!aadhaarFile) {
      cleanupFiles();
      throw new AppError('Please upload your Aadhaar card (PDF, JPG, PNG, or WEBP) to register.', 400);
    }

    const fullName = sanitizeString(req.body.full_name, 140);
    const dob = sanitizeString(req.body.dob, 20);
    const rawMobile = sanitizeString(req.body.mobile, 24);
    const email = sanitizeString(req.body.email, 160).toLowerCase();
    const password = String(req.body.password);
    const address = sanitizeString(req.body.residential_address, 600);
    const occupation = sanitizeString(req.body.occupation, 120);
    const monthlyIncome = assertNonNegativeNumber(req.body.monthly_income, 'Monthly income');
    const idType = 'aadhaar';
    const rawIdNumber = sanitizeString(req.body.id_number, 64);
    const ecName = sanitizeString(req.body.emergency_contact_name, 120);
    const rawEcPhone = sanitizeString(req.body.emergency_contact_phone, 24);
    const ecRelation = sanitizeString(req.body.emergency_contact_relation || 'Family', 60);

    if (!isValidEmail(email)) {
      cleanupFiles();
      throw new AppError('Please provide a valid email address.', 400);
    }
    if (isDisposableEmail(email)) {
      cleanupFiles();
      securityService.logSecurityEvent({
        eventType: 'DISPOSABLE_EMAIL_BLOCKED',
        severity: 'medium',
        actorRole: 'anonymous',
        identifier: email,
        req,
      }).catch(() => {});
      throw new AppError('Temporary or disposable email addresses are not permitted.', 400);
    }
    if (!isValidPhone(rawMobile) || !isValidPhone(rawEcPhone)) {
      cleanupFiles();
      throw new AppError('Please provide valid 10-15 digit phone numbers.', 400);
    }
    const mobile = normalizePhone(rawMobile);
    const ecPhone = normalizePhone(rawEcPhone);

    const pwCheck = validateStrongPassword(password);
    if (!pwCheck.valid) {
      cleanupFiles();
      throw new AppError(pwCheck.message, 400);
    }

    const idCheck = validateIdNumber(idType, rawIdNumber);
    if (!idCheck.valid) {
      cleanupFiles();
      throw new AppError(idCheck.message, 400);
    }
    const normalizedId = idCheck.normalized || normalizeIdNumber(rawIdNumber);

    // Verify magic bytes for uploaded Aadhaar & optional selfie
    const docSig = verifyUploadedFileSignature(aadhaarFile.path, aadhaarFile.mimetype);
    if (!docSig.valid) {
      cleanupFiles();
      securityService.logSecurityEvent({
        eventType: 'INVALID_FILE_SIGNATURE',
        severity: 'high',
        actorRole: 'anonymous',
        identifier: email,
        req,
        details: { context: 'register_aadhaar', reason: docSig.reason, mime: aadhaarFile.mimetype },
      }).catch(() => {});
      throw new AppError(`Invalid Aadhaar file: ${docSig.reason}`, 400);
    }

    if (faceFile) {
      const faceSig = verifyUploadedFileSignature(faceFile.path, faceFile.mimetype);
      if (!faceSig.valid) {
        cleanupFiles();
        securityService.logSecurityEvent({
          eventType: 'INVALID_FILE_SIGNATURE',
          severity: 'high',
          actorRole: 'anonymous',
          identifier: email,
          req,
          details: { context: 'register_selfie', reason: faceSig.reason, mime: faceFile.mimetype },
        }).catch(() => {});
        throw new AppError(`Invalid face photo: ${faceSig.reason}`, 400);
      }
    }

    // Check hashed defaulter/fraud blacklist (never stores raw PII)
    const blacklistCheck = await checkRegistrationBlacklist({
      idNumber: normalizedId,
      email,
      mobile,
    });
    if (blacklistCheck.blacklisted) {
      cleanupFiles();
      securityService.logSecurityEvent({
        eventType: 'BLACKLISTED_USER_ATTEMPT',
        severity: 'critical',
        actorRole: 'anonymous',
        identifier: email,
        req,
        details: {
          matched_type: blacklistCheck.match.identifier_type,
          masked_preview: blacklistCheck.match.masked_preview,
          reason: blacklistCheck.match.reason,
        },
      }).catch(() => {});
      throw new AppError(
        'Registration blocked: one or more submitted identifiers match a restricted fraud/defaulter record.',
        403
      );
    }

    // Check duplicate email / mobile / Aadhaar ID number (using HMAC blind index + legacy plaintext fallback)
    const existing = await query(
      'SELECT id FROM borrowers WHERE email = ? OR mobile = ? LIMIT 1',
      [email, mobile]
    );
    if (existing.length > 0) {
      cleanupFiles();
      throw new AppError('A borrower account with this email or mobile number already exists.', 409);
    }
    const idHash = blindIndex(normalizedId, 'id_number');
    const dupIdRows = await query(
      "SELECT id, borrower_code FROM borrowers WHERE id_number_hash = ? OR UPPER(REPLACE(REPLACE(REPLACE(id_number, ' ', ''), '-', ''), '_', '')) = ? LIMIT 1",
      [idHash, normalizedId]
    );
    if (dupIdRows.length > 0) {
      cleanupFiles();
      securityService.logSecurityEvent({
        eventType: 'DUPLICATE_ID_ATTEMPT',
        severity: 'high',
        actorRole: 'anonymous',
        identifier: email,
        req,
        details: { id_type: 'aadhaar', existing_borrower_code: dupIdRows[0].borrower_code },
      }).catch(() => {});
      throw new AppError('An account with this Aadhaar number is already registered.', 409);
    }

    // Duplicate Aadhaar file hash detection (prevents reusing someone else's uploaded card)
    const aadhaarFileHash = verificationService.computeFileHash(aadhaarFile.path);
    const dupFileRows = await query(
      'SELECT id, borrower_id FROM borrower_documents WHERE file_hash = ? LIMIT 1',
      [aadhaarFileHash]
    );
    if (dupFileRows.length > 0) {
      cleanupFiles();
      securityService.logSecurityEvent({
        eventType: 'DUPLICATE_AADHAAR_FILE',
        severity: 'critical',
        actorRole: 'anonymous',
        identifier: email,
        req,
        details: { matched_document_id: dupFileRows[0].id },
      }).catch(() => {});
      throw new AppError('This Aadhaar card file has already been used by another account.', 409);
    }

    // 1. Extract text from Aadhaar card FIRST inside an isolated worker (exits immediately to free WASM RAM)
    const ocrStart = Date.now();
    let ocrText = '';
    let ocrConfidence = null;
    const ocrEnabled = String(process.env.OCR_ENABLED || 'true').toLowerCase() !== 'false';
    const ocrRes = await runHeavyJob(
      'extractRegistrationAadhaarText',
      {
        filePath: aadhaarFile.path,
        mimeType: aadhaarFile.mimetype,
        ocrEnabled,
      },
      { timeoutMs: 40000 }
    );
    ocrText = ocrRes?.text || '';
    ocrConfidence = ocrRes?.confidence ?? null;
    console.log(`[AadhaarVerify] OCR completed in ${Date.now() - ocrStart}ms (chars=${ocrText.length}, conf=${ocrConfidence})`);

    const extractedData = verificationService.extractStructuredFields(ocrText, ocrConfidence);

    // First verify text/checksum/tamper BEFORE spawning TensorFlow/face-api (saves ~220 MB RAM on invalid cards)
    const preVerification = verifyAadhaarProfileMatch({
      ocrText,
      extractedData,
      enteredProfile: {
        full_name: fullName,
        dob,
        id_number: normalizedId,
        email,
      },
      filePath: aadhaarFile.path,
      mimeType: aadhaarFile.mimetype,
      faceMatch: null,
    });

    if (!preVerification.passed) {
      cleanupFiles();
      const eventType = preVerification.tamper_flags?.length
        ? 'AADHAAR_TAMPER_DETECTED'
        : 'AADHAAR_VERIFICATION_FAILED';
      securityService.logSecurityEvent({
        eventType,
        severity: preVerification.tamper_flags?.length ? 'critical' : 'high',
        actorRole: 'anonymous',
        identifier: email,
        req,
        details: {
          failures: preVerification.failures,
          tamper_flags: preVerification.tamper_flags,
          ocr_confidence: preVerification.extracted.ocr_confidence,
        },
      }).catch(() => {});

      throw new AppError(
        `Aadhaar verification failed: ${preVerification.failures[0]}`,
        400,
        { verification: preVerification }
      );
    }

    // 2. Run biometric selfie vs. Aadhaar portrait match in a separate isolated worker (zero overlap with OCR)
    let selfieConfidence = null;
    let faceMatch = null;
    if (faceFile) {
      const faceStart = Date.now();
      try {
        faceMatch = await runHeavyJob(
          'compareSelfieWithIdDocument',
          {
            selfiePath: path.resolve(faceFile.path),
            selfieMime: faceFile.mimetype,
            documentPath: path.resolve(aadhaarFile.path),
            documentMime: aadhaarFile.mimetype,
            documentName: aadhaarFile.originalname.slice(0, 255),
          },
          { timeoutMs: 35000 }
        );
        selfieConfidence = faceMatch?.selfie_confidence ?? null;
        console.log(`[AadhaarVerify] Face match completed in ${Date.now() - faceStart}ms (status=${faceMatch?.status})`);
      } catch (err) {
        console.warn(`[AadhaarVerify] Face match skipped after ${Date.now() - faceStart}ms:`, err.message);
      }
    }

    const verification = faceMatch
      ? verifyAadhaarProfileMatch({
          ocrText,
          extractedData,
          enteredProfile: {
            full_name: fullName,
            dob,
            id_number: normalizedId,
            email,
          },
          filePath: aadhaarFile.path,
          mimeType: aadhaarFile.mimetype,
          faceMatch,
        })
      : preVerification;

    if (!verification.passed) {
      cleanupFiles();
      const eventType = faceMatch?.status === 'Mismatch'
        ? 'AADHAAR_FACE_MISMATCH'
        : 'AADHAAR_VERIFICATION_FAILED';
      securityService.logSecurityEvent({
        eventType,
        severity: 'critical',
        actorRole: 'anonymous',
        identifier: email,
        req,
        details: {
          failures: verification.failures,
          ocr_confidence: verification.extracted.ocr_confidence,
        },
      }).catch(() => {});

      throw new AppError(
        `Aadhaar verification failed: ${verification.failures[0]}`,
        400,
        { verification }
      );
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

    // Expire any older pending sessions for the same email
    await query(
      "UPDATE registration_verifications SET status = 'Expired' WHERE email = ? AND status = 'Pending'",
      [email]
    );

    const passwordHash = await bcrypt.hash(password, 12);
    const verificationToken = crypto.randomBytes(24).toString('hex');
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashOtp(verificationToken, otp);

    const deviceFp = sanitizeString(req.get('x-device-fingerprint') || req.body?.device_fingerprint || '', 64).toLowerCase() || null;
    if (deviceFp) {
      const devCheck = await securityService.trackDeviceFingerprint({ fingerprint: deviceFp, accountKey: email, req });
      if (devCheck.flagged && !kycRiskFlag) {
        kycRiskFlag = 1;
        kycRiskReason = `Device fingerprint linked to ${devCheck.count} accounts (exceeds velocity limit).`;
      }
    }

    let livenessEval = { verified: false, reason: 'Standard photo upload (no active liveness challenge).' };
    if (req.body?.liveness_proof) {
      try {
        const kycProviderService = require('../services/kycProviderService');
        livenessEval = kycProviderService.evaluateLivenessProof(req.body.liveness_proof);
      } catch { /* ignore */ }
    }

    const dpdpConsent = req.body?.consent_dpdp === 'true' || req.body?.consent_dpdp === true || req.body?.consent_dpdp === '1';
    const aadhaarConsent = req.body?.consent_aadhaar === 'true' || req.body?.consent_aadhaar === true || req.body?.consent_aadhaar === '1';
    const termsConsent = req.body?.consent_terms === 'true' || req.body?.consent_terms === true || req.body?.consent_terms === '1';

    const profilePayload = {
      full_name: fullName,
      dob,
      mobile,
      email,
      password_hash: passwordHash,
      residential_address: address,
      occupation,
      monthly_income: monthlyIncome,
      id_type: 'aadhaar',
      id_number: normalizedId,
      emergency_contact_name: ecName,
      emergency_contact_phone: ecPhone,
      emergency_contact_relation: ecRelation,
      registration_ip: regIp,
      kyc_risk_flag: kycRiskFlag,
      kyc_risk_reason: kycRiskReason,
      selfie_confidence: selfieConfidence,
      device_fingerprint: deviceFp,
      liveness_verified: livenessEval.verified ? 1 : 0,
      liveness_details: livenessEval,
      consents: {
        dpdp_privacy: dpdpConsent,
        aadhaar_ekyc: aadhaarConsent,
        terms_fair_practices: termsConsent,
      },
    };

    const fullReport = {
      ...verification,
      ocr_text: ocrText.slice(0, 10000),
      extracted_data: extractedData,
      face_match: faceMatch,
    };

    await query(
      `INSERT INTO registration_verifications (
         verification_token, email, mobile, id_number_norm, otp_hash,
         otp_attempts, otp_expires_at, resend_count, last_sent_at,
         aadhaar_file_path, aadhaar_original_name, aadhaar_mime_type, aadhaar_file_size, aadhaar_file_hash,
         face_photo_path, profile_payload, verification_report, ip_address, status
       ) VALUES (?, ?, ?, ?, ?, 0, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 0, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`,
      [
        verificationToken,
        email,
        mobile,
        normalizedId,
        otpHash,
        aadhaarFile.path,
        aadhaarFile.originalname.slice(0, 255),
        aadhaarFile.mimetype,
        aadhaarFile.size,
        aadhaarFileHash,
        faceFile ? faceFile.path : null,
        JSON.stringify(profilePayload),
        JSON.stringify(fullReport),
        regIp,
      ]
    );

    const notificationService = require('../services/notificationService');
    const emailRes = await notificationService.sendEmailSafe({
      to: email,
      subject: 'GVN Finance — Email Verification OTP (Aadhaar Registration)',
      title: 'Verify Your Email Address',
      category: 'KYC OTP',
      highlightCode: otp,
      text: `Hello ${fullName},\n\nYour Aadhaar card details passed initial verification for GVN Finance.\n\nEnter this 6-digit OTP within 10 minutes to complete your account registration:\n\n${otp}\n\nNever share this OTP with anyone. If you did not request this, ignore this email.`,
    });

    await securityService.logSecurityEvent({
      eventType: 'AADHAAR_OTP_SENT',
      severity: 'low',
      actorRole: 'anonymous',
      identifier: email,
      req,
      details: {
        email_delivered: Boolean(emailRes.delivered),
        email_check_status: verification.checks.find((c) => c.key === 'email_check')?.status,
        has_face_match: Boolean(faceMatch),
      },
    });

    return res.json({
      success: true,
      verification_token: verificationToken,
      expires_in_seconds: 600,
      email_masked: maskEmailAddress(email),
      email_delivered: Boolean(emailRes.delivered),
      email_fallback: Boolean(emailRes.fallback),
      verification,
      message: emailRes.delivered
        ? `Aadhaar verified! A 6-digit OTP has been sent to ${maskEmailAddress(email)}.`
        : `Aadhaar verified! SMTP is not configured in dev mode — check the server console for the 6-digit OTP sent for ${maskEmailAddress(email)}.`,
    });
  } catch (err) {
    if (!(err instanceof AppError)) cleanupFiles();
    throw err;
  }
});

// POST /api/auth/register/resend-otp
const resendRegistrationOtp = asyncHandler(async (req, res) => {
  requireFields(req.body, ['verification_token']);
  const token = sanitizeString(req.body.verification_token, 64);

  const rows = await query(
    `SELECT *,
            TIMESTAMPDIFF(SECOND, last_sent_at, NOW()) AS seconds_since_last
     FROM registration_verifications
     WHERE verification_token = ?
     LIMIT 1`,
    [token]
  );
  if (rows.length === 0) {
    throw new AppError('Registration verification session not found. Please verify your Aadhaar card again.', 404);
  }
  const session = rows[0];
  if (session.status === 'Verified') {
    throw new AppError('This account has already been verified. Please sign in.', 409);
  }
  if (session.status === 'Locked') {
    throw new AppError('Verification session is locked due to too many invalid attempts. Please verify your Aadhaar card again.', 423);
  }
  if (session.status !== 'Pending') {
    throw new AppError('This verification session has expired. Please verify your Aadhaar card again.', 400);
  }

  if (Number(session.resend_count) >= 3) {
    throw new AppError('Maximum OTP resend limit reached (3). Please start a new Aadhaar verification.', 429);
  }
  const secondsSinceLast = Math.max(0, Number(session.seconds_since_last || 0));
  if (secondsSinceLast < 45) {
    throw new AppError(`Please wait ${Math.ceil(45 - secondsSinceLast)} second(s) before requesting a new OTP.`, 429);
  }

  const profile = typeof session.profile_payload === 'string'
    ? JSON.parse(session.profile_payload)
    : session.profile_payload;
  const otp = String(crypto.randomInt(100000, 1000000));
  const otpHash = hashOtp(token, otp);

  await query(
    `UPDATE registration_verifications
     SET otp_hash = ?, otp_attempts = 0, otp_expires_at = DATE_ADD(NOW(), INTERVAL 10 MINUTE),
         resend_count = resend_count + 1, last_sent_at = NOW()
     WHERE id = ?`,
    [otpHash, session.id]
  );

  const notificationService = require('../services/notificationService');
  const emailRes = await notificationService.sendEmailSafe({
    to: session.email,
    subject: 'GVN Finance — New Email Verification OTP',
    title: 'Your New Verification OTP',
    category: 'KYC OTP',
    highlightCode: otp,
    text: `Hello ${profile.full_name},\n\nYour new 6-digit registration OTP is:\n\n${otp}\n\nThis code expires in 10 minutes. Never share it with anyone.`,
  });

  res.json({
    success: true,
    expires_in_seconds: 600,
    email_masked: maskEmailAddress(session.email),
    email_delivered: Boolean(emailRes.delivered),
    email_fallback: Boolean(emailRes.fallback),
    message: emailRes.delivered
      ? `A new 6-digit OTP has been sent to ${maskEmailAddress(session.email)}.`
      : 'SMTP not configured in dev mode — check server console for the new 6-digit OTP.',
  });
});

// POST /api/auth/register/confirm-otp (Step 2: Verify Email OTP and create verified borrower account)
const confirmRegistrationOtp = asyncHandler(async (req, res) => {
  requireFields(req.body, ['verification_token', 'otp']);
  const token = sanitizeString(req.body.verification_token, 64);
  const otp = String(req.body.otp || '').replace(/\s+/g, '');

  if (!/^\d{6}$/.test(otp)) {
    throw new AppError('Please enter a valid 6-digit numeric OTP.', 400);
  }

  const rows = await query(
    `SELECT *,
            (otp_expires_at <= NOW()) AS is_expired
     FROM registration_verifications
     WHERE verification_token = ?
     LIMIT 1`,
    [token]
  );
  if (rows.length === 0) {
    throw new AppError('Verification session not found. Please verify your Aadhaar card again.', 404);
  }
  const session = rows[0];

  if (session.status === 'Verified') {
    throw new AppError('This account is already verified and created. Please sign in.', 409);
  }
  if (session.status === 'Locked') {
    throw new AppError('Too many invalid OTP attempts. This verification session is locked — please verify Aadhaar again.', 423);
  }
  if (session.status !== 'Pending' || Number(session.is_expired) === 1) {
    if (session.status === 'Pending') {
      await query("UPDATE registration_verifications SET status = 'Expired' WHERE id = ?", [session.id]);
      unlinkSafe(session.aadhaar_file_path);
      unlinkSafe(session.face_photo_path);
    }
    throw new AppError('OTP has expired. Please restart Aadhaar verification to receive a fresh OTP.', 400);
  }

  if (Number(session.otp_attempts) >= 5) {
    await query("UPDATE registration_verifications SET status = 'Locked' WHERE id = ?", [session.id]);
    unlinkSafe(session.aadhaar_file_path);
    unlinkSafe(session.face_photo_path);
    throw new AppError('Too many invalid OTP attempts. This verification session is locked.', 423);
  }

  const candidateHash = Buffer.from(hashOtp(token, otp), 'hex');
  const storedHash = Buffer.from(String(session.otp_hash || ''), 'hex');
  const otpValid = candidateHash.length === storedHash.length && crypto.timingSafeEqual(candidateHash, storedHash);

  if (!otpValid) {
    const nextAttempts = Number(session.otp_attempts) + 1;
    const lockedNow = nextAttempts >= 5;
    await query(
      `UPDATE registration_verifications
       SET otp_attempts = ?, status = ?
       WHERE id = ?`,
      [nextAttempts, lockedNow ? 'Locked' : 'Pending', session.id]
    );
    if (lockedNow) {
      unlinkSafe(session.aadhaar_file_path);
      unlinkSafe(session.face_photo_path);
      await securityService.logSecurityEvent({
        eventType: 'REGISTRATION_OTP_LOCKED',
        severity: 'high',
        actorRole: 'anonymous',
        identifier: session.email,
        req,
        details: { attempts: nextAttempts },
      });
      throw new AppError('Maximum OTP attempts exceeded. Verification session locked — please verify Aadhaar again.', 423);
    }
    throw new AppError(`Invalid OTP. ${5 - nextAttempts} attempt(s) remaining.`, 400);
  }

  const profile = typeof session.profile_payload === 'string'
    ? JSON.parse(session.profile_payload)
    : session.profile_payload;
  const report = typeof session.verification_report === 'string'
    ? JSON.parse(session.verification_report)
    : session.verification_report;

  const blacklistCheck = await checkRegistrationBlacklist({
    idNumber: session.id_number_norm,
    email: session.email,
    mobile: session.mobile,
  });
  if (blacklistCheck.blacklisted) {
    await query("UPDATE registration_verifications SET status = 'Expired' WHERE id = ?", [session.id]);
    unlinkSafe(session.aadhaar_file_path);
    unlinkSafe(session.face_photo_path);
    securityService.logSecurityEvent({
      eventType: 'BLACKLISTED_USER_ATTEMPT',
      severity: 'critical',
      actorRole: 'anonymous',
      identifier: session.email,
      req,
      details: { matched_type: blacklistCheck.match.identifier_type, stage: 'confirm_otp' },
    }).catch(() => {});
    throw new AppError('Registration blocked: submitted identifier matches a restricted fraud/defaulter record.', 403);
  }

  const idHash = blindIndex(normalizeIdNumber(session.id_number_norm), 'id_number');
  const existing = await query(
    `SELECT id FROM borrowers
     WHERE email = ? OR mobile = ? OR id_number_hash = ? OR UPPER(REPLACE(REPLACE(REPLACE(id_number, ' ', ''), '-', ''), '_', '')) = ?
     LIMIT 1`,
    [session.email, session.mobile, idHash, session.id_number_norm]
  );
  if (existing.length > 0) {
    await query("UPDATE registration_verifications SET status = 'Expired' WHERE id = ?", [session.id]);
    unlinkSafe(session.aadhaar_file_path);
    unlinkSafe(session.face_photo_path);
    throw new AppError('An account with this email, mobile, or Aadhaar number already exists.', 409);
  }

  const borrowerCode = await generateBorrowerCode();
  const facePhotoPath = session.face_photo_path && fs.existsSync(session.face_photo_path) ? session.face_photo_path : null;
  const faceMatch = report?.face_match || null;
  const docVerifiedStatus =
    (!report?.warnings || report.warnings.filter((w) => !w.includes('No email address is printed')).length === 0) &&
    (!faceMatch || faceMatch.status === 'Matched')
      ? 'Verified'
      : 'Needs Review';

  const created = await withTransaction(async (conn) => {
    const [result] = await conn.execute(
      `INSERT INTO borrowers (
        borrower_code, full_name, dob, mobile, email, password_hash,
        residential_address, occupation, monthly_income, id_type, id_number, id_number_hash,
        emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
        face_photo_path, face_scan_verified, face_scanned_at,
        face_match_status, face_match_score, face_match_details, face_matched_at,
        registration_ip, last_login_ip, kyc_risk_flag, kyc_risk_reason,
        device_fingerprint, liveness_verified, liveness_details,
        email_verified, aadhaar_verified, aadhaar_verified_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'aadhaar', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, NOW(), 'active')`,
      [
        borrowerCode,
        profile.full_name,
        profile.dob,
        profile.mobile,
        profile.email,
        profile.password_hash,
        profile.residential_address,
        profile.occupation,
        profile.monthly_income,
        encryptField(profile.id_number),
        idHash,
        profile.emergency_contact_name,
        encryptField(profile.emergency_contact_phone),
        profile.emergency_contact_relation,
        facePhotoPath,
        facePhotoPath ? 1 : 0,
        facePhotoPath ? new Date() : null,
        faceMatch ? faceMatch.status : 'Not Checked',
        faceMatch ? faceMatch.similarity_score : null,
        faceMatch ? JSON.stringify(faceMatch) : null,
        faceMatch ? new Date() : null,
        profile.registration_ip || getClientIp(req),
        getClientIp(req),
        profile.kyc_risk_flag ? 1 : 0,
        profile.kyc_risk_reason || null,
        profile.device_fingerprint || null,
        profile.liveness_verified ? 1 : 0,
        profile.liveness_details ? JSON.stringify(profile.liveness_details) : null,
      ]
    );

    const borrowerId = result.insertId;

    // Immutable DPDP Act 2023 / Aadhaar Act consent logs
    const consentIp = getClientIp(req);
    const consentUa = String(req.headers?.['user-agent'] || '').slice(0, 255);
    const consentEntries = [
      ['dpdp_privacy', Boolean(profile.consents?.dpdp_privacy !== false)],
      ['aadhaar_ekyc', Boolean(profile.consents?.aadhaar_ekyc !== false)],
      ['terms_fair_practices', Boolean(profile.consents?.terms_fair_practices !== false)],
    ];
    for (const [cType, accepted] of consentEntries) {
      await conn.execute(
        `INSERT INTO user_consents (user_role, user_id, email, consent_type, policy_version, accepted, ip_address, user_agent)
         VALUES ('borrower', ?, ?, ?, '2027-01', ?, ?, ?)`,
        [borrowerId, profile.email, cType, accepted ? 1 : 0, consentIp, consentUa]
      ).catch(() => {});
    }

    // Move Aadhaar file from pending-kyc into borrower's private folder
    let finalDocPath = session.aadhaar_file_path;
    if (finalDocPath && fs.existsSync(finalDocPath)) {
      const targetDir = path.join(PRIVATE_UPLOAD_DIR, String(borrowerId));
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      const movedPath = path.join(targetDir, path.basename(finalDocPath));
      try {
        fs.renameSync(finalDocPath, movedPath);
        finalDocPath = movedPath;
      } catch {
        // Keep original path inside PRIVATE_UPLOAD_DIR if rename crosses device
      }
    }

    await conn.execute(
      `INSERT INTO borrower_documents (
        borrower_id, document_type, original_filename, stored_filename,
        file_path, mime_type, file_size, file_hash, is_duplicate,
        ocr_text, extracted_data, mismatched_fields, missing_fields,
        verification_status, verification_notes, verified_at
      ) VALUES (?, 'identity_proof', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      [
        borrowerId,
        session.aadhaar_original_name,
        path.basename(finalDocPath),
        finalDocPath,
        session.aadhaar_mime_type,
        session.aadhaar_file_size,
        session.aadhaar_file_hash,
        report?.ocr_text || '',
        JSON.stringify({ ...(report?.extracted_data || {}), registration_verification: report?.checks || [], ...(faceMatch ? { face_match: faceMatch } : {}) }),
        JSON.stringify([]),
        JSON.stringify(report?.warnings || []),
        docVerifiedStatus,
        'Verified at registration via Aadhaar Verhoeff checksum + OCR profile cross-match + Email OTP.',
        docVerifiedStatus === 'Verified' ? new Date() : null,
      ]
    );

    await conn.execute("UPDATE registration_verifications SET status = 'Verified' WHERE id = ?", [session.id]);

    await logAudit({
      actorRole: 'borrower',
      actorId: borrowerId,
      action: 'BORROWER_REGISTERED',
      entityType: 'borrower',
      entityId: borrowerId,
      details: {
        borrower_code: borrowerCode,
        email: profile.email,
        email_verified: true,
        aadhaar_verified: true,
        face_scan_verified: Boolean(facePhotoPath),
        face_match_status: faceMatch?.status || 'Not Checked',
        kyc_risk_flag: Boolean(profile.kyc_risk_flag),
      },
      req,
    }, conn);

    return borrowerId;
  });

  await securityService.logSecurityEvent({
    eventType: 'AADHAAR_EMAIL_OTP_VERIFIED',
    severity: 'low',
    actorRole: 'borrower',
    actorId: created,
    identifier: profile.email,
    req,
    details: { borrower_code: borrowerCode },
  });

  const jwtToken = signToken({ id: created, role: 'borrower', email: profile.email, tv: 0 });
  setSessionCookie(res, jwtToken, req);
  await issueRefreshCookie(res, req, { id: created, role: 'borrower' });
  securityService.recordIpHit(req, { authSuccess: true, actorRole: 'borrower', actorId: created, accountKey: profile.email });

  const notificationService = require('../services/notificationService');
  await notificationService.createNotification({
    recipientRole: 'borrower',
    recipientId: created,
    type: 'system',
    title: `Welcome to GVN Finance (${borrowerCode})`,
    message: `Hello ${profile.full_name},\n\nYour Aadhaar card and email address have been verified, and your account (${borrowerCode}) is now active.`,
    emailTo: profile.email,
    sendEmail: true,
  });

  res.status(201).json({
    success: true,
    message: 'Aadhaar & Email OTP verified! Welcome to GVN Finance.',
    token: jwtToken,
    user: {
      id: created,
      role: 'borrower',
      borrower_code: borrowerCode,
      full_name: profile.full_name,
      email: profile.email,
      mobile: profile.mobile,
      email_verified: true,
      aadhaar_verified: true,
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
    `SELECT *,
            (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
            GREATEST(1, CEIL(TIMESTAMPDIFF(SECOND, NOW(), locked_until) / 60)) AS lock_mins_left
     FROM borrowers
     WHERE LOWER(email) = ? OR mobile = ? OR REPLACE(mobile, " ", "") = ?
     LIMIT 1`,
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
  if (Number(borrower.is_locked) === 1) {
    const minsLeft = Math.max(1, Number(borrower.lock_mins_left || 1));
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
  setSessionCookie(res, token, req);
  await issueRefreshCookie(res, req, { id: borrower.id, role: 'borrower' });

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

// POST /api/auth/login/lender (Single authorized lender/owner login — supports TOTP 2FA)
const loginLender = asyncHandler(async (req, res) => {
  requireFields(req.body, ['email', 'password']);
  const email = sanitizeString(req.body.email, 160).toLowerCase();
  const password = String(req.body.password);

  const rows = await query(
    `SELECT *,
            (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
            GREATEST(1, CEIL(TIMESTAMPDIFF(SECOND, NOW(), locked_until) / 60)) AS lock_mins_left
     FROM admins
     WHERE LOWER(email) = ?
     LIMIT 1`,
    [email]
  );
  if (rows.length === 0) {
    await securityService.recordFailedLogin('admins', null, email, req, 'admin');
    throw new AppError('Invalid lender credentials.', 401);
  }

  const admin = rows[0];
  if (Number(admin.is_locked) === 1) {
    const minsLeft = Math.max(1, Number(admin.lock_mins_left || 1));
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

  // If Admin 2FA (TOTP) is enabled, issue a short-lived challenge token instead of a session cookie
  if (Number(admin.totp_enabled) === 1 && admin.totp_secret_enc) {
    const challengeToken = jwt.sign(
      {
        id: admin.id,
        role: 'admin',
        purpose: 'admin_2fa',
        tv: Number(admin.token_version || 0),
        jti: crypto.randomBytes(12).toString('hex'),
      },
      getJwtSecret(),
      { expiresIn: '5m' }
    );
    return res.json({
      success: true,
      requires_2fa: true,
      challenge_token: challengeToken,
      email_masked: maskEmailAddress(admin.email),
      message: 'Enter the 6-digit code from your authenticator app or a recovery code.',
    });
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
  setSessionCookie(res, token, req);
  await issueRefreshCookie(res, req, { id: admin.id, role: 'admin' });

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
      totp_enabled: Boolean(admin.totp_enabled),
    },
  });
});

// POST /api/auth/login/lender/verify-2fa (Complete TOTP or recovery code challenge)
const verifyLender2FA = asyncHandler(async (req, res) => {
  requireFields(req.body, ['challenge_token', 'code']);
  const challengeToken = String(req.body.challenge_token || '').trim();
  const code = sanitizeString(req.body.code, 32);

  let decoded;
  try {
    decoded = jwt.verify(challengeToken, getJwtSecret());
  } catch {
    throw new AppError('Two-factor challenge expired or invalid. Please sign in again.', 401);
  }
  if (!decoded || decoded.purpose !== 'admin_2fa' || decoded.role !== 'admin') {
    throw new AppError('Invalid two-factor challenge token.', 401);
  }

  const rows = await query(
    `SELECT *,
            (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
            GREATEST(1, CEIL(TIMESTAMPDIFF(SECOND, NOW(), locked_until) / 60)) AS lock_mins_left
     FROM admins WHERE id = ? LIMIT 1`,
    [decoded.id]
  );
  if (rows.length === 0) throw new AppError('Authorized lender account not found.', 401);
  const admin = rows[0];

  if (Number(admin.is_locked) === 1) {
    const minsLeft = Math.max(1, Number(admin.lock_mins_left || 1));
    throw new AppError(`Lender account temporarily locked. Try again in ${minsLeft} minute(s).`, 423);
  }
  if (Number(decoded.tv) !== Number(admin.token_version || 0)) {
    throw new AppError('Challenge invalidated due to session change. Please sign in again.', 401);
  }
  if (Number(admin.totp_enabled) !== 1 || !admin.totp_secret_enc) {
    throw new AppError('Two-factor authentication is not enabled for this account.', 400);
  }

  const secret = decryptFieldSafe(admin.totp_secret_enc);
  let methodUsed = null;
  let recoveryCodesRemaining = null;

  if (verifyTotpCode({ secret, code })) {
    methodUsed = 'totp';
  } else {
    let storedHashes = [];
    try {
      storedHashes = typeof admin.totp_recovery_codes_json === 'string'
        ? JSON.parse(admin.totp_recovery_codes_json || '[]')
        : (Array.isArray(admin.totp_recovery_codes_json) ? admin.totp_recovery_codes_json : []);
    } catch {
      storedHashes = [];
    }
    const rec = consumeRecoveryCode(storedHashes, code);
    if (rec.valid) {
      methodUsed = 'recovery_code';
      recoveryCodesRemaining = rec.remaining.length;
      await query(
        'UPDATE admins SET totp_recovery_codes_json = ? WHERE id = ?',
        [JSON.stringify(rec.remaining), admin.id]
      );
      await securityService.logSecurityEvent({
        eventType: 'ADMIN_2FA_RECOVERY_USED',
        severity: 'high',
        actorRole: 'admin',
        actorId: admin.id,
        identifier: admin.email,
        req,
        details: { recovery_codes_remaining: recoveryCodesRemaining },
      });
    }
  }

  if (!methodUsed) {
    const failInfo = await securityService.recordFailedLogin('admins', admin.id, admin.email, req, 'admin');
    if (failInfo.locked) {
      throw new AppError('Lender account temporarily locked for 15 minutes after repeated invalid 2FA codes.', 423);
    }
    throw new AppError('Invalid 6-digit authenticator code or recovery code.', 401);
  }

  await securityService.recordSuccessfulLogin('admins', admin, req, 'admin');
  await logAudit({
    actorRole: 'admin',
    actorId: admin.id,
    action: 'LENDER_LOGIN',
    entityType: 'admin',
    entityId: admin.id,
    details: { two_factor: methodUsed },
    req,
  });

  const token = signToken({
    id: admin.id,
    role: 'admin',
    email: admin.email,
    tv: Number(admin.token_version || 0),
  });
  setSessionCookie(res, token, req);
  await issueRefreshCookie(res, req, { id: admin.id, role: 'admin' });

  res.json({
    success: true,
    token,
    two_factor_method: methodUsed,
    ...(recoveryCodesRemaining !== null ? { recovery_codes_remaining: recoveryCodesRemaining } : {}),
    user: {
      id: admin.id,
      role: 'admin',
      full_name: admin.full_name,
      email: admin.email,
      phone: admin.phone,
      business_name: admin.business_name,
      totp_enabled: true,
    },
  });
});

// GET /api/auth/2fa/status (Admin only)
const getTwoFactorStatus = asyncHandler(async (req, res) => {
  const [admin] = await query(
    'SELECT totp_enabled, totp_enabled_at, totp_pending_secret_enc, totp_recovery_codes_json FROM admins WHERE id = ? LIMIT 1',
    [req.user.id]
  );
  let codes = [];
  try {
    codes = typeof admin?.totp_recovery_codes_json === 'string'
      ? JSON.parse(admin.totp_recovery_codes_json || '[]')
      : (Array.isArray(admin?.totp_recovery_codes_json) ? admin.totp_recovery_codes_json : []);
  } catch {
    codes = [];
  }
  res.json({
    success: true,
    two_factor: {
      enabled: Boolean(admin?.totp_enabled),
      enabled_at: admin?.totp_enabled_at || null,
      pending_setup: Boolean(admin?.totp_pending_secret_enc),
      recovery_codes_remaining: codes.length,
    },
  });
});

// POST /api/auth/2fa/setup (Admin only — generates secret & local QR data URL)
const setupTwoFactor = asyncHandler(async (req, res) => {
  requireFields(req.body, ['password']);
  const password = String(req.body.password);

  const [admin] = await query('SELECT id, email, business_name, password_hash FROM admins WHERE id = ? LIMIT 1', [req.user.id]);
  if (!admin) throw new AppError('Admin account not found.', 404);
  const pwValid = await bcrypt.compare(password, admin.password_hash);
  if (!pwValid) throw new AppError('Incorrect password.', 401);

  const secret = generateTotpSecret(20);
  const secretEnc = encryptField(secret);
  await query('UPDATE admins SET totp_pending_secret_enc = ? WHERE id = ?', [secretEnc, admin.id]);

  const issuer = admin.business_name || 'GVN Finance';
  const otpauthUri = buildOtpAuthUri({ secret, accountName: admin.email, issuer });
  const qrDataUrl = await qrcode.toDataURL(otpauthUri, { width: 220, margin: 1, errorCorrectionLevel: 'M' });

  res.json({
    success: true,
    secret,
    otpauth_uri: otpauthUri,
    qr_data_url: qrDataUrl,
    message: 'Scan the QR code with Google Authenticator, Authy, or 1Password, then enter the 6-digit code to activate 2FA.',
  });
});

// POST /api/auth/2fa/enable (Admin only — verifies first TOTP code & returns 8 one-time recovery codes)
const enableTwoFactor = asyncHandler(async (req, res) => {
  requireFields(req.body, ['code']);
  const code = sanitizeString(req.body.code, 16);

  const [admin] = await query('SELECT id, email, totp_pending_secret_enc FROM admins WHERE id = ? LIMIT 1', [req.user.id]);
  if (!admin || !admin.totp_pending_secret_enc) {
    throw new AppError('No pending 2FA setup found. Click "Set Up Authenticator" first.', 400);
  }
  const secret = decryptFieldSafe(admin.totp_pending_secret_enc);
  if (!verifyTotpCode({ secret, code })) {
    throw new AppError('Invalid 6-digit authenticator code. Please check your device clock and try again.', 400);
  }

  const { plainCodes, hashedCodes } = generateRecoveryCodes(8);
  await query(
    `UPDATE admins
     SET totp_enabled = 1,
         totp_secret_enc = totp_pending_secret_enc,
         totp_pending_secret_enc = NULL,
         totp_recovery_codes_json = ?,
         totp_enabled_at = NOW()
     WHERE id = ?`,
    [JSON.stringify(hashedCodes), admin.id]
  );

  await logAudit({
    actorRole: 'admin',
    actorId: admin.id,
    action: 'ADMIN_2FA_ENABLED',
    entityType: 'admin',
    entityId: admin.id,
    req,
  });
  await securityService.logSecurityEvent({
    eventType: 'ADMIN_2FA_ENABLED',
    severity: 'medium',
    actorRole: 'admin',
    actorId: admin.id,
    identifier: admin.email,
    req,
  });

  res.json({
    success: true,
    recovery_codes: plainCodes,
    message: 'Two-factor authentication is now enabled. Save these 8 one-time recovery codes in a safe place!',
  });
});

// POST /api/auth/2fa/disable (Admin only — requires password + TOTP/recovery code)
const disableTwoFactor = asyncHandler(async (req, res) => {
  requireFields(req.body, ['password', 'code']);
  const password = String(req.body.password);
  const code = sanitizeString(req.body.code, 32);

  const [admin] = await query(
    'SELECT id, email, phone, full_name, business_name, password_hash, totp_enabled, totp_secret_enc, totp_recovery_codes_json, token_version FROM admins WHERE id = ? LIMIT 1',
    [req.user.id]
  );
  if (!admin) throw new AppError('Admin account not found.', 404);
  const pwValid = await bcrypt.compare(password, admin.password_hash);
  if (!pwValid) throw new AppError('Incorrect password.', 401);
  if (!admin.totp_enabled || !admin.totp_secret_enc) {
    throw new AppError('Two-factor authentication is already disabled.', 400);
  }

  const secret = decryptFieldSafe(admin.totp_secret_enc);
  let verified = verifyTotpCode({ secret, code });
  if (!verified) {
    let storedHashes = [];
    try {
      storedHashes = typeof admin.totp_recovery_codes_json === 'string'
        ? JSON.parse(admin.totp_recovery_codes_json || '[]')
        : (Array.isArray(admin.totp_recovery_codes_json) ? admin.totp_recovery_codes_json : []);
    } catch {
      storedHashes = [];
    }
    verified = consumeRecoveryCode(storedHashes, code).valid;
  }
  if (!verified) {
    throw new AppError('Invalid authenticator or recovery code.', 401);
  }

  const nextTv = Number(admin.token_version || 0) + 1;
  await query(
    `UPDATE admins
     SET totp_enabled = 0,
         totp_secret_enc = NULL,
         totp_pending_secret_enc = NULL,
         totp_recovery_codes_json = NULL,
         totp_enabled_at = NULL,
         token_version = ?
     WHERE id = ?`,
    [nextTv, admin.id]
  );

  // Rotate cookie for the active admin session while revoking all other sessions
  const freshToken = signToken({ id: admin.id, role: 'admin', email: admin.email, tv: nextTv });
  await revokeAllRefreshTokens('admin', admin.id);
  setSessionCookie(res, freshToken, req);
  await issueRefreshCookie(res, req, { id: admin.id, role: 'admin' });

  await logAudit({
    actorRole: 'admin',
    actorId: admin.id,
    action: 'ADMIN_2FA_DISABLED',
    entityType: 'admin',
    entityId: admin.id,
    req,
  });
  await securityService.logSecurityEvent({
    eventType: 'ADMIN_2FA_DISABLED',
    severity: 'high',
    actorRole: 'admin',
    actorId: admin.id,
    identifier: admin.email,
    req,
  });

  res.json({
    success: true,
    token: freshToken,
    message: 'Two-factor authentication has been disabled and other active sessions were revoked.',
  });
});

// GET /api/auth/me
const getCurrentUser = asyncHandler(async (req, res) => {
  if (req.user.role === 'admin') {
    const [admin] = await query(
      `SELECT id, full_name, email, phone, business_name, reminder_hour, reminder_minute,
              timezone, email_reminders_enabled, daily_digest_enabled, default_interest_rate,
              totp_enabled, totp_enabled_at, last_login_at
       FROM admins WHERE id = ?`,
      [req.user.id]
    );
    return res.json({ success: true, user: { ...admin, totp_enabled: Boolean(admin?.totp_enabled), role: 'admin' } });
  }

  const [borrower] = await query(
    `SELECT id, borrower_code, full_name, dob, mobile, email, residential_address,
            occupation, monthly_income, id_type, id_number,
            emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
            bank_account_holder, bank_account_number, bank_ifsc, bank_name, upi_id,
            face_scan_verified, face_scanned_at,
            email_verified, aadhaar_verified, mobile_verified, pan_verified, bank_verified,
            emergency_contact_verified, offline_ekyc_verified, liveness_verified, credit_bureau_score,
            CASE WHEN face_photo_path IS NOT NULL THEN 1 ELSE 0 END AS has_face_photo,
            status, last_login_at, created_at
     FROM borrowers WHERE id = ?`,
    [req.user.id]
  );
  return res.json({ success: true, user: { ...decryptBorrowerRow(borrower), role: 'borrower' } });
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
  await revokeAllRefreshTokens(role, rows[0].id);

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

// POST /api/auth/refresh (Rotating refresh token with reuse detection)
const refreshSessionHandler = asyncHandler(async (req, res) => {
  const cookies = parseCookies(req);
  const rawRefresh = String(cookies[REFRESH_COOKIE_NAME] || req.body?.refresh_token || '').trim();
  if (!rawRefresh) {
    clearSessionCookie(res, req);
    throw new AppError('Refresh token missing. Please sign in again.', 401);
  }

  const tokenHash = hashRefreshToken(rawRefresh);
  const rows = await query(
    `SELECT *, (expires_at <= NOW()) AS is_expired
     FROM refresh_tokens
     WHERE token_hash = ?
     LIMIT 1`,
    [tokenHash]
  );
  if (rows.length === 0) {
    clearSessionCookie(res, req);
    throw new AppError('Invalid refresh session. Please sign in again.', 401);
  }
  const rt = rows[0];

  // Reuse detection: if an already-revoked/rotated token is presented again, revoke the entire family!
  if (rt.revoked_at || rt.replaced_by_hash) {
    await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE family_id = ? AND revoked_at IS NULL', [rt.family_id]);
    const table = rt.user_role === 'admin' ? 'admins' : 'borrowers';
    await query(`UPDATE ${table} SET token_version = token_version + 1 WHERE id = ?`, [rt.user_id]).catch(() => {});
    clearSessionCookie(res, req);
    await securityService.logSecurityEvent({
      eventType: 'REFRESH_TOKEN_REUSE_DETECTED',
      severity: 'critical',
      actorRole: rt.user_role,
      actorId: rt.user_id,
      req,
      details: { family_id: rt.family_id },
    });
    throw new AppError('Security alert: session token reuse detected. All sessions have been revoked.', 401);
  }

  if (Number(rt.is_expired) === 1) {
    await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = ?', [rt.id]);
    clearSessionCookie(res, req);
    throw new AppError('Session expired. Please sign in again.', 401);
  }

  let user;
  if (rt.user_role === 'admin') {
    const [a] = await query('SELECT id, email, full_name, phone, business_name, COALESCE(token_version, 0) AS token_version FROM admins WHERE id = ? LIMIT 1', [rt.user_id]);
    user = a;
  } else {
    const [b] = await query('SELECT id, borrower_code, email, full_name, mobile, status, COALESCE(token_version, 0) AS token_version FROM borrowers WHERE id = ? LIMIT 1', [rt.user_id]);
    if (b?.status === 'blocked') {
      await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE family_id = ?', [rt.family_id]);
      clearSessionCookie(res, req);
      throw new AppError('Account suspended.', 403);
    }
    user = b;
  }
  if (!user) {
    clearSessionCookie(res, req);
    throw new AppError('Account not found.', 401);
  }

  const nextRefresh = await issueRefreshCookie(res, req, { id: user.id, role: rt.user_role, familyId: rt.family_id });
  await query('UPDATE refresh_tokens SET revoked_at = NOW(), replaced_by_hash = ? WHERE id = ?', [nextRefresh.tokenHash, rt.id]);

  const accessToken = signToken({
    id: user.id,
    role: rt.user_role,
    email: user.email,
    tv: Number(user.token_version || 0),
  });
  setSessionCookie(res, accessToken, req);

  res.json({ success: true, token: accessToken, role: rt.user_role });
});

// POST /api/auth/logout (Server-side JWT & refresh token revocation + clear HttpOnly cookies)
const logoutHandler = asyncHandler(async (req, res) => {
  const table = req.user.role === 'admin' ? 'admins' : 'borrowers';
  await query(`UPDATE ${table} SET token_version = token_version + 1 WHERE id = ?`, [req.user.id]);
  await revokeAllRefreshTokens(req.user.role, req.user.id);
  clearSessionCookie(res, req);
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
  verifyAadhaarAndSendOtp,
  resendRegistrationOtp,
  confirmRegistrationOtp,
  loginBorrower,
  loginLender,
  verifyLender2FA,
  refreshSessionHandler,
  getTwoFactorStatus,
  setupTwoFactor,
  enableTwoFactor,
  disableTwoFactor,
  logoutHandler,
  getCurrentUser,
  requestPasswordReset,
  resetPassword,
  updateLenderSettings,
  getEmailStatusHandler,
  sendTestEmailHandler,
};
