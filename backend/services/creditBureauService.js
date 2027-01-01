/**
 * Credit Bureau Integration Adapter (CIBIL / Experian / CRIF High Mark).
 * Never fabricates credit scores — returns honest provider status when live API credentials are absent.
 */
function getCreditBureauStatus() {
  const provider = String(process.env.CREDIT_BUREAU_PROVIDER || '').trim().toLowerCase();
  const key = String(process.env.CREDIT_BUREAU_API_KEY || '').trim();
  return {
    configured: Boolean(provider && key),
    provider: provider || 'unconfigured',
  };
}

async function pullCreditReport({ borrower }) {
  const status = getCreditBureauStatus();
  if (!status.configured) {
    return {
      ok: false,
      status: 'provider_not_configured',
      provider: 'unconfigured',
      score: null,
      message: 'Credit Bureau API is not configured. Set CREDIT_BUREAU_PROVIDER (cibil|experian|crif) and CREDIT_BUREAU_API_KEY in .env, or enter a verified bureau score manually in the admin review console.',
    };
  }
  // Ready hook for licensed API aggregator (Decentro / Signzy / Karza / Experian Direct)
  return {
    ok: false,
    status: 'adapter_ready',
    provider: status.provider,
    score: null,
    message: `Provider "${status.provider}" credentials detected. Map your licensed aggregator endpoint URL in creditBureauService.js to pull live bureau reports for ${borrower?.borrower_code || 'borrower'}.`,
  };
}

module.exports = {
  getCreditBureauStatus,
  pullCreditReport,
};
