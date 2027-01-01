const crypto = require('crypto');
const path = require('path');
const { query, withTransaction } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { calculateLoanSchedule } = require('../services/interestService');
const { generateLoanId, generateTransactionCode } = require('../utils/generateLoanId');
const { generateLoanAgreementPdf } = require('../utils/generateAgreement');
const { logAudit } = require('../utils/auditLogger');
const notificationService = require('../services/notificationService');
const paymentGatewayService = require('../services/paymentGatewayService');
const securityService = require('../services/securityService');
const esignService = require('../services/esignService');
const { isPathInsideDir } = require('../utils/securityConfig');
const { encryptField, decryptBorrowerRow, decryptFieldSafe, blindIndex, normalizeIdentifierForHash, verifyTotpCode } = require('../utils/cryptoVault');

function computeLtvCap(collateralType) {
  switch (String(collateralType || '').toLowerCase()) {
    case 'gold': return Number(process.env.LTV_CAP_GOLD || 0.75);
    case 'vehicle': return Number(process.env.LTV_CAP_VEHICLE || 0.70);
    case 'property': return Number(process.env.LTV_CAP_PROPERTY || 0.65);
    default: return Number(process.env.LTV_CAP_OTHER || 0.50);
  }
}

function computeAprPercent({ principal, totalInterest, processingFee = 0, durationMonths = 12 }) {
  if (!principal || principal <= 0 || !durationMonths || durationMonths <= 0) return null;
  const totalCost = Number(totalInterest || 0) + Number(processingFee || 0);
  const years = durationMonths / 12;
  return Number(((totalCost / principal / years) * 100).toFixed(2));
}

async function verifyAdminPayout2FA(adminId, code) {
  const cleanCode = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) return { ok: false, method: null };
  const [admin] = await query(
    `SELECT totp_enabled, totp_secret_enc, payout_otp_hash,
            (payout_otp_expires_at IS NOT NULL AND payout_otp_expires_at > NOW()) AS otp_valid
     FROM admins WHERE id = ? LIMIT 1`,
    [adminId]
  );
  if (!admin) return { ok: false, method: null };
  if (admin.totp_enabled && admin.totp_secret_enc) {
    const secret = decryptFieldSafe(admin.totp_secret_enc);
    if (verifyTotpCode({ secret, code: cleanCode })) {
      return { ok: true, method: 'totp' };
    }
  }
  if (admin.payout_otp_hash && Number(admin.otp_valid) === 1) {
    const cand = Buffer.from(crypto.createHash('sha256').update(`payout:${adminId}:${cleanCode}`).digest('hex'), 'hex');
    const stored = Buffer.from(String(admin.payout_otp_hash), 'hex');
    if (cand.length === stored.length && crypto.timingSafeEqual(cand, stored)) {
      await query('UPDATE admins SET payout_otp_hash = NULL, payout_otp_expires_at = NULL WHERE id = ?', [adminId]);
      return { ok: true, method: 'email_otp' };
    }
  }
  return { ok: false, method: null };
}
const { getTodayIST, formatINR, roundMoney, toPaise } = require('../utils/money');
const { sanitizeString, requireFields, assertPositiveNumber, assertNonNegativeNumber } = require('../utils/validator');
const loanModel = require('../models/loanModel');

// POST /api/loans/disbursement/create-order (Admin initiates Razorpay Checkout to pay customer)
const createDisbursementOrder = asyncHandler(async (req, res) => {
  requireFields(req.body, ['borrower_id', 'principal_amount']);
  const borrowerId = Number(req.body.borrower_id);
  const principal = assertPositiveNumber(req.body.principal_amount, 'Disbursement amount');
  const applicationId = req.body.application_id ? Number(req.body.application_id) : null;
  const loanId = req.body.loan_id ? Number(req.body.loan_id) : null;

  const [rawBorrower] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!rawBorrower) throw new AppError('Borrower not found.', 404);
  const borrower = decryptBorrowerRow(rawBorrower);
  if (borrower.status === 'blocked') {
    throw new AppError('Cannot disburse funds to a blocked/suspended borrower account.', 403);
  }

  if (applicationId) {
    const existingLoan = await query('SELECT id, loan_code FROM loans WHERE application_id = ? LIMIT 1', [applicationId]);
    if (existingLoan.length > 0) {
      throw new AppError(`Application already approved as loan ${existingLoan[0].loan_code}.`, 409);
    }
  }

  const acctNum = sanitizeString(req.body.bank_account_number || borrower.bank_account_number || '', 40).replace(/\s+/g, '');
  const ifsc = sanitizeString(req.body.bank_ifsc || borrower.bank_ifsc || '', 20).toUpperCase();
  const bankName = sanitizeString(req.body.bank_name || borrower.bank_name || '', 120);
  const destinationLabel = acctNum
    ? `A/C ****${acctNum.slice(-4)}${ifsc ? ` (${ifsc})` : ''}${bankName ? ` • ${bankName}` : ''}`
    : (borrower.upi_id ? `UPI (${borrower.upi_id})` : borrower.mobile);

  const receipt = `DISB-${Date.now().toString().slice(-8)}`;
  const gwOrder = await paymentGatewayService.createOrder({
    amount: principal,
    receipt,
    notes: {
      borrower_id: String(borrowerId),
      borrower_name: borrower.full_name,
      ...(applicationId ? { application_id: String(applicationId) } : {}),
      ...(loanId ? { loan_id: String(loanId) } : {}),
    },
  });

  res.status(201).json({
    success: true,
    order: {
      provider: gwOrder.provider,
      key_id: gwOrder.key_id,
      gateway_order_id: gwOrder.gateway_order_id,
      amount: roundMoney(principal),
      amount_paise: gwOrder.amount_paise,
      currency: gwOrder.currency,
      sandbox_token: gwOrder.sandbox_token || null,
      destination_label: destinationLabel,
      borrower: {
        name: borrower.full_name,
        email: borrower.email,
        mobile: borrower.mobile,
      },
      lender: {
        name: req.user.full_name,
        email: req.user.email,
        phone: req.user.phone || '',
      },
    },
  });
});

