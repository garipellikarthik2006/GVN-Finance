const crypto = require('crypto');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const smsService = require('../services/smsService');
const kycProviderService = require('../services/kycProviderService');
const creditBureauService = require('../services/creditBureauService');
const storageService = require('../services/storageService');
const securityAlertService = require('../services/securityAlertService');
const { parseOfflineKycXml, decodeSecureQr } = require('../utils/aadhaarOfflineKyc');
const { encryptField, decryptBorrowerRow, blindIndex } = require('../utils/cryptoVault');
const { normalizeIdNumber, maskIdNumber, getClientIp } = require('../utils/securityConfig');
const { logAudit } = require('../utils/auditLogger');
const { sanitizeString, requireFields, isValidPhone, normalizePhone, validateIdNumber } = require('../utils/validator');

function hashScopedOtp(purpose, userId, otp) {
  return crypto.createHash('sha256').update(`${purpose}:${userId}:${String(otp).trim()}`).digest('hex');
}

async function createOtpRecord({ purpose, userRole, userId, targetValue, req }) {
  const otp = String(crypto.randomInt(100000, 1000000));
  const otpHash = hashScopedOtp(purpose, userId, otp);
  await query(
    "UPDATE otp_verifications SET status = 'Expired' WHERE purpose = ? AND user_role = ? AND user_id = ? AND status = 'Pending'",
    [purpose, userRole, userId]
  );
  await query(
    `INSERT INTO otp_verifications (purpose, user_role, user_id, target_value, otp_hash, attempts, expires_at, status, ip_address)
     VALUES (?, ?, ?, ?, ?, 0, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 'Pending', ?)`,
    [purpose, userRole, userId, targetValue, otpHash, getClientIp(req)]
  );
  return otp;
}

async function verifyOtpRecord({ purpose, userRole, userId, otp }) {
  const cleanOtp = String(otp || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanOtp)) throw new AppError('Enter a valid 6-digit numeric OTP.', 400);

  const rows = await query(
    `SELECT *, (expires_at <= NOW()) AS is_expired
     FROM otp_verifications
     WHERE purpose = ? AND user_role = ? AND user_id = ? AND status = 'Pending'
     ORDER BY id DESC LIMIT 1`,
    [purpose, userRole, userId]
  );
  if (rows.length === 0) throw new AppError('No pending OTP found. Please request a fresh OTP.', 404);
  const rec = rows[0];
  if (Number(rec.is_expired) === 1) {
    await query("UPDATE otp_verifications SET status = 'Expired' WHERE id = ?", [rec.id]);
    throw new AppError('OTP expired. Please request a new OTP.', 400);
  }
  const cand = Buffer.from(hashScopedOtp(purpose, userId, cleanOtp), 'hex');
  const expected = Buffer.from(String(rec.otp_hash), 'hex');
  if (cand.length !== expected.length || !crypto.timingSafeEqual(cand, expected)) {
    const nextAttempts = Number(rec.attempts) + 1;
    await query('UPDATE otp_verifications SET attempts = ?, status = ? WHERE id = ?', [
      nextAttempts,
      nextAttempts >= 5 ? 'Locked' : 'Pending',
      rec.id,
    ]);
    throw new AppError(nextAttempts >= 5 ? 'OTP locked after 5 invalid attempts. Request a new OTP.' : `Invalid OTP. ${5 - nextAttempts} attempt(s) left.`, 400);
  }
  await query("UPDATE otp_verifications SET status = 'Verified', verified_at = NOW() WHERE id = ?", [rec.id]);
  return rec;
}

// GET /api/verification/providers
const getProvidersStatus = asyncHandler(async (req, res) => {
  res.json({
    success: true,
    providers: {
      sms: smsService.getSmsStatus(),
      kyc: kycProviderService.getKycProviderStatus(),
      credit_bureau: creditBureauService.getCreditBureauStatus(),
      storage: storageService.getStorageStatus(),
      alerts: securityAlertService.getAlertChannelsStatus(),
    },
  });
});

