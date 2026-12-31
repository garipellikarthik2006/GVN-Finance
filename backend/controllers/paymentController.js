const fs = require('fs');
const path = require('path');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const ledgerService = require('../services/ledgerService');
const reminderService = require('../services/reminderService');
const paymentModel = require('../models/paymentModel');
const { generatePaymentReceipt } = require('../utils/generateReceipt');
const { requireFields, assertPositiveNumber } = require('../utils/validator');
const { isPathInsideDir } = require('../utils/securityConfig');

// POST /api/payments/record (Admin only)
const recordPaymentHandler = asyncHandler(async (req, res) => {
  requireFields(req.body, ['loan_id', 'amount']);
  const loanId = Number(req.body.loan_id);
  const amount = assertPositiveNumber(req.body.amount, 'Payment amount');

  const result = await ledgerService.recordPayment({
    loanId,
    scheduleId: req.body.schedule_id ? Number(req.body.schedule_id) : null,
    amount,
    principalComponent: req.body.principal_component !== undefined && req.body.principal_component !== '' ? req.body.principal_component : null,
    interestComponent: req.body.interest_component !== undefined && req.body.interest_component !== '' ? req.body.interest_component : null,
    paymentMethod: req.body.payment_method || 'upi',
    referenceNumber: req.body.reference_number || '',
    description: req.body.description || '',
    transactionType: req.body.transaction_type || null,
    transactionDate: req.body.transaction_date || null,
    adminId: req.user.id,
    req,
  });

  res.status(201).json({
    success: true,
    message: `Payment recorded (${result.transactionCode}).`,
    transaction: {
      id: result.transactionId,
      transaction_code: result.transactionCode,
      amount: result.amount,
      principal_component: result.principalComponent,
      interest_component: result.interestComponent,
      updated_balances: result.updatedBalances,
    },
  });
});

// POST /api/payments/:transactionId/reverse (Admin only)
const reversePaymentHandler = asyncHandler(async (req, res) => {
  const transactionId = Number(req.params.transactionId);
  const { reason } = req.body;
  const result = await ledgerService.reverseTransaction({
    transactionId,
    reason,
    adminId: req.user.id,
    req,
  });

  res.json({
    success: true,
    message: `Transaction reversed via ${result.reversalCode}.`,
    reversal: result,
  });
});

// GET /api/payments/transactions
const listTransactionsHandler = asyncHandler(async (req, res) => {
  const { loan_id = '', borrower_id = '', type = '', from_date = '', to_date = '', search = '', limit = 50, offset = 0 } = req.query;
  const effectiveBorrowerId = req.user.role === 'borrower' ? req.user.id : (borrower_id ? Number(borrower_id) : null);

  const data = await paymentModel.getTransactions({
    borrowerId: effectiveBorrowerId,
    loanId: loan_id ? Number(loan_id) : null,
    type,
    fromDate: from_date,
    toDate: to_date,
    search,
    limit,
    offset,
  });

  res.json({ success: true, ...data });
});