// POST /api/loans/calculate (Dynamic Interest Calculator)
const calculatePreview = asyncHandler(async (req, res) => {
  const principal = assertPositiveNumber(req.body.principal, 'Principal amount');
  const interestRate = assertNonNegativeNumber(req.body.interest_rate ?? 2, 'Interest rate');
  const durationMonths = Math.max(1, parseInt(req.body.duration_months || 12, 10));
  const interestMethod = req.body.interest_method || 'simple_monthly';
  const paymentFrequency = req.body.payment_frequency || 'monthly';
  const startDate = req.body.start_date || getTodayIST();
  const principalPaidSoFar = Number(req.body.principal_paid || 0);
  const interestPaidSoFar = Number(req.body.interest_paid || 0);

  const calculation = calculateLoanSchedule({
    principal,
    interestRate,
    interestMethod,
    durationMonths,
    paymentFrequency,
    startDate,
    principalPaidSoFar,
    interestPaidSoFar,
  });

  res.json({ success: true, calculation });
});

// POST /api/loans/approve (Admin approves application or creates direct loan)
const approveLoan = asyncHandler(async (req, res) => {
  requireFields(req.body, ['borrower_id', 'principal_amount', 'interest_rate', 'duration_months']);

  const applicationId = req.body.application_id ? Number(req.body.application_id) : null;
  const borrowerId = Number(req.body.borrower_id);
  const principal = assertPositiveNumber(req.body.principal_amount, 'Approved principal');
  const interestRate = assertNonNegativeNumber(req.body.interest_rate, 'Interest rate');
  const durationMonths = Math.max(1, parseInt(req.body.duration_months, 10));
  const interestMethod = ['simple_monthly', 'simple_annual', 'installment_emi', 'periodic'].includes(req.body.interest_method)
    ? req.body.interest_method
    : 'simple_monthly';
  const repaymentFrequency = ['monthly', 'weekly', 'biweekly', 'quarterly', 'lump_sum'].includes(req.body.repayment_frequency)
    ? req.body.repayment_frequency
    : 'monthly';
  const startDate = req.body.start_date || getTodayIST();
  const activateImmediately = Boolean(req.body.activate_immediately);
  const payoutMode = req.body.payout_mode === 'online_gateway' ? 'online_gateway' : 'manual';
  let paymentMethod = req.body.disbursement_method || (payoutMode === 'online_gateway' ? 'online_gateway' : 'bank_transfer');
  let referenceNumber = sanitizeString(req.body.disbursement_reference || '', 100);
  const lenderNotes = sanitizeString(req.body.lender_notes || '', 1000);

  const [rawBorrower] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!rawBorrower) throw new AppError('Borrower not found.', 404);
  const borrower = decryptBorrowerRow(rawBorrower);
  if (borrower.status === 'blocked') {
    throw new AppError('Cannot approve or disburse funds to a blocked/suspended borrower account.', 403);
  }

  // Pre-disbursement KYC / Biometric / Fraud Security Gate when activating funds immediately
  const payout2faThreshold = Number(process.env.PAYOUT_2FA_THRESHOLD || 50000);
  let payout2faResult = { ok: false, method: null };
  if (activateImmediately) {
    const secCheck = await securityService.evaluateDisbursementSecurity(borrowerId, {
      principalAmount: principal,
      applicationId,
    });
    if (secCheck.blocked) {
      const override = Boolean(req.body.security_override);
      const overrideReason = sanitizeString(req.body.override_reason || '', 500);
      if (secCheck.hardBlock || !override || overrideReason.length < 10) {
        await securityService.logSecurityEvent({
          eventType: 'HIGH_RISK_DISBURSEMENT_BLOCKED',
          severity: 'high',
          actorRole: 'admin',
          actorId: req.user.id,
          req,
          details: { borrower_id: borrowerId, application_id: applicationId, issues: secCheck.issues },
        });
        throw new AppError(
          `Security Gate held immediate disbursement: ${secCheck.issues.join(' ')} Verify KYC/biometric match first, or provide an explicit override reason (min 10 characters).`,
          409,
          { security_gate: true, security_issues: secCheck.issues }
        );
      }
      await securityService.logSecurityEvent({
        eventType: 'DISBURSEMENT_OVERRIDE',
        severity: 'high',
        actorRole: 'admin',
        actorId: req.user.id,
        req,
        details: { borrower_id: borrowerId, application_id: applicationId, issues: secCheck.issues, override_reason: overrideReason },
      });
    }

    // High-value payout 2FA / Maker-Checker check (>= PAYOUT_2FA_THRESHOLD)
    if (principal >= payout2faThreshold && String(process.env.STRICT_PUBLIC_MODE || 'false').toLowerCase() === 'true') {
      payout2faResult = await verifyAdminPayout2FA(req.user.id, req.body.payout_2fa_code);
      if (!payout2faResult.ok) {
        throw new AppError(
          `High-value disbursement (>= ${formatINR(payout2faThreshold)}) requires Admin 2FA (TOTP or Payout Email OTP). Request an OTP via /api/loans/disbursement/request-otp or enter your 6-digit authenticator code.`,
          403,
          { requires_payout_2fa: true, threshold: payout2faThreshold }
        );
      }
    }
  }

  // Allow lender to supply/confirm borrower bank details during approval if needed
  const bankHolder = sanitizeString(req.body.bank_account_holder || borrower.bank_account_holder || borrower.full_name, 140);
  const bankNumber = sanitizeString(req.body.bank_account_number || borrower.bank_account_number || '', 40).replace(/\s+/g, '');
  const bankIfsc = sanitizeString(req.body.bank_ifsc || borrower.bank_ifsc || '', 20).toUpperCase();
  const bankName = sanitizeString(req.body.bank_name || borrower.bank_name || '', 120);

  if (req.body.bank_account_number || req.body.bank_ifsc) {
    await query(
      `UPDATE borrowers SET
         bank_account_holder = COALESCE(?, bank_account_holder),
         bank_account_number = COALESCE(?, bank_account_number),
         bank_account_hash = COALESCE(?, bank_account_hash),
         bank_ifsc = COALESCE(?, bank_ifsc),
         bank_name = COALESCE(?, bank_name)
       WHERE id = ?`,
      [
        bankHolder || null,
        bankNumber ? encryptField(bankNumber) : null,
        bankNumber ? blindIndex(normalizeIdentifierForHash('bank_account', bankNumber), 'bank_account') : null,
        bankIfsc || null,
        bankName || null,
        borrowerId,
      ]
    );
  }
  const effectiveBorrower = {
    ...borrower,
    bank_account_holder: bankHolder || borrower.bank_account_holder,
    bank_account_number: bankNumber || borrower.bank_account_number,
    bank_ifsc: bankIfsc || borrower.bank_ifsc,
    bank_name: bankName || borrower.bank_name,
  };
  const activeMandateRows = await query(
    "SELECT * FROM autopay_mandates WHERE borrower_id = ? AND status = 'Active' ORDER BY id DESC LIMIT 1",
    [borrowerId]
  );
  const activeMandate = activeMandateRows[0] || null;

  if (applicationId) {
    const existingLoan = await query('SELECT id, loan_code FROM loans WHERE application_id = ? LIMIT 1', [applicationId]);
    if (existingLoan.length > 0) {
      throw new AppError(`Application already approved as loan ${existingLoan[0].loan_code}.`, 409);
    }
  }

  const calc = calculateLoanSchedule({
    principal,
    interestRate,
    interestMethod,
    durationMonths,
    paymentFrequency: repaymentFrequency,
    startDate,
  });

  // LTV (Loan-to-Value) Cap evaluation against linked collateral
  const processingFee = Math.max(0, Number(req.body.processing_fee || 0));
  const latePenaltyRate = Math.max(0, Number(req.body.late_penalty_rate ?? 2.0));
  const aprPercent = computeAprPercent({
    principal,
    totalInterest: calc.interestPayable,
    processingFee,
    durationMonths,
  });
  let ltvRatio = null;
  if (applicationId) {
    const colRows = await query(
      'SELECT collateral_type, COALESCE(appraised_value, estimated_value) AS val FROM collaterals WHERE application_id = ?',
      [applicationId]
    );
    const totalColValue = colRows.reduce((s, c) => s + Number(c.val || 0), 0);
    if (totalColValue > 0) {
      ltvRatio = Number(((principal / totalColValue) * 100).toFixed(2));
      const maxCap = Math.min(...colRows.map((c) => computeLtvCap(c.collateral_type)));
      const maxAllowed = totalColValue * maxCap;
      if (principal > maxAllowed && String(process.env.STRICT_PUBLIC_MODE || 'false').toLowerCase() === 'true' && !req.body.ltv_override) {
        throw new AppError(
          `LTV Cap exceeded (${ltvRatio}% > ${Math.round(maxCap * 100)}% cap). Maximum safe principal is ${formatINR(maxAllowed)} against collateral value ${formatINR(totalColValue)}.`,
          400,
          { ltv_ratio: ltvRatio, max_ltv_percent: Math.round(maxCap * 100), max_allowed_principal: maxAllowed }
        );
      }
    }
  }

  const loanCode = await generateLoanId();
  const nextDueDate = calc.schedule.length > 0 ? calc.schedule[0].due_date : null;

  let payoutResult = null;
  if (activateImmediately && payoutMode === 'online_gateway') {
    const gatewayOrderId = sanitizeString(req.body.gateway_order_id || '', 120);
    if (gatewayOrderId) {
      const provider = req.body.gateway_provider || paymentGatewayService.getGatewayMode();
      const razorpayPaymentId = sanitizeString(req.body.razorpay_payment_id || '', 120);
      const isValid = paymentGatewayService.verifyCheckoutPayment({
        provider,
        gatewayOrderId,
        amountPaise: toPaise(principal),
        razorpayPaymentId,
        razorpaySignature: req.body.razorpay_signature,
        sandboxToken: req.body.sandbox_token,
      });
      if (!isValid) {
        throw new AppError('Razorpay disbursement payment verification failed.', 400);
      }
      const dest = effectiveBorrower.bank_account_number
        ? `Bank A/C ****${effectiveBorrower.bank_account_number.slice(-4)} (${effectiveBorrower.bank_ifsc || ''}${effectiveBorrower.bank_name ? ` • ${effectiveBorrower.bank_name}` : ''})`
        : (effectiveBorrower.upi_id ? `UPI (${effectiveBorrower.upi_id})` : effectiveBorrower.mobile);
      payoutResult = {
        success: true,
        provider,
        payoutRef: razorpayPaymentId || gatewayOrderId,
        destinationLabel: dest,
      };
    } else {
      payoutResult = await paymentGatewayService.initiateDisbursementPayout({
        amount: principal,
        borrower: effectiveBorrower,
        mandate: null,
        loanCode,
      });
    }
    paymentMethod = 'online_gateway';
    referenceNumber = payoutResult.payoutRef;
  }

  const created = await withTransaction(async (conn) => {
    const initialStatus = activateImmediately ? 'Active' : 'Pending Activation';

    const [loanRes] = await conn.execute(
      `INSERT INTO loans (
        loan_code, application_id, borrower_id, principal_amount, interest_rate,
        interest_method, duration_months, repayment_frequency, total_interest_expected,
        total_payable, principal_paid, interest_paid, total_paid,
        principal_outstanding, interest_outstanding, start_date, maturity_date,
        next_due_date, agreement_accepted, agreement_accepted_at, disbursed_at,
        payout_mode, payout_status, payout_gateway_ref, autopay_mandate_id,
        ltv_ratio, processing_fee, apr_percent, late_penalty_rate,
        status, lender_notes, approved_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.00, 0.00, 0.00, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        loanCode,
        applicationId,
        borrowerId,
        principal,
        interestRate,
        interestMethod,
        durationMonths,
        repaymentFrequency,
        calc.interestPayable,
        calc.totalPayable,
        principal,
        calc.interestPayable,
        startDate,
        calc.maturityDate,
        nextDueDate,
        activateImmediately ? 1 : 0,
        activateImmediately ? new Date() : null,
        activateImmediately ? new Date() : null,
        payoutMode,
        payoutResult ? 'Completed' : (activateImmediately ? 'Completed' : 'Not Initiated'),
        payoutResult ? payoutResult.payoutRef : (referenceNumber || null),
        activeMandate ? activeMandate.id : null,
        ltvRatio,
        processingFee,
        aprPercent,
        latePenaltyRate,
        initialStatus,
        lenderNotes || null,
        req.user.id,
      ]
    );

    const loanId = loanRes.insertId;

    if (activateImmediately) {
      await conn.execute(
        `INSERT INTO disbursement_approvals (loan_id, application_id, borrower_id, amount, maker_admin_id, checker_admin_id, totp_verified, otp_method, ltv_ratio, status, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approved', ?)`,
        [
          loanId,
          applicationId,
          borrowerId,
          principal,
          req.user.id,
          req.user.id,
          payout2faResult.ok ? 1 : 0,
          payout2faResult.method,
          ltvRatio,
          lenderNotes || 'Disbursed on approval',
        ]
      ).catch(() => {});
    }

    // Insert payment schedule rows
    for (const item of calc.schedule) {
      await conn.execute(
        `INSERT INTO payment_schedules (
          loan_id, borrower_id, installment_number, payment_type, due_date,
          principal_due, interest_due, total_due, amount_paid, remaining_due, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.00, ?, ?)`,
        [
          loanId,
          borrowerId,
          item.installment_number,
          item.payment_type,
          item.due_date,
          item.principal_due,
          item.interest_due,
          item.total_due,
          item.remaining_due,
          item.status,
        ]
      );
    }

    // Update application status & link collaterals/docs
    if (applicationId) {
      await conn.execute(
        `UPDATE loan_applications SET status = 'Approved', reviewed_at = NOW(), reviewed_by = ?, lender_notes = COALESCE(?, lender_notes) WHERE id = ?`,
        [req.user.id, lenderNotes || null, applicationId]
      );
      await conn.execute('UPDATE collaterals SET loan_id = ? WHERE application_id = ? AND loan_id IS NULL', [loanId, applicationId]);
      await conn.execute('UPDATE borrower_documents SET loan_id = ? WHERE application_id = ? AND loan_id IS NULL', [loanId, applicationId]);
    }

    // Record disbursement transaction if activated immediately
    if (activateImmediately) {
      const txnCode = await generateTransactionCode();
      await conn.execute(
        `INSERT INTO transactions (
          transaction_code, borrower_id, loan_id, transaction_type, amount,
          principal_component, interest_component, transaction_date,
          payment_method, reference_number, description, recorded_by
        ) VALUES (?, ?, ?, 'loan_disbursement', ?, ?, 0.00, NOW(), ?, ?, ?, ?)`,
        [
          txnCode,
          borrowerId,
          loanId,
          principal,
          principal,
          paymentMethod,
          referenceNumber || null,
          `Principal disbursement for ${loanCode}`,
          req.user.id,
        ]
      );
    }

    await logAudit({
      actorRole: 'admin',
      actorId: req.user.id,
      action: 'APPROVE_LOAN',
      entityType: 'loan',
      entityId: loanId,
      details: { loan_code: loanCode, principal, interestRate, durationMonths, activateImmediately },
      req,
    }, conn);

    return { loanId, loanCode, status: initialStatus, payoutResult };
  });

  await notificationService.createNotification({
    recipientRole: 'borrower',
    recipientId: borrowerId,
    loanId: created.loanId,
    type: 'loan_approved',
    title: `Loan Approved: ${created.loanCode}`,
    message: created.payoutResult
      ? `Your loan ${created.loanCode} for ${formatINR(principal)} is approved! ${formatINR(principal)} has been sent online to ${created.payoutResult.destinationLabel} (Ref: ${created.payoutResult.payoutRef}).`
      : activateImmediately
        ? `Your loan ${created.loanCode} for ${formatINR(principal)} has been approved and activated.`
        : `Your loan ${created.loanCode} for ${formatINR(principal)} is approved. Please review and accept the loan agreement for disbursement.`,
    emailTo: borrower.email,
    sendEmail: true,
  });

  res.status(201).json({
    success: true,
    message: created.payoutResult
      ? `Loan ${created.loanCode} approved & ${formatINR(principal)} sent online (${created.payoutResult.payoutRef}).`
      : `Loan ${created.loanCode} created (${created.status}).`,
    loan: created,
    calculation: calc,
  });
});

