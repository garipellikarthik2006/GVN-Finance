const crypto = require('crypto');
const { query } = require('../config/database');
const paymentGatewayService = require('../services/paymentGatewayService');
const ledgerService = require('../services/ledgerService');
const notificationService = require('../services/notificationService');
const securityService = require('../services/securityService');
const { toPaise, formatINR } = require('../utils/money');

// POST /api/webhooks/razorpay (Mounted with express.raw BEFORE express.json())
async function handleRazorpayWebhook(req, res) {
  try {
    const secret = paymentGatewayService.getWebhookSecret();
    if (!secret) {
      return res.status(503).json({
        success: false,
        message: 'RAZORPAY_WEBHOOK_SECRET is not configured on this server.',
      });
    }

    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');
    const signature = String(req.get('x-razorpay-signature') || '').trim();
    const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');

    if (!paymentGatewayService.verifyWebhookSignature(rawBody, signature)) {
      await securityService.logSecurityEvent({
        eventType: 'INVALID_WEBHOOK_SIGNATURE',
        severity: 'critical',
        actorRole: 'anonymous',
        req,
        details: { provider: 'razorpay', payload_hash: payloadHash, has_signature: Boolean(signature) },
      }).catch(() => {});
      return res.status(400).json({ success: false, message: 'Invalid Razorpay webhook signature.' });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ success: false, message: 'Malformed JSON payload.' });
    }

    const eventType = String(payload?.event || 'unknown').slice(0, 80);
    const eventId = String(
      req.get('x-razorpay-event-id') ||
      payload?.id ||
      `sha256:${crypto.createHash('sha256').update(`${eventType}:${payloadHash}`).digest('hex').slice(0, 48)}`
    ).slice(0, 120);

    // Idempotency guard via UNIQUE (provider, event_id)
    try {
      await query(
        `INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, status, payload_hash, notes)
         VALUES ('razorpay', ?, ?, 1, 'Processed', ?, 'Received')`,
        [eventId, eventType, payloadHash]
      );
    } catch (err) {
      if (err?.code === 'ER_DUP_ENTRY') {
        return res.json({ success: true, duplicate: true, event_id: eventId });
      }
      throw err;
    }

    const updateEvent = async (status, notes) => {
      await query(
        `UPDATE webhook_events SET status = ?, notes = ? WHERE provider = 'razorpay' AND event_id = ?`,
        [status, String(notes || '').slice(0, 500), eventId]
      ).catch(() => {});
    };

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      const paymentEntity = payload?.payload?.payment?.entity || null;
      const orderEntity = payload?.payload?.order?.entity || null;
      const gatewayOrderId = String(paymentEntity?.order_id || orderEntity?.id || '').trim();
      const paymentId = paymentEntity?.id ? String(paymentEntity.id).trim() : null;
      const amountPaise = Number(paymentEntity?.amount ?? orderEntity?.amount ?? 0);

      if (!gatewayOrderId) {
        await updateEvent('Ignored', 'Missing order_id in webhook payload');
        return res.json({ success: true, ignored: true });
      }

      const orders = await query('SELECT * FROM payment_orders WHERE gateway_order_id = ? LIMIT 1', [gatewayOrderId]);
      if (orders.length === 0) {
        await updateEvent('Ignored', `No matching payment_order for ${gatewayOrderId}`);
        return res.json({ success: true, ignored: true });
      }
      const order = orders[0];

      if (order.status === 'Paid') {
        await updateEvent('Processed', `Order ${order.order_code} already Paid (idempotent)`);
        return res.json({ success: true, already_paid: true });
      }

      const expectedPaise = toPaise(order.amount);
      if (amountPaise > 0 && amountPaise !== expectedPaise) {
        await updateEvent('Failed', `Amount mismatch: webhook=${amountPaise} expected=${expectedPaise}`);
        await securityService.logSecurityEvent({
          eventType: 'WEBHOOK_AMOUNT_MISMATCH',
          severity: 'critical',
          actorRole: 'system',
          req,
          details: { order_code: order.order_code, gateway_order_id: gatewayOrderId, webhook_paise: amountPaise, expected_paise: expectedPaise },
        }).catch(() => {});
        return res.json({ success: false, message: 'Amount mismatch logged for review.' });
      }

      const rawMethod = String(paymentEntity?.method || order.payment_channel || 'online_gateway').toLowerCase();
      const channel = ['upi', 'card', 'netbanking', 'wallet'].includes(rawMethod) ? rawMethod : order.payment_channel;
      const ledgerMethod = channel === 'upi' ? 'upi' : channel === 'card' ? 'card' : 'online_gateway';
      const refNum = paymentId || gatewayOrderId;

      const admin = await notificationService.getPrimaryAdmin();
      const result = await ledgerService.recordPayment({
        loanId: order.loan_id,
        scheduleId: order.schedule_id,
        amount: order.amount,
        paymentMethod: ledgerMethod,
        referenceNumber: refNum,
        description: `Razorpay webhook ${eventType} (${order.order_code})`,
        adminId: admin?.id || null,
        req,
      });

      await query(
        `UPDATE payment_orders
         SET status = 'Paid', gateway_payment_id = COALESCE(?, gateway_payment_id),
             gateway_signature = ?, payment_channel = ?, paid_at = NOW()
         WHERE id = ?`,
        [paymentId, signature.slice(0, 255), channel, order.id]
      );

      if (admin) {
        await notificationService.createNotification({
          recipientRole: 'admin',
          recipientId: admin.id,
          loanId: order.loan_id,
          type: 'payment_received',
          title: `Webhook Payment Verified: ${formatINR(order.amount)}`,
          message: `Razorpay confirmed ${formatINR(order.amount)} via ${channel.toUpperCase()} for ${result.loan.loan_code} (Ref: ${refNum}).`,
          emailTo: admin.email,
          sendEmail: Boolean(admin.email_reminders_enabled),
        }).catch(() => {});
      }

      await updateEvent('Processed', `Recorded ${result.transactionCode} for ${order.order_code}`);
      return res.json({ success: true, transaction_code: result.transactionCode });
    }

    if (eventType === 'payment.failed') {
      const paymentEntity = payload?.payload?.payment?.entity || null;
      const gatewayOrderId = String(paymentEntity?.order_id || '').trim();
      const paymentId = paymentEntity?.id ? String(paymentEntity.id).trim() : null;
      if (gatewayOrderId) {
        await query(
          `UPDATE payment_orders
           SET status = 'Failed', gateway_payment_id = COALESCE(?, gateway_payment_id)
           WHERE gateway_order_id = ? AND status = 'Created'`,
          [paymentId, gatewayOrderId]
        );
        await updateEvent('Processed', `Marked order ${gatewayOrderId} as Failed`);
      } else {
        await updateEvent('Ignored', 'payment.failed without order_id');
      }
      return res.json({ success: true });
    }

    await updateEvent('Ignored', `Unhandled event type: ${eventType}`);
    return res.json({ success: true, ignored: true, event: eventType });
  } catch (err) {
    console.error('[Webhook] Razorpay handler error:', err.message);
    return res.status(500).json({ success: false, message: 'Internal webhook processing error.' });
  }
}

module.exports = { handleRazorpayWebhook };
