const crypto = require('crypto');
const { query, withTransaction } = require('../config/database');
const { AppError, asyncHandler } = require('../middleware/errorMiddleware');
const paymentGatewayService = require('../services/paymentGatewayService');
const ledgerService = require('../services/ledgerService');
const notificationService = require('../services/notificationService');
const { logAudit } = require('../utils/auditLogger');
const { roundMoney, addMoney, formatINR, toPaise } = require('../utils/money');
const { sanitizeString, requireFields, assertPositiveNumber } = require('../utils/validator');

function generateOrderCode() {
  return `ORD-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function generateMandateCode() {
  return `MND-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`;
}

// GET /api/payments/autopay
const listAutoPayMandates = asyncHandler(async (req, res) => {
  const borrowerId = req.user.role === 'borrower'
    ? req.user.id
    : (req.query.borrower_id ? Number(req.query.borrower_id) : null);

  const where = [];
  const params = [];
  if (borrowerId) {
    where.push('m.borrower_id = ?');
    params.push(borrowerId);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = await query(
    `SELECT m.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile
     FROM autopay_mandates m
     JOIN borrowers b ON b.id = m.borrower_id
     ${whereSql}
     ORDER BY m.created_at DESC`,
    params
  );

  const activeMandate = rows.find((r) => r.status === 'Active') || null;
  res.json({ success: true, active_mandate: activeMandate, rows });
});

// POST /api/payments/autopay/authorize (Borrower sets up AutoPay mandate)
const authorizeAutoPay = asyncHandler(async (req, res) => {
  if (req.user.role !== 'borrower') {
    throw new AppError('Only borrowers can authorize their AutoPay mandate.', 403);
  }

  const provider = ['razorpay_emandate', 'upi_autopay', 'bank_nach', 'sandbox_autopay'].includes(req.body.provider)
    ? req.body.provider
    : 'upi_autopay';
  const upiId = sanitizeString(req.body.upi_id || '', 120);
  const bankHolder = sanitizeString(req.body.bank_account_holder || req.user.full_name, 140);
  const bankAccNum = sanitizeString(req.body.bank_account_number || '', 30).replace(/\s+/g, '');
  const bankIfsc = sanitizeString(req.body.bank_ifsc || '', 20).toUpperCase();
  const maxDebit = assertPositiveNumber(req.body.max_debit_amount || 50000, 'Maximum AutoPay debit limit');

  if (provider === 'upi_autopay' && (!upiId || !upiId.includes('@'))) {
    throw new AppError('Please enter a valid UPI ID (e.g., name@okaxis) for UPI AutoPay.', 400);
  }
  if (provider !== 'upi_autopay' && (!bankAccNum || bankAccNum.length < 6 || !bankIfsc)) {
    throw new AppError('Please provide valid bank account number and IFSC code for Bank e-Mandate.', 400);
  }

  const mandateCode = generateMandateCode();
  const gatewayMandateId = `mnd_gw_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const last4 = bankAccNum ? bankAccNum.slice(-4) : null;

  const createdId = await withTransaction(async (conn) => {
    await conn.execute(
      "UPDATE autopay_mandates SET status = 'Revoked', revoked_at = NOW() WHERE borrower_id = ? AND status = 'Active'",
      [req.user.id]
    );

    const [ins] = await conn.execute(
      `INSERT INTO autopay_mandates (
        mandate_code, borrower_id, provider, upi_id, bank_account_holder,
        bank_account_last4, bank_ifsc, max_debit_amount, status, gateway_mandate_id, authorized_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?, NOW())`,
      [
        mandateCode,
        req.user.id,
        provider,
        upiId || null,
        bankHolder || null,
        last4,
        bankIfsc || null,
        roundMoney(maxDebit),
        gatewayMandateId,
      ]
    );

    await logAudit({
      actorRole: 'borrower',
      actorId: req.user.id,
      action: 'AUTHORIZE_AUTOPAY_MANDATE',
      entityType: 'autopay_mandate',
      entityId: ins.insertId,
      details: { mandate_code: mandateCode, provider, max_debit_amount: roundMoney(maxDebit) },
      req,
    }, conn);

    return ins.insertId;
  });

  const admin = await notificationService.getPrimaryAdmin();
  if (admin) {
    await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      type: 'system',
      title: `AutoPay Authorized: ${req.user.full_name}`,
      message: `${req.user.full_name} (${req.user.borrower_code}) enabled ${provider.replace(/_/g, ' ')} AutoPay (${mandateCode}) up to ${formatINR(maxDebit)}.`,
      emailTo: admin.email,
      sendEmail: Boolean(admin.email_reminders_enabled),
    });
  }

  res.status(201).json({
    success: true,
    message: `AutoPay mandate ${mandateCode} authorized successfully!`,
    mandate: {
      id: createdId,
      mandate_code: mandateCode,
      provider,
      upi_id: upiId || null,
      bank_account_last4: last4,
      bank_ifsc: bankIfsc || null,
      max_debit_amount: roundMoney(maxDebit),
      status: 'Active',
    },
  });
});

