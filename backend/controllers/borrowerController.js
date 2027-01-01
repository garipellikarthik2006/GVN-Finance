const fs = require('fs');
const path = require('path');
const { query, withTransaction } = require('../config/database');
const borrowerModel = require('../models/borrowerModel');
const riskService = require('../services/riskService');
const { runHeavyJob } = require('../services/heavyJobRunner');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { logAudit } = require('../utils/auditLogger');
const { isPathInsideDir, normalizeIdNumber, getClientIp, isLoopbackIp, maskIdNumber } = require('../utils/securityConfig');
const { encryptField, decryptBorrowerRow, blindIndex, normalizeIdentifierForHash } = require('../utils/cryptoVault');
const { blacklistBorrowerIdentifiers } = require('../services/blacklistService');
const { verifyUploadedFileSignature, PRIVATE_UPLOAD_DIR } = require('../middleware/uploadMiddleware');
const securityService = require('../services/securityService');
const { sanitizeString, isValidPhone, normalizePhone, validateIdNumber, assertNonNegativeNumber } = require('../utils/validator');

// GET /api/borrowers (Admin only)
const listBorrowers = asyncHandler(async (req, res) => {
  const { search = '', status = '', sort_by = 'created_at', sort_dir = 'DESC', limit = 50, offset = 0 } = req.query;
  const data = await borrowerModel.findAllWithSummary({
    search,
    status,
    sortBy: sort_by,
    sortDir: sort_dir,
    limit,
    offset,
  });
  res.json({ success: true, ...data });
});

// GET /api/borrowers/:id (Admin or self)
const getBorrowerProfile = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const borrower = await borrowerModel.findById(borrowerId);
  if (!borrower) throw new AppError('Borrower not found.', 404);

  const [applications, loans, transactions, documents, collaterals, schedules] = await Promise.all([
    query('SELECT * FROM loan_applications WHERE borrower_id = ? ORDER BY submitted_at DESC', [borrowerId]),
    query('SELECT * FROM loans WHERE borrower_id = ? ORDER BY created_at DESC', [borrowerId]),
    query(
      `SELECT t.*, l.loan_code FROM transactions t
       JOIN loans l ON l.id = t.loan_id
       WHERE t.borrower_id = ? ORDER BY t.transaction_date DESC`,
      [borrowerId]
    ),
    query(
      `SELECT id, borrower_id, application_id, loan_id, document_type, original_filename,
              mime_type, file_size, is_duplicate, document_expiry_date, is_expired,
              verification_status, verification_notes, mismatched_fields, missing_fields, created_at
       FROM borrower_documents WHERE borrower_id = ? ORDER BY created_at DESC`,
      [borrowerId]
    ),
    query('SELECT * FROM collaterals WHERE borrower_id = ? ORDER BY created_at DESC', [borrowerId]),
    query(
      `SELECT ps.*, l.loan_code FROM payment_schedules ps
       JOIN loans l ON l.id = ps.loan_id
       WHERE ps.borrower_id = ? ORDER BY ps.due_date ASC`,
      [borrowerId]
    ),
  ]);

  const activeLoans = loans.filter((l) => ['Active', 'Overdue', 'Pending Activation'].includes(l.status));
  const previousLoans = loans.filter((l) => ['Settled', 'Closed', 'Defaulted'].includes(l.status));
  const totalPrincipalOutstanding = activeLoans.reduce((s, l) => s + Number(l.principal_outstanding || 0), 0);
  const totalInterestOutstanding = activeLoans.reduce((s, l) => s + Number(l.interest_outstanding || 0), 0);

  let riskAssessment = null;
  if (req.user.role === 'admin') {
    riskAssessment = await riskService.assessBorrowerRisk(borrowerId);
  }

  res.json({
    success: true,
    profile: borrower,
    summary: {
      active_loans_count: activeLoans.length,
      previous_loans_count: previousLoans.length,
      total_principal_outstanding: Number(totalPrincipalOutstanding.toFixed(2)),
      total_interest_outstanding: Number(totalInterestOutstanding.toFixed(2)),
      total_outstanding: Number((totalPrincipalOutstanding + totalInterestOutstanding).toFixed(2)),
    },
    applications,
    active_loans: activeLoans,
    previous_loans: previousLoans,
    schedules,
    transactions,
    documents,
    collaterals,
    ...(riskAssessment ? { risk_assessment: riskAssessment } : {}),
  });
});

