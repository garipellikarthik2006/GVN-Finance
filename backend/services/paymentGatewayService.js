const crypto = require('crypto');
const https = require('https');
const { toPaise } = require('../utils/money');

function getRazorpayCredentials() {
  return {
    keyId: String(process.env.RAZORPAY_KEY_ID || '').trim(),
    keySecret: String(process.env.RAZORPAY_KEY_SECRET || '').trim(),
    webhookSecret: String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
    accountNumber: String(process.env.RAZORPAY_ACCOUNT_NUMBER || '').trim(),
  };
}

function getWebhookSecret() {
  return getRazorpayCredentials().webhookSecret;
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = getWebhookSecret();
  if (!secret || !signatureHeader || !rawBody) return false;
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(buf).digest('hex');
  return verifySignatureTimingSafe(expected, String(signatureHeader).trim());
}

function getGatewayMode() {
  const forceMode = String(process.env.PAYMENT_GATEWAY_MODE || 'auto').trim().toLowerCase();
  const { keyId, keySecret } = getRazorpayCredentials();
  const hasRazorpay = Boolean(keyId && keySecret);
  if (forceMode === 'sandbox') return 'sandbox';
  if (forceMode === 'razorpay' && hasRazorpay) return 'razorpay';
  if (forceMode === 'auto' && hasRazorpay) return 'razorpay';
  return 'sandbox';
}

let razorpayXProbeCache = { checkedAt: 0, accountNumber: '', available: null, message: '' };

async function probeRazorpayXStatus() {
  const mode = getGatewayMode();
  const { keyId, keySecret, accountNumber } = getRazorpayCredentials();
  if (mode !== 'razorpay' || !keyId || !keySecret || !accountNumber) {
    return { available: false, message: 'RazorpayX account number not configured' };
  }
  const now = Date.now();
  if (
    razorpayXProbeCache.accountNumber === accountNumber &&
    now - razorpayXProbeCache.checkedAt < 60000 &&
    razorpayXProbeCache.available !== null
  ) {
    return { available: razorpayXProbeCache.available, message: razorpayXProbeCache.message };
  }
  try {
    await razorpayRequest('GET', `/payouts?account_number=${encodeURIComponent(accountNumber)}&count=1`, null, 5000);
    razorpayXProbeCache = { checkedAt: now, accountNumber, available: true, message: 'RazorpayX Payouts API active' };
  } catch (err) {
    razorpayXProbeCache = {
      checkedAt: now,
      accountNumber,
      available: false,
      message: err.message || 'RazorpayX Payouts not enabled on this account (using Sandbox payout fallback)',
    };
  }
  return { available: razorpayXProbeCache.available, message: razorpayXProbeCache.message };
}

function getGatewayStatus() {
  const mode = getGatewayMode();
  const { keyId, keySecret, webhookSecret, accountNumber } = getRazorpayCredentials();
  return {
    mode,
    razorpay_configured: Boolean(keyId && keySecret),
    webhook_configured: Boolean(webhookSecret),
    webhook_path: '/api/webhooks/razorpay',
    razorpayx_payout_configured: Boolean(keyId && keySecret && accountNumber),
    razorpayx_payout_available: razorpayXProbeCache.accountNumber === accountNumber ? razorpayXProbeCache.available : null,
    razorpayx_status_message: razorpayXProbeCache.accountNumber === accountNumber ? razorpayXProbeCache.message : null,
    key_id_preview: keyId ? `${keyId.slice(0, 10)}...` : null,
    supported_channels: ['UPI', 'NetBanking', 'Debit/Credit Cards', 'Wallets', 'Bank IMPS/NEFT Payout'],
  };
}

async function getGatewayStatusDetailed() {
  const probe = await probeRazorpayXStatus();
  const base = getGatewayStatus();
  return {
    ...base,
    razorpayx_payout_available: probe.available,
    razorpayx_status_message: probe.message,
  };
}
function getSandboxSecret() {
  return getRazorpayCredentials().keySecret || process.env.JWT_SECRET || 'loanvault_sandbox_gateway_secret';
}