// PATCH /api/payments/autopay/:id/status
const updateAutoPayStatus = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body;
  if (!['Active', 'Paused', 'Revoked'].includes(status)) {
    throw new AppError('Invalid mandate status.', 400);
  }

  const rows = await query('SELECT * FROM autopay_mandates WHERE id = ? LIMIT 1', [id]);
  if (rows.length === 0) throw new AppError('AutoPay mandate not found.', 404);
  const mandate = rows[0];

  if (req.user.role === 'borrower' && mandate.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }

  await query(
    `UPDATE autopay_mandates SET status = ?, revoked_at = CASE WHEN ? = 'Revoked' THEN NOW() ELSE revoked_at END WHERE id = ?`,
    [status, status, id]
  );

  await logAudit({
    actorRole: req.user.role,
    actorId: req.user.id,
    action: 'UPDATE_AUTOPAY_STATUS',
    entityType: 'autopay_mandate',
    entityId: id,
    details: { status },
    req,
  });

  res.json({ success: true, message: `AutoPay mandate status updated to ${status}.` });
});

// POST /api/payments/online/create-order (Borrower initiates online repayment)
const createOnlinePaymentOrder = asyncHandler(async (req, res) => {
  requireFields(req.body, ['loan_id', 'amount']);
  const loanId = Number(req.body.loan_id);
  const scheduleId = req.body.schedule_id ? Number(req.body.schedule_id) : null;
  const amount = assertPositiveNumber(req.body.amount, 'Payment amount');
  const channel = ['upi', 'card', 'netbanking', 'wallet'].includes(req.body.payment_channel)
    ? req.body.payment_channel
    : 'upi';

  const loans = await query('SELECT * FROM loans WHERE id = ? LIMIT 1', [loanId]);
  if (loans.length === 0) throw new AppError('Loan not found.', 404);
  const loan = loans[0];

  if (req.user.role === 'borrower' && loan.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }
  if (!['Active', 'Overdue'].includes(loan.status)) {
    throw new AppError(`Cannot initiate payment on loan with status "${loan.status}".`, 400);
  }
  if (scheduleId) {
    const schRows = await query('SELECT id FROM payment_schedules WHERE id = ? AND loan_id = ? LIMIT 1', [scheduleId, loanId]);
    if (schRows.length === 0) {
      throw new AppError('Invalid payment schedule reference for this loan.', 400);
    }
  }

  const totalOutstanding = addMoney(loan.principal_outstanding, loan.interest_outstanding);
  if (roundMoney(amount) > addMoney(totalOutstanding, 0.01)) {
    throw new AppError(`Amount exceeds total outstanding balance (${formatINR(totalOutstanding)}).`, 400);
  }

  const [borrowerRows] = await Promise.all([
    query('SELECT full_name, email, mobile FROM borrowers WHERE id = ? LIMIT 1', [loan.borrower_id]),
  ]);
  const borrowerInfo = borrowerRows[0] || {};

  const orderCode = generateOrderCode();
  const gwOrder = await paymentGatewayService.createOrder({
    amount,
    receipt: orderCode,
    notes: { loan_code: loan.loan_code, borrower_id: String(loan.borrower_id) },
  });

  await query(
    `INSERT INTO payment_orders (
      order_code, borrower_id, loan_id, schedule_id, amount, currency,
      gateway_provider, gateway_order_id, payment_channel, status
    ) VALUES (?, ?, ?, ?, ?, 'INR', ?, ?, ?, 'Created')`,
    [
      orderCode,
      loan.borrower_id,
      loanId,
      scheduleId,
      roundMoney(amount),
      gwOrder.provider,
      gwOrder.gateway_order_id,
      channel,
    ]
  );

  res.status(201).json({
    success: true,
    order: {
      order_code: orderCode,
      loan_id: loanId,
      loan_code: loan.loan_code,
      schedule_id: scheduleId,
      amount: roundMoney(amount),
      amount_paise: gwOrder.amount_paise,
      currency: gwOrder.currency,
      gateway_provider: gwOrder.provider,
      gateway_order_id: gwOrder.gateway_order_id,
      key_id: gwOrder.key_id,
      sandbox_token: gwOrder.sandbox_token || null,
      payment_channel: channel,
      borrower: {
        name: borrowerInfo.full_name || req.user.full_name,
        email: borrowerInfo.email || req.user.email,
        mobile: borrowerInfo.mobile || req.user.mobile || '',
      },
    },
  });
});