// PUT /api/borrowers/:id (Admin or self)
const updateBorrowerProfile = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const existing = await borrowerModel.findById(borrowerId);
  if (!existing) throw new AppError('Borrower not found.', 404);

  const {
    full_name, dob, mobile, residential_address, occupation,
    monthly_income, id_type, id_number,
    emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
    bank_account_holder, bank_account_number, bank_ifsc, bank_name, upi_id,
  } = req.body;

  if (mobile && !isValidPhone(mobile)) {
    throw new AppError('Invalid mobile number format.', 400);
  }
  if (emergency_contact_phone && !isValidPhone(emergency_contact_phone)) {
    throw new AppError('Invalid emergency contact phone format.', 400);
  }
  const incomeVal = monthly_income !== undefined
    ? assertNonNegativeNumber(monthly_income, 'Monthly income')
    : null;

  // Detect post-registration KYC identity swaps (fraud prevention)
  const effectiveIdType = id_type ? sanitizeString(id_type, 40) : existing.id_type;
  let normalizedNewId = null;
  let idChanged = false;
  if (id_number !== undefined && String(id_number).trim() !== '') {
    const currentNorm = normalizeIdNumber(existing.id_number);
    const candidateNorm = normalizeIdNumber(id_number);
    if (candidateNorm !== currentNorm) {
      const idCheck = validateIdNumber(effectiveIdType, id_number);
      if (!idCheck.valid) {
        throw new AppError(idCheck.message, 400);
      }
      normalizedNewId = idCheck.normalized || candidateNorm;
      const newIdHash = blindIndex(normalizedNewId, 'id_number');
      const dupRows = await query(
        "SELECT id FROM borrowers WHERE (id_number_hash = ? OR UPPER(REPLACE(REPLACE(REPLACE(id_number, ' ', ''), '-', ''), '_', '')) = ?) AND id != ? LIMIT 1",
        [newIdHash, normalizedNewId, borrowerId]
      );
      if (dupRows.length > 0) {
        securityService.logSecurityEvent({
          eventType: 'DUPLICATE_ID_ATTEMPT',
          severity: 'high',
          actorRole: req.user.role,
          actorId: req.user.id,
          req,
          details: { target_borrower_id: borrowerId, id_type: effectiveIdType },
        }).catch(() => {});
        throw new AppError('Another account is already registered with this government ID number.', 409);
      }
      idChanged = true;
    }
  }

  const cleanEcPhone = emergency_contact_phone ? normalizePhone(emergency_contact_phone) : null;
  const hasBankUpdate = bank_account_number !== undefined;
  const cleanBank = hasBankUpdate ? (sanitizeString(bank_account_number, 40).replace(/\s+/g, '') || null) : null;
  const cleanBankHash = cleanBank ? blindIndex(normalizeIdentifierForHash('bank_account', cleanBank), 'bank_account') : null;
  const cleanIfsc = bank_ifsc !== undefined ? (sanitizeString(bank_ifsc, 20).toUpperCase() || null) : null;
  const cleanUpi = upi_id !== undefined ? (sanitizeString(upi_id, 120) || null) : null;
  const newIdHashVal = normalizedNewId ? blindIndex(normalizedNewId, 'id_number') : null;

  const bankChanged =
    (cleanBank && cleanBank !== String(existing.bank_account_number || '').replace(/\s+/g, '')) ||
    (cleanIfsc && cleanIfsc !== String(existing.bank_ifsc || '').toUpperCase()) ||
    (cleanUpi && cleanUpi !== String(existing.upi_id || ''));

  await query(
    `UPDATE borrowers SET
      full_name = COALESCE(?, full_name),
      dob = COALESCE(?, dob),
      mobile = COALESCE(?, mobile),
      residential_address = COALESCE(?, residential_address),
      occupation = COALESCE(?, occupation),
      monthly_income = COALESCE(?, monthly_income),
      id_type = COALESCE(?, id_type),
      id_number = COALESCE(?, id_number),
      id_number_hash = COALESCE(?, id_number_hash),
      emergency_contact_name = COALESCE(?, emergency_contact_name),
      emergency_contact_phone = COALESCE(?, emergency_contact_phone),
      emergency_contact_relation = COALESCE(?, emergency_contact_relation),
      bank_account_holder = COALESCE(?, bank_account_holder),
      bank_account_number = COALESCE(?, bank_account_number),
      bank_account_hash = COALESCE(?, bank_account_hash),
      bank_ifsc = COALESCE(?, bank_ifsc),
      bank_name = COALESCE(?, bank_name),
      upi_id = COALESCE(?, upi_id),
      bank_details_changed_at = CASE WHEN ? = 1 THEN NOW() ELSE bank_details_changed_at END,
      bank_verified = CASE WHEN ? = 1 THEN 0 ELSE bank_verified END,
      face_match_status = CASE WHEN ? = 1 THEN 'Not Checked' ELSE face_match_status END,
      face_match_score = CASE WHEN ? = 1 THEN NULL ELSE face_match_score END,
      kyc_risk_flag = CASE WHEN ? = 1 AND ? = 'borrower' THEN 1 ELSE kyc_risk_flag END,
      kyc_risk_reason = CASE WHEN ? = 1 AND ? = 'borrower' THEN 'Borrower changed government ID number after registration — re-verification required.' ELSE kyc_risk_reason END
     WHERE id = ?`,
    [
      full_name ? sanitizeString(full_name, 140) : null,
      dob ? sanitizeString(dob, 20) : null,
      mobile ? normalizePhone(mobile) : null,
      residential_address ? sanitizeString(residential_address, 600) : null,
      occupation ? sanitizeString(occupation, 120) : null,
      incomeVal,
      id_type ? sanitizeString(id_type, 40) : null,
      normalizedNewId ? encryptField(normalizedNewId) : null,
      newIdHashVal,
      emergency_contact_name ? sanitizeString(emergency_contact_name, 120) : null,
      cleanEcPhone ? encryptField(cleanEcPhone) : null,
      emergency_contact_relation ? sanitizeString(emergency_contact_relation, 60) : null,
      bank_account_holder !== undefined ? (sanitizeString(bank_account_holder, 140) || null) : null,
      cleanBank ? encryptField(cleanBank) : null,
      cleanBankHash,
      cleanIfsc,
      bank_name !== undefined ? (sanitizeString(bank_name, 120) || null) : null,
      cleanUpi ? encryptField(cleanUpi) : null,
      bankChanged ? 1 : 0,
      bankChanged ? 1 : 0,
      idChanged ? 1 : 0,
      idChanged ? 1 : 0,
      idChanged ? 1 : 0,
      req.user.role,
      idChanged ? 1 : 0,
      req.user.role,
      borrowerId,
    ]
  );

  if (bankChanged) {
    await securityService.logSecurityEvent({
      eventType: 'BANK_DETAILS_CHANGED',
      severity: 'high',
      actorRole: req.user.role,
      actorId: req.user.id,
      req,
      details: { target_borrower_id: borrowerId, cooling_off_hours: Number(process.env.BANK_CHANGE_FREEZE_HOURS ?? 24) },
    });
  }

  if (idChanged) {
    await securityService.logSecurityEvent({
      eventType: 'KYC_ID_CHANGED',
      severity: 'high',
      actorRole: req.user.role,
      actorId: req.user.id,
      req,
      details: { target_borrower_id: borrowerId, new_id_type: effectiveIdType },
    });
  }

  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'UPDATE_BORROWER_PROFILE',
    entityType: 'borrower',
    entityId: borrowerId,
    req,
  });

  const updated = await borrowerModel.findById(borrowerId);
  res.json({ success: true, message: 'Borrower profile updated.', profile: updated });
});

