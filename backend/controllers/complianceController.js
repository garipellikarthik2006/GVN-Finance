const crypto = require('crypto');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { decryptBorrowerRow } = require('../utils/cryptoVault');
const { maskIdNumber } = require('../utils/securityConfig');
const { logAudit } = require('../utils/auditLogger');
const { sanitizeString, requireFields, isValidEmail } = require('../utils/validator');

// GET /api/compliance/grievance-info (Public)
const getGrievanceInfo = asyncHandler(async (req, res) => {
  res.json({
    success: true,
    grievance_officer: {
      name: process.env.GRIEVANCE_OFFICER_NAME || 'GVN Finance Grievance Officer',
      email: process.env.GRIEVANCE_OFFICER_EMAIL || process.env.ADMIN_EMAIL || 'grievance@gvnfinance.local',
      phone: process.env.GRIEVANCE_OFFICER_PHONE || process.env.ADMIN_PHONE || '+919876543210',
      response_sla: 'Acknowledgement within 48 hours; resolution target within 15 working days.',
    },
    regulatory: {
      license_status: process.env.NBFC_LICENSE_INFO || 'Pending State Money Lending License / RBI-registered NBFC Partnership',
      policy_version: '2027-01',
    },
  });
});

// POST /api/compliance/grievances (Public / Authenticated)
const submitGrievance = asyncHandler(async (req, res) => {
  requireFields(req.body, ['full_name', 'email', 'category', 'description']);
  const email = sanitizeString(req.body.email, 160).toLowerCase();
  if (!isValidEmail(email)) throw new AppError('Provide a valid email address.', 400);

  const allowedCats = ['privacy_dpdp', 'aadhaar_kyc', 'interest_fees', 'recovery_conduct', 'payment_dispute', 'security_fraud', 'other'];
  const category = allowedCats.includes(req.body.category) ? req.body.category : 'other';
  const ticketCode = `GRV-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  await query(
    `INSERT INTO grievances (ticket_code, reporter_role, reporter_id, full_name, email, mobile, category, description)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ticketCode,
      req.user?.role || 'public',
      req.user?.id || null,
      sanitizeString(req.body.full_name, 140),
      email,
      req.body.mobile ? sanitizeString(req.body.mobile, 24) : null,
      category,
      sanitizeString(req.body.description, 2000),
    ]
  );

  res.status(201).json({
    success: true,
    ticket_code: ticketCode,
    message: `Grievance registered (${ticketCode}). Our Grievance Officer will acknowledge within 48 hours.`,
  });
});

// GET /api/compliance/my-data (Borrower — DPDP Act 2023 personal data export)
const exportMyData = asyncHandler(async (req, res) => {
  if (req.user.role !== 'borrower') throw new AppError('Borrower data export only.', 403);
  const [raw] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [req.user.id]);
  if (!raw) throw new AppError('Borrower not found.', 404);
  const profile = decryptBorrowerRow(raw);
  delete profile.password_hash;
  delete profile.reset_token_hash;
  delete profile.totp_secret_enc;

  const [loans, consents, applications, erasureRequests] = await Promise.all([
    query('SELECT loan_code, principal_amount, interest_rate, apr_percent, processing_fee, status, start_date, maturity_date FROM loans WHERE borrower_id = ?', [req.user.id]),
    query('SELECT consent_type, policy_version, accepted, created_at FROM user_consents WHERE user_role = "borrower" AND user_id = ? ORDER BY created_at DESC', [req.user.id]),
    query('SELECT application_code, requested_amount, loan_purpose, status, submitted_at FROM loan_applications WHERE borrower_id = ?', [req.user.id]),
    query('SELECT request_type, reason, status, admin_notes, created_at FROM data_erasure_requests WHERE borrower_id = ? ORDER BY created_at DESC', [req.user.id]),
  ]);

  res.json({
    success: true,
    exported_at: new Date().toISOString(),
    policy_version: '2027-01',
    profile: { ...profile, id_number: maskIdNumber(profile.id_number) },
    applications,
    loans,
    consents,
    erasure_requests: erasureRequests,
  });
});

