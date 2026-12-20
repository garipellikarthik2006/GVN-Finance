const { withTransaction, query } = require('../config/database');
const { AppError } = require('../middleware/errorMiddleware');
const { generateTransactionCode } = require('../utils/generateLoanId');
const { generatePaymentReceipt } = require('../utils/generateReceipt');
const { logAudit } = require('../utils/auditLogger');
const notificationService = require('./notificationService');
const {
  roundMoney,
  addMoney,
  subtractMoney,
  formatINR,
  getTodayIST,
} = require('../utils/money');

/**
 * Recalculates and updates a loan's aggregate paid/outstanding columns and status
 * based on its payment schedules and transactions inside an active DB transaction.
 */
async function syncLoanBalancesAndStatus(conn, loanId) {
  const [loanRows] = await conn.execute('SELECT * FROM loans WHERE id = ? FOR UPDATE', [loanId]);
  if (loanRows.length === 0) throw new AppError('Loan not found.', 404);
  const loan = loanRows[0];

  const [txSums] = await conn.execute(
    `SELECT
       COALESCE(SUM(CASE WHEN transaction_type IN ('principal_repayment','interest_received','partial_payment','full_settlement','reversal') THEN principal_component ELSE 0 END), 0) AS net_principal_paid,
       COALESCE(SUM(CASE WHEN transaction_type IN ('principal_repayment','interest_received','partial_payment','full_settlement','reversal') THEN interest_component ELSE 0 END), 0) AS net_interest_paid
     FROM transactions WHERE loan_id = ?`,
    [loanId]
  );

  const principalPaid = Math.max(0, roundMoney(txSums[0].net_principal_paid));
  const interestPaid = Math.max(0, roundMoney(txSums[0].net_interest_paid));
  const totalPaid = addMoney(principalPaid, interestPaid);
  const principalOutstanding = Math.max(0, subtractMoney(loan.principal_amount, principalPaid));
  const interestOutstanding = Math.max(0, subtractMoney(loan.total_interest_expected, interestPaid));

  const [nextRows] = await conn.execute(
    `SELECT due_date, status FROM payment_schedules
     WHERE loan_id = ? AND status NOT IN ('Paid', 'Waived') AND remaining_due > 0
     ORDER BY due_date ASC LIMIT 1`,
    [loanId]
  );

  const [overdueRows] = await conn.execute(
    `SELECT COUNT(*) AS cnt FROM payment_schedules
     WHERE loan_id = ? AND status = 'Overdue' AND remaining_due > 0`,
    [loanId]
  );

  let nextStatus = loan.status;
  if (principalOutstanding <= 0 && interestOutstanding <= 0) {
    nextStatus = 'Settled';
  } else if (loan.status !== 'Pending Activation' && loan.status !== 'Closed' && loan.status !== 'Defaulted') {
    nextStatus = Number(overdueRows[0].cnt) > 0 ? 'Overdue' : 'Active';
  }

  const nextDueDate = nextRows.length > 0 ? nextRows[0].due_date : null;

  await conn.execute(
    `UPDATE loans SET
       principal_paid = ?,
       interest_paid = ?,
       total_paid = ?,
       principal_outstanding = ?,
       interest_outstanding = ?,
       next_due_date = ?,
       status = ?
     WHERE id = ?`,
    [
      principalPaid,
      interestPaid,
      totalPaid,
      principalOutstanding,
      interestOutstanding,
      nextDueDate,
      nextStatus,
      loanId,
    ]
  );

  return {
    principalPaid,
    interestPaid,
    totalPaid,
    principalOutstanding,
    interestOutstanding,
    nextDueDate,
    status: nextStatus,
  };
}

/**
 * Records a payment transaction atomically, updates payment schedules, recalculates loan balances,
 * creates a PDF receipt, logs audit trail, and notifies the borrower.
 */
