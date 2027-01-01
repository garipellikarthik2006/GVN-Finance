const fs = require('fs');
const path = require('path');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { runHeavyJob } = require('../services/heavyJobRunner');
const { logAudit } = require('../utils/auditLogger');
const { sanitizeString } = require('../utils/validator');
const { isPathInsideDir, maskIdNumber } = require('../utils/securityConfig');
const { decryptBorrowerRow } = require('../utils/cryptoVault');
const { verifyUploadedFileSignature, PRIVATE_UPLOAD_DIR } = require('../middleware/uploadMiddleware');
const securityService = require('../services/securityService');

const ALLOWED_DOC_TYPES = [
  'identity_proof',
  'address_proof',
  'income_proof',
  'gold_document',
  'vehicle_rc',
  'property_document',
  'asset_photo',
  'other',
];

// POST /api/documents/upload
const uploadDocumentHandler = asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new AppError('Please attach a valid PDF or image file (max 10 MB).', 400);
  }

  const borrowerId = req.user.role === 'borrower' ? req.user.id : Number(req.body.borrower_id);
  if (!borrowerId) throw new AppError('Borrower ID is required.', 400);

  const docType = ALLOWED_DOC_TYPES.includes(req.body.document_type) ? req.body.document_type : 'other';
  const applicationId = req.body.application_id ? Number(req.body.application_id) : null;
  const loanId = req.body.loan_id ? Number(req.body.loan_id) : null;

  const removeUploadedFile = () => {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
  };

  // Magic-byte verification prevents spoofed executables/HTML renamed as PDF/JPG
  const sigCheck = verifyUploadedFileSignature(req.file.path, req.file.mimetype);
  if (!sigCheck.valid) {
    removeUploadedFile();
    securityService.logSecurityEvent({
      eventType: 'INVALID_FILE_SIGNATURE',
      severity: 'high',
      actorRole: req.user.role,
      actorId: req.user.id,
      req,
      details: { filename: req.file.originalname.slice(0, 120), mime: req.file.mimetype, reason: sigCheck.reason },
    }).catch(() => {});
    throw new AppError(sigCheck.reason, 400);
  }

  // Verify ownership of linked application_id / loan_id (prevents cross-borrower IDOR injection)
  if (applicationId) {
    const appRows = await query('SELECT id, borrower_id FROM loan_applications WHERE id = ? LIMIT 1', [applicationId]);
    if (appRows.length === 0 || (req.user.role === 'borrower' && appRows[0].borrower_id !== req.user.id)) {
      removeUploadedFile();
      securityService.logSecurityEvent({
        eventType: 'IDOR_ATTEMPT',
        severity: 'critical',
        actorRole: req.user.role,
        actorId: req.user.id,
        req,
        details: { resource: 'loan_application', application_id: applicationId, action: 'upload_document' },
      }).catch(() => {});
      throw new AppError('Access denied: invalid application reference.', 403);
    }
  }
  if (loanId) {
    const loanRows = await query('SELECT id, borrower_id FROM loans WHERE id = ? LIMIT 1', [loanId]);
    if (loanRows.length === 0 || (req.user.role === 'borrower' && loanRows[0].borrower_id !== req.user.id)) {
      removeUploadedFile();
      securityService.logSecurityEvent({
        eventType: 'IDOR_ATTEMPT',
        severity: 'critical',
        actorRole: req.user.role,
        actorId: req.user.id,
        req,
        details: { resource: 'loan', loan_id: loanId, action: 'upload_document' },
      }).catch(() => {});
      throw new AppError('Access denied: invalid loan reference.', 403);
    }
  }

  const [rawBorrower] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!rawBorrower) {
    removeUploadedFile();
    throw new AppError('Borrower not found.', 404);
  }
  const borrower = decryptBorrowerRow(rawBorrower);

  const analysis = await runHeavyJob('analyzeUploadedDocument', {
    filePath: req.file.path,
    mimeType: req.file.mimetype,
    borrower,
    documentType: docType,
  });

  // Server-side biometric facial comparison when uploading an identity proof and borrower has a live selfie
  let faceMatch = null;
  if (docType === 'identity_proof' && borrower.face_photo_path && fs.existsSync(path.resolve(borrower.face_photo_path))) {
    try {
      faceMatch = await runHeavyJob('compareSelfieWithIdDocument', {
        selfiePath: path.resolve(borrower.face_photo_path),
        selfieMime: 'image/jpeg',
        documentPath: path.resolve(req.file.path),
        documentMime: req.file.mimetype,
        documentName: req.file.originalname.slice(0, 255),
      });
      analysis.extractedData.face_match = faceMatch;
      if (faceMatch.status === 'Matched') {
        analysis.matchedFields.push(`Biometric face match confirmed (${faceMatch.similarity_score}% similarity)`);
      } else if (faceMatch.status === 'Mismatch') {
        analysis.mismatchedFields.push(
          `Biometric face mismatch with borrower selfie (${faceMatch.similarity_score ?? 0}% similarity)`
        );
      } else if (faceMatch.status === 'Needs Review') {
        analysis.missingFields.push(
          `Borderline biometric face similarity (${faceMatch.similarity_score ?? 0}%) — verify visually`
        );
      } else if (faceMatch.status === 'No ID Face') {
        analysis.missingFields.push('No portrait face detected on ID proof for automated biometric match');
      }
    } catch (err) {
      console.warn('Biometric face matching during upload skipped:', err.message);
    }
  }

  // Duplicate file detection by SHA-256 hash
  const dupRows = await query('SELECT id, borrower_id, original_filename FROM borrower_documents WHERE file_hash = ? LIMIT 1', [analysis.fileHash]);
  const isDuplicate = dupRows.length > 0 ? 1 : 0;

  if (isDuplicate) {
    analysis.mismatchedFields.push(
      `Duplicate file detected (matches existing document #${dupRows[0].id}: ${dupRows[0].original_filename})`
    );
  }

  const insertRes = await query(
    `INSERT INTO borrower_documents (
      borrower_id, application_id, loan_id, document_type,
      original_filename, stored_filename, file_path, mime_type, file_size,
      file_hash, is_duplicate, ocr_text, extracted_data,
      mismatched_fields, missing_fields, document_expiry_date, is_expired, verification_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Needs Review')`,
    [
      borrowerId,
      applicationId,
      loanId,
      docType,
      req.file.originalname.slice(0, 255),
      req.file.filename,
      req.file.path,
      req.file.mimetype,
      req.file.size,
      analysis.fileHash,
      isDuplicate,
      analysis.ocrText,
      JSON.stringify(analysis.extractedData),
      JSON.stringify(analysis.mismatchedFields),
      JSON.stringify(analysis.missingFields),
      analysis.expiryDate,
      analysis.isExpired ? 1 : 0,
    ]
  );

  if (faceMatch) {
    faceMatch.document_id = insertRes.insertId;
    await query(
      `UPDATE borrowers SET
         face_match_status = ?,
         face_match_score = ?,
         face_match_details = ?,
         face_matched_at = NOW()
       WHERE id = ?`,
      [faceMatch.status, faceMatch.similarity_score, JSON.stringify(faceMatch), borrowerId]
    );
  }

  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'UPLOAD_DOCUMENT',
    entityType: 'borrower_document',
    entityId: insertRes.insertId,
    details: {
      document_type: docType,
      is_duplicate: Boolean(isDuplicate),
      is_expired: analysis.isExpired,
      ...(faceMatch ? { face_match_status: faceMatch.status, face_match_score: faceMatch.similarity_score } : {}),
    },
    req,
  });

  res.status(201).json({
    success: true,
    message: 'Document uploaded and scanned. Pending lender verification.',
    document: {
      id: insertRes.insertId,
      document_type: docType,
      original_filename: req.file.originalname,
      is_duplicate: Boolean(isDuplicate),
      is_expired: analysis.isExpired,
      document_expiry_date: analysis.expiryDate,
      extracted_data: analysis.extractedData,
      mismatched_fields: analysis.mismatchedFields,
      missing_fields: analysis.missingFields,
      verification_status: 'Needs Review',
      disclaimer: analysis.disclaimer,
    },
  });
});