// POST /api/compliance/erasure-request (Borrower — DPDP Act 2023)
const submitErasureRequest = asyncHandler(async (req, res) => {
  if (req.user.role !== 'borrower') throw new AppError('Borrower access only.', 403);
  requireFields(req.body, ['reason']);
  const requestType = ['erasure', 'correction', 'export'].includes(req.body.request_type) ? req.body.request_type : 'erasure';
  const activeLoans = await query(
    "SELECT COUNT(*) AS cnt FROM loans WHERE borrower_id = ? AND status IN ('Active','Overdue','Pending Activation')",
    [req.user.id]
  );
  const status = requestType === 'erasure' && Number(activeLoans[0]?.cnt || 0) > 0
    ? 'Deferred_Legal_Retention'
    : 'Pending';

  await query(
    `INSERT INTO data_erasure_requests (borrower_id, request_type, reason, status, admin_notes)
     VALUES (?, ?, ?, ?, ?)`,
    [
      req.user.id,
      requestType,
      sanitizeString(req.body.reason, 500),
      status,
      status === 'Deferred_Legal_Retention' ? 'Active loan balance requires statutory financial retention until full settlement.' : null,
    ]
  );

  res.status(201).json({
    success: true,
    status,
    message: status === 'Deferred_Legal_Retention'
      ? 'Request recorded and deferred under statutory financial retention rules while you have active loan obligations.'
      : 'Your DPDP privacy request has been submitted for Grievance Officer review.',
  });
});

// GET /api/compliance/overview (Admin)
const getComplianceOverview = asyncHandler(async (req, res) => {
  const [consents, grievances, erasureRequests] = await Promise.all([
    query('SELECT * FROM user_consents ORDER BY created_at DESC LIMIT 100'),
    query('SELECT * FROM grievances ORDER BY created_at DESC LIMIT 100'),
    query(
      `SELECT d.*, b.full_name AS borrower_name, b.borrower_code, b.email
       FROM data_erasure_requests d JOIN borrowers b ON b.id = d.borrower_id
       ORDER BY d.created_at DESC LIMIT 100`
    ),
  ]);
  res.json({ success: true, consents, grievances, erasure_requests: erasureRequests });
});

// PATCH /api/compliance/grievances/:id (Admin)
const updateGrievance = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { status, resolution_notes = '' } = req.body;
  if (!['Open', 'In Progress', 'Resolved', 'Closed'].includes(status)) throw new AppError('Invalid grievance status.', 400);
  await query(
    `UPDATE grievances
     SET status = ?, resolution_notes = ?,
         resolved_at = CASE WHEN ? IN ('Resolved','Closed') THEN NOW() ELSE resolved_at END
     WHERE id = ?`,
    [status, sanitizeString(resolution_notes, 1000), status, id]
  );
  await logAudit({ actorRole: 'admin', actorId: req.user.id, action: 'GRIEVANCE_UPDATED', entityType: 'grievance', entityId: id, details: { status }, req });
  res.json({ success: true, message: `Grievance marked as ${status}.` });
});

// PATCH /api/compliance/erasure-requests/:id (Admin)
const updateErasureRequest = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { status, admin_notes = '' } = req.body;
  if (!['Pending', 'Approved', 'Deferred_Legal_Retention', 'Rejected', 'Completed'].includes(status)) {
    throw new AppError('Invalid erasure request status.', 400);
  }
  await query(
    `UPDATE data_erasure_requests
     SET status = ?, admin_notes = ?, reviewed_by = ?, reviewed_at = NOW()
     WHERE id = ?`,
    [status, sanitizeString(admin_notes, 500), req.user.id, id]
  );
  res.json({ success: true, message: `Data request updated to ${status}.` });
});

module.exports = {
  getGrievanceInfo,
  submitGrievance,
  exportMyData,
  submitErasureRequest,
  getComplianceOverview,
  updateGrievance,
  updateErasureRequest,
};