async function recordPayment({
  loanId,
  scheduleId = null,
  amount,
  principalComponent = null,
  interestComponent = null,
  paymentMethod = 'upi',
  referenceNumber = '',
  description = '',
  transactionType = null,
  transactionDate = null,
  adminId,
  req = null,
}) {
  const payAmount = roundMoney(amount);
  if (payAmount <= 0) {
    throw new AppError('Payment amount must be greater than zero.', 400);
  }

  const result = await withTransaction(async (conn) => {
    const [loans] = await conn.execute(
      `SELECT l.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile, b.email AS borrower_email
       FROM loans l
       JOIN borrowers b ON b.id = l.borrower_id
       WHERE l.id = ? FOR UPDATE`,
      [loanId]
    );
    if (loans.length === 0) throw new AppError('Loan not found.', 404);
    const loan = loans[0];

    if (['Pending Activation', 'Settled', 'Closed'].includes(loan.status)) {
      throw new AppError(`Cannot record payment on a loan with status "${loan.status}".`, 400);
    }

    const totalOutstanding = addMoney(loan.principal_outstanding, loan.interest_outstanding);
    if (payAmount > addMoney(totalOutstanding, 0.01)) {
      throw new AppError(
        `Payment amount (${formatINR(payAmount)}) exceeds total outstanding balance (${formatINR(totalOutstanding)}).`,
        400
      );
    }

    // Fetch target schedule(s)
    let schedulesToApply = [];
    if (scheduleId) {
      const [sch] = await conn.execute(
        'SELECT * FROM payment_schedules WHERE id = ? AND loan_id = ? FOR UPDATE',
        [scheduleId, loanId]
      );
      if (sch.length === 0) throw new AppError('Selected payment schedule not found for this loan.', 404);
      if (sch[0].status === 'Paid' || Number(sch[0].remaining_due) <= 0) {
        throw new AppError('This payment schedule is already fully paid.', 400);
      }
      schedulesToApply = sch;
    } else {
      const [sch] = await conn.execute(
        `SELECT * FROM payment_schedules
         WHERE loan_id = ? AND status NOT IN ('Paid', 'Waived') AND remaining_due > 0
         ORDER BY due_date ASC, installment_number ASC FOR UPDATE`,
        [loanId]
      );
      schedulesToApply = sch;
    }

    // Determine principal vs interest split
    let pComp = principalComponent !== null && principalComponent !== undefined ? roundMoney(principalComponent) : null;
    let iComp = interestComponent !== null && interestComponent !== undefined ? roundMoney(interestComponent) : null;

    if (pComp !== null && iComp !== null) {
      if (Math.abs(addMoney(pComp, iComp) - payAmount) > 0.05) {
        throw new AppError('Principal component + Interest component must equal the payment amount.', 400);
      }
    } else {
      // Auto-allocate: cover interest first, then principal based on schedules or loan outstanding
      const interestCap = schedulesToApply.length > 0
        ? schedulesToApply.reduce((acc, s) => addMoney(acc, Math.min(Number(s.interest_due), Number(s.remaining_due))), 0)
        : Number(loan.interest_outstanding);
      iComp = Math.min(payAmount, Math.max(0, roundMoney(interestCap)), Number(loan.interest_outstanding));
      pComp = subtractMoney(payAmount, iComp);
      if (pComp > Number(loan.principal_outstanding)) {
        pComp = roundMoney(loan.principal_outstanding);
        iComp = subtractMoney(payAmount, pComp);
      }
    }

    // Apply payment across schedules FIFO
    let remainingToApply = payAmount;
    const today = getTodayIST();
    let primaryScheduleId = scheduleId ? Number(scheduleId) : null;

    for (const sch of schedulesToApply) {
      if (remainingToApply <= 0) break;
      if (!primaryScheduleId) primaryScheduleId = sch.id;

      const schRem = roundMoney(sch.remaining_due);
      const applied = Math.min(remainingToApply, schRem);
      const newAmountPaid = addMoney(sch.amount_paid, applied);
      const newRem = subtractMoney(sch.total_due, newAmountPaid);
      let newStatus = sch.status;

      if (newRem <= 0) {
        newStatus = 'Paid';
      } else {
        newStatus = sch.due_date < today ? 'Overdue' : 'Partial';
      }

      await conn.execute(
        `UPDATE payment_schedules
         SET amount_paid = ?, remaining_due = ?, status = ?, paid_at = CASE WHEN ? = 'Paid' THEN NOW() ELSE paid_at END
         WHERE id = ?`,
        [newAmountPaid, Math.max(0, newRem), newStatus, newStatus, sch.id]
      );

      remainingToApply = subtractMoney(remainingToApply, applied);
    }

    // Determine transaction_type
    const newTotalRemAfter = subtractMoney(totalOutstanding, payAmount);
    let resolvedType = transactionType;
    if (!resolvedType) {
      if (newTotalRemAfter <= 0) resolvedType = 'full_settlement';
      else if (pComp > 0 && iComp === 0) resolvedType = 'principal_repayment';
      else if (iComp > 0 && pComp === 0) resolvedType = 'interest_received';
      else resolvedType = 'partial_payment';
    }

    const txnCode = await generateTransactionCode();
    const txDate = transactionDate ? new Date(transactionDate) : new Date();

    const [txRes] = await conn.execute(
      `INSERT INTO transactions (
        transaction_code, borrower_id, loan_id, schedule_id, transaction_type,
        amount, principal_component, interest_component, transaction_date,
        payment_method, reference_number, description, recorded_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        txnCode,
        loan.borrower_id,
        loanId,
        primaryScheduleId,
        resolvedType,
        payAmount,
        pComp,
        iComp,
        txDate,
        paymentMethod,
        referenceNumber || null,
        description || `Payment recorded for ${loan.loan_code}`,
        adminId,
      ]
    );

    const updatedBalances = await syncLoanBalancesAndStatus(conn, loanId);

    await logAudit({
      actorRole: 'admin',
      actorId: adminId,
      action: 'RECORD_PAYMENT',
      entityType: 'transaction',
      entityId: txRes.insertId,
      details: {
        transaction_code: txnCode,
        loan_code: loan.loan_code,
        amount: payAmount,
        principal_component: pComp,
        interest_component: iComp,
      },
      req,
    }, conn);

    return {
      transactionId: txRes.insertId,
      transactionCode: txnCode,
      transactionDate: txDate,
      transactionType: resolvedType,
      amount: payAmount,
      principalComponent: pComp,
      interestComponent: iComp,
      paymentMethod,
      referenceNumber,
      loan,
      updatedBalances,
    };
  });

  // Generate PDF receipt outside DB lock
  let receiptPath = null;
  try {
    const adminRows = await query('SELECT business_name FROM admins ORDER BY id ASC LIMIT 1');
    const receipt = await generatePaymentReceipt({
      transactionCode: result.transactionCode,
      transactionDate: result.transactionDate,
      transactionType: result.transactionType,
      amount: result.amount,
      principalComponent: result.principalComponent,
      interestComponent: result.interestComponent,
      paymentMethod: result.paymentMethod,
      referenceNumber: result.referenceNumber,
      loanCode: result.loan.loan_code,
      borrowerName: result.loan.borrower_name,
      borrowerCode: result.loan.borrower_code,
      borrowerMobile: result.loan.borrower_mobile,
      principalOutstanding: result.updatedBalances.principalOutstanding,
      interestOutstanding: result.updatedBalances.interestOutstanding,
      businessName: adminRows[0]?.business_name || 'GVN Finance',
    });
    receiptPath = receipt.filePath;
    await query('UPDATE transactions SET receipt_path = ? WHERE id = ?', [receipt.filePath, result.transactionId]);
  } catch (err) {
    console.error('Receipt generation failed (non-fatal):', err.message);
  }

  // Notify borrower (attach PDF receipt when generated)
  const isSettled = result.updatedBalances.status === 'Settled';
  await notificationService.createNotification({
    recipientRole: 'borrower',
    recipientId: result.loan.borrower_id,
    loanId,
    type: isSettled ? 'loan_settled' : 'payment_received',
    title: isSettled ? `Loan ${result.loan.loan_code} Fully Settled!` : `Payment Receipt ${result.transactionCode}`,
    message: isSettled
      ? `Congratulations! Your payment of ${formatINR(result.amount)} settled loan ${result.loan.loan_code} in full.`
      : `We received your payment of ${formatINR(result.amount)} for loan ${result.loan.loan_code}. Remaining principal: ${formatINR(result.updatedBalances.principalOutstanding)}.`,
    emailTo: result.loan.borrower_email,
    sendEmail: true,
    attachments: receiptPath ? [{ filename: `GVN-Finance-Receipt-${result.transactionCode}.pdf`, path: receiptPath }] : [],
  });

  return result;
}

/**
 * Auditable transaction reversal (never deletes financial records).
 */
async function reverseTransaction({ transactionId, reason, adminId, req = null }) {
  if (!reason || String(reason).trim().length < 5) {
    throw new AppError('A descriptive reason (minimum 5 characters) is required to reverse a transaction.', 400);
  }

  return withTransaction(async (conn) => {
    const [txRows] = await conn.execute('SELECT * FROM transactions WHERE id = ? FOR UPDATE', [transactionId]);
    if (txRows.length === 0) throw new AppError('Transaction not found.', 404);
    const orig = txRows[0];

    if (orig.transaction_type === 'loan_disbursement' || orig.transaction_type === 'reversal') {
      throw new AppError('Disbursements and existing reversals cannot be reversed via this action.', 400);
    }

    const [alreadyReversed] = await conn.execute(
      'SELECT id FROM transactions WHERE reversed_transaction_id = ? LIMIT 1',
      [transactionId]
    );
    if (alreadyReversed.length > 0) {
      throw new AppError('This transaction has already been reversed.', 409);
    }

    const revCode = await generateTransactionCode();
    const negAmount = -Math.abs(roundMoney(orig.amount));
    const negPrincipal = -Math.abs(roundMoney(orig.principal_component));
    const negInterest = -Math.abs(roundMoney(orig.interest_component));

    const [revRes] = await conn.execute(
      `INSERT INTO transactions (
        transaction_code, borrower_id, loan_id, schedule_id, transaction_type,
        amount, principal_component, interest_component, transaction_date,
        payment_method, reference_number, description, reversed_transaction_id, recorded_by
      ) VALUES (?, ?, ?, ?, 'reversal', ?, ?, ?, NOW(), ?, ?, ?, ?, ?)`,
      [
        revCode,
        orig.borrower_id,
        orig.loan_id,
        orig.schedule_id,
        negAmount,
        negPrincipal,
        negInterest,
        orig.payment_method,
        orig.transaction_code,
        `Reversal of ${orig.transaction_code}: ${reason.trim()}`,
        orig.id,
        adminId,
      ]
    );

    // Restore schedule if linked
    if (orig.schedule_id) {
      const [schRows] = await conn.execute('SELECT * FROM payment_schedules WHERE id = ? FOR UPDATE', [orig.schedule_id]);
      if (schRows.length > 0) {
        const sch = schRows[0];
        const restoredPaid = Math.max(0, subtractMoney(sch.amount_paid, orig.amount));
        const restoredRem = subtractMoney(sch.total_due, restoredPaid);
        const today = getTodayIST();
        const restoredStatus = restoredRem <= 0
          ? 'Paid'
          : sch.due_date < today
            ? 'Overdue'
            : sch.due_date === today
              ? 'Due Today'
              : restoredPaid > 0 ? 'Partial' : 'Upcoming';

        await conn.execute(
          `UPDATE payment_schedules SET amount_paid = ?, remaining_due = ?, status = ?, paid_at = NULL WHERE id = ?`,
          [restoredPaid, restoredRem, restoredStatus, sch.id]
        );
      }
    }

    const updatedBalances = await syncLoanBalancesAndStatus(conn, orig.loan_id);

    await logAudit({
      actorRole: 'admin',
      actorId: adminId,
      action: 'REVERSE_TRANSACTION',
      entityType: 'transaction',
      entityId: revRes.insertId,
      details: { reversed_id: orig.id, reversed_code: orig.transaction_code, reason },
      req,
    }, conn);

    return {
      reversalId: revRes.insertId,
      reversalCode: revCode,
      reversedTransactionCode: orig.transaction_code,
      updatedBalances,
    };
  });
}

module.exports = {
  recordPayment,
  reverseTransaction,
  syncLoanBalancesAndStatus,
};
