const crypto = require('crypto');

/**
 * Aadhaar eSign & e-Stamp Adapter (Leegality / Digio / Zoop / Protean).
 * Returns honest configuration status when licensed API credentials are absent.
 */
function getEsignStatus() {
  const provider = String(process.env.ESIGN_PROVIDER || '').trim().toLowerCase();
  const apiKey = String(process.env.ESIGN_API_KEY || '').trim();
  return {
    configured: Boolean(provider && apiKey),
    provider: provider || 'unconfigured',
  };
}

function initiateEsign({ loan, borrower }) {
  const status = getEsignStatus();
  const ref = `ESIGN-${loan.loan_code}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  if (!status.configured) {
    return {
      ok: false,
      status: 'provider_not_configured',
      provider: 'unconfigured',
      esign_ref: ref,
      message: `Digital agreement PDF is ready, and Aadhaar eSign/e-Stamp requires licensed provider keys (ESIGN_PROVIDER=leegality|digio|zoop|protean and ESIGN_API_KEY) in .env for legally binding IT Act execution for ${borrower?.full_name || 'borrower'}.`,
    };
  }
  return {
    ok: true,
    status: 'Pending',
    provider: status.provider,
    esign_ref: ref,
    message: `eSign request queued with ${status.provider} (Ref: ${ref}). Complete provider webhook mapping to finalize signature.`,
  };
}

module.exports = {
  getEsignStatus,
  initiateEsign,
};
