const crypto = require('crypto');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const { decryptBorrowerRow } = require('../utils/cryptoVault');
const { buildLegalDemandNoticePdf } = require('../utils/generateLegalNotice');
const notificationService = require('../services/notificationService');
const { logAudit } = require('../utils/auditLogger');
const { roundMoney, formatINR } = require('../utils/money');
const { sanitizeString, requireFields, assertPositiveNumber } = require('../utils/validator');

// GET /api/recovery/overview
const getRecoveryOverview = asyncHandler(async (req, res) => {
  const loans = await query(
    `SELECT l.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile, b.email AS borrower_email,
            (SELECT MIN(ps.due_date) FROM payment_schedules ps WHERE ps.loan_id = l.id AND ps.status = 'Overdue') AS oldest_overdue_date,
            (SELECT COUNT(*) FROM payment_schedules ps WHERE ps.loan_id = l.id AND ps.status = 'Overdue') AS overdue_count,
            (SELECT COUNT(*) FROM loan_guarantors lg WHERE lg.loan_id = l.id) AS guarantor_count,
            (SELECT COUNT(*) FROM recovery_actions ra WHERE ra.loan_id = l.id) AS actions_count
     FROM loans l
     JOIN borrowers b ON b.id = l.borrower_id
     WHERE l.status IN ('Overdue', 'Defaulted')
        OR (SELECT COUNT(*) FROM payment_schedules ps WHERE ps.loan_id = l.id AND ps.status = 'Overdue') > 0
     ORDER BY overdue_count DESC, oldest_overdue_date ASC`
  );

  const actions = await query(
    `SELECT ra.*, l.loan_code, b.full_name AS borrower_name
     FROM recovery_actions ra
     JOIN loans l ON l.id = ra.loan_id
     JOIN borrowers b ON b.id = ra.borrower_id
     ORDER BY ra.created_at DESC LIMIT 50`
  );

  res.json({
    success: true,
    summary: {
      overdue_loans: loans.length,
      total_at_risk: roundMoney(loans.reduce((s, l) => s + Number(l.principal_outstanding || 0) + Number(l.interest_outstanding || 0) + Number(l.total_penalty_charged || 0), 0)),
      total_penalties: roundMoney(loans.reduce((s, l) => s + Number(l.total_penalty_charged || 0), 0)),
      legal_notices_issued: actions.filter((a) => a.stage === 'legal_demand_notice').length,
    },
    loans,
    actions,
  });
});

// POST /api/recovery/loans/:loanId/penalty
const applyLatePenalty = asyncHandler(async (req, res) => {
  const loanId = Number(req.params.loanId);
  const amount = roundMoney(assertPositiveNumber(req.body.penalty_amount, 'Penalty amount'));
  const notes = sanitizeString(req.body.notes || 'Late payment penalty applied per agreement terms', 500);

  const [loan] = await query('SELECT * FROM loans WHERE id = ? LIMIT 1', [loanId]);
  if (!loan) throw new AppError('Loan not found.', 404);

  await query('UPDATE loans SET total_penalty_charged = total_penalty_charged + ?, recovery_stage = ? WHERE id = ?', [
    amount,
    'late_penalty_applied',
    loanId,
  ]);
  await query(
    `INSERT INTO recovery_actions (loan_id, borrower_id, stage, penalty_amount, delivery_channel, notes, created_by)
     VALUES (?, ?, 'late_penalty_applied', ?, 'ledger', ?, ?)`,
    [loanId, loan.borrower_id, amount, notes, req.user.id]
  );
  await logAudit({ actorRole: 'admin', actorId: req.user.id, action: 'RECOVERY_PENALTY_APPLIED', entityType: 'loan', entityId: loanId, details: { amount, notes }, req });

  res.json({ success: true, message: `Applied late penalty of ${formatINR(amount)} to ${loan.loan_code}.` });
});

