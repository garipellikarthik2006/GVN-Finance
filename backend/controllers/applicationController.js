const { query, withTransaction } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { generateApplicationCode } = require('../utils/generateLoanId');
const { logAudit } = require('../utils/auditLogger');
const notificationService = require('../services/notificationService');
const riskService = require('../services/riskService');
const { encryptField, decryptBorrowerRow, blindIndex, normalizeIdentifierForHash } = require('../utils/cryptoVault');
const {
  sanitizeString,
  requireFields,
  assertPositiveNumber,
  assertNonNegativeNumber,
} = require('../utils/validator');

// POST /api/applications (Borrower creates multi-step application + optional collateral)
const createApplication = asyncHandler(async (req, res) => {
  const borrowerId = req.user.role === 'borrower' ? req.user.id : Number(req.body.borrower_id);
  if (!borrowerId) throw new AppError('Borrower ID is required.', 400);

  requireFields(req.body, [
    'requested_amount',
    'loan_purpose',
    'preferred_duration_months',
    'proposed_interest_rate',
    'interest_method',
    'preferred_repayment_frequency',
    'collateral_category',
  ]);

  if (!req.body.personal_info || typeof req.body.personal_info !== 'object') {
    throw new AppError('Personal & bank account details are mandatory.', 400);
  }
  requireFields(req.body.personal_info, [
    'residential_address',
    'occupation',
    'monthly_income',
    'bank_account_holder',
    'bank_name',
    'bank_account_number',
    'bank_ifsc',
    'upi_id',
  ]);
  assertPositiveNumber(req.body.personal_info.monthly_income, 'Monthly income');

  const requestedAmount = assertPositiveNumber(req.body.requested_amount, 'Requested amount');
  const durationMonths = Math.max(1, parseInt(req.body.preferred_duration_months, 10) || 1);
  const interestRate = assertPositiveNumber(req.body.proposed_interest_rate, 'Proposed interest rate');
  const interestMethod = ['simple_monthly', 'simple_annual', 'installment_emi', 'periodic'].includes(req.body.interest_method)
    ? req.body.interest_method
    : 'simple_monthly';
  const frequency = ['monthly', 'weekly', 'biweekly', 'quarterly', 'lump_sum'].includes(req.body.preferred_repayment_frequency)
    ? req.body.preferred_repayment_frequency
    : 'monthly';
  const collateralCategory = ['gold', 'vehicle', 'property', 'other'].includes(req.body.collateral_category)
    ? req.body.collateral_category
    : null;

  if (!collateralCategory) {
    throw new AppError('A valid collateral category (gold, vehicle, property, or other) is mandatory.', 400);
  }
  if (!req.body.collateral || typeof req.body.collateral !== 'object') {
    throw new AppError('Collateral details are mandatory.', 400);
  }
  requireFields(req.body.collateral, ['title', 'estimated_value', 'ownership_evidence_notes']);
  assertPositiveNumber(req.body.collateral.estimated_value, 'Collateral estimated value');

  if (collateralCategory === 'gold') {
    requireFields(req.body.collateral, ['gold_type', 'gold_weight_grams', 'gold_purity']);
    assertPositiveNumber(req.body.collateral.gold_weight_grams, 'Gold weight (grams)');
  } else if (collateralCategory === 'vehicle') {
    requireFields(req.body.collateral, [
      'vehicle_category', 'vehicle_reg_number', 'vehicle_manufacturer',
      'vehicle_model', 'vehicle_rc_details', 'vehicle_insurance_info',
    ]);
  } else if (collateralCategory === 'property') {
    requireFields(req.body.collateral, ['property_type', 'property_location', 'property_description']);
  }

  const appCode = await generateApplicationCode();

  const created = await withTransaction(async (conn) => {
    // Optionally update borrower personal info from Step 1
    if (req.body.personal_info && typeof req.body.personal_info === 'object') {
      const p = req.body.personal_info;
      const [existingRaw] = await conn.execute(
        'SELECT bank_account_number, bank_ifsc, upi_id FROM borrowers WHERE id = ? LIMIT 1',
        [borrowerId]
      );
      const existingBrw = decryptBorrowerRow(existingRaw[0] || {});
      const cleanBank = p.bank_account_number ? sanitizeString(p.bank_account_number, 40).replace(/\s+/g, '') : null;
      const cleanBankHash = cleanBank ? blindIndex(normalizeIdentifierForHash('bank_account', cleanBank), 'bank_account') : null;
      const cleanIfsc = p.bank_ifsc ? sanitizeString(p.bank_ifsc, 20).toUpperCase() : null;
      const cleanUpi = p.upi_id ? sanitizeString(p.upi_id, 120) : null;
      const bankChanged =
        (cleanBank && cleanBank !== String(existingBrw.bank_account_number || '').replace(/\s+/g, '')) ||
        (cleanIfsc && cleanIfsc !== String(existingBrw.bank_ifsc || '').toUpperCase()) ||
        (cleanUpi && cleanUpi !== String(existingBrw.upi_id || ''));

      await conn.execute(
        `UPDATE borrowers SET
          residential_address = COALESCE(?, residential_address),
          occupation = COALESCE(?, occupation),
          monthly_income = COALESCE(?, monthly_income),
          bank_account_holder = COALESCE(?, bank_account_holder),
          bank_account_number = COALESCE(?, bank_account_number),
          bank_account_hash = COALESCE(?, bank_account_hash),
          bank_ifsc = COALESCE(?, bank_ifsc),
          bank_name = COALESCE(?, bank_name),
          upi_id = COALESCE(?, upi_id),
          bank_details_changed_at = CASE WHEN ? = 1 THEN NOW() ELSE bank_details_changed_at END,
          bank_verified = CASE WHEN ? = 1 THEN 0 ELSE bank_verified END
         WHERE id = ?`,
        [
          p.residential_address ? sanitizeString(p.residential_address, 600) : null,
          p.occupation ? sanitizeString(p.occupation, 120) : null,
          p.monthly_income !== undefined ? Number(p.monthly_income) : null,
          p.bank_account_holder ? sanitizeString(p.bank_account_holder, 140) : null,
          cleanBank ? encryptField(cleanBank) : null,
          cleanBankHash,
          cleanIfsc,
          p.bank_name ? sanitizeString(p.bank_name, 120) : null,
          cleanUpi ? encryptField(cleanUpi) : null,
          bankChanged ? 1 : 0,
          bankChanged ? 1 : 0,
          borrowerId,
        ]
      );
    }

    const [appRes] = await conn.execute(
      `INSERT INTO loan_applications (
        application_code, borrower_id, requested_amount, loan_purpose,
        preferred_duration_months, proposed_interest_rate, interest_method,
        preferred_repayment_frequency, collateral_category, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`,
      [
        appCode,
        borrowerId,
        requestedAmount,
        sanitizeString(req.body.loan_purpose, 255),
        durationMonths,
        interestRate,
        interestMethod,
        frequency,
        collateralCategory,
      ]
    );

    const applicationId = appRes.insertId;

    // Step 3 collateral record if provided
    let collateralId = null;
    if (collateralCategory !== 'none' && req.body.collateral && typeof req.body.collateral === 'object') {
      const c = req.body.collateral;
      const title = sanitizeString(c.title || `${collateralCategory.toUpperCase()} Collateral`, 180);
      const estVal = assertNonNegativeNumber(c.estimated_value || 0, 'Collateral estimated value');

      const [colRes] = await conn.execute(
        `INSERT INTO collaterals (
          borrower_id, application_id, collateral_type, title, estimated_value,
          gold_type, gold_weight_grams, gold_purity,
          vehicle_category, vehicle_reg_number, vehicle_manufacturer, vehicle_model, vehicle_rc_details, vehicle_insurance_info,
          property_type, property_location, property_description,
          ownership_evidence_notes, details, inspection_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending')`,
        [
          borrowerId,
          applicationId,
          collateralCategory,
          title,
          estVal,
          c.gold_type ? sanitizeString(c.gold_type, 100) : null,
          c.gold_weight_grams ? Number(c.gold_weight_grams) : null,
          c.gold_purity ? sanitizeString(c.gold_purity, 40) : null,
          c.vehicle_category ? sanitizeString(c.vehicle_category, 80) : null,
          c.vehicle_reg_number ? sanitizeString(c.vehicle_reg_number, 40) : null,
          c.vehicle_manufacturer ? sanitizeString(c.vehicle_manufacturer, 80) : null,
          c.vehicle_model ? sanitizeString(c.vehicle_model, 80) : null,
          c.vehicle_rc_details ? sanitizeString(c.vehicle_rc_details, 255) : null,
          c.vehicle_insurance_info ? sanitizeString(c.vehicle_insurance_info, 255) : null,
          c.property_type ? sanitizeString(c.property_type, 80) : null,
          c.property_location ? sanitizeString(c.property_location, 255) : null,
          c.property_description ? sanitizeString(c.property_description, 1000) : null,
          c.ownership_evidence_notes ? sanitizeString(c.ownership_evidence_notes, 500) : null,
          JSON.stringify(c.details || {}),
        ]
      );
      collateralId = colRes.insertId;
    }

    await logAudit({
      actorRole: req.user.role,
      actorId: req.user.id,
      action: 'CREATE_LOAN_APPLICATION',
      entityType: 'loan_application',
      entityId: applicationId,
      details: { application_code: appCode, requested_amount: requestedAmount, collateral_category: collateralCategory },
      req,
    }, conn);

    return { applicationId, applicationCode: appCode, collateralId };
  });

  // Notify lender
  const admin = await notificationService.getPrimaryAdmin();
  if (admin) {
    await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      type: 'new_application',
      title: `New Loan Request: ${created.applicationCode}`,
      message: `${req.user.full_name} submitted application ${created.applicationCode} requesting ₹${requestedAmount.toLocaleString('en-IN')} (${collateralCategory} collateral).`,
      emailTo: admin.email,
      sendEmail: Boolean(admin.email_reminders_enabled),
    });
  }

  res.status(201).json({
    success: true,
    message: 'Loan application submitted successfully.',
    application: created,
  });
});