// POST /api/loans/:id/accept-agreement (Borrower accepts agreement)
const acceptAgreement = asyncHandler(async (req, res) => {
  const loanId = Number(req.params.id);
  const loan = await loanModel.findById(loanId);
  if (!loan) throw new AppError('Loan not found.', 404);
  if (req.user.role === 'borrower' && loan.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }

  await query(
    'UPDATE loans SET agreement_accepted = 1, agreement_accepted_at = NOW() WHERE id = ?',
    [loanId]
  );

  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'ACCEPT_LOAN_AGREEMENT',
    entityType: 'loan',
    entityId: loanId,
    req,
  });

  const admin = await notificationService.getPrimaryAdmin();
  if (admin && req.user.role === 'borrower') {
    await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      loanId,
      type: 'system',
      title: `Agreement Accepted: ${loan.loan_code}`,
      message: `${loan.borrower_name} digitally accepted the Loan Agreement for ${loan.loan_code}.`,
      emailTo: admin.email,
      sendEmail: Boolean(admin.email_reminders_enabled),
    });
  }

  res.json({ success: true, message: 'Loan agreement accepted.' });
});

// GET /api/loans/:id/agreement (Download official PDF Loan Agreement)
const downloadAgreementPdf = asyncHandler(async (req, res) => {
  const loanId = Number(req.params.id);
  const loan = await loanModel.findById(loanId);
  if (!loan) throw new AppError('Loan not found.', 404);
  if (req.user.role === 'borrower' && loan.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }

  const [schedules, collaterals, adminRows] = await Promise.all([
    query('SELECT * FROM payment_schedules WHERE loan_id = ? ORDER BY installment_number ASC', [loanId]),
    query('SELECT * FROM collaterals WHERE loan_id = ? OR (application_id IS NOT NULL AND application_id = ?)', [loanId, loan.application_id || -1]),
    query('SELECT full_name, business_name, email, phone FROM admins ORDER BY id ASC LIMIT 1'),
  ]);

  const generated = await generateLoanAgreementPdf({
    loan,
    schedules,
    collaterals,
    lender: adminRows[0] || {},
  });

  const resolvedAgreementPath = path.resolve(generated.filePath);
  if (!isPathInsideDir(resolvedAgreementPath, path.resolve(__dirname, '../uploads'))) {
    throw new AppError('Access denied.', 403);
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="GVN-Finance-Agreement-${loan.loan_code}.pdf"`);
  return res.sendFile(resolvedAgreementPath);
});

// POST /api/loans/:id/activate (Admin activates & disburses loan)
const activateLoan = asyncHandler(async (req, res) => {
  const loanId = Number(req.params.id);
  const {
    payment_method = 'bank_transfer',
    reference_number = '',
    require_agreement = false,
    payout_mode = 'manual',
  } = req.body;

  const [rawLoanLookup] = await query(
    `SELECT l.*, b.mobile AS borrower_mobile, b.full_name AS borrower_name, b.email AS borrower_email,
            b.borrower_code, b.bank_account_holder, b.bank_account_number, b.bank_ifsc, b.bank_name, b.upi_id
     FROM loans l JOIN borrowers b ON b.id = l.borrower_id WHERE l.id = ? LIMIT 1`,
    [loanId]
  );
  if (!rawLoanLookup) throw new AppError('Loan not found.', 404);
  const loanLookup = decryptBorrowerRow(rawLoanLookup);
  if (loanLookup.status !== 'Pending Activation') {
    throw new AppError(`Loan is already in "${loanLookup.status}" state.`, 400);
  }
  if (require_agreement && !loanLookup.agreement_accepted) {
    throw new AppError('Borrower must accept the loan agreement before activation.', 400);
  }

  // Pre-disbursement KYC / Biometric / Fraud Security Gate before releasing loan funds
  const secCheck = await securityService.evaluateDisbursementSecurity(loanLookup.borrower_id);
  if (secCheck.blocked) {
    const override = Boolean(req.body.security_override);
    const overrideReason = sanitizeString(req.body.override_reason || '', 500);
    if (secCheck.hardBlock || !override || overrideReason.length < 10) {
      await securityService.logSecurityEvent({
        eventType: 'HIGH_RISK_DISBURSEMENT_BLOCKED',
        severity: 'high',
        actorRole: 'admin',
        actorId: req.user.id,
        req,
        details: { loan_id: loanId, borrower_id: loanLookup.borrower_id, issues: secCheck.issues },
      });
      throw new AppError(
        `Security Gate held disbursement: ${secCheck.issues.join(' ')} Verify KYC first or confirm with an override reason.`,
        409,
        { security_gate: true, security_issues: secCheck.issues }
      );
    }
    await securityService.logSecurityEvent({
      eventType: 'DISBURSEMENT_OVERRIDE',
      severity: 'high',
      actorRole: 'admin',
      actorId: req.user.id,
      req,
      details: { loan_id: loanId, borrower_id: loanLookup.borrower_id, issues: secCheck.issues, override_reason: overrideReason },
    });
  }

  const activeMandateRows = await query(
    "SELECT * FROM autopay_mandates WHERE borrower_id = ? AND status = 'Active' ORDER BY id DESC LIMIT 1",
    [loanLookup.borrower_id]
  );
  const activeMandate = activeMandateRows[0] || null;
  let payoutResult = null;
  let effectiveMethod = payment_method;
  let effectiveRef = sanitizeString(reference_number, 100);

  if (payout_mode === 'online_gateway') {
    const gatewayOrderId = sanitizeString(req.body.gateway_order_id || '', 120);
    if (gatewayOrderId) {
      const provider = req.body.gateway_provider || paymentGatewayService.getGatewayMode();
      const razorpayPaymentId = sanitizeString(req.body.razorpay_payment_id || '', 120);
      const isValid = paymentGatewayService.verifyCheckoutPayment({
        provider,
        gatewayOrderId,
        amountPaise: toPaise(loanLookup.principal_amount),
        razorpayPaymentId,
        razorpaySignature: req.body.razorpay_signature,
        sandboxToken: req.body.sandbox_token,
      });
      if (!isValid) {
        throw new AppError('Razorpay disbursement payment verification failed.', 400);
      }
      const dest = loanLookup.bank_account_number
        ? `Bank A/C ****${loanLookup.bank_account_number.slice(-4)} (${loanLookup.bank_ifsc || ''}${loanLookup.bank_name ? ` • ${loanLookup.bank_name}` : ''})`
        : (loanLookup.upi_id ? `UPI (${loanLookup.upi_id})` : loanLookup.borrower_mobile);
      payoutResult = {
        success: true,
        provider,
        payoutRef: razorpayPaymentId || gatewayOrderId,
        destinationLabel: dest,
      };
    } else {
      payoutResult = await paymentGatewayService.initiateDisbursementPayout({
        amount: loanLookup.principal_amount,
        borrower: {
          id: loanLookup.borrower_id,
          borrower_code: loanLookup.borrower_code,
          mobile: loanLookup.borrower_mobile,
          full_name: loanLookup.borrower_name,
          email: loanLookup.borrower_email,
          bank_account_holder: loanLookup.bank_account_holder,
          bank_account_number: loanLookup.bank_account_number,
          bank_ifsc: loanLookup.bank_ifsc,
          bank_name: loanLookup.bank_name,
          upi_id: loanLookup.upi_id,
        },
        mandate: activeMandate,
        loanCode: loanLookup.loan_code,
      });
    }
    effectiveMethod = 'online_gateway';
    effectiveRef = payoutResult.payoutRef;
  }

  const result = await withTransaction(async (conn) => {
    const [rows] = await conn.execute('SELECT * FROM loans WHERE id = ? FOR UPDATE', [loanId]);
    if (rows.length === 0) throw new AppError('Loan not found.', 404);
    const loan = rows[0];

    if (loan.status !== 'Pending Activation') {
      throw new AppError(`Loan is already in "${loan.status}" state.`, 400);
    }
    if (require_agreement && !loan.agreement_accepted) {
      throw new AppError('Borrower must accept the loan agreement before activation.', 400);
    }

    await conn.execute(
      `UPDATE loans SET
         status = 'Active',
         agreement_accepted = 1,
         agreement_accepted_at = COALESCE(agreement_accepted_at, NOW()),
         disbursed_at = NOW(),
         payout_mode = ?,
         payout_status = 'Completed',
         payout_gateway_ref = COALESCE(?, payout_gateway_ref),
         autopay_mandate_id = COALESCE(?, autopay_mandate_id)
       WHERE id = ?`,
      [payout_mode, effectiveRef || null, activeMandate ? activeMandate.id : null, loanId]
    );

    const txnCode = await generateTransactionCode();
    await conn.execute(
      `INSERT INTO transactions (
        transaction_code, borrower_id, loan_id, transaction_type, amount,
        principal_component, interest_component, transaction_date,
        payment_method, reference_number, description, recorded_by
      ) VALUES (?, ?, ?, 'loan_disbursement', ?, ?, 0.00, NOW(), ?, ?, ?, ?)`,
      [
        txnCode,
        loan.borrower_id,
        loanId,
        loan.principal_amount,
        loan.principal_amount,
        effectiveMethod,
        effectiveRef || null,
        payoutResult
          ? `Online payout for ${loan.loan_code} to ${payoutResult.destinationLabel}`
          : `Principal disbursement for ${loan.loan_code}`,
        req.user.id,
      ]
    );

    await logAudit({
      actorRole: 'admin',
      actorId: req.user.id,
      action: 'ACTIVATE_AND_DISBURSE_LOAN',
      entityType: 'loan',
      entityId: loanId,
      details: { loan_code: loan.loan_code, amount: loan.principal_amount, txnCode, payout_mode, effectiveRef },
      req,
    }, conn);

    return { loanCode: loan.loan_code, txnCode, borrowerId: loan.borrower_id, principal: loan.principal_amount, payoutResult };
  });

  const [borrower] = await query('SELECT email FROM borrowers WHERE id = ?', [result.borrowerId]);
  await notificationService.createNotification({
    recipientRole: 'borrower',
    recipientId: result.borrowerId,
    loanId,
    type: 'loan_approved',
    title: `Funds Disbursed: ${result.loanCode}`,
    message: result.payoutResult
      ? `Your loan ${result.loanCode} (${formatINR(result.principal)}) is Active! ${formatINR(result.principal)} has been sent online to ${result.payoutResult.destinationLabel} (Ref: ${result.payoutResult.payoutRef}).`
      : `Your loan ${result.loanCode} (${formatINR(result.principal)}) is now Active and disbursed (Ref: ${result.txnCode}).`,
    emailTo: borrower?.email,
    sendEmail: true,
  });

  res.json({
    success: true,
    message: result.payoutResult
      ? `Loan ${result.loanCode} activated & ${formatINR(result.principal)} sent online (${result.payoutResult.payoutRef}).`
      : `Loan ${result.loanCode} activated and disbursement recorded.`,
  });
});

// GET /api/loans
const listLoans = asyncHandler(async (req, res) => {
  const { status = '', search = '', borrower_id = '', limit = 50, offset = 0 } = req.query;
  const effectiveBorrowerId = req.user.role === 'borrower' ? req.user.id : (borrower_id ? Number(borrower_id) : null);
  const data = await loanModel.findAll({
    borrowerId: effectiveBorrowerId,
    status,
    search,
    limit,
    offset,
  });
  res.json({ success: true, ...data });
});

// GET /api/loans/:id
const getLoanById = asyncHandler(async (req, res) => {
  const loanId = Number(req.params.id);
  const loan = await loanModel.findById(loanId);
  if (!loan) throw new AppError('Loan not found.', 404);
  if (req.user.role === 'borrower' && loan.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }

  const [schedules, transactions, collaterals, documents, adminRows] = await Promise.all([
    query('SELECT * FROM payment_schedules WHERE loan_id = ? ORDER BY installment_number ASC', [loanId]),
    query('SELECT * FROM transactions WHERE loan_id = ? ORDER BY transaction_date DESC, id DESC', [loanId]),
    query('SELECT * FROM collaterals WHERE loan_id = ? OR (application_id IS NOT NULL AND application_id = ?)', [loanId, loan.application_id || -1]),
    query(
      `SELECT id, document_type, original_filename, verification_status, created_at
       FROM borrower_documents WHERE loan_id = ?`,
      [loanId]
    ),
    query('SELECT full_name, business_name, email, phone FROM admins ORDER BY id ASC LIMIT 1'),
  ]);

  res.json({
    success: true,
    loan,
    schedules,
    transactions,
    collaterals,
    documents,
    lender: adminRows[0] || { full_name: 'Authorized Lender', business_name: 'GVN Finance' },
  });
});

// POST /api/loans/disbursement/request-otp (Admin high-value payout email OTP)
const requestPayoutOtp = asyncHandler(async (req, res) => {
  const otp = String(crypto.randomInt(100000, 1000000));
  const hash = crypto.createHash('sha256').update(`payout:${req.user.id}:${otp}`).digest('hex');
  await query(
    'UPDATE admins SET payout_otp_hash = ?, payout_otp_expires_at = DATE_ADD(NOW(), INTERVAL 10 MINUTE) WHERE id = ?',
    [hash, req.user.id]
  );
  const emailRes = await notificationService.sendEmailSafe({
    to: req.user.email,
    subject: 'GVN Finance — High-Value Payout Authorization OTP',
    title: 'Authorize Loan Disbursement',
    category: 'PAYOUT 2FA',
    highlightCode: otp,
    text: `Use this 6-digit OTP within 10 minutes to authorize a high-value loan disbursement:\n\n${otp}\n\nIf you did not initiate this payout, change your password immediately.`,
  });
  res.json({
    success: true,
    delivered: Boolean(emailRes?.delivered),
    message: emailRes?.delivered
      ? `Payout authorization OTP sent to ${req.user.email}.`
      : 'Dev mode (email unconfigured): check server console for the payout OTP.',
  });
});

// POST /api/loans/:id/esign/initiate (Aadhaar eSign / e-Stamp adapter)
const initiateLoanEsign = asyncHandler(async (req, res) => {
  const loanId = Number(req.params.id);
  const loan = await loanModel.findById(loanId);
  if (!loan) throw new AppError('Loan not found.', 404);
  if (req.user.role === 'borrower' && loan.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }
  const resEsign = esignService.initiateEsign({
    loan,
    borrower: { full_name: loan.borrower_name, email: loan.borrower_email, mobile: loan.borrower_mobile },
  });
  await query(
    'UPDATE loans SET esign_status = ?, esign_provider = ?, esign_ref = ? WHERE id = ?',
    [resEsign.ok ? 'Pending' : 'Not Initiated', resEsign.provider, resEsign.esign_ref, loanId]
  );
  res.json({ success: true, esign: resEsign });
});

module.exports = {
  createDisbursementOrder,
  requestPayoutOtp,
  calculatePreview,
  approveLoan,
  acceptAgreement,
  downloadAgreementPdf,
  initiateLoanEsign,
  activateLoan,
  listLoans,
  getLoanById,
};