// PATCH /api/borrowers/:id/status (Admin only)
const updateBorrowerStatus = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const { status } = req.body;
  if (!['active', 'inactive', 'blocked'].includes(status)) {
    throw new AppError('Invalid borrower status.', 400);
  }
  const existing = await borrowerModel.findById(borrowerId);
  if (!existing) throw new AppError('Borrower not found.', 404);

  await query(
    `UPDATE borrowers
     SET status = ?,
         token_version = CASE WHEN ? = 'blocked' THEN token_version + 1 ELSE token_version END
     WHERE id = ?`,
    [status, status, borrowerId]
  );
  if (status === 'blocked') {
    let blacklistedCount = 0;
    if (req.body?.blacklist) {
      const blRes = await blacklistBorrowerIdentifiers(
        existing,
        sanitizeString(req.body.reason || 'Borrower account blocked by administrator', 500),
        req.user.id
      );
      blacklistedCount = blRes.length;
    }
    await securityService.logSecurityEvent({
      eventType: 'BORROWER_BLOCKED',
      severity: 'high',
      actorRole: 'admin',
      actorId: req.user.id,
      req,
      details: { borrower_id: borrowerId, sessions_revoked: true, blacklisted_hashes: blacklistedCount },
    });
  }
  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'UPDATE_BORROWER_STATUS',
    entityType: 'borrower',
    entityId: borrowerId,
    details: { status },
    req,
  });

  res.json({ success: true, message: `Borrower status updated to ${status}.` });
});