// GET /api/applications
const listApplications = asyncHandler(async (req, res) => {
  const { status = '', search = '', limit = 50, offset = 0 } = req.query;
  const where = [];
  const params = [];

  if (req.user.role === 'borrower') {
    where.push('la.borrower_id = ?');
    params.push(req.user.id);
  }
  if (status) {
    where.push('la.status = ?');
    params.push(status);
  }
  if (search) {
    where.push('(la.application_code LIKE ? OR b.full_name LIKE ? OR la.loan_purpose LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const rows = await query(
    `SELECT la.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile, b.monthly_income,
            (SELECT COUNT(*) FROM borrower_documents bd WHERE bd.application_id = la.id) AS documents_count,
            (SELECT COUNT(*) FROM collaterals c WHERE c.application_id = la.id) AS collaterals_count,
            (SELECT id FROM loans l WHERE l.application_id = la.id LIMIT 1) AS approved_loan_id,
            (SELECT loan_code FROM loans l WHERE l.application_id = la.id LIMIT 1) AS approved_loan_code
     FROM loan_applications la
     JOIN borrowers b ON b.id = la.borrower_id
     ${whereSql}
     ORDER BY la.submitted_at DESC
     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    params
  );

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM loan_applications la JOIN borrowers b ON b.id = la.borrower_id ${whereSql}`,
    params
  );

  res.json({ success: true, rows, total: Number(countRows[0]?.total || 0) });
});

// GET /api/applications/:id
const getApplicationById = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const rows = await query(
    `SELECT la.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile,
            b.email AS borrower_email, b.occupation, b.monthly_income, b.residential_address,
            b.id_type, b.id_number,
            b.bank_account_holder, b.bank_account_number, b.bank_ifsc, b.bank_name, b.upi_id,
            b.face_scan_verified, b.face_scanned_at,
            b.face_match_status, b.face_match_score, b.face_match_details, b.face_matched_at,
            CASE WHEN b.face_photo_path IS NOT NULL THEN 1 ELSE 0 END AS has_face_photo
     FROM loan_applications la
     JOIN borrowers b ON b.id = la.borrower_id
     WHERE la.id = ? LIMIT 1`,
    [id]
  );

  if (rows.length === 0) throw new AppError('Loan application not found.', 404);
  const application = decryptBorrowerRow(rows[0]);

  if (req.user.role === 'borrower' && application.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }

  const [collaterals, documents, loanRows, mandateRows] = await Promise.all([
    query('SELECT * FROM collaterals WHERE application_id = ?', [id]),
    query(
      `SELECT id, borrower_id, application_id, document_type, original_filename, mime_type,
              file_size, is_duplicate, ocr_text, extracted_data, mismatched_fields, missing_fields,
              document_expiry_date, is_expired, verification_status, verification_notes, created_at
       FROM borrower_documents WHERE application_id = ?`,
      [id]
    ),
    query('SELECT * FROM loans WHERE application_id = ? LIMIT 1', [id]),
    query("SELECT * FROM autopay_mandates WHERE borrower_id = ? AND status = 'Active' ORDER BY id DESC LIMIT 1", [application.borrower_id]),
  ]);

  let riskAssessment = null;
  if (req.user.role === 'admin') {
    riskAssessment = await riskService.assessBorrowerRisk(application.borrower_id);
  }

  res.json({
    success: true,
    application,
    collaterals,
    documents,
    loan: loanRows[0] || null,
    autopay_mandate: mandateRows[0] || null,
    ...(riskAssessment ? { risk_assessment: riskAssessment } : {}),
  });
});