// GET /api/documents
const listDocuments = asyncHandler(async (req, res) => {
  const { status = '', type = '', borrower_id = '', search = '', limit = 50, offset = 0 } = req.query;
  const where = [];
  const params = [];

  if (req.user.role === 'borrower') {
    where.push('d.borrower_id = ?');
    params.push(req.user.id);
  } else if (borrower_id) {
    where.push('d.borrower_id = ?');
    params.push(Number(borrower_id));
  }
  if (status) {
    where.push('d.verification_status = ?');
    params.push(status);
  }
  if (type) {
    where.push('d.document_type = ?');
    params.push(type);
  }
  if (search) {
    where.push('(d.original_filename LIKE ? OR b.full_name LIKE ? OR b.borrower_code LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const rows = await query(
    `SELECT d.id, d.borrower_id, d.application_id, d.loan_id, d.document_type,
            d.original_filename, d.mime_type, d.file_size, d.is_duplicate,
            d.ocr_text, d.extracted_data, d.mismatched_fields, d.missing_fields,
            d.document_expiry_date, d.is_expired, d.verification_status, d.verification_notes,
            d.verified_at, d.created_at,
            b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile, b.id_type, b.id_number,
            la.application_code
     FROM borrower_documents d
     JOIN borrowers b ON b.id = d.borrower_id
     LEFT JOIN loan_applications la ON la.id = d.application_id
     ${whereSql}
     ORDER BY d.created_at DESC
     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    params
  );

  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM borrower_documents d
     JOIN borrowers b ON b.id = d.borrower_id
     ${whereSql}`,
    params
  );

  const safeRows = rows.map((r) => {
    const plain = decryptBorrowerRow(r);
    return { ...plain, id_number: maskIdNumber(plain.id_number) };
  });
  res.json({ success: true, rows: safeRows, total: Number(countRows[0]?.total || 0) });
});

// GET /api/documents/:id/file (Private secure streaming)
const getDocumentFile = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const rows = await query('SELECT * FROM borrower_documents WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) throw new AppError('Document not found.', 404);
  const doc = rows[0];

  if (req.user.role === 'borrower' && doc.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }

  const resolved = path.resolve(doc.file_path);
  if (!isPathInsideDir(resolved, PRIVATE_UPLOAD_DIR)) {
    securityService.logSecurityEvent({
      eventType: 'PATH_TRAVERSAL_BLOCKED',
      severity: 'critical',
      actorRole: req.user.role,
      actorId: req.user.id,
      req,
      details: { document_id: id },
    }).catch(() => {});
    throw new AppError('Access denied.', 403);
  }
  if (!fs.existsSync(resolved)) {
    throw new AppError('Stored document file not found on server.', 404);
  }

  res.setHeader('Content-Type', doc.mime_type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.original_filename)}"`);
  return res.sendFile(resolved);
});