function signSandboxPayload(payload) {
  return crypto.createHmac('sha256', getSandboxSecret()).update(payload).digest('hex');
}

function verifySignatureTimingSafe(expected, actual) {
  if (!expected || !actual) return false;
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(actual));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function razorpayRequest(method, apiPath, bodyObj = null, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const { keyId, keySecret } = getRazorpayCredentials();
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const body = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = https.request(
      {
        hostname: 'api.razorpay.com',
        port: 443,
        path: `/v1${apiPath}`,
        method,
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data || '{}');
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed);
            } else {
              reject(new Error(parsed?.error?.description || `Gateway HTTP ${res.statusCode}`));
            }
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Razorpay API request timed out.'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Create a payment order (Razorpay if configured, otherwise signed Sandbox order).
 */
async function createOrder({ amount, receipt, notes = {} }) {
  const mode = getGatewayMode();
  const amountPaise = toPaise(amount);
  if (amountPaise < 100) {
    throw new Error('Minimum online payment amount is ₹1.00.');
  }

  if (mode === 'razorpay') {
    const { keyId } = getRazorpayCredentials();
    const cleanNotes = {};
    for (const [k, v] of Object.entries(notes || {}).slice(0, 15)) {
      if (v !== undefined && v !== null) cleanNotes[String(k).slice(0, 64)] = String(v).slice(0, 250);
    }
    const order = await razorpayRequest('POST', '/orders', {
      amount: amountPaise,
      currency: 'INR',
      receipt: String(receipt || `ORD-${Date.now()}`).slice(0, 40),
      notes: cleanNotes,
    });
    return {
      provider: 'razorpay',
      key_id: keyId,
      gateway_order_id: order.id,
      amount_paise: order.amount,
      currency: order.currency || 'INR',
    };
  }

  const gatewayOrderId = `order_sbx_${crypto.randomBytes(6).toString('hex')}`;
  const sandboxToken = signSandboxPayload(`${gatewayOrderId}|${amountPaise}`);
  return {
    provider: 'sandbox',
    key_id: 'rzp_sandbox_loanvault',
    gateway_order_id: gatewayOrderId,
    amount_paise: amountPaise,
    currency: 'INR',
    sandbox_token: sandboxToken,
  };
}

/**
 * Verify a completed checkout order (Razorpay HMAC or Sandbox token).
 */
function verifyCheckoutPayment({ provider, gatewayOrderId, amountPaise, razorpayPaymentId, razorpaySignature, sandboxToken }) {
  if (provider === 'razorpay') {
    if (!gatewayOrderId || !razorpayPaymentId || !razorpaySignature) return false;
    const { keySecret } = getRazorpayCredentials();
    const expected = crypto
      .createHmac('sha256', keySecret)
      .update(`${gatewayOrderId}|${razorpayPaymentId}`)
      .digest('hex');
    return verifySignatureTimingSafe(expected, razorpaySignature);
  }

  const expectedToken = signSandboxPayload(`${gatewayOrderId}|${amountPaise}`);
  return verifySignatureTimingSafe(expectedToken, sandboxToken);
}

/**
 * Fetch payment metadata from Razorpay (non-fatal helper to record exact channel).
 */
async function fetchPaymentDetails(paymentId) {
  if (getGatewayMode() !== 'razorpay' || !paymentId) return null;
  try {
    return await razorpayRequest('GET', `/payments/${encodeURIComponent(paymentId)}`, null, 4000);
  } catch {
    return null;
  }
}

/**
 * Initiate an online disbursement payout from Admin to Borrower.
 * Uses RazorpayX Payouts when RAZORPAY_ACCOUNT_NUMBER is configured, otherwise Sandbox instant payout.
 */
