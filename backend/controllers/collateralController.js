const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { logAudit } = require('../utils/auditLogger');
const { sanitizeString, requireFields, assertNonNegativeNumber } = require('../utils/validator');
const securityService = require('../services/securityService');

// POST /api/collateral
const createCollateral = asyncHandler(async (req, res) => {
  requireFields(req.body, ['collateral_type', 'title', 'estimated_value']);
  const borrowerId = req.user.role === 'borrower' ? req.user.id : Number(req.body.borrower_id);
  if (!borrowerId) throw new AppError('Borrower ID is required.', 400);

  const applicationId = req.body.application_id ? Number(req.body.application_id) : null;
  const loanId = req.body.loan_id ? Number(req.body.loan_id) : null;

  if (applicationId) {
    const appRows = await query('SELECT id, borrower_id FROM loan_applications WHERE id = ? LIMIT 1', [applicationId]);
    if (appRows.length === 0 || (req.user.role === 'borrower' && appRows[0].borrower_id !== req.user.id)) {
      securityService.logSecurityEvent({
        eventType: 'IDOR_ATTEMPT',
        severity: 'critical',
        actorRole: req.user.role,
        actorId: req.user.id,
        req,
        details: { resource: 'loan_application', application_id: applicationId, action: 'create_collateral' },
      }).catch(() => {});
      throw new AppError('Access denied: invalid application reference.', 403);
    }
  }
  if (loanId) {
    const loanRows = await query('SELECT id, borrower_id FROM loans WHERE id = ? LIMIT 1', [loanId]);
    if (loanRows.length === 0 || (req.user.role === 'borrower' && loanRows[0].borrower_id !== req.user.id)) {
      securityService.logSecurityEvent({
        eventType: 'IDOR_ATTEMPT',
        severity: 'critical',
        actorRole: req.user.role,
        actorId: req.user.id,
        req,
        details: { resource: 'loan', loan_id: loanId, action: 'create_collateral' },
      }).catch(() => {});
      throw new AppError('Access denied: invalid loan reference.', 403);
    }
  }

  const type = ['gold', 'vehicle', 'property', 'other'].includes(req.body.collateral_type)
    ? req.body.collateral_type
    : 'other';
  const title = sanitizeString(req.body.title, 180);
  const estimatedValue = assertNonNegativeNumber(req.body.estimated_value, 'Estimated value');

  const resInsert = await query(
    `INSERT INTO collaterals (
      borrower_id, application_id, loan_id, collateral_type, title, estimated_value,
      gold_type, gold_weight_grams, gold_purity,
      vehicle_category, vehicle_reg_number, vehicle_manufacturer, vehicle_model, vehicle_rc_details, vehicle_insurance_info,
      property_type, property_location, property_description,
      ownership_evidence_notes, details, inspection_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`,
    [
      borrowerId,
      req.body.application_id ? Number(req.body.application_id) : null,
      req.body.loan_id ? Number(req.body.loan_id) : null,
      type,
      title,
      estimatedValue,
      req.body.gold_type ? sanitizeString(req.body.gold_type, 100) : null,
      req.body.gold_weight_grams ? Number(req.body.gold_weight_grams) : null,
      req.body.gold_purity ? sanitizeString(req.body.gold_purity, 40) : null,
      req.body.vehicle_category ? sanitizeString(req.body.vehicle_category, 80) : null,
      req.body.vehicle_reg_number ? sanitizeString(req.body.vehicle_reg_number, 40) : null,
      req.body.vehicle_manufacturer ? sanitizeString(req.body.vehicle_manufacturer, 80) : null,
      req.body.vehicle_model ? sanitizeString(req.body.vehicle_model, 80) : null,
      req.body.vehicle_rc_details ? sanitizeString(req.body.vehicle_rc_details, 255) : null,
      req.body.vehicle_insurance_info ? sanitizeString(req.body.vehicle_insurance_info, 255) : null,
      req.body.property_type ? sanitizeString(req.body.property_type, 80) : null,
      req.body.property_location ? sanitizeString(req.body.property_location, 255) : null,
      req.body.property_description ? sanitizeString(req.body.property_description, 1000) : null,
      req.body.ownership_evidence_notes ? sanitizeString(req.body.ownership_evidence_notes, 500) : null,
      JSON.stringify(req.body.details || {}),
    ]
  );

  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'CREATE_COLLATERAL',
    entityType: 'collateral',
    entityId: resInsert.insertId,
    details: { collateral_type: type, title, estimated_value: estimatedValue },
    req,
  });

  res.status(201).json({
    success: true,
    message: 'Collateral record submitted for lender physical & ownership inspection.',
    collateral_id: resInsert.insertId,
  });
});