// POST /api/verification/mobile/send-otp (Borrower)
const sendMobileOtp = asyncHandler(async (req, res) => {
  if (req.user.role !== 'borrower') throw new AppError('Only borrowers verify their own mobile number here.', 403);
  const [b] = await query('SELECT id, mobile FROM borrowers WHERE id = ? LIMIT 1', [req.user.id]);
  if (!b) throw new AppError('Borrower not found.', 404);
  const otp = await createOtpRecord({ purpose: 'mobile', userRole: 'borrower', userId: b.id, targetValue: b.mobile, req });
  const smsRes = await smsService.sendSmsOtp({ mobile: b.mobile, otp, purpose: 'mobile verification' });
  res.json({
    success: true,
    delivered: smsRes.delivered,
    provider: smsRes.provider,
    fallback: smsRes.fallback,
    message: smsRes.delivered
      ? `6-digit SMS OTP sent to ${b.mobile}.`
      : `SMS gateway not configured (dev mode): check server console for the OTP for ${b.mobile}.`,
  });
});

// POST /api/verification/mobile/verify-otp (Borrower)
const verifyMobileOtp = asyncHandler(async (req, res) => {
  if (req.user.role !== 'borrower') throw new AppError('Borrower access only.', 403);
  requireFields(req.body, ['otp']);
  await verifyOtpRecord({ purpose: 'mobile', userRole: 'borrower', userId: req.user.id, otp: req.body.otp });
  await query('UPDATE borrowers SET mobile_verified = 1, mobile_verified_at = NOW() WHERE id = ?', [req.user.id]);
  await logAudit({ actorRole: 'borrower', actorId: req.user.id, action: 'MOBILE_OTP_VERIFIED', entityType: 'borrower', entityId: req.user.id, req });
  res.json({ success: true, message: 'Mobile number verified successfully!' });
});

// POST /api/verification/reference/send-otp (Borrower)
const sendReferenceOtp = asyncHandler(async (req, res) => {
  if (req.user.role !== 'borrower') throw new AppError('Borrower access only.', 403);
  const [raw] = await query('SELECT id, emergency_contact_phone, emergency_contact_name FROM borrowers WHERE id = ? LIMIT 1', [req.user.id]);
  const b = decryptBorrowerRow(raw);
  if (!b || !b.emergency_contact_phone) throw new AppError('Add an emergency contact phone number in your profile first.', 400);
  const otp = await createOtpRecord({
    purpose: 'emergency_contact',
    userRole: 'borrower',
    userId: b.id,
    targetValue: b.emergency_contact_phone,
    req,
  });
  const smsRes = await smsService.sendSmsOtp({ mobile: b.emergency_contact_phone, otp, purpose: 'reference confirmation' });
  res.json({
    success: true,
    delivered: smsRes.delivered,
    provider: smsRes.provider,
    message: smsRes.delivered
      ? `Reference verification OTP sent to ${b.emergency_contact_name} (${b.emergency_contact_phone}).`
      : 'SMS gateway not configured (dev mode): check server console for the reference OTP.',
  });
});

// POST /api/verification/reference/verify-otp (Borrower)
const verifyReferenceOtp = asyncHandler(async (req, res) => {
  if (req.user.role !== 'borrower') throw new AppError('Borrower access only.', 403);
  requireFields(req.body, ['otp']);
  await verifyOtpRecord({ purpose: 'emergency_contact', userRole: 'borrower', userId: req.user.id, otp: req.body.otp });
  await query('UPDATE borrowers SET emergency_contact_verified = 1, emergency_contact_verified_at = NOW() WHERE id = ?', [req.user.id]);
  res.json({ success: true, message: 'Emergency contact / reference phone verified!' });
});

