document.addEventListener('DOMContentLoaded', () => {
  const wrap = document.getElementById('profileSecurityWrap');
  if (!wrap) return;

  wrap.innerHTML = `
    <div class="card mb-4">
      <div class="card-header">
        <div>
          <div class="card-title">Extended Identity &amp; Bank Verification</div>
          <div class="card-subtitle">Verify mobile SMS OTP, reference contact, PAN, ₹1 IMPS penny-drop &amp; UIDAI Offline Aadhaar XML</div>
        </div>
      </div>
      <div class="card-body" style="display:grid;gap:16px;font-size:13px;">
        <div id="psStatusBadges" class="flex gap-2" style="flex-wrap:wrap;"></div>
        <div class="flex gap-2" style="flex-wrap:wrap;align-items:center;">
          <button type="button" class="btn btn-outline btn-sm" id="psSendMobileOtpBtn">Send Mobile SMS OTP</button>
          <input type="text" id="psMobileOtpInput" class="form-control" style="max-width:130px;" maxlength="6" placeholder="6-digit OTP" />
          <button type="button" class="btn btn-primary btn-sm" id="psVerifyMobileOtpBtn">Verify Mobile</button>
        </div>
        <div class="flex gap-2" style="flex-wrap:wrap;align-items:center;">
          <button type="button" class="btn btn-outline btn-sm" id="psSendRefOtpBtn">Send Emergency Contact OTP</button>
          <input type="text" id="psRefOtpInput" class="form-control" style="max-width:130px;" maxlength="6" placeholder="6-digit OTP" />
          <button type="button" class="btn btn-primary btn-sm" id="psVerifyRefOtpBtn">Verify Reference</button>
        </div>
        <div class="flex gap-2" style="flex-wrap:wrap;align-items:center;">
          <input type="text" id="psPanInput" class="form-control" style="max-width:200px;" placeholder="PAN (e.g., ABCPK4821D)" />
          <button type="button" class="btn btn-navy btn-sm" id="psVerifyPanBtn">Verify PAN Name Match</button>
          <button type="button" class="btn btn-navy btn-sm" id="psPennyDropBtn">Verify Bank (₹1 Penny-Drop)</button>
        </div>
        <div style="border-top:1px solid var(--border);padding-top:12px;">
          <div style="font-weight:600;margin-bottom:6px;">UIDAI Offline Paperless Aadhaar e-KYC XML</div>
          <div class="flex gap-2" style="flex-wrap:wrap;align-items:center;">
            <input type="file" id="psOfflineXmlFile" class="form-control" style="max-width:260px;" accept=".xml" />
            <input type="text" id="psShareCodeInput" class="form-control" style="max-width:130px;" maxlength="8" placeholder="4-digit Share Code" />
            <button type="button" class="btn btn-outline btn-sm" id="psVerifyXmlBtn">Verify XML</button>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">DPDP Act 2023 Data &amp; Privacy Rights</div>
          <div class="card-subtitle">Download your stored personal data or submit a correction/erasure request</div>
        </div>
      </div>
      <div class="card-body flex gap-2" style="flex-wrap:wrap;align-items:center;">
        <button type="button" class="btn btn-outline btn-sm" id="psExportDataBtn">Download My Data (JSON)</button>
        <button type="button" class="btn btn-danger btn-sm" id="psErasureReqBtn">Request Account Erasure</button>
        <a href="/privacy.html" class="btn btn-ghost btn-sm">Privacy Policy</a>
        <a href="/grievance.html" class="btn btn-ghost btn-sm">Grievance Officer</a>
      </div>
    </div>
  `;

  const refreshBadges = async () => {
    const el = document.getElementById('psStatusBadges');
    if (!el) return;
    try {
      const me = await LV.request('/auth/me');
      const u = me.user || {};
      const pill = (ok, label) => `<span class="badge ${ok ? 'badge-success' : 'badge-neutral'}">${ok ? '✓' : '○'} ${label}</span>`;
      el.innerHTML = [
        pill(u.email_verified, 'Email OTP'),
        pill(u.aadhaar_verified, 'Aadhaar OCR'),
        pill(u.mobile_verified, 'Mobile SMS'),
        pill(u.pan_verified, 'PAN Match'),
        pill(u.bank_verified, 'Bank Penny-Drop'),
        pill(u.emergency_contact_verified, 'Reference OTP'),
        pill(u.offline_ekyc_verified, 'Offline e-KYC XML'),
        pill(u.liveness_verified, 'Active Liveness'),
      ].join('');
    } catch { /* ignore */ }
  };
  refreshBadges();

  document.getElementById('psSendMobileOtpBtn')?.addEventListener('click', async () => {
    try { LV.toast((await LV.request('/verification/mobile/send-otp', { method: 'POST' })).message, 'info'); }
    catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psVerifyMobileOtpBtn')?.addEventListener('click', async () => {
    try { LV.toast((await LV.request('/verification/mobile/verify-otp', { method: 'POST', body: JSON.stringify({ otp: document.getElementById('psMobileOtpInput').value }) })).message, 'success'); }
    catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psSendRefOtpBtn')?.addEventListener('click', async () => {
    try { LV.toast((await LV.request('/verification/reference/send-otp', { method: 'POST' })).message, 'info'); }
    catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psVerifyRefOtpBtn')?.addEventListener('click', async () => {
    try { LV.toast((await LV.request('/verification/reference/verify-otp', { method: 'POST', body: JSON.stringify({ otp: document.getElementById('psRefOtpInput').value }) })).message, 'success'); }
    catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psVerifyPanBtn')?.addEventListener('click', async () => {
    try {
      const r = await LV.request('/verification/pan', { method: 'POST', body: JSON.stringify({ pan: document.getElementById('psPanInput').value.trim() }) });
      LV.toast(r.result?.message || 'Checked', r.result?.verified ? 'success' : 'warning');
    } catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psPennyDropBtn')?.addEventListener('click', async () => {
    try {
      const r = await LV.request('/verification/bank-penny-drop', { method: 'POST', body: JSON.stringify({}) });
      LV.toast(r.result?.message || 'Checked', r.result?.verified ? 'success' : 'warning');
    } catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psVerifyXmlBtn')?.addEventListener('click', async () => {
    const file = document.getElementById('psOfflineXmlFile')?.files?.[0];
    if (!file) return LV.toast('Select a UIDAI Offline e-KYC XML file first.', 'warning');
    try {
      const xml = await file.text();
      const r = await LV.request('/verification/offline-ekyc/xml', {
        method: 'POST',
        body: JSON.stringify({ xml_content: xml, share_code: document.getElementById('psShareCodeInput').value.trim() }),
      });
      LV.toast(r.passed ? 'Offline e-KYC XML verified!' : 'XML parsed — review warnings / signature.', r.passed ? 'success' : 'warning');
    } catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psExportDataBtn')?.addEventListener('click', async () => {
    try {
      const data = await LV.request('/compliance/my-data');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'GVN-Finance-My-Personal-Data.json';
      a.click();
      URL.revokeObjectURL(url);
      LV.toast('Personal data exported.', 'success');
    } catch (err) { LV.toast(err.message, 'error'); }
  });
  document.getElementById('psErasureReqBtn')?.addEventListener('click', async () => {
    const reason = window.prompt('Reason for data erasure / account deletion request (min 5 chars):');
    if (!reason || reason.trim().length < 5) return;
    try {
      const r = await LV.request('/compliance/erasure-request', { method: 'POST', body: JSON.stringify({ request_type: 'erasure', reason: reason.trim() }) });
      LV.toast(r.message, 'info');
    } catch (err) { LV.toast(err.message, 'error'); }
  });
});