// GET /api/borrowers/:id/risk (Admin only)
const getBorrowerRisk = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const assessment = await riskService.assessBorrowerRisk(borrowerId);
  if (!assessment) throw new AppError('Borrower not found.', 404);
  res.json({ success: true, risk_assessment: assessment });
});

// GET /api/borrowers/:id/face-photo (Admin or self borrower)
const getFacePhoto = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const rows = await query('SELECT face_photo_path FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (rows.length === 0 || !rows[0].face_photo_path) {
    throw new AppError('Face scan photo not found.', 404);
  }
  const resolved = path.resolve(rows[0].face_photo_path);
  if (!isPathInsideDir(resolved, PRIVATE_UPLOAD_DIR)) {
    throw new AppError('Access denied.', 403);
  }
  if (!fs.existsSync(resolved)) {
    throw new AppError('Face scan file is missing on server.', 404);
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
  return res.sendFile(resolved);
});

async function executeBorrowerFaceMatch(borrowerId, { documentId = null, applicationId = null, verifiedBy = null, req = null } = {}) {
  const [borrower] = await query(
    'SELECT id, full_name, face_photo_path FROM borrowers WHERE id = ? LIMIT 1',
    [borrowerId]
  );
  if (!borrower) throw new AppError('Borrower not found.', 404);
  if (!borrower.face_photo_path || !fs.existsSync(path.resolve(borrower.face_photo_path))) {
    throw new AppError('Borrower has not completed a live face scan selfie yet.', 400);
  }

  let docRows = [];
  if (documentId) {
    docRows = await query(
      'SELECT id, application_id, document_type, original_filename, file_path, mime_type, extracted_data FROM borrower_documents WHERE id = ? AND borrower_id = ? LIMIT 1',
      [Number(documentId), borrowerId]
    );
  } else if (applicationId) {
    docRows = await query(
      "SELECT id, application_id, document_type, original_filename, file_path, mime_type, extracted_data FROM borrower_documents WHERE borrower_id = ? AND application_id = ? AND document_type = 'identity_proof' ORDER BY created_at DESC, id DESC LIMIT 1",
      [borrowerId, Number(applicationId)]
    );
  }
  if (docRows.length === 0) {
    docRows = await query(
      "SELECT id, application_id, document_type, original_filename, file_path, mime_type, extracted_data FROM borrower_documents WHERE borrower_id = ? AND document_type = 'identity_proof' ORDER BY created_at DESC, id DESC LIMIT 1",
      [borrowerId]
    );
  }

  if (docRows.length === 0) {
    throw new AppError('No identity proof document (Aadhaar/PAN/Passport) found for this borrower.', 404);
  }
  const idDoc = docRows[0];

  const faceMatch = await runHeavyJob('compareSelfieWithIdDocument', {
    selfiePath: path.resolve(borrower.face_photo_path),
    selfieMime: 'image/jpeg',
    documentPath: path.resolve(idDoc.file_path),
    documentMime: idDoc.mime_type,
    documentId: idDoc.id,
    documentName: idDoc.original_filename,
  });

  await query(
    `UPDATE borrowers SET
       face_match_status = ?,
       face_match_score = ?,
       face_match_details = ?,
       face_matched_at = NOW()
     WHERE id = ?`,
    [faceMatch.status, faceMatch.similarity_score, JSON.stringify(faceMatch), borrowerId]
  );

  // Sync face_match onto the compared identity document's extracted_data JSON
  let extracted = {};
  try {
    extracted = typeof idDoc.extracted_data === 'object' && idDoc.extracted_data
      ? { ...idDoc.extracted_data }
      : JSON.parse(idDoc.extracted_data || '{}');
  } catch {
    extracted = {};
  }
  extracted.face_match = faceMatch;
  await query('UPDATE borrower_documents SET extracted_data = ? WHERE id = ?', [JSON.stringify(extracted), idDoc.id]);

  const vrStatus = faceMatch.status === 'Matched' ? 'Verified' : (faceMatch.status === 'Mismatch' ? 'Rejected' : 'Needs Review');
  await query(
    `INSERT INTO verification_records (entity_type, entity_id, borrower_id, application_id, status, ocr_comparison_summary, notes, verified_by)
     VALUES ('borrower', ?, ?, ?, ?, ?, ?, ?)`,
    [
      borrowerId,
      borrowerId,
      idDoc.application_id || null,
      vrStatus,
      JSON.stringify({ face_match: faceMatch }),
      faceMatch.reason,
      verifiedBy,
    ]
  );

  if (req) {
    await logAudit({
      actorRole: req.user?.role || 'system',
      actorId: req.user?.id || null,
      action: 'BIOMETRIC_FACE_MATCH',
      entityType: 'borrower',
      entityId: borrowerId,
      details: {
        document_id: idDoc.id,
        status: faceMatch.status,
        similarity_score: faceMatch.similarity_score,
        distance: faceMatch.distance,
      },
      req,
    });
  }

  return faceMatch;
}