// PUT /api/documents/:id/verify (Admin only)
const verifyDocument = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { verification_status, verification_notes = '' } = req.body;
  if (!['Verified', 'Needs Review', 'Rejected'].includes(verification_status)) {
    throw new AppError('Invalid verification status.', 400);
  }

  const rows = await query(
    `SELECT d.*, b.email AS borrower_email, b.full_name AS borrower_name
     FROM borrower_documents d JOIN borrowers b ON b.id = d.borrower_id
     WHERE d.id = ? LIMIT 1`,
    [id]
  );
  if (rows.length === 0) throw new AppError('Document not found.', 404);
  const doc = rows[0];

  await query(
    `UPDATE borrower_documents SET
       verification_status = ?,
       verification_notes = ?,
       verified_by = ?,
       verified_at = NOW()
     WHERE id = ?`,
    [verification_status, sanitizeString(verification_notes, 1000), req.user.id, id]
  );

  await query(
    `INSERT INTO verification_records (entity_type, entity_id, borrower_id, application_id, status, ocr_comparison_summary, notes, verified_by)
     VALUES ('document', ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      doc.borrower_id,
      doc.application_id,
      verification_status,
      JSON.stringify({
        mismatched_fields: doc.mismatched_fields,
        missing_fields: doc.missing_fields,
        is_duplicate: doc.is_duplicate,
        is_expired: doc.is_expired,
      }),
      sanitizeString(verification_notes, 1000),
      req.user.id,
    ]
  );

  if (verification_status === 'Verified' || verification_status === 'Rejected') {
    const notificationService = require('../services/notificationService');
    await notificationService.createNotification({
      recipientRole: 'borrower',
      recipientId: doc.borrower_id,
      type: verification_status === 'Rejected' ? 'docs_requested' : 'system',
      title: `Document ${verification_status}: ${doc.original_filename}`,
      message: `Your uploaded ${String(doc.document_type || 'document').replace(/_/g, ' ')} (${doc.original_filename}) was marked "${verification_status}" by the lender.${verification_notes ? ` Notes: ${verification_notes}` : ''}`,
      emailTo: doc.borrower_email,
      sendEmail: true,
    });
  }

  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'VERIFY_DOCUMENT',
    entityType: 'borrower_document',
    entityId: id,
    details: { verification_status, verification_notes },
    req,
  });

  res.json({ success: true, message: `Document marked as "${verification_status}".` });
});

// POST /api/documents/:id/rescan (Admin re-runs enhanced OCR + PDF extraction)
const rescanDocument = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const rows = await query('SELECT * FROM borrower_documents WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) throw new AppError('Document not found.', 404);
  const doc = rows[0];

  const resolved = path.resolve(doc.file_path);
  if (!fs.existsSync(resolved)) {
    throw new AppError('Stored document file not found on server.', 404);
  }

  const [rawBorrower] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [doc.borrower_id]);
  const borrower = rawBorrower ? decryptBorrowerRow(rawBorrower) : null;
  const analysis = await runHeavyJob('analyzeUploadedDocument', {
    filePath: resolved,
    mimeType: doc.mime_type,
    borrower,
    documentType: doc.document_type,
  });

  let faceMatch = null;
  if (doc.document_type === 'identity_proof' && borrower?.face_photo_path && fs.existsSync(path.resolve(borrower.face_photo_path))) {
    try {
      faceMatch = await runHeavyJob('compareSelfieWithIdDocument', {
        selfiePath: path.resolve(borrower.face_photo_path),
        selfieMime: 'image/jpeg',
        documentPath: resolved,
        documentMime: doc.mime_type,
        documentId: doc.id,
        documentName: doc.original_filename,
      });
      analysis.extractedData.face_match = faceMatch;
      if (faceMatch.status === 'Matched') {
        analysis.matchedFields.push(`Biometric face match confirmed (${faceMatch.similarity_score}% similarity)`);
      } else if (faceMatch.status === 'Mismatch') {
        analysis.mismatchedFields.push(
          `Biometric face mismatch with borrower selfie (${faceMatch.similarity_score ?? 0}% similarity)`
        );
      } else if (faceMatch.status === 'Needs Review') {
        analysis.missingFields.push(
          `Borderline biometric face similarity (${faceMatch.similarity_score ?? 0}%) — verify visually`
        );
      }
      await query(
        `UPDATE borrowers SET
           face_match_status = ?,
           face_match_score = ?,
           face_match_details = ?,
           face_matched_at = NOW()
         WHERE id = ?`,
        [faceMatch.status, faceMatch.similarity_score, JSON.stringify(faceMatch), doc.borrower_id]
      );
    } catch (err) {
      console.warn('Biometric face matching during rescan skipped:', err.message);
    }
  }

  await query(
    `UPDATE borrower_documents SET
       ocr_text = ?,
       extracted_data = ?,
       mismatched_fields = ?,
       missing_fields = ?,
       document_expiry_date = ?,
       is_expired = ?
     WHERE id = ?`,
    [
      analysis.ocrText,
      JSON.stringify(analysis.extractedData),
      JSON.stringify(analysis.mismatchedFields),
      JSON.stringify(analysis.missingFields),
      analysis.expiryDate,
      analysis.isExpired ? 1 : 0,
      id,
    ]
  );

  res.json({
    success: true,
    message: 'OCR scan re-run successfully.',
    ocr_text: analysis.ocrText,
    extracted_data: analysis.extractedData,
    mismatched_fields: analysis.mismatchedFields,
    missing_fields: analysis.missingFields,
  });
});

module.exports = {
  uploadDocumentHandler,
  listDocuments,
  getDocumentFile,
  verifyDocument,
  rescanDocument,
};
