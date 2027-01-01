const https = require('https');
const { URL } = require('url');

/**
 * Multi-provider SMS OTP Dispatcher (MSG91 / Twilio / Fast2SMS) with honest console fallback in dev.
 */
function getSmsStatus() {
  const provider = String(process.env.SMS_PROVIDER || 'console').trim().toLowerCase();
  const msg91Ok = Boolean(process.env.MSG91_AUTH_KEY);
  const twilioOk = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
  const fast2smsOk = Boolean(process.env.FAST2SMS_API_KEY);

  let active = 'console';
  if (provider === 'msg91' && msg91Ok) active = 'msg91';
  else if (provider === 'twilio' && twilioOk) active = 'twilio';
  else if (provider === 'fast2sms' && fast2smsOk) active = 'fast2sms';
  else if (provider === 'auto') {
    if (msg91Ok) active = 'msg91';
    else if (twilioOk) active = 'twilio';
    else if (fast2smsOk) active = 'fast2sms';
  }

  return {
    provider: active,
    configured: active !== 'console',
    available_providers: {
      msg91: msg91Ok,
      twilio: twilioOk,
      fast2sms: fast2smsOk,
    },
  };
}

function httpsPost(urlStr, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: {
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error('SMS provider request timed out')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function toIndian10Digits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

async function sendSmsOtp({ mobile, otp, purpose = 'verification' }) {
  const status = getSmsStatus();
  const clean10 = toIndian10Digits(mobile);
  const message = `Your GVN Finance ${purpose} OTP is ${otp}. Valid for 10 minutes. Never share this code with anyone.`;

  if (status.provider === 'msg91') {
    const payload = JSON.stringify({
      template_id: process.env.MSG91_TEMPLATE_ID || undefined,
      mobiles: `91${clean10}`,
      otp: String(otp),
    });
    const res = await httpsPost('https://control.msg91.com/api/v5/otp', payload, {
      'Content-Type': 'application/json',
      authkey: process.env.MSG91_AUTH_KEY,
    });
    return { delivered: res.status >= 200 && res.status < 300, provider: 'msg91', fallback: false };
  }

  if (status.provider === 'twilio') {
    const form = new URLSearchParams({
      To: String(mobile).startsWith('+') ? String(mobile) : `+91${clean10}`,
      From: process.env.TWILIO_FROM,
      Body: message,
    }).toString();
    const auth = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const res = await httpsPost(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(process.env.TWILIO_ACCOUNT_SID)}/Messages.json`,
      form,
      {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${auth}`,
      }
    );
    return { delivered: res.status >= 200 && res.status < 300, provider: 'twilio', fallback: false };
  }

  if (status.provider === 'fast2sms') {
    const payload = JSON.stringify({
      route: 'otp',
      variables_values: String(otp),
      numbers: clean10,
    });
    const res = await httpsPost('https://www.fast2sms.com/dev/bulkV2', payload, {
      'Content-Type': 'application/json',
      authorization: process.env.FAST2SMS_API_KEY,
    });
    return { delivered: res.status >= 200 && res.status < 300, provider: 'fast2sms', fallback: false };
  }

  // Honest dev console fallback (never pretends real SMS was sent)
  console.log(`[SMS DEV CONSOLE] To: ${mobile} | Purpose: ${purpose} | OTP: ${otp}`);
  return {
    delivered: false,
    provider: 'console',
    fallback: true,
    note: 'SMS gateway not configured (set SMS_PROVIDER + MSG91/Twilio/Fast2SMS keys in .env). OTP logged on server console for testing.',
  };
}

module.exports = {
  getSmsStatus,
  sendSmsOtp,
};