// POST /api/borrowers/:id/face-photo (Borrower updates/completes face scan)
const uploadBorrowerFacePhoto = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  if (!req.file) {
    throw new AppError('Please capture a live face photo first.', 400);
  }

  const sigCheck = verifyUploadedFileSignature(req.file.path, req.file.mimetype);
  if (!sigCheck.valid) {
    if (fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
    securityService.logSecurityEvent({
      eventType: 'INVALID_FILE_SIGNATURE',
      severity: 'high',
      actorRole: req.user.role,
      actorId: req.user.id,
      req,
      details: { context: 'face_scan', reason: sigCheck.reason, mime: req.file.mimetype },
    }).catch(() => {});
    throw new AppError(sigCheck.reason, 400);
  }

  const faceCheck = await runHeavyJob('verifySelfiePresence', {
    filePath: req.file.path,
    mimeType: req.file.mimetype,
  });
  if (!faceCheck.valid) {
    if (fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
    throw new AppError(faceCheck.reason, 400);
  }

  await query(
    'UPDATE borrowers SET face_photo_path = ?, face_scan_verified = 1, face_scanned_at = NOW(), face_match_status = ?, face_match_score = NULL, face_match_details = NULL, face_matched_at = NULL WHERE id = ?',
    [req.file.path, 'Not Checked', borrowerId]
  );
  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'UPLOAD_FACE_SCAN',
    entityType: 'borrower',
    entityId: borrowerId,
    details: { selfie_confidence: faceCheck.confidence },
    req,
  });

  // Automatically compare against existing identity_proof document if one is already uploaded
  let faceMatch = null;
  try {
    const existingIdDocs = await query(
      "SELECT id FROM borrower_documents WHERE borrower_id = ? AND document_type = 'identity_proof' ORDER BY created_at DESC, id DESC LIMIT 1",
      [borrowerId]
    );
    if (existingIdDocs.length > 0) {
      faceMatch = await executeBorrowerFaceMatch(borrowerId, {
        documentId: existingIdDocs[0].id,
        req,
      });
    }
  } catch (err) {
    console.warn('Auto biometric face match after selfie upload skipped:', err.message);
  }

  res.json({
    success: true,
    message: faceMatch
      ? `Live face scan verified (${Math.round(faceCheck.confidence * 100)}% detection). ID match: ${faceMatch.status}${faceMatch.similarity_score !== null ? ` (${faceMatch.similarity_score}%)` : ''}.`
      : 'Live face scan verified and saved successfully.',
    selfie_confidence: faceCheck.confidence,
    face_match: faceMatch,
  });
});