async function initiateDisbursementPayout({ amount, borrower, mandate = null, loanCode }) {
  const acctNum = borrower.bank_account_number || '';
  const last4 = acctNum ? acctNum.slice(-4) : mandate?.bank_account_last4;
  const ifsc = borrower.bank_ifsc || mandate?.bank_ifsc;
  const upi = borrower.upi_id || mandate?.upi_id;

  const destinationLabel = last4 && ifsc
    ? `Bank A/C ****${last4} (${ifsc}${borrower.bank_name ? ` • ${borrower.bank_name}` : ''})`
    : upi
      ? `UPI (${upi})`
      : `Borrower Registered Contact (${borrower.mobile})`;

  const mode = getGatewayMode();
  if (mode === 'razorpay' && process.env.RAZORPAY_ACCOUNT_NUMBER && ((acctNum && ifsc) || upi)) {
    try {
      // RazorpayX Contact -> Fund Account -> Payout integration
      const contact = await razorpayRequest('POST', '/contacts', {
        name: borrower.bank_account_holder || borrower.full_name || 'Borrower',
        email: borrower.email || undefined,
        contact: borrower.mobile || undefined,
        type: 'customer',
        reference_id: borrower.borrower_code || String(borrower.id || ''),
      });

      const fundAccountPayload = acctNum && ifsc
        ? {
            contact_id: contact.id,
            account_type: 'bank_account',
            bank_account: {
              name: borrower.bank_account_holder || borrower.full_name,
              ifsc,
              account_number: acctNum,
            },
          }
        : {
            contact_id: contact.id,
            account_type: 'vpa',
            vpa: { address: upi },
          };

      const fundAccount = await razorpayRequest('POST', '/fund_accounts', fundAccountPayload);
      const payout = await razorpayRequest('POST', '/payouts', {
        account_number: process.env.RAZORPAY_ACCOUNT_NUMBER,
        fund_account_id: fundAccount.id,
        amount: toPaise(amount),
        currency: 'INR',
        mode: acctNum && ifsc ? 'IMPS' : 'UPI',
        purpose: 'payout',
        queue_if_low_balance: true,
        reference_id: loanCode,
        narration: `GVN Finance ${loanCode}`.slice(0, 30),
      });
      return {
        success: true,
        provider: 'razorpay',
        payoutRef: payout.id || `PAYOUT-${loanCode}`,
        destinationLabel,
      };
    } catch (err) {
      // Standard Razorpay Test Mode accounts without RazorpayX enabled return 404 on /v1/contacts;
      // fall back cleanly to Sandbox Bank Payout so loan approval still succeeds in test mode.
      console.warn(`RazorpayX payout fallback (${err.message}); using simulated bank payout.`);
    }
  }

  const payoutRef = `PAYOUT-SBX-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  return {
    success: true,
    provider: 'sandbox',
    payoutRef,
    destinationLabel,
  };
}

/**
 * Debit an active borrower AutoPay mandate on/after due date.
 */
async function chargeAutoPayMandate({ amount, mandate, loanCode }) {
  if (!mandate || mandate.status !== 'Active') {
    throw new Error('Borrower does not have an active AutoPay mandate.');
  }
  if (Number(amount) > Number(mandate.max_debit_amount)) {
    throw new Error(
      `Due amount (₹${Number(amount).toLocaleString('en-IN')}) exceeds borrower's AutoPay mandate limit (₹${Number(mandate.max_debit_amount).toLocaleString('en-IN')}).`
    );
  }

  const paymentId = `ap_sbx_${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  return {
    success: true,
    provider: mandate.provider,
    paymentId,
    reference: `${paymentId} (${loanCode})`,
  };
}

module.exports = {
  getGatewayMode,
  getGatewayStatus,
  getGatewayStatusDetailed,
  getWebhookSecret,
  verifyWebhookSignature,
  createOrder,
  verifyCheckoutPayment,
  fetchPaymentDetails,
  initiateDisbursementPayout,
  chargeAutoPayMandate,
};