// POST /api/payments/online/verify (Verify gateway payment & post to ACID ledger)
const verifyOnlinePaymentOrder = asyncHandler(async (req, res) => {
  requireFields(req.body, ['gateway_order_id']);
  const gatewayOrderId = sanitizeString(req.body.gateway_order_id, 120);

  const orders = await query('SELECT * FROM payment_orders WHERE gateway_order_id = ? LIMIT 1', [gatewayOrderId]);
  if (orders.length === 0) throw new AppError('Payment order not found.', 404);
  const order = orders[0];

  if (req.user.role === 'borrower' && order.borrower_id !== req.user.id) {
    throw new AppError('Access denied.', 403);
  }
  if (order.status === 'Paid') {
    return res.json({ success: true, message: 'Payment already verified and recorded.' });
  }

  const provider = order.gateway_provider;
  if (provider === 'razorpay' && (!req.body.razorpay_payment_id || !req.body.razorpay_signature)) {
    throw new AppError('Missing Razorpay payment confirmation fields (razorpay_payment_id / razorpay_signature).', 400);
  }

  const paymentId = sanitizeString(
    req.body.razorpay_payment_id || `pay_sbx_${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
    120
  );
  const signature = sanitizeString(req.body.razorpay_signature || req.body.sandbox_token || '', 255);

  const isValid = paymentGatewayService.verifyCheckoutPayment({
    provider,
    gatewayOrderId,
    amountPaise: toPaise(order.amount),
    razorpayPaymentId: paymentId,
    razorpaySignature: req.body.razorpay_signature,
    sandboxToken: req.body.sandbox_token,
  });

  if (!isValid) {
    await query("UPDATE payment_orders SET status = 'Failed' WHERE id = ?", [order.id]);
    throw new AppError('Payment gateway signature verification failed.', 400);
  }

  let channel = ['upi', 'card', 'netbanking', 'wallet'].includes(req.body.payment_channel)
    ? req.body.payment_channel
    : order.payment_channel;

  if (provider === 'razorpay') {
    const rzpPayment = await paymentGatewayService.fetchPaymentDetails(paymentId);
    if (rzpPayment?.method && ['upi', 'card', 'netbanking', 'wallet'].includes(rzpPayment.method)) {
      channel = rzpPayment.method;
    }
  }

  const admin = await notificationService.getPrimaryAdmin();
  const ledgerMethod = channel === 'upi' ? 'upi' : channel === 'card' ? 'card' : 'online_gateway';

  const result = await ledgerService.recordPayment({
    loanId: order.loan_id,
    scheduleId: order.schedule_id,
    amount: order.amount,
    paymentMethod: ledgerMethod,
    referenceNumber: paymentId,
    description: `Online ${channel.toUpperCase()} repayment (${order.order_code})`,
    adminId: admin?.id || null,
    req,
  });

  await query(
    `UPDATE payment_orders
     SET status = 'Paid', gateway_payment_id = ?, gateway_signature = ?, payment_channel = ?, paid_at = NOW()
     WHERE id = ?`,
    [paymentId, signature, channel, order.id]
  );

  // Notify Admin that borrower paid online
  if (admin) {
    await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      loanId: order.loan_id,
      type: 'payment_received',
      title: `Online Payment Received: ${formatINR(order.amount)}`,
      message: `${result.loan.borrower_name} paid ${formatINR(order.amount)} online via ${channel.toUpperCase()} for ${result.loan.loan_code} (Ref: ${paymentId}).`,
      emailTo: admin.email,
      sendEmail: Boolean(admin.email_reminders_enabled),
    });
  }

  res.json({
    success: true,
    message: `Online payment of ${formatINR(order.amount)} verified and recorded (${result.transactionCode}).`,
    transaction: {
      id: result.transactionId,
      transaction_code: result.transactionCode,
      gateway_payment_id: paymentId,
      amount: result.amount,
      updated_balances: result.updatedBalances,
    },
  });
});

// POST /api/payments/autopay/collect (Admin triggers AutoPay debit on due/overdue schedule)
const collectViaAutoPay = asyncHandler(async (req, res) => {
  requireFields(req.body, ['loan_id']);
  const loanId = Number(req.body.loan_id);
  const scheduleId = req.body.schedule_id ? Number(req.body.schedule_id) : null;

  const loans = await query(
    `SELECT l.*, b.full_name AS borrower_name FROM loans l JOIN borrowers b ON b.id = l.borrower_id WHERE l.id = ? LIMIT 1`,
    [loanId]
  );
  if (loans.length === 0) throw new AppError('Loan not found.', 404);
  const loan = loans[0];

  const mandates = await query(
    "SELECT * FROM autopay_mandates WHERE borrower_id = ? AND status = 'Active' ORDER BY id DESC LIMIT 1",
    [loan.borrower_id]
  );
  if (mandates.length === 0) {
    throw new AppError('This borrower does not have an active AutoPay mandate.', 400);
  }
  const mandate = mandates[0];

  let amountToCharge = req.body.amount ? Number(req.body.amount) : null;
  if (!amountToCharge && scheduleId) {
    const sch = await query('SELECT remaining_due FROM payment_schedules WHERE id = ? AND loan_id = ? LIMIT 1', [scheduleId, loanId]);
    if (sch.length > 0) amountToCharge = Number(sch[0].remaining_due);
  }
  if (!amountToCharge || amountToCharge <= 0) {
    throw new AppError('Valid due amount is required for AutoPay collection.', 400);
  }

  let debitRes;
  try {
    debitRes = await paymentGatewayService.chargeAutoPayMandate({
      amount: amountToCharge,
      mandate,
      loanCode: loan.loan_code,
    });
  } catch (err) {
    throw new AppError(err.message, 400);
  }

  const result = await ledgerService.recordPayment({
    loanId,
    scheduleId,
    amount: amountToCharge,
    paymentMethod: 'autopay',
    referenceNumber: debitRes.paymentId,
    description: `AutoPay debit via ${mandate.mandate_code} (${mandate.upi_id || `A/C ****${mandate.bank_account_last4}`})`,
    adminId: req.user.id,
    req,
  });

  res.status(201).json({
    success: true,
    message: `AutoPay debit of ${formatINR(amountToCharge)} succeeded (${result.transactionCode}).`,
    transaction: {
      id: result.transactionId,
      transaction_code: result.transactionCode,
      autopay_ref: debitRes.paymentId,
      updated_balances: result.updatedBalances,
    },
  });
});

// GET /api/payments/gateway-status
const getGatewayStatusHandler = asyncHandler(async (req, res) => {
  const gateway = await paymentGatewayService.getGatewayStatusDetailed();
  res.json({ success: true, gateway });
});

module.exports = {
  getGatewayStatusHandler,
  listAutoPayMandates,
  authorizeAutoPay,
  updateAutoPayStatus,
  createOnlinePaymentOrder,
  verifyOnlinePaymentOrder,
  collectViaAutoPay,
};