// POST /api/borrowers/:id/face-match (Admin runs biometric selfie vs ID card comparison)
const runBorrowerFaceMatch = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  const documentId = req.body?.document_id ? Number(req.body.document_id) : null;
  const applicationId = req.body?.application_id ? Number(req.body.application_id) : null;
  const faceMatch = await executeBorrowerFaceMatch(borrowerId, {
    documentId,
    applicationId,
    verifiedBy: req.user.id,
    req,
  });
  res.json({
    success: true,
    message: faceMatch.reason,
    face_match: faceMatch,
  });
});

// DELETE /api/borrowers/:id (Admin permanently removes a fake/fraudulent borrower account with no ledger history)
const deleteBorrowerAccount = asyncHandler(async (req, res) => {
  const borrowerId = Number(req.params.id);
  if (!Number.isInteger(borrowerId) || borrowerId <= 0) {
    throw new AppError('Invalid borrower ID.', 400);
  }

  const reason = sanitizeString(req.body?.reason || 'Removed by admin as fake/fraudulent account', 500);
  if (reason.length < 5) {
    throw new AppError('Please provide a reason (at least 5 characters) for removing this account.', 400);
  }
  const shouldBlockIp = Boolean(req.body?.block_ip);
  const shouldBlacklist = req.body?.add_to_blacklist !== undefined ? Boolean(req.body.add_to_blacklist) : true;

  const rows = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (rows.length === 0) {
    throw new AppError('Borrower account not found.', 404);
  }
  const borrower = decryptBorrowerRow(rows[0]);

  // Protect financial & audit integrity: cannot permanently erase borrowers with loans or transactions
  const [loanCountRows, txCountRows, docRows] = await Promise.all([
    query('SELECT COUNT(*) AS cnt FROM loans WHERE borrower_id = ?', [borrowerId]),
    query('SELECT COUNT(*) AS cnt FROM transactions WHERE borrower_id = ?', [borrowerId]),
    query('SELECT file_path FROM borrower_documents WHERE borrower_id = ?', [borrowerId]),
  ]);

  const loanCount = Number(loanCountRows[0]?.cnt || 0);
  const txCount = Number(txCountRows[0]?.cnt || 0);
  if (loanCount > 0 || txCount > 0) {
    throw new AppError(
      `Cannot permanently remove ${borrower.full_name} because ${loanCount} loan(s) and ${txCount} financial transaction(s) exist in the ledger. Set their status to "Blocked" instead to lock them out while preserving accounting records.`,
      409,
      { loan_count: loanCount, transaction_count: txCount }
    );
  }

  const filesToDelete = [];
  if (borrower.face_photo_path) filesToDelete.push(borrower.face_photo_path);
  for (const d of docRows) {
    if (d.file_path) filesToDelete.push(d.file_path);
  }

  const candidateIps = [];
  const adminIp = getClientIp(req);
  if (shouldBlockIp) {
    for (const ip of [borrower.registration_ip, borrower.last_login_ip]) {
      if (ip && !isLoopbackIp(ip) && ip !== adminIp && !candidateIps.includes(ip)) {
        candidateIps.push(ip);
      }
    }
  }

  await withTransaction(async (conn) => {
    await logAudit({
      actorRole: 'admin',
      actorId: req.user.id,
      action: 'FAKE_ACCOUNT_DELETED',
      entityType: 'borrower',
      entityId: borrowerId,
      details: {
        borrower_code: borrower.borrower_code,
        full_name: borrower.full_name,
        email: borrower.email,
        mobile: borrower.mobile,
        id_type: borrower.id_type,
        id_number_masked: maskIdNumber(borrower.id_number),
        registration_ip: borrower.registration_ip || null,
        last_login_ip: borrower.last_login_ip || null,
        reason,
        block_ip_requested: shouldBlockIp,
        blocked_ips: candidateIps,
      },
      req,
    }, conn);

    await conn.execute(
      "DELETE FROM notifications WHERE recipient_role = 'borrower' AND recipient_id = ?",
      [borrowerId]
    );

    const normalizedId = normalizeIdNumber(borrower.id_number);
    await conn.execute(
      'DELETE FROM registration_verifications WHERE email = ? OR mobile = ? OR id_number_norm = ?',
      [borrower.email, borrower.mobile, normalizedId]
    ).catch(() => {});

    await conn.execute('DELETE FROM borrowers WHERE id = ?', [borrowerId]);
  });

  // Remove private uploaded KYC documents & selfie safely after transaction commits
  let removedFiles = 0;
  for (const filePath of filesToDelete) {
    try {
      const resolved = path.resolve(filePath);
      if (isPathInsideDir(resolved, PRIVATE_UPLOAD_DIR) && fs.existsSync(resolved)) {
        fs.unlinkSync(resolved);
        removedFiles += 1;
      }
    } catch {
      // Non-fatal cleanup warning
    }
  }

  // Optionally blacklist HMAC-SHA256 hashes (zero raw PII stored) to prevent re-registration
  let blacklistedHashes = [];
  if (shouldBlacklist) {
    try {
      blacklistedHashes = await blacklistBorrowerIdentifiers(borrower, reason, req.user.id);
    } catch (err) {
      console.warn('[Blacklist] Could not blacklist removed borrower:', err.message);
    }
  }

  // Optionally block associated IP addresses from re-registering
  const blockedIps = [];
  for (const ip of candidateIps) {
    try {
      await securityService.blockIp({
        ipAddress: ip,
        reason: `Fake account removed (${borrower.borrower_code}): ${reason}`,
        blockedBy: req.user.id,
        source: 'manual',
      });
      blockedIps.push(ip);
    } catch {
      // Non-fatal IP block error
    }
  }

  await securityService.logSecurityEvent({
    eventType: 'FAKE_ACCOUNT_DELETED',
    severity: 'high',
    actorRole: 'admin',
    actorId: req.user.id,
    identifier: borrower.email,
    req,
    details: {
      borrower_id: borrowerId,
      borrower_code: borrower.borrower_code,
      full_name: borrower.full_name,
      id_number_masked: maskIdNumber(borrower.id_number),
      reason,
      files_removed: removedFiles,
      blocked_ips: blockedIps,
      blacklisted_hashes: blacklistedHashes.length,
    },
  });

  res.json({
    success: true,
    message: blockedIps.length
      ? `Removed fake account ${borrower.full_name} (${borrower.borrower_code}), blacklisted ${blacklistedHashes.length} identifier hash(es), and blocked IP: ${blockedIps.join(', ')}.`
      : `Removed fake account ${borrower.full_name} (${borrower.borrower_code})${blacklistedHashes.length ? ` and blacklisted ${blacklistedHashes.length} identifier hash(es)` : ''}.`,
    deleted: {
      id: borrowerId,
      borrower_code: borrower.borrower_code,
      full_name: borrower.full_name,
      files_removed: removedFiles,
      blocked_ips: blockedIps,
      blacklisted_hashes: blacklistedHashes.length,
    },
  });
});

module.exports = {
  listBorrowers,
  getBorrowerProfile,
  updateBorrowerProfile,
  updateBorrowerStatus,
  deleteBorrowerAccount,
  getBorrowerRisk,
  getFacePhoto,
  uploadBorrowerFacePhoto,
  runBorrowerFaceMatch,
  executeBorrowerFaceMatch,
};