// POST /api/verification/pan (Borrower or Admin)
const verifyPanHandler = asyncHandler(async (req, res) => {
  requireFields(req.body, ['pan']);
  const borrowerId = req.user.role === 'admin' && req.body.borrower_id ? Number(req.body.borrower_id) : req.user.id;
  const [raw] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!raw) throw new AppError('Borrower not found.', 404);
  const b = decryptBorrowerRow(raw);

  const result = await kycProviderService.verifyPan({
    pan: req.body.pan,
    expectedName: b.full_name,
    dob: b.dob,
  });

  if (result.pan) {
    const panHash = blindIndex(result.pan, 'pan');
    await query(
      `UPDATE borrowers
       SET pan_number = ?, pan_hash = ?,
           pan_verified = ?, pan_verified_name = ?,
           pan_verified_at = CASE WHEN ? = 1 THEN NOW() ELSE pan_verified_at END
       WHERE id = ?`,
      [encryptField(result.pan), panHash, result.verified ? 1 : 0, result.registered_name || null, result.verified ? 1 : 0, borrowerId]
    );
  }
  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'PAN_VERIFICATION_CHECK',
    entityType: 'borrower',
    entityId: borrowerId,
    details: { status: result.status, provider: result.provider, verified: Boolean(result.verified) },
    req,
  });
  res.json({ success: true, result });
});

// POST /api/verification/bank-penny-drop (Borrower or Admin)
const verifyBankPennyDropHandler = asyncHandler(async (req, res) => {
  const borrowerId = req.user.role === 'admin' && req.body.borrower_id ? Number(req.body.borrower_id) : req.user.id;
  const [raw] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!raw) throw new AppError('Borrower not found.', 404);
  const b = decryptBorrowerRow(raw);

  const acct = req.body.bank_account_number || b.bank_account_number;
  const ifsc = req.body.bank_ifsc || b.bank_ifsc;
  if (!acct || !ifsc) throw new AppError('Save your bank account number and IFSC first.', 400);

  const result = await kycProviderService.verifyBankAccountPennyDrop({
    accountNumber: acct,
    ifsc,
    expectedName: b.full_name,
    phone: b.mobile,
  });

  await query(
    `UPDATE borrowers
     SET bank_verified = ?, bank_verified_name = ?, bank_name_match_score = ?,
         bank_verified_at = CASE WHEN ? = 1 THEN NOW() ELSE bank_verified_at END
     WHERE id = ?`,
    [result.verified ? 1 : 0, result.bank_registered_name || null, result.name_match_score ?? null, result.verified ? 1 : 0, borrowerId]
  );

  res.json({ success: true, result });
});

// POST /api/verification/offline-ekyc/xml (UIDAI Offline Paperless e-KYC XML verifier)
const verifyOfflineKycXmlHandler = asyncHandler(async (req, res) => {
  requireFields(req.body, ['xml_content']);
  const borrowerId = req.user.role === 'admin' && req.body.borrower_id ? Number(req.body.borrower_id) : req.user.id;
  const [raw] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!raw) throw new AppError('Borrower not found.', 404);
  const b = decryptBorrowerRow(raw);

  const parsed = parseOfflineKycXml(req.body.xml_content, {
    shareCode: req.body.share_code || '',
    expectedEmail: b.email,
    expectedMobile: b.mobile,
    aadhaarLast4: String(b.id_number || '').slice(-4),
  });
  if (!parsed.valid) {
    throw new AppError(parsed.error || 'Could not parse UIDAI Offline e-KYC XML.', 400);
  }

  const nameScore = kycProviderService.tokenOverlapScore(b.full_name, parsed.poi.name);
  const dobMatch = Boolean(parsed.poi.dob && String(b.dob).slice(0, 10) === parsed.poi.dob);
  const passed = parsed.has_xml_signature && nameScore >= 60 && dobMatch && parsed.email_linked_match !== false && parsed.mobile_linked_match !== false;

  await query(
    `UPDATE borrowers
     SET offline_ekyc_verified = ?, offline_ekyc_provider = 'uidai_offline_xml',
         offline_ekyc_details = ?,
         address_verified = CASE WHEN ? = 1 AND ? != '' THEN 1 ELSE address_verified END
     WHERE id = ?`,
    [passed ? 1 : 0, JSON.stringify({ ...parsed, name_match_score: nameScore, dob_match: dobMatch }), passed ? 1 : 0, parsed.poa.address || '', borrowerId]
  );

  res.json({ success: true, passed, name_match_score: nameScore, dob_match: dobMatch, parsed });
});