// PATCH /api/applications/:id/status (Admin only - Under Review / Additional Info Required / Rejected)
const updateApplicationStatus = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { status, lender_notes = '', rejection_reason = '' } = req.body;
  const allowed = ['Pending', 'Under Review', 'Additional Information Required', 'Rejected'];
  if (!allowed.includes(status)) {
    throw new AppError('Use the /api/loans/approve endpoint to approve an application, or choose a valid review status.', 400);
  }

  const rows = await query(
    `SELECT la.*, b.email AS borrower_email, b.full_name AS borrower_name
     FROM loan_applications la JOIN borrowers b ON b.id = la.borrower_id
     WHERE la.id = ? LIMIT 1`,
    [id]
  );
  if (rows.length === 0) throw new AppError('Application not found.', 404);
  const app = rows[0];

  await query(
    `UPDATE loan_applications SET
       status = ?,
       lender_notes = COALESCE(?, lender_notes),
       rejection_reason = COALESCE(?, rejection_reason),
       reviewed_at = NOW(),
       reviewed_by = ?
     WHERE id = ?`,
    [
      status,
      lender_notes ? sanitizeString(lender_notes, 1000) : null,
      rejection_reason ? sanitizeString(rejection_reason, 1000) : null,
      req.user.id,
      id,
    ]
  );

  let notifType = 'system';
  let title = `Application ${app.application_code} Updated`;
  let message = `Your application status is now: ${status}.`;
  if (status === 'Rejected') {
    notifType = 'loan_rejected';
    title = `Application ${app.application_code} Declined`;
    message = `Your loan application ${app.application_code} was declined.${rejection_reason ? ` Reason: ${rejection_reason}` : ''}`;
  } else if (status === 'Additional Information Required') {
    notifType = 'docs_requested';
    title = `Action Required: ${app.application_code}`;
    message = `Additional documents or information requested for ${app.application_code}.${lender_notes ? ` Note: ${lender_notes}` : ''}`;
  }

  await notificationService.createNotification({
    recipientRole: 'borrower',
    recipientId: app.borrower_id,
    type: notifType,
    title,
    message,
    emailTo: app.borrower_email,
    sendEmail: true,
  });

  await logAudit({
    actorRole: 'admin',
    actorId: req.user.id,
    action: 'UPDATE_APPLICATION_STATUS',
    entityType: 'loan_application',
    entityId: id,
    details: { status, lender_notes, rejection_reason },
    req,
  });

  res.json({ success: true, message: `Application status updated to "${status}".` });
});

module.exports = {
  createApplication,
  listApplications,
  getApplicationById,
  updateApplicationStatus,
};
