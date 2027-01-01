/**
 * Loan Applications:
 * 1) Admin Review, Risk Evaluation & Loan Approval Modal
 * 2) Borrower 5-Step Loan Application Wizard (Personal -> Loan -> Collateral -> Docs -> Review)
 */
const LVApplications = {
  pagination: { limit: 25, offset: 0, total: 0 },

  // ---------------- ADMIN APPLICATIONS LIST ----------------
  async initAdmin() {
    LV.renderShell({
      role: 'admin',
      activeKey: 'applications',
      title: 'Loan Applications Review',
      subtitle: 'Verify collateral & OCR checks, assess risk, and approve loans',
    });

    const resetAndLoad = () => {
      this.pagination.offset = 0;
      this.loadAdminApps();
    };
    document.getElementById('appStatusFilter')?.addEventListener('change', resetAndLoad);
    document.getElementById('appSearchInput')?.addEventListener('input', LV.debounce(resetAndLoad, 300));
    document.getElementById('closeAppModal')?.addEventListener('click', () => {
      document.getElementById('appReviewModal')?.classList.remove('open');
    });

    await this.loadAdminApps();
    const idParam = new URLSearchParams(location.search).get('id');
    if (idParam) this.openReviewModal(Number(idParam));
  },

  async loadAdminApps() {
    const status = document.getElementById('appStatusFilter')?.value || '';
    const search = document.getElementById('appSearchInput')?.value.trim() || '';
    const { limit, offset } = this.pagination;
    try {
      const qs = new URLSearchParams({
        status,
        search,
        limit: String(limit),
        offset: String(offset),
      });
      const data = await LV.request(`/applications?${qs.toString()}`);
      this.pagination.total = Number(data.total ?? data.rows.length);

      if (this.pagination.offset > 0 && data.rows.length === 0 && this.pagination.total > 0) {
        this.pagination.offset = Math.max(0, Math.floor((this.pagination.total - 1) / this.pagination.limit) * this.pagination.limit);
        return this.loadAdminApps();
      }

      const tbody = document.getElementById('appsTableBody');
      if (!tbody) return;

      tbody.innerHTML = data.rows.length
        ? data.rows.map((a) => `
            <tr>
              <td class="text-strong">${LV.escapeHtml(a.application_code)}</td>
              <td>
                <div class="text-strong">${LV.escapeHtml(a.borrower_name)}</div>
                <div class="text-muted" style="font-size:12px;">${LV.escapeHtml(a.borrower_mobile)}</div>
              </td>
              <td class="font-mono text-strong">${LV.formatINR(a.requested_amount)}</td>
              <td>${a.preferred_duration_months} mo @ ${a.proposed_interest_rate}%</td>
              <td style="text-transform:capitalize;">${LV.escapeHtml(a.collateral_category)} (${a.collaterals_count})</td>
              <td>${a.documents_count} doc(s)</td>
              <td>${LV.badge(a.status)}</td>
              <td><button type="button" class="btn btn-primary btn-sm" data-app-review="${a.id}">Review</button></td>
            </tr>
          `).join('')
        : '<tr><td colspan="8" style="text-align:center;padding:28px;" class="text-muted">No loan applications match your filter.</td></tr>';
      tbody.querySelectorAll('[data-app-review]').forEach((btn) => {
        btn.addEventListener('click', () => this.openReviewModal(Number(btn.getAttribute('data-app-review'))));
      });

      LV.renderPagination('appsPagination', {
        total: this.pagination.total,
        limit: this.pagination.limit,
        offset: this.pagination.offset,
        noun: 'applications',
        onPageChange: (nextOffset) => {
          this.pagination.offset = nextOffset;
          this.loadAdminApps();
        },
        onLimitChange: (nextLimit) => {
          this.pagination.limit = nextLimit;
          this.pagination.offset = 0;
          this.loadAdminApps();
        },
      });
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async openReviewModal(appId) {
    const modal = document.getElementById('appReviewModal');
    const body = document.getElementById('appReviewBody');
    if (!modal || !body) return;
    modal.classList.add('open');
    body.innerHTML = '<div class="skeleton skeleton-title"></div><div class="skeleton skeleton-text"></div>';

    try {
      const data = await LV.request(`/applications/${appId}`);
      const a = data.application;
      const risk = data.risk_assessment;
      const faceUrl = a.has_face_photo
        ? `/api/borrowers/${a.borrower_id}/face-photo`
        : null;
      const faceMatchDetails = typeof a.face_match_details === 'object' && a.face_match_details
        ? a.face_match_details
        : (() => { try { return JSON.parse(a.face_match_details || 'null'); } catch { return null; } })();
      const faceMatchScoreTxt = a.face_match_score !== null && a.face_match_score !== undefined ? ` (${Math.round(Number(a.face_match_score))}%)` : '';

      body.innerHTML = `
        <div class="flex justify-between items-center mb-3" style="flex-wrap:wrap;gap:12px;">
          <div class="flex items-center gap-3">
            ${faceUrl
              ? `<img src="${faceUrl}" alt="Customer Face Scan" style="width:76px;height:76px;border-radius:14px;object-fit:cover;border:2px solid var(--success);" />`
              : `<div style="width:76px;height:76px;border-radius:14px;background:var(--surface-alt);border:1px dashed var(--border-strong);display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--text-muted);text-align:center;">No Face Scan</div>`}
            <div>
              <h3 style="font-size:18px;">${LV.escapeHtml(a.application_code)} — ${LV.escapeHtml(a.borrower_name)}</h3>
              <div class="text-muted" style="font-size:13px;">${LV.escapeHtml(a.loan_purpose)} • Requested ${LV.formatINR(a.requested_amount)} for ${a.preferred_duration_months} months</div>
              <div class="mt-1 flex gap-2 items-center" style="flex-wrap:wrap;">
                ${a.face_scan_verified
                  ? `<span class="badge badge-success">Live Face Verified</span>`
                  : `<span class="badge badge-warning">No Live Face Scan</span>`}
                <span class="badge badge-neutral">${LV.escapeHtml((a.id_type || '').toUpperCase())}: ${LV.escapeHtml(a.id_number || '')}</span>
                <span>Biometric ID Match: ${LV.badge(a.face_match_status || 'Not Checked')}${faceMatchScoreTxt ? `<span class="font-mono" style="font-size:12px;margin-left:4px;">${LV.escapeHtml(faceMatchScoreTxt)}</span>` : ''}</span>
              </div>
              ${faceMatchDetails?.reason ? `<div class="text-muted" style="font-size:12px;margin-top:4px;">${LV.escapeHtml(faceMatchDetails.reason)}</div>` : ''}
            </div>
          </div>
          <div class="flex gap-2 items-center" style="flex-wrap:wrap;">
            ${a.has_face_photo ? `<button type="button" class="btn btn-outline btn-sm" id="appRunFaceMatchBtn" data-app-face-match="${a.borrower_id}" data-app-id="${a.id}">Run Biometric Match</button>` : ''}
            ${LV.badge(a.status)}
          </div>
        </div>

        <div class="card mb-3" style="padding:12px 14px;border-left:4px solid var(--primary);background:var(--surface-alt);">
          <div style="font-size:13px;">
            <strong>Customer Receiving Bank Account / UPI:</strong>
            ${a.bank_account_number
              ? `<span class="text-strong">${LV.escapeHtml(a.bank_account_holder || a.borrower_name)} • A/C ${LV.escapeHtml(a.bank_account_number)} • IFSC ${LV.escapeHtml(a.bank_ifsc || '')}${a.bank_name ? ` (${LV.escapeHtml(a.bank_name)})` : ''}</span>`
              : (a.upi_id ? `UPI: ${LV.escapeHtml(a.upi_id)}` : '<span class="text-muted">Not entered by borrower yet — you can fill the bank details below before sending money.</span>')}
          </div>
        </div>

        ${risk ? `
          <div class="card mb-4" style="padding:14px;background:var(--surface-alt);">
            <div class="flex justify-between items-center">
              <strong>Borrower Risk Indicator (Score: ${risk.score}/100)</strong>
              ${LV.badge(risk.risk_level)}
            </div>
            <div style="font-size:12.5px;margin-top:6px;">
              ${risk.factors.map((f) => `<div>• <strong>${LV.escapeHtml(f.indicator)}:</strong> ${LV.escapeHtml(f.explanation)}</div>`).join('')}
            </div>
          </div>
        ` : ''}

        <div class="grid-2 mb-4">
          <div class="card" style="padding:14px;">
            <h4 style="font-size:13.5px;margin-bottom:8px;">Collateral (${data.collaterals.length})</h4>
            ${data.collaterals.length ? data.collaterals.map((c) => `
              <div style="font-size:12.5px;margin-bottom:6px;">
                <div class="text-strong">${LV.escapeHtml(c.title)} (${c.collateral_type.toUpperCase()})</div>
                <div>Estimated: ${LV.formatINR(c.estimated_value)} • Status: ${LV.badge(c.inspection_status)}</div>
              </div>
            `).join('') : '<div class="text-muted" style="font-size:12.5px;">No collateral attached.</div>'}
          </div>
          <div class="card" style="padding:14px;">
            <h4 style="font-size:13.5px;margin-bottom:8px;">Documents (${data.documents.length})</h4>
            ${data.documents.length ? data.documents.map((d) => `
              <div style="font-size:12.5px;margin-bottom:6px;">
                <span class="text-strong">${LV.escapeHtml(d.document_type.replace(/_/g, ' '))}:</span>
                ${LV.escapeHtml(d.original_filename)} ${LV.badge(d.verification_status)}
              </div>
            `).join('') : '<div class="text-muted" style="font-size:12.5px;">No documents uploaded yet.</div>'}
          </div>
        </div>

        ${a.status !== 'Approved' ? `
          <form id="approveLoanForm" class="card" style="padding:16px;border-color:var(--primary);">
            <h4 style="font-size:14px;margin-bottom:12px;">Approve &amp; Configure Loan Terms</h4>
            <div class="form-grid">
              <div class="form-group">
                <label class="form-label">Approved Principal (₹)</label>
                <input type="number" name="principal_amount" class="form-control" value="${a.requested_amount}" min="100" step="100" required />
              </div>
              <div class="form-group">
                <label class="form-label">Interest Rate (%)</label>
                <input type="number" name="interest_rate" class="form-control" value="${a.proposed_interest_rate}" min="0" step="0.01" required />
              </div>
              <div class="form-group">
                <label class="form-label">Duration (Months)</label>
                <input type="number" name="duration_months" class="form-control" value="${a.preferred_duration_months}" min="1" required />
              </div>
              <div class="form-group">
                <label class="form-label">Interest Method</label>
                <select name="interest_method" class="form-select">
                  <option value="simple_monthly" ${a.interest_method === 'simple_monthly' ? 'selected' : ''}>Simple Monthly Interest</option>
                  <option value="simple_annual" ${a.interest_method === 'simple_annual' ? 'selected' : ''}>Simple Annual Interest</option>
                  <option value="installment_emi" ${a.interest_method === 'installment_emi' ? 'selected' : ''}>Installment (EMI)</option>
                  <option value="periodic" ${a.interest_method === 'periodic' ? 'selected' : ''}>Periodic Interest</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">Repayment Frequency</label>
                <select name="repayment_frequency" class="form-select">
                  <option value="monthly" ${a.preferred_repayment_frequency === 'monthly' ? 'selected' : ''}>Monthly</option>
                  <option value="weekly" ${a.preferred_repayment_frequency === 'weekly' ? 'selected' : ''}>Weekly</option>
                  <option value="biweekly" ${a.preferred_repayment_frequency === 'biweekly' ? 'selected' : ''}>Bi-Weekly</option>
                  <option value="quarterly" ${a.preferred_repayment_frequency === 'quarterly' ? 'selected' : ''}>Quarterly</option>
                  <option value="lump_sum" ${a.preferred_repayment_frequency === 'lump_sum' ? 'selected' : ''}>Lump Sum</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">Start Date</label>
                <input type="date" name="start_date" class="form-control" value="${new Date().toISOString().slice(0, 10)}" required />
              </div>
              <div class="form-group form-full">
                <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;cursor:pointer;">
                  <input type="checkbox" name="activate_immediately" checked />
                  Activate Loan &amp; Send / Record Disbursement Immediately
                </label>
              </div>
              <div class="form-group">
                <label class="form-label">Payout Mode</label>
                <select name="payout_mode" class="form-select" id="approvePayoutMode">
                  <option value="online_gateway" selected>Send Money Online Now to Customer Bank Account</option>
                  <option value="manual">Manual / Offline Disbursement</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">Disbursement Method</label>
                <select name="disbursement_method" class="form-select">
                  <option value="online_gateway">Online Gateway (IMPS / UPI Payout)</option>
                  <option value="bank_transfer">Bank Transfer (NEFT/IMPS/RTGS)</option>
                  <option value="upi">UPI</option>
                  <option value="cash">Cash</option>
                  <option value="cheque">Cheque</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">Account Holder Name</label>
                <input type="text" name="bank_account_holder" class="form-control" value="${LV.escapeHtml(a.bank_account_holder || a.borrower_name || '')}" placeholder="Customer account holder" />
              </div>
              <div class="form-group">
                <label class="form-label">Bank Name</label>
                <input type="text" name="bank_name" class="form-control" value="${LV.escapeHtml(a.bank_name || '')}" placeholder="e.g., SBI / HDFC" />
              </div>
              <div class="form-group">
                <label class="form-label">Customer Bank Account Number</label>
                <input type="text" name="bank_account_number" class="form-control" value="${LV.escapeHtml(a.bank_account_number || '')}" placeholder="Enter bank account number" />
              </div>
              <div class="form-group">
                <label class="form-label">IFSC Code</label>
                <input type="text" name="bank_ifsc" class="form-control" value="${LV.escapeHtml(a.bank_ifsc || '')}" placeholder="e.g., SBIN0001234" />
              </div>
              <div class="form-group form-full">
                <label class="form-label">Disbursement Reference (auto-generated for Online Payout)</label>
                <input type="text" name="disbursement_reference" class="form-control" placeholder="UTR / Ref # (optional)" />
              </div>
            </div>

            <div class="flex gap-2 mt-4" style="flex-wrap:wrap;">
              <button type="submit" class="btn btn-success">Approve &amp; Send Money to Bank Account</button>
              <button type="button" class="btn btn-outline" data-app-status="Under Review">Mark Under Review</button>
              <button type="button" class="btn btn-warning" data-app-status="Additional Information Required">Request Docs</button>
              <button type="button" class="btn btn-danger" data-app-status="Rejected">Reject</button>
            </div>
          </form>
        ` : `
          <div class="card" style="padding:14px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
            <span class="badge badge-success">Approved as ${LV.escapeHtml(data.loan?.loan_code || 'Loan')}</span>
            ${data.loan?.id ? `
              <div class="flex gap-2">
                <a href="/admin/loans.html?loan=${data.loan.id}" class="btn btn-outline btn-sm">View Agreement &amp; Schedule</a>
                <button type="button" class="btn btn-primary btn-sm" data-app-dl-agreement="${data.loan.id}" data-loan-code="${LV.escapeHtml(data.loan.loan_code)}">Download PDF Agreement</button>
              </div>
            ` : ''}
          </div>
        `}
      `;

      body.querySelector('#appRunFaceMatchBtn')?.addEventListener('click', (e) => {
        const bId = Number(e.currentTarget.getAttribute('data-app-face-match'));
        const apId = Number(e.currentTarget.getAttribute('data-app-id'));
        this.runFaceMatch(bId, apId);
      });
      body.querySelectorAll('[data-app-status]').forEach((btn) => {
        btn.addEventListener('click', () => this.setStatus(a.id, btn.getAttribute('data-app-status')));
      });
      body.querySelector('[data-app-dl-agreement]')?.addEventListener('click', (e) => {
        const lId = Number(e.currentTarget.getAttribute('data-app-dl-agreement'));
        const code = e.currentTarget.getAttribute('data-loan-code') || 'loan';
        LV.downloadAuthenticatedFile(`/loans/${lId}/agreement`, `GVN-Finance-Agreement-${code}.pdf`).catch((err) => LV.toast(err.message, 'error'));
      });

      document.getElementById('approveLoanForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = e.target;
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.disabled = true;

        const payload = {
          application_id: a.id,
          borrower_id: a.borrower_id,
          principal_amount: Number(form.principal_amount.value),
          interest_rate: Number(form.interest_rate.value),
          duration_months: Number(form.duration_months.value),
          interest_method: form.interest_method.value,
          repayment_frequency: form.repayment_frequency.value,
          start_date: form.start_date.value,
          activate_immediately: form.activate_immediately.checked,
          payout_mode: form.payout_mode.value,
          bank_account_holder: form.bank_account_holder?.value?.trim(),
          bank_name: form.bank_name?.value?.trim(),
          bank_account_number: form.bank_account_number?.value?.trim(),
          bank_ifsc: form.bank_ifsc?.value?.trim(),
          disbursement_method: form.disbursement_method.value,
          disbursement_reference: form.disbursement_reference.value,
        };
        const submitApproval = async (paymentProof = {}, overridePayload = {}) => {
          try {
            const res = await LV.request('/loans/approve', {
              method: 'POST',
              body: JSON.stringify({ ...payload, ...paymentProof, ...overridePayload }),
            });
            LV.toast(res.message, 'success');
            modal.classList.remove('open');
            this.loadAdminApps();
          } catch (err) {
            if (err.details?.requires_payout_2fa && window.Swal) {
              const otpPrompt = await window.Swal.fire({
                title: 'High-Value Payout 2FA Required',
                html: `<div style="text-align:left;font-size:13px;line-height:1.5;">${LV.escapeHtml(err.message)}<div style="margin-top:8px;"><button type="button" id="swalSendPayoutOtpBtn" class="btn btn-outline btn-sm">Send Payout Email OTP</button></div></div>`,
                input: 'text',
                inputPlaceholder: 'Enter 6-digit TOTP or Email OTP',
                icon: 'info',
                showCancelButton: true,
                confirmButtonText: 'Authorize & Disburse',
                didOpen: () => {
                  document.getElementById('swalSendPayoutOtpBtn')?.addEventListener('click', async () => {
                    try {
                      const r = await LV.request('/loans/disbursement/request-otp', { method: 'POST' });
                      LV.toast(r.message, 'info');
                    } catch (e2) { LV.toast(e2.message, 'error'); }
                  });
                },
                inputValidator: (v) => (!/^\d{6}$/.test(String(v || '').trim()) ? 'Enter a 6-digit numeric code.' : null),
              });
              if (otpPrompt.isConfirmed && otpPrompt.value) {
                return submitApproval(paymentProof, { ...overridePayload, payout_2fa_code: String(otpPrompt.value).trim() });
              }
              return undefined;
            }
            if ((err.details?.security_gate || (err.message && err.message.startsWith('Security Gate held immediate disbursement:'))) && window.Swal) {
              const promptRes = await window.Swal.fire({
                title: 'Pre-Disbursement Security Gate',
                html: `<div style="text-align:left;font-size:13px;line-height:1.6;">${LV.escapeHtml(err.message)}</div><div style="margin-top:10px;font-size:12px;color:#64748b;">To proceed anyway, enter a documented override reason (min 10 characters). This override is permanently logged in Security Events.</div>`,
                input: 'textarea',
                inputPlaceholder: 'Reason for manual security override (e.g. verified Aadhaar & live video call in person)...',
                icon: 'warning',
                showCancelButton: true,
                confirmButtonColor: '#DC2626',
                confirmButtonText: 'Override & Disburse',
                cancelButtonText: 'Hold Disbursement',
                inputValidator: (v) => (!v || v.trim().length < 10 ? 'Please enter at least 10 characters.' : null),
              });
              if (promptRes.isConfirmed && promptRes.value) {
                return submitApproval(paymentProof, {
                  security_override: true,
                  override_reason: promptRes.value.trim(),
                });
              }
              return undefined;
            }
            throw err;
          } finally {
            if (submitBtn) submitBtn.disabled = false;
          }
        };

        try {
          if (payload.activate_immediately && payload.payout_mode === 'online_gateway' && window.LVOnlinePay) {
            await LVOnlinePay.openDisbursementCheckout({
              borrowerId: a.borrower_id,
              principalAmount: payload.principal_amount,
              applicationId: a.id,
              bankAccountHolder: payload.bank_account_holder,
              bankAccountNumber: payload.bank_account_number,
              bankIfsc: payload.bank_ifsc,
              bankName: payload.bank_name,
              onVerified: submitApproval,
              onCancel: () => { if (submitBtn) submitBtn.disabled = false; },
            });
          } else {
            await submitApproval();
          }
        } catch (err) {
          LV.toast(err.message, 'error');
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    } catch (err) {
      body.innerHTML = `<div class="text-danger">${LV.escapeHtml(err.message)}</div>`;
    }
  },

  async runFaceMatch(borrowerId, appId) {
    const btn = document.getElementById('appRunFaceMatchBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Matching...'; }
    try {
      const res = await LV.request(`/borrowers/${borrowerId}/face-match`, {
        method: 'POST',
        body: JSON.stringify({ application_id: appId }),
      });
      LV.toast(res.message, res.face_match?.matched ? 'success' : 'warning');
      await this.openReviewModal(appId);
    } catch (err) {
      LV.toast(err.message, 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Run Biometric Match'; }
    }
  },

  async setStatus(appId, status) {
    let note = '';
    if (status === 'Rejected' || status === 'Additional Information Required') {
      note = window.prompt(`Enter ${status === 'Rejected' ? 'rejection reason' : 'requested documents / notes'}:`) || '';
    }
    try {
      const res = await LV.request(`/applications/${appId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({
          status,
          lender_notes: note,
          rejection_reason: status === 'Rejected' ? note : '',
        }),
      });
      LV.toast(res.message, 'success');
      document.getElementById('appReviewModal')?.classList.remove('open');
      this.loadAdminApps();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  // ---------------- BORROWER 5-STEP APPLICATION WIZARD ----------------
  currentStep: 1,
  selectedCollateral: 'gold',
  queuedFiles: [],
  createdApplicationId: null,

  async initBorrowerWizard() {
    const user = LV.renderShell({
      role: 'borrower',
      activeKey: 'apply',
      title: 'Apply for a Loan',
      subtitle: 'Complete the 5-step application with collateral & supporting documents',
    });
    if (!user) return;

    // Pre-fill Step 1 with borrower profile
    const form = document.getElementById('wizardForm');
    try {
      const me = await LV.request('/auth/me');
      const u = me.user;
      if (form && u) {
        form.full_name.value = u.full_name || '';
        form.mobile.value = u.mobile || '';
        form.occupation.value = u.occupation || '';
        form.monthly_income.value = u.monthly_income || '';
        form.residential_address.value = u.residential_address || '';
        if (form.bank_account_holder) form.bank_account_holder.value = u.bank_account_holder || u.full_name || '';
        if (form.bank_name) form.bank_name.value = u.bank_name || '';
        if (form.bank_account_number) form.bank_account_number.value = u.bank_account_number || '';
        if (form.bank_ifsc) form.bank_ifsc.value = u.bank_ifsc || '';
        if (form.upi_id) form.upi_id.value = u.upi_id || '';
      }
    } catch { /* ignore */ }

    // Pre-fill Step 2 & 3 if customer started from the Home Page Instant Estimator
    try {
      const prefillRaw = localStorage.getItem('lv_prefill_loan');
      if (prefillRaw && form) {
        const p = JSON.parse(prefillRaw);
        if (p.requested_amount) form.requested_amount.value = p.requested_amount;
        if (p.preferred_duration_months) form.preferred_duration_months.value = p.preferred_duration_months;
        if (p.proposed_interest_rate !== undefined) form.proposed_interest_rate.value = p.proposed_interest_rate;
        if (p.interest_method && form.interest_method) form.interest_method.value = p.interest_method;
        if (p.loan_purpose) form.loan_purpose.value = p.loan_purpose;
        if (p.collateral_category) {
          this.selectedCollateral = p.collateral_category;
          document.querySelectorAll('[data-collateral-choice]').forEach((c) => {
            c.classList.toggle('selected', c.getAttribute('data-collateral-choice') === this.selectedCollateral);
          });
        }
        LV.toast('Your loan estimate has been pre-filled! Review and submit to send to the lender.', 'info');
        localStorage.removeItem('lv_prefill_loan');
      }
    } catch { /* ignore */ }

    // Collateral selector cards
    document.querySelectorAll('[data-collateral-choice]').forEach((card) => {
      card.addEventListener('click', () => {
        document.querySelectorAll('[data-collateral-choice]').forEach((c) => c.classList.remove('selected'));
        card.classList.add('selected');
        this.selectedCollateral = card.getAttribute('data-collateral-choice');
        this.toggleCollateralFields();
      });
    });
    this.toggleCollateralFields();

    // Document file queue
    const fileInput = document.getElementById('wizardDocFiles');
    const docTypeSel = document.getElementById('wizardDocType');
    document.getElementById('addQueuedDocBtn')?.addEventListener('click', () => {
      if (!fileInput?.files?.length) {
        LV.toast('Select a file first.', 'warning');
        return;
      }
      for (const file of fileInput.files) {
        this.queuedFiles.push({ file, document_type: docTypeSel.value });
      }
      fileInput.value = '';
      this.renderQueuedFiles();
    });

    document.getElementById('wizardPrevBtn')?.addEventListener('click', () => this.goToStep(this.currentStep - 1));
    document.getElementById('wizardNextBtn')?.addEventListener('click', () => {
      if (this.validateStep(this.currentStep)) this.goToStep(this.currentStep + 1);
    });

    document.getElementById('wizardForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await this.submitWizard();
    });

    this.goToStep(1);
  },

  toggleCollateralFields() {
    ['gold', 'vehicle', 'property', 'other'].forEach((t) => {
      const el = document.getElementById(`collateralFields_${t}`);
      if (el) el.classList.toggle('hidden', this.selectedCollateral !== t);
    });
  },

  renderQueuedFiles() {
    const list = document.getElementById('queuedFilesList');
    if (!list) return;
    list.innerHTML = this.queuedFiles.length
      ? this.queuedFiles.map((item, i) => `
          <div class="flex justify-between items-center" style="padding:8px 12px;border:1px solid var(--border);border-radius:8px;margin-top:8px;">
            <div><strong>${LV.escapeHtml(item.document_type.replace(/_/g, ' '))}</strong> — ${LV.escapeHtml(item.file.name)} (${Math.round(item.file.size / 1024)} KB)</div>
            <button type="button" class="btn btn-ghost btn-sm text-danger" data-remove-queued="${i}">Remove</button>
          </div>
        `).join('')
      : '<div class="text-muted mt-2" style="font-size:12.5px;">No files queued yet. You can add ID proof, address proof, income proof, or collateral photos.</div>';
    list.querySelectorAll('[data-remove-queued]').forEach((btn) => {
      btn.addEventListener('click', () => this.removeQueuedFile(Number(btn.getAttribute('data-remove-queued'))));
    });
  },

  removeQueuedFile(idx) {
    this.queuedFiles.splice(idx, 1);
    this.renderQueuedFiles();
  },

  validateStep(step) {
    const form = document.getElementById('wizardForm');
    if (!form) return true;
    form.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));

    const requireField = (name, label, positive = false) => {
      const el = form.querySelector(`[name="${name}"]`);
      if (!el) return true;
      const val = String(el.value || '').trim();
      if (!val || (positive && Number(val) <= 0)) {
        el.classList.add('is-invalid');
        LV.toast(`${label} is mandatory.`, 'warning');
        el.focus();
        return false;
      }
      return true;
    };

    if (step === 1) {
      return (
        requireField('occupation', 'Occupation') &&
        requireField('monthly_income', 'Monthly Income', true) &&
        requireField('residential_address', 'Residential Address') &&
        requireField('bank_account_holder', 'Bank Account Holder Name') &&
        requireField('bank_name', 'Bank Name') &&
        requireField('bank_account_number', 'Bank Account Number') &&
        requireField('bank_ifsc', 'IFSC Code') &&
        requireField('upi_id', 'UPI ID')
      );
    }
    if (step === 2) {
      return (
        requireField('requested_amount', 'Requested Amount', true) &&
        requireField('loan_purpose', 'Loan Purpose') &&
        requireField('preferred_duration_months', 'Preferred Duration', true) &&
        requireField('proposed_interest_rate', 'Proposed Monthly Interest Rate', true)
      );
    }
    if (step === 3 && this.selectedCollateral !== 'none') {
      if (
        !requireField('collateral_title', 'Collateral Title') ||
        !requireField('collateral_estimated_value', 'Collateral Estimated Value', true)
      ) return false;

      if (this.selectedCollateral === 'gold') {
        if (
          !requireField('gold_type', 'Gold Type') ||
          !requireField('gold_weight_grams', 'Gold Weight (grams)', true) ||
          !requireField('gold_purity', 'Gold Purity')
        ) return false;
      } else if (this.selectedCollateral === 'vehicle') {
        if (
          !requireField('vehicle_category', 'Vehicle Category') ||
          !requireField('vehicle_reg_number', 'Vehicle Registration Number') ||
          !requireField('vehicle_manufacturer', 'Vehicle Manufacturer') ||
          !requireField('vehicle_model', 'Vehicle Model') ||
          !requireField('vehicle_rc_details', 'Vehicle RC Details') ||
          !requireField('vehicle_insurance_info', 'Vehicle Insurance Information')
        ) return false;
      } else if (this.selectedCollateral === 'property') {
        if (
          !requireField('property_type', 'Property Type') ||
          !requireField('property_location', 'Property Location') ||
          !requireField('property_description', 'Property Description')
        ) return false;
      }

      if (!requireField('ownership_evidence_notes', 'Ownership Evidence Notes')) return false;
    }
    if (step === 4) {
      if (!this.queuedFiles || this.queuedFiles.length === 0) {
        LV.toast('Please upload and click "Add" for at least one supporting document.', 'warning');
        return false;
      }
    }
    return true;
  },

  goToStep(step) {
    this.currentStep = Math.max(1, Math.min(5, step));
    for (let i = 1; i <= 5; i += 1) {
      document.getElementById(`wizardStep${i}`)?.classList.toggle('hidden', i !== this.currentStep);
      const pill = document.querySelector(`[data-step-pill="${i}"]`);
      if (pill) {
        pill.classList.remove('active', 'done');
        if (i < this.currentStep) pill.classList.add('done');
        else if (i === this.currentStep) pill.classList.add('active');
      }
    }
    document.getElementById('wizardPrevBtn')?.classList.toggle('hidden', this.currentStep === 1);
    document.getElementById('wizardNextBtn')?.classList.toggle('hidden', this.currentStep === 5);
    document.getElementById('wizardSubmitBtn')?.classList.toggle('hidden', this.currentStep !== 5);

    if (this.currentStep === 5) this.renderReviewSummary();
  },

  renderReviewSummary() {
    const f = document.getElementById('wizardForm');
    const rev = document.getElementById('wizardReviewSummary');
    if (!f || !rev) return;
    rev.innerHTML = `
      <div class="grid-2" style="gap:14px;">
        <div class="card" style="padding:14px;">
          <h4 style="font-size:13.5px;margin-bottom:6px;">Borrower &amp; Income</h4>
          <div style="font-size:13px;">${LV.escapeHtml(f.full_name.value)} (${LV.escapeHtml(f.mobile.value)})</div>
          <div class="text-muted" style="font-size:12.5px;">${LV.escapeHtml(f.occupation.value)} • ${LV.formatINR(f.monthly_income.value)}/mo</div>
        </div>
        <div class="card" style="padding:14px;">
          <h4 style="font-size:13.5px;margin-bottom:6px;">Loan Request</h4>
          <div class="text-strong" style="font-size:15px;">${LV.formatINR(f.requested_amount.value)} for ${f.preferred_duration_months.value} months</div>
          <div class="text-muted" style="font-size:12.5px;">${LV.escapeHtml(f.loan_purpose.value)} • ${f.proposed_interest_rate.value}% (${f.interest_method.value})</div>
        </div>
        <div class="card" style="padding:14px;">
          <h4 style="font-size:13.5px;margin-bottom:6px;">Collateral</h4>
          <div style="font-size:13px;text-transform:capitalize;">${this.selectedCollateral}: ${LV.escapeHtml(f.collateral_title.value || 'None')}</div>
          <div class="text-muted" style="font-size:12.5px;">Estimated Value: ${LV.formatINR(f.collateral_estimated_value.value || 0)}</div>
        </div>
        <div class="card" style="padding:14px;">
          <h4 style="font-size:13.5px;margin-bottom:6px;">Documents Queued</h4>
          <div style="font-size:13px;">${this.queuedFiles.length} supporting file(s) ready for upload &amp; OCR scan</div>
        </div>
      </div>
    `;
  },

  async submitWizard() {
    for (let step = 1; step <= 4; step += 1) {
      if (!this.validateStep(step)) {
        this.goToStep(step);
        return;
      }
    }
    const f = document.getElementById('wizardForm');
    const btn = document.getElementById('wizardSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Submitting Application...';

    try {
      const payload = {
        personal_info: {
          residential_address: f.residential_address.value.trim(),
          occupation: f.occupation.value.trim(),
          monthly_income: Number(f.monthly_income.value),
          bank_account_holder: f.bank_account_holder?.value?.trim(),
          bank_name: f.bank_name?.value?.trim(),
          bank_account_number: f.bank_account_number?.value?.trim(),
          bank_ifsc: f.bank_ifsc?.value?.trim(),
          upi_id: f.upi_id?.value?.trim(),
        },
        requested_amount: Number(f.requested_amount.value),
        loan_purpose: f.loan_purpose.value.trim(),
        preferred_duration_months: Number(f.preferred_duration_months.value),
        proposed_interest_rate: Number(f.proposed_interest_rate.value),
        interest_method: f.interest_method.value,
        preferred_repayment_frequency: f.preferred_repayment_frequency.value,
        collateral_category: this.selectedCollateral,
        collateral: this.selectedCollateral !== 'none' ? {
          title: f.collateral_title.value.trim(),
          estimated_value: Number(f.collateral_estimated_value.value),
          gold_type: f.gold_type?.value,
          gold_weight_grams: f.gold_weight_grams?.value,
          gold_purity: f.gold_purity?.value,
          vehicle_category: f.vehicle_category?.value,
          vehicle_reg_number: f.vehicle_reg_number?.value,
          vehicle_manufacturer: f.vehicle_manufacturer?.value,
          vehicle_model: f.vehicle_model?.value,
          vehicle_rc_details: f.vehicle_rc_details?.value,
          vehicle_insurance_info: f.vehicle_insurance_info?.value,
          property_type: f.property_type?.value,
          property_location: f.property_location?.value,
          property_description: f.property_description?.value,
          ownership_evidence_notes: f.ownership_evidence_notes?.value,
        } : null,
      };

      let appId = this.createdApplicationId;
      if (!appId) {
        const res = await LV.request('/applications', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        appId = res.application.applicationId;
        this.createdApplicationId = appId;
      }

      while (this.queuedFiles.length > 0) {
        const item = this.queuedFiles[0];
        const fd = new FormData();
        fd.append('file', item.file);
        fd.append('document_type', item.document_type);
        fd.append('application_id', String(appId));
        await LV.request('/documents/upload', { method: 'POST', body: fd });
        this.queuedFiles.shift();
      }

      this.createdApplicationId = null;
      LV.toast('Application & documents submitted successfully!', 'success');
      window.location.href = '/borrower/dashboard.html';
    } catch (err) {
      LV.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Submit Loan Application';
    }
  },
};

window.LVApplications = LVApplications;