// POST /api/verification/offline-ekyc/qr (UIDAI Secure QR numeric decoder)
const verifySecureQrHandler = asyncHandler(async (req, res) => {
  requireFields(req.body, ['qr_payload']);
  const decoded = decodeSecureQr(req.body.qr_payload);
  if (!decoded.valid) throw new AppError(decoded.error || 'Invalid UIDAI Secure QR payload.', 400);
  res.json({ success: true, decoded });
});

// GET /api/verification/digilocker/start
const startDigiLockerHandler = asyncHandler(async (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  res.json({ success: true, ...kycProviderService.buildDigiLockerAuthUrl(state) });
});

// POST /api/verification/credit-bureau/:borrowerId (Admin only — API pull or manual verified score)
const creditBureauCheckHandler = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.borrowerId);
  const [raw] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!raw) throw new AppError('Borrower not found.', 404);
  const b = decryptBorrowerRow(raw);

  if (req.body.manual_score !== undefined && req.body.manual_score !== '') {
    const score = Number(req.body.manual_score);
    if (!Number.isFinite(score) || score < 300 || score > 900) {
      throw new AppError('Credit bureau score must be between 300 and 900.', 400);
    }
    const provider = sanitizeString(req.body.provider || 'manual_cibil', 40);
    await query(
      `UPDATE borrowers
       SET credit_bureau_score = ?, credit_bureau_provider = ?, credit_bureau_status = 'Manual Verified',
           credit_bureau_checked_at = NOW(), credit_bureau_report_json = ?
       WHERE id = ?`,
      [Math.round(score), provider, JSON.stringify({ notes: sanitizeString(req.body.notes || '', 300), entered_by: req.user.id }), borrowerId]
    );
    await logAudit({ actorRole: 'admin', actorId: req.user.id, action: 'CREDIT_BUREAU_RECORDED', entityType: 'borrower', entityId: borrowerId, details: { score, provider }, req });
    return res.json({ success: true, message: `Recorded credit bureau score ${Math.round(score)} (${provider}).`, score: Math.round(score), provider });
  }

  const report = await creditBureauService.pullCreditReport({ borrower: b });
  return res.json({ success: true, report });
});