// POST /api/recovery/loans/:loanId/notice
const sendRecoveryNotice = asyncHandler(async (req, res) => {
  requireFields(req.body, ['stage']);
  const loanId = Number(req.params.loanId);
  const stage = sanitizeString(req.body.stage, 40);
  const allowed = ['pre_due_reminder', 'overdue_notice', 'legal_demand_notice', 'guarantor_notice', 'escalated_arbitration'];
  if (!allowed.includes(stage)) throw new AppError('Invalid recovery stage.', 400);
  const notes = sanitizeString(req.body.notes || '', 500);

  const [loan] = await query('SELECT * FROM loans WHERE id = ? LIMIT 1', [loanId]);
  if (!loan) throw new AppError('Loan not found.', 404);
  const [rawB] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [loan.borrower_id]);
  const borrower = decryptBorrowerRow(rawB);
  const guarantors = await query('SELECT * FROM loan_guarantors WHERE loan_id = ?', [loanId]);

  const noticeRef = `LDN-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const totalClaim = Number(loan.principal_outstanding || 0) + Number(loan.interest_outstanding || 0) + Number(loan.total_penalty_charged || 0);

  await query('UPDATE loans SET recovery_stage = ? WHERE id = ?', [stage, loanId]);
  await query(
    `INSERT INTO recovery_actions (loan_id, borrower_id, stage, notice_reference, delivery_channel, notes, created_by)
     VALUES (?, ?, ?, ?, 'email', ?, ?)`,
    [loanId, loan.borrower_id, stage, noticeRef, notes || `Stage ${stage} issued`, req.user.id]
  );

  // Send formal notice email to borrower (and guarantors for guarantor/legal notices)
  const recipients = [{ email: borrower.email, name: borrower.full_name }];
  if (stage === 'guarantor_notice' || stage === 'legal_demand_notice') {
    for (const g of guarantors) {
      if (g.email) recipients.push({ email: g.email, name: `${g.full_name} (Guarantor)` });
    }
  }
  let deliveredCount = 0;
  for (const r of recipients) {
    const emailRes = await notificationService.sendEmailSafe({
      to: r.email,
      subject: `GVN Finance Formal Notice [${noticeRef}] — ${loan.loan_code}`,
      title: stage.replace(/_/g, ' ').toUpperCase(),
      category: 'RECOVERY NOTICE',
      highlightCode: noticeRef,
      text: `Dear ${r.name},\n\nThis is a formal lawful notice regarding loan ${loan.loan_code}.\nCurrent Principal + Interest + Penalty Due: ${formatINR(totalClaim)}.\nNotice Reference: ${noticeRef}.\n${notes ? `\nRemarks: ${notes}\n` : ''}\nPlease contact the lender or settle the outstanding amount within 15 days. This notice follows Indian Fair Practices Code guidelines.`,
    });
    if (emailRes?.delivered) deliveredCount += 1;
  }

  await logAudit({ actorRole: 'admin', actorId: req.user.id, action: 'RECOVERY_NOTICE_SENT', entityType: 'loan', entityId: loanId, details: { stage, noticeRef, recipients: recipients.length }, req });
  res.json({
    success: true,
    notice_reference: noticeRef,
    message: `Issued ${stage.replace(/_/g, ' ')} (${noticeRef}). Emails delivered: ${deliveredCount}/${recipients.length}.`,
  });
});

// GET /api/recovery/loans/:loanId/legal-notice.pdf
const downloadLegalNoticePdf = asyncHandler(async (req, res) => {
  const loanId = Number(req.params.loanId);
  const [loan] = await query('SELECT * FROM loans WHERE id = ? LIMIT 1', [loanId]);
  if (!loan) throw new AppError('Loan not found.', 404);
  const [rawB] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [loan.borrower_id]);
  const borrower = decryptBorrowerRow(rawB);
  const [lender, collaterals, guarantors] = await Promise.all([
    notificationService.getPrimaryAdmin(),
    query('SELECT * FROM collaterals WHERE loan_id = ?', [loanId]),
    query('SELECT * FROM loan_guarantors WHERE loan_id = ?', [loanId]),
  ]);

  const noticeRef = `LDN-${new Date().getFullYear()}-${loan.loan_code}`;
  const pdfBuffer = await buildLegalDemandNoticePdf({
    loan,
    borrower,
    lender,
    collaterals,
    guarantors,
    noticeRef,
  });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="Legal-Demand-Notice-${loan.loan_code}.pdf"`);
  res.send(pdfBuffer);
});

module.exports = {
  getRecoveryOverview,
  applyLatePenalty,
  sendRecoveryNotice,
  downloadLegalNoticePdf,
};
