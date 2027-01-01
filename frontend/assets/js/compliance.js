function statusPill(ok, yesLabel = 'Active', noLabel = 'Needs Config') {
  return `<span class="badge ${ok ? 'badge-success' : 'badge-warning'}">${ok ? yesLabel : noLabel}</span>`;
}

async function loadCompliance() {
  try {
    const [rData, cData] = await Promise.all([
      LV.request('/security/readiness'),
      LV.request('/compliance/overview'),
    ]);

    const rd = rData.readiness || {};
    const cc = rd.code_controls || {};
    const pc = rd.production_config || {};
    const sec = pc.secrets || {};

    const items = [
      ['Admin TOTP 2FA Enrolled', cc.admin_totp_2fa_enabled, 'Enrolled', 'Enable in Settings'],
      ['HttpOnly; SameSite=Strict + Rotating Refresh Tokens', cc.httponly_strict_cookies_rotation],
      ['Strict Nonce-Based CSP (No unsafe-inline scripts)', cc.strict_nonce_csp],
      ['AES-256-GCM PII Encryption & Blind Indexes', cc.aes256_pii_encryption],
      ['Hashed Defaulter Blacklist', cc.defaulter_hash_blacklist],
      ['Device Fingerprinting & Velocity Limits', cc.device_fingerprinting],
      ['Active Liveness Challenge', cc.active_liveness_challenge],
      ['UIDAI Offline XML & Secure QR Decoder', cc.offline_ekyc_xml_qr_decoder],
      ['LTV Cap & Collateral Custody Vault', cc.ltv_cap_collateral_custody],
      ['Bank-Change Cooling-Off Freeze (24h)', cc.bank_change_cooling_off_freeze],
      ['Guarantor / Co-Borrower KYC Workflow', cc.guarantor_kyc_workflow],
      ['Lawful Recovery & Legal Demand PDF', cc.lawful_recovery_legal_notice_pdf],
      ['DPDP Consent / Grievance / Erasure Flow', cc.dpdp_consent_grievance_erasure],
      ['API Idempotency Keys', cc.idempotency_keys],
      ['JWT_SECRET >= 64 chars', sec.jwt_secret_64plus, 'Strong', 'Rotate Env Var'],
      ['Dedicated DATA_ENCRYPTION_KEY (64-hex)', sec.data_encryption_key_dedicated, 'Dedicated', 'Using Fallback'],
      ['Least-Privilege DB User (Not root)', sec.db_user_least_privilege, 'OK', 'Use App DB User'],
      ['Razorpay Webhook Secret Configured', sec.razorpay_webhook_configured],
      ['SMS OTP Provider (MSG91 / Twilio / Fast2SMS)', pc.sms?.configured],
      ['PAN / Penny-Drop API (Cashfree / Setu)', pc.kyc_apis?.cashfree_configured || pc.kyc_apis?.setu_configured],
      ['Credit Bureau API (CIBIL / Experian / CRIF)', pc.credit_bureau?.configured],
      ['Aadhaar eSign / e-Stamp Provider', pc.esign?.configured],
      ['Private Cloud Storage (S3 / Cloudflare R2)', pc.storage?.driver === 's3', 'S3/R2 Active', 'Local Disk'],
      ['Real-Time Alerts (Telegram / WhatsApp / Webhook)', pc.alerts?.telegram_configured || pc.alerts?.whatsapp_configured || pc.alerts?.webhook_configured],
      ['Sentry Error Monitoring (SENTRY_DSN)', pc.sentry_configured],
    ];

    document.getElementById('readinessMatrixBody').innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:10px;font-size:13px;">
        ${items.map(([label, ok, yes, no]) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border:1px solid var(--border);border-radius:10px;gap:10px;">
            <span>${LV.escapeHtml(label)}</span>
            ${statusPill(Boolean(ok), yes || 'Active', no || 'Optional / Env')}
          </div>
        `).join('')}
      </div>
    `;

    const grvBody = document.getElementById('grievancesBody');
    const grvs = cData.grievances || [];
    grvBody.innerHTML = grvs.length ? grvs.map((g) => `
      <tr>
        <td><strong>${LV.escapeHtml(g.ticket_code)}</strong></td>
        <td>${LV.escapeHtml(g.full_name)}<div class="text-muted" style="font-size:11.5px;">${LV.escapeHtml(g.email)}</div></td>
        <td>${LV.escapeHtml(g.category)}</td>
        <td style="max-width:260px;font-size:12.5px;">${LV.escapeHtml(g.description)}</td>
        <td>${LV.badge(g.status)}</td>
        <td><button type="button" class="btn btn-outline btn-sm" data-comp-action="resolve-grv" data-id="${g.id}">Mark Resolved</button></td>
      </tr>
    `).join('') : '<tr><td colspan="6" style="text-align:center;padding:18px;" class="text-muted">No grievances filed.</td></tr>';

    const erBody = document.getElementById('erasureBody');
    const ers = cData.erasure_requests || [];
    erBody.innerHTML = ers.length ? ers.map((e) => `
      <tr>
        <td>${LV.escapeHtml(e.borrower_name)} (${LV.escapeHtml(e.borrower_code)})</td>
        <td>${LV.escapeHtml(e.request_type)}</td>
        <td style="font-size:12.5px;">${LV.escapeHtml(e.reason)}</td>
        <td><span class="badge badge-info">${LV.escapeHtml(e.status)}</span></td>
        <td><button type="button" class="btn btn-outline btn-sm" data-comp-action="complete-erasure" data-id="${e.id}">Update</button></td>
      </tr>
    `).join('') : '<tr><td colspan="5" style="text-align:center;padding:18px;" class="text-muted">No DPDP data requests yet.</td></tr>';

    const conBody = document.getElementById('consentsBody');
    const cons = cData.consents || [];
    conBody.innerHTML = cons.length ? cons.map((c) => `
      <tr>
        <td style="font-size:12px;">${LV.formatDateTime(c.created_at)}</td>
        <td>${LV.escapeHtml(c.email || '—')}</td>
        <td><span class="badge badge-success">${LV.escapeHtml(c.consent_type)}</span></td>
        <td>${LV.escapeHtml(c.policy_version)}</td>
        <td class="font-mono" style="font-size:12px;">${LV.escapeHtml(c.ip_address || '—')}</td>
      </tr>
    `).join('') : '<tr><td colspan="5" style="text-align:center;padding:18px;" class="text-muted">No consent records yet.</td></tr>';
  } catch (err) {
    LV.toast(err.message, 'error');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  LV.renderShell({
    role: 'admin',
    activeKey: 'compliance',
    title: 'Compliance & Security Readiness',
    subtitle: 'DPDP Act 2023 consents, grievance tickets, data erasure & production hardening matrix',
  });
  document.getElementById('refreshCompBtn')?.addEventListener('click', loadCompliance);
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-comp-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-comp-action');
    const id = Number(btn.getAttribute('data-id'));
    try {
      if (action === 'resolve-grv') {
        const notes = window.prompt('Resolution notes:', 'Reviewed and resolved by Grievance Officer');
        if (!notes) return;
        const r = await LV.request(`/compliance/grievances/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'Resolved', resolution_notes: notes }) });
        LV.toast(r.message, 'success');
      } else if (action === 'complete-erasure') {
        const status = window.prompt('New status (Approved, Deferred_Legal_Retention, Rejected, Completed):', 'Deferred_Legal_Retention');
        if (!status) return;
        const r = await LV.request(`/compliance/erasure-requests/${id}`, { method: 'PATCH', body: JSON.stringify({ status, admin_notes: 'Reviewed by admin' }) });
        LV.toast(r.message, 'success');
      }
      loadCompliance();
    } catch (err) { LV.toast(err.message, 'error'); }
  });
  loadCompliance();
});