// GET /api/verification/guarantors
const listGuarantorsHandler = asyncHandler(async (req, res) => {
  const where = [];
  const params = [];
  if (req.user.role === 'borrower') {
    where.push('borrower_id = ?');
    params.push(req.user.id);
  } else if (req.query.borrower_id) {
    where.push('borrower_id = ?');
    params.push(Number(req.query.borrower_id));
  }
  if (req.query.loan_id) {
    where.push('loan_id = ?');
    params.push(Number(req.query.loan_id));
  }
  if (req.query.application_id) {
    where.push('application_id = ?');
    params.push(Number(req.query.application_id));
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await query(`SELECT * FROM loan_guarantors ${whereSql} ORDER BY created_at DESC LIMIT 100`, params);
  const safe = rows.map((g) => ({
    ...g,
    id_number_masked: maskIdNumber(require('../utils/cryptoVault').decryptFieldSafe(g.id_number_enc)),
    id_number_enc: undefined,
  }));
  res.json({ success: true, rows: safe });
});

// POST /api/verification/guarantors
const addGuarantorHandler = asyncHandler(async (req, res) => {
  requireFields(req.body, ['full_name', 'relationship', 'mobile', 'id_type', 'id_number', 'residential_address']);
  const borrowerId = req.user.role === 'admin' && req.body.borrower_id ? Number(req.body.borrower_id) : req.user.id;
  if (!isValidPhone(req.body.mobile)) throw new AppError('Invalid guarantor mobile number.', 400);
  const idType = ['aadhaar', 'pan', 'passport', 'driving_license', 'voter_id', 'other'].includes(req.body.id_type) ? req.body.id_type : 'aadhaar';
  const idCheck = validateIdNumber(idType, req.body.id_number);
  if (!idCheck.valid) throw new AppError(idCheck.message, 400);
  const normId = idCheck.normalized || normalizeIdNumber(req.body.id_number);

  const ins = await query(
    `INSERT INTO loan_guarantors (
       borrower_id, application_id, loan_id, full_name, relationship, mobile, email,
       id_type, id_number_enc, id_number_hash, residential_address, monthly_income
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      borrowerId,
      req.body.application_id ? Number(req.body.application_id) : null,
      req.body.loan_id ? Number(req.body.loan_id) : null,
      sanitizeString(req.body.full_name, 140),
      sanitizeString(req.body.relationship, 60),
      normalizePhone(req.body.mobile),
      req.body.email ? sanitizeString(req.body.email, 160).toLowerCase() : null,
      idType,
      encryptField(normId),
      blindIndex(normId, 'id_number'),
      sanitizeString(req.body.residential_address, 500),
      Math.max(0, Number(req.body.monthly_income || 0)),
    ]
  );

  await logAudit({ actorRole: req.user.role, actorId: req.user.id, action: 'GUARANTOR_ADDED', entityType: 'loan_guarantor', entityId: ins.insertId, req });
  res.status(201).json({ success: true, id: ins.insertId, message: 'Guarantor / co-borrower added for KYC verification.' });
});

// PATCH /api/verification/guarantors/:id/status (Admin only)
const updateGuarantorStatusHandler = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { kyc_status, esign_status } = req.body;
  if (kyc_status && !['Pending', 'Verified', 'Rejected'].includes(kyc_status)) throw new AppError('Invalid guarantor KYC status.', 400);
  if (esign_status && !['Not Initiated', 'Pending', 'Signed'].includes(esign_status)) throw new AppError('Invalid guarantor eSign status.', 400);
  await query(
    `UPDATE loan_guarantors
     SET kyc_status = COALESCE(?, kyc_status), esign_status = COALESCE(?, esign_status)
     WHERE id = ?`,
    [kyc_status || null, esign_status || null, id]
  );
  res.json({ success: true, message: 'Guarantor status updated.' });
});

// POST /api/verification/guarantors/:id/send-otp
const sendGuarantorOtpHandler = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const [g] = await query('SELECT * FROM loan_guarantors WHERE id = ? LIMIT 1', [id]);
  if (!g) throw new AppError('Guarantor not found.', 404);
  if (req.user.role === 'borrower' && g.borrower_id !== req.user.id) throw new AppError('Access denied.', 403);
  const otp = await createOtpRecord({ purpose: 'guarantor', userRole: 'guarantor', userId: g.id, targetValue: g.mobile, req });
  const smsRes = await smsService.sendSmsOtp({ mobile: g.mobile, otp, purpose: 'guarantor consent' });
  res.json({
    success: true,
    delivered: smsRes.delivered,
    message: smsRes.delivered ? `OTP sent to guarantor ${g.mobile}.` : 'SMS dev mode: check server console for guarantor OTP.',
  });
});

// POST /api/verification/guarantors/:id/verify-otp
const verifyGuarantorOtpHandler = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const [g] = await query('SELECT * FROM loan_guarantors WHERE id = ? LIMIT 1', [id]);
  if (!g) throw new AppError('Guarantor not found.', 404);
  if (req.user.role === 'borrower' && g.borrower_id !== req.user.id) throw new AppError('Access denied.', 403);
  await verifyOtpRecord({ purpose: 'guarantor', userRole: 'guarantor', userId: g.id, otp: req.body.otp });
  await query('UPDATE loan_guarantors SET mobile_verified = 1 WHERE id = ?', [id]);
  res.json({ success: true, message: 'Guarantor mobile number verified!' });
});

module.exports = {
  getProvidersStatus,
  sendMobileOtp,
  verifyMobileOtp,
  sendReferenceOtp,
  verifyReferenceOtp,
  verifyPanHandler,
  verifyBankPennyDropHandler,
  verifyOfflineKycXmlHandler,
  verifySecureQrHandler,
  startDigiLockerHandler,
  creditBureauCheckHandler,
  listGuarantorsHandler,
  addGuarantorHandler,
  updateGuarantorStatusHandler,
  sendGuarantorOtpHandler,
  verifyGuarantorOtpHandler,
};