// GET /api/payments/transactions/:id/receipt
const downloadReceiptHandler = asyncHandler(async (req, res) => {
  const txId = Number(req.params.id);
  const rows = await query(
    `SELECT t.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile,
            l.loan_code, l.principal_outstanding, l.interest_outstanding
     FROM transactions t
     JOIN borrowers b ON b.id = t.borrower_id
     JOIN loans l ON l.id = t.loan_id
     WHERE t.id = ? LIMIT 1`,
    [txId]
  );
  if (rows.length === 0) throw new AppError('Transaction not found.', 404);
  const tx = rows[0];

  if (req.user.role === 'borrower' && tx.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }

  let filePath = tx.receipt_path ? path.resolve(tx.receipt_path) : null;
  if (!filePath || !fs.existsSync(filePath)) {
    const adminRows = await query('SELECT business_name FROM admins ORDER BY id ASC LIMIT 1');
    const generated = await generatePaymentReceipt({
      transactionCode: tx.transaction_code,
      transactionDate: tx.transaction_date,
      transactionType: tx.transaction_type,
      amount: tx.amount,
      principalComponent: tx.principal_component,
      interestComponent: tx.interest_component,
      paymentMethod: tx.payment_method,
      referenceNumber: tx.reference_number,
      loanCode: tx.loan_code,
      borrowerName: tx.borrower_name,
      borrowerCode: tx.borrower_code,
      borrowerMobile: tx.borrower_mobile,
      principalOutstanding: tx.principal_outstanding,
      interestOutstanding: tx.interest_outstanding,
      businessName: adminRows[0]?.business_name || 'GVN Finance',
    });
    filePath = generated.filePath;
    await query('UPDATE transactions SET receipt_path = ? WHERE id = ?', [filePath, tx.id]);
  }

  if (filePath && !isPathInsideDir(filePath, path.resolve(__dirname, '../uploads'))) {
    throw new AppError('Access denied.', 403);
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="Receipt-${tx.transaction_code}.pdf"`);
  return res.sendFile(filePath);
});

// GET /api/payments/calendar (Admin FullCalendar feed)
const getCalendarEventsHandler = asyncHandler(async (req, res) => {
  await reminderService.syncScheduleStatuses();

  const { start = '', end = '' } = req.query;
  const where = ["l.status IN ('Active', 'Overdue', 'Settled')"];
  const params = [];

  if (req.user.role === 'borrower') {
    where.push('ps.borrower_id = ?');
    params.push(req.user.id);
  }
  if (start) {
    where.push('ps.due_date >= ?');
    params.push(String(start).slice(0, 10));
  }
  if (end) {
    where.push('ps.due_date <= ?');
    params.push(String(end).slice(0, 10));
  }

  const rows = await query(
    `SELECT ps.*, l.loan_code, l.principal_outstanding, l.interest_outstanding, l.total_paid,
            b.full_name AS borrower_name, b.mobile AS borrower_mobile, b.email AS borrower_email, b.borrower_code
     FROM payment_schedules ps
     JOIN loans l ON l.id = ps.loan_id
     JOIN borrowers b ON b.id = ps.borrower_id
     WHERE ${where.join(' AND ')}
     ORDER BY ps.due_date ASC`,
    params
  );

  const colorMap = {
    Paid: '#16A34A',
    Overdue: '#DC2626',
    'Due Today': '#F59E0B',
    Partial: '#F59E0B',
    interest: '#315CFD',
    principal: '#7C3AED',
    installment: '#0EA5E9',
    settlement: '#101828',
  };

  const events = rows.map((r) => {
    let category = r.payment_type;
    let color = colorMap[r.payment_type] || '#315CFD';
    if (r.status === 'Paid') {
      category = 'paid';
      color = colorMap.Paid;
    } else if (r.status === 'Overdue') {
      category = 'overdue';
      color = colorMap.Overdue;
    } else if (r.status === 'Due Today') {
      color = colorMap['Due Today'];
    }

    const displayAmt = r.status === 'Paid' ? Number(r.total_due) : Number(r.remaining_due);

    return {
      id: String(r.id),
      title: `${r.borrower_name} • ₹${displayAmt.toLocaleString('en-IN')}`,
      start: r.due_date,
      allDay: true,
      backgroundColor: color,
      borderColor: color,
      extendedProps: {
        schedule_id: r.id,
        loan_id: r.loan_id,
        loan_code: r.loan_code,
        installment_number: r.installment_number,
        borrower_id: r.borrower_id,
        borrower_name: r.borrower_name,
        borrower_code: r.borrower_code,
        borrower_mobile: r.borrower_mobile,
        borrower_email: r.borrower_email,
        payment_type: r.payment_type,
        category,
        status: r.status,
        principal_due: Number(r.principal_due),
        interest_due: Number(r.interest_due),
        total_due: Number(r.total_due),
        amount_paid: Number(r.amount_paid),
        remaining_due: Number(r.remaining_due),
        principal_outstanding: Number(r.principal_outstanding),
        interest_outstanding: Number(r.interest_outstanding),
        outstanding_balance: Number((Number(r.principal_outstanding) + Number(r.interest_outstanding)).toFixed(2)),
        total_loan_paid: Number(r.total_paid),
        due_date: r.due_date,
      },
    };
  });

  res.json({ success: true, events });
});

module.exports = {
  recordPaymentHandler,
  reversePaymentHandler,
  listTransactionsHandler,
  downloadReceiptHandler,
  getCalendarEventsHandler,
};