// GET /api/collateral
const listCollateral = asyncHandler(async (req, res) => {
  const { type = '', status = '', search = '', limit = 50, offset = 0 } = req.query;
  const where = [];
  const params = [];

  if (req.user.role === 'borrower') {
    where.push('c.borrower_id = ?');
    params.push(req.user.id);
  }
  if (type) {
    where.push('c.collateral_type = ?');
    params.push(type);
  }
  if (status) {
    where.push('c.inspection_status = ?');
    params.push(status);
  }
  if (search) {
    where.push('(c.title LIKE ? OR b.full_name LIKE ? OR c.vehicle_reg_number LIKE ? OR c.property_location LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const rows = await query(
    `SELECT c.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile,
            la.application_code, l.loan_code
     FROM collaterals c
     JOIN borrowers b ON b.id = c.borrower_id
     LEFT JOIN loan_applications la ON la.id = c.application_id
     LEFT JOIN loans l ON l.id = c.loan_id
     ${whereSql}
     ORDER BY c.created_at DESC
     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    params
  );

  if (rows.length > 0) {
    const borrowerIds = [...new Set(rows.map((r) => r.borrower_id).filter(Boolean))];
    const placeholders = borrowerIds.map(() => '?').join(',');
    const docs = await query(
      `SELECT id, borrower_id, application_id, loan_id, document_type, original_filename,
              mime_type, verification_status, verification_notes, created_at
       FROM borrower_documents
       WHERE borrower_id IN (${placeholders})
       ORDER BY FIELD(document_type, 'asset_photo', 'gold_document', 'vehicle_rc', 'property_document', 'identity_proof', 'address_proof', 'income_proof', 'other'), created_at DESC`,
      borrowerIds
    );

    const collateralDocTypes = new Set(['asset_photo', 'gold_document', 'vehicle_rc', 'property_document']);
    for (const c of rows) {
      c.documents = docs.filter((d) => {
        if (d.borrower_id !== c.borrower_id) return false;
        if (c.application_id && d.application_id === c.application_id) return true;
        if (c.loan_id && d.loan_id === c.loan_id) return true;
        if (!d.application_id && !d.loan_id && collateralDocTypes.has(d.document_type)) return true;
        return false;
      });
    }
  }

  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM collaterals c
     JOIN borrowers b ON b.id = c.borrower_id
     ${whereSql}`,
    params
  );

  res.json({ success: true, rows, total: Number(countRows[0]?.total || 0) });
});

// PUT /api/collateral/:id/inspect (Admin only)
const inspectCollateral = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const {
    inspection_status,
    appraised_value,
    valuation_notes = '',
    custody_locker_id,
    seal_number,
    lien_type,
    lien_reference,
    custody_notes,
  } = req.body;
  if (!['Pending', 'Inspected', 'Verified', 'Rejected'].includes(inspection_status)) {
    throw new AppError('Invalid inspection status.', 400);
  }

  const existing = await query('SELECT * FROM collaterals WHERE id = ? LIMIT 1', [id]);
  if (existing.length === 0) throw new AppError('Collateral record not found.', 404);
  const col = existing[0];

  const appraised = appraised_value !== undefined && appraised_value !== ''
    ? assertNonNegativeNumber(appraised_value, 'Appraised value')
    : col.appraised_value;

  const allowedLiens = ['none', 'sealed_pouch', 'rto_form_34', 'original_deed_custody', 'hypothecation', 'other'];
  const safeLien = lien_type && allowedLiens.includes(lien_type) ? lien_type : null;
  const custodyUpdated = Boolean(custody_locker_id || seal_number || (safeLien && safeLien !== 'none') || lien_reference);

  await query(
    `UPDATE collaterals SET
       inspection_status = ?,
       appraised_value = ?,
       valuation_notes = ?,
       custody_locker_id = COALESCE(?, custody_locker_id),
       seal_number = COALESCE(?, seal_number),
       lien_type = COALESCE(?, lien_type),
       lien_reference = COALESCE(?, lien_reference),
       custody_notes = COALESCE(?, custody_notes),
       custody_verified_at = CASE WHEN ? = 1 THEN NOW() ELSE custody_verified_at END,
       inspected_by = ?,
       inspected_at = NOW()
     WHERE id = ?`,
    [
      inspection_status,
      appraised,
      sanitizeString(valuation_notes, 1000),
      custody_locker_id !== undefined ? (sanitizeString(custody_locker_id, 80) || null) : null,
      seal_number !== undefined ? (sanitizeString(seal_number, 80) || null) : null,
      safeLien,
      lien_reference !== undefined ? (sanitizeString(lien_reference, 120) || null) : null,
      custody_notes !== undefined ? (sanitizeString(custody_notes, 500) || null) : null,
      custodyUpdated ? 1 : 0,
      req.user.id,
      id,
    ]
  );

  const verificationStatus =
    inspection_status === 'Verified' ? 'Verified' : inspection_status === 'Rejected' ? 'Rejected' : 'Needs Review';

  await query(
    `INSERT INTO verification_records (entity_type, entity_id, borrower_id, application_id, status, notes, verified_by)
     VALUES ('collateral', ?, ?, ?, ?, ?, ?)`,
    [id, col.borrower_id, col.application_id, verificationStatus, sanitizeString(valuation_notes, 1000), req.user.id]
  );

  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'INSPECT_COLLATERAL',
    entityType: 'collateral',
    entityId: id,
    details: { inspection_status, appraised_value: appraised },
    req,
  });

  res.json({ success: true, message: 'Collateral inspection & valuation updated.' });
});

module.exports = {
  createCollateral,
  listCollateral,
  inspectCollateral,
};
