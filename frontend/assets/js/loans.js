/**
 * Loans Management & Dynamic Real-Time Interest Calculator (Admin & Borrower)
 */
const LVLoans = {
  pagination: { limit: 25, offset: 0, total: 0 },

  async initAdmin() {
    LV.renderShell({
      role: 'admin',
      activeKey: 'loans',
      title: 'Loans & Dynamic Interest Calculator',
      subtitle: 'Manage active loans, repayment schedules & real-time interest projections',
    });

    this.bindCalculator();
    const resetAndLoad = () => {
      this.pagination.offset = 0;
      this.loadLoans('admin');
    };
    document.getElementById('loanStatusFilter')?.addEventListener('change', resetAndLoad);
    document.getElementById('loanSearchInput')?.addEventListener('input', LV.debounce(resetAndLoad, 300));
    document.getElementById('closeLoanModal')?.addEventListener('click', () => {
      document.getElementById('loanDetailModal')?.classList.remove('open');
    });

    await this.loadLoans('admin');
    const loanParam = new URLSearchParams(location.search).get('loan');
    if (loanParam) this.openLoanDetail(Number(loanParam), 'admin');
  },

  async initBorrower() {
    LV.renderShell({
      role: 'borrower',
      activeKey: 'loans',
      title: 'My Loans & Repayment Schedules',
      subtitle: 'Inspect loan agreements, due dates & outstanding balances',
    });
    document.getElementById('closeLoanModal')?.addEventListener('click', () => {
      document.getElementById('loanDetailModal')?.classList.remove('open');
    });
    await this.loadLoans('borrower');
  },

  bindCalculator() {
    const form = document.getElementById('interestCalcForm');
    if (!form) return;
    const runCalc = LV.debounce(async () => {
      const principal = Number(form.principal.value || 0);
      if (principal <= 0) return;
      try {
        const res = await LV.request('/loans/calculate', {
          method: 'POST',
          body: JSON.stringify({
            principal,
            interest_rate: Number(form.interest_rate.value || 0),
            interest_method: form.interest_method.value,
            duration_months: Number(form.duration_months.value || 1),
            payment_frequency: form.payment_frequency.value,
          }),
        });
        const c = res.calculation;
        document.getElementById('calcMonthlyInterest').textContent = LV.formatINR(c.monthlyInterest);
        document.getElementById('calcInterestPayable').textContent = LV.formatINR(c.interestPayable);
        document.getElementById('calcTotalPayable').textContent = LV.formatINR(c.totalPayable);
        document.getElementById('calcInstallment').textContent = `${c.installmentCount}x (~${LV.formatINR(c.averageInstallment)})`;
      } catch { /* ignore transient input errors */ }
    }, 180);

    form.querySelectorAll('input, select').forEach((el) => {
      el.addEventListener('input', runCalc);
      el.addEventListener('change', runCalc);
    });
    runCalc();
  },

  async loadLoans(role) {
    const status = document.getElementById('loanStatusFilter')?.value || '';
    const search = document.getElementById('loanSearchInput')?.value.trim() || '';
    const { limit, offset } = this.pagination;
    try {
      const qs = new URLSearchParams({
        status,
        search,
        limit: String(limit),
        offset: String(offset),
      });
      const data = await LV.request(`/loans?${qs.toString()}`);
      this.pagination.total = Number(data.total ?? data.rows.length);

      if (this.pagination.offset > 0 && data.rows.length === 0 && this.pagination.total > 0) {
        this.pagination.offset = Math.max(0, Math.floor((this.pagination.total - 1) / this.pagination.limit) * this.pagination.limit);
        return this.loadLoans(role);
      }

      const tbody = document.getElementById('loansTableBody');
      if (!tbody) return;

      tbody.innerHTML = data.rows.length
        ? data.rows.map((l) => `
            <tr>
              <td class="text-strong">${LV.escapeHtml(l.loan_code)}</td>
              ${role === 'admin' ? `<td><div>${LV.escapeHtml(l.borrower_name)}</div><div class="text-muted" style="font-size:12px;">${LV.escapeHtml(l.borrower_mobile)}</div></td>` : ''}
              <td class="font-mono text-strong">${LV.formatINR(l.principal_amount)}</td>
              <td>${l.interest_rate}% (${LV.escapeHtml(l.interest_method.replace(/_/g, ' '))})</td>
              <td class="font-mono">${LV.formatINR(l.principal_outstanding)}</td>
              <td class="font-mono">${LV.formatINR(l.interest_outstanding)}</td>
              <td>${LV.formatDate(l.next_due_date)}</td>
              <td>${LV.badge(l.status)}</td>
              <td>
                <div class="flex gap-2" style="flex-wrap:wrap;">
                  <button type="button" class="btn btn-outline btn-sm" data-loan-detail="${l.id}" data-loan-role="${role}">Agreement &amp; Schedule</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-loan-dl="${l.id}" data-loan-code="${LV.escapeHtml(l.loan_code)}" title="Download PDF Loan Agreement">
                    <i data-lucide="file-down" width="14" height="14"></i> Agreement PDF
                  </button>
                  ${role === 'borrower' && ['Active', 'Overdue'].includes(l.status) && (Number(l.principal_outstanding) + Number(l.interest_outstanding)) > 0
                    ? `<button type="button" class="btn btn-primary btn-sm" data-loan-pay="${l.id}" data-amount="${Number(l.principal_outstanding) + Number(l.interest_outstanding)}" data-loan-code="${LV.escapeHtml(l.loan_code)}">Pay Online</button>`
                    : ''}
                </div>
              </td>
            </tr>
          `).join('')
        : `<tr><td colspan="${role === 'admin' ? 9 : 8}" style="text-align:center;padding:28px;" class="text-muted">No loans found.</td></tr>`;

      tbody.querySelectorAll('[data-loan-detail]').forEach((btn) => {
        btn.addEventListener('click', () => this.openLoanDetail(Number(btn.getAttribute('data-loan-detail')), btn.getAttribute('data-loan-role') || role));
      });
      tbody.querySelectorAll('[data-loan-dl]').forEach((btn) => {
        btn.addEventListener('click', () => this.downloadAgreement(Number(btn.getAttribute('data-loan-dl')), btn.getAttribute('data-loan-code') || 'loan'));
      });
      tbody.querySelectorAll('[data-loan-pay]').forEach((btn) => {
        btn.addEventListener('click', () => {
          LVOnlinePay.openCheckout({
            loanId: Number(btn.getAttribute('data-loan-pay')),
            amount: Number(btn.getAttribute('data-amount')),
            loanCode: btn.getAttribute('data-loan-code') || '',
            onSuccess: () => this.loadLoans('borrower'),
          });
        });
      });

      LV.renderPagination('loansPagination', {
        total: this.pagination.total,
        limit: this.pagination.limit,
        offset: this.pagination.offset,
        noun: 'loans',
        onPageChange: (nextOffset) => {
          this.pagination.offset = nextOffset;
          this.loadLoans(role);
        },
        onLimitChange: (nextLimit) => {
          this.pagination.limit = nextLimit;
          this.pagination.offset = 0;
          this.loadLoans(role);
        },
      });
      if (window.lucide) window.lucide.createIcons();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async openLoanDetail(loanId, role) {
    const modal = document.getElementById('loanDetailModal');
    const body = document.getElementById('loanDetailBody');
    if (!modal || !body) return;
    modal.classList.add('open');
    body.innerHTML = '<div class="skeleton skeleton-title"></div><div class="skeleton skeleton-text"></div>';

    try {
      const data = await LV.request(`/loans/${loanId}`);
      const l = data.loan;

      const lender = data.lender || { business_name: 'GVN Finance', full_name: 'Authorized Lender' };
      const cols = Array.isArray(data.collaterals) ? data.collaterals : [];
      const colSummary = cols.length
        ? cols.map((c) => `${LV.escapeHtml(c.title)} (${LV.escapeHtml(String(c.collateral_type || '').toUpperCase())}, Est. ${LV.formatINR(c.estimated_value)})`).join(' • ')
        : 'No physical collateral linked';

      body.innerHTML = `
        <div class="flex justify-between items-center mb-4" style="flex-wrap:wrap;gap:10px;">
          <div>
            <h3 style="font-size:18px;">${LV.escapeHtml(l.loan_code)} — ${LV.escapeHtml(l.borrower_name)}</h3>
            <div class="text-muted" style="font-size:13px;">Start: ${LV.formatDate(l.start_date)} • Maturity: ${LV.formatDate(l.maturity_date)} • Rate: ${l.interest_rate}%</div>
          </div>
          <div class="flex gap-2 items-center" style="flex-wrap:wrap;">
            ${LV.badge(l.status)}
            ${l.agreement_accepted
              ? `<span class="badge badge-success">Agreement Accepted</span>`
              : `<span class="badge badge-warning">Consent Pending</span>`}
            <button type="button" class="btn btn-outline btn-sm" data-modal-loan-dl="${l.id}" data-loan-code="${LV.escapeHtml(l.loan_code)}">
              <i data-lucide="file-down" width="14" height="14"></i> Download PDF Agreement
            </button>
            ${role === 'admin' && l.status === 'Pending Activation'
              ? `<button type="button" class="btn btn-success btn-sm" id="modalActivateLoanBtn" data-loan-id="${l.id}">Activate &amp; Disburse</button>`
              : ''}
            ${role === 'admin' && ['Active', 'Overdue'].includes(l.status)
              ? `<a href="/admin/payments.html?loan=${l.id}" class="btn btn-primary btn-sm">Record Payment</a>`
              : ''}
          </div>
        </div>

        <div class="grid-3 mb-4">
          <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Principal / Paid</div><div class="text-strong font-mono">${LV.formatINR(l.principal_amount)} / ${LV.formatINR(l.principal_paid)}</div></div>
          <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Principal Outstanding</div><div class="text-strong font-mono">${LV.formatINR(l.principal_outstanding)}</div></div>
          <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Interest Outstanding</div><div class="text-strong font-mono">${LV.formatINR(l.interest_outstanding)}</div></div>
        </div>

        <div class="card mb-4" style="padding:16px;background:var(--surface-alt);border:1px solid var(--border-strong);">
          <div class="flex justify-between items-center mb-2" style="flex-wrap:wrap;gap:8px;">
            <strong style="font-size:14px;">Formal Loan Agreement &amp; Contract Terms</strong>
            <span class="text-muted" style="font-size:12px;">Contract Ref: ${LV.escapeHtml(l.loan_code)}</span>
          </div>
          <div style="max-height:210px;overflow-y:auto;padding:12px;border-radius:8px;background:var(--surface);border:1px solid var(--border);font-size:12.5px;line-height:1.6;">
            <div><strong>Lender:</strong> ${LV.escapeHtml(lender.business_name || 'GVN Finance')} (Authorized Signatory: ${LV.escapeHtml(lender.full_name || 'Lender')})</div>
            <div><strong>Borrower:</strong> ${LV.escapeHtml(l.borrower_name)} (${LV.escapeHtml(l.borrower_code || '')}) • ID: ${LV.escapeHtml((l.id_type || '').toUpperCase())} ${LV.escapeHtml(l.id_number || '')} • Mobile: ${LV.escapeHtml(l.borrower_mobile)}</div>
            <div><strong>Facility Terms:</strong> Sanctioned Principal ${LV.formatINR(l.principal_amount)} at ${l.interest_rate}% (${LV.escapeHtml(String(l.interest_method || '').replace(/_/g, ' '))}) for ${l.duration_months} month(s), ${LV.escapeHtml(String(l.repayment_frequency || 'monthly'))} schedule. Total Contract Payable: ${LV.formatINR(l.total_payable)}.</div>
            <div><strong>Pledged Security:</strong> ${colSummary}</div>
            <hr style="border:none;border-top:1px solid var(--border);margin:8px 0;" />
            <div><strong>1. Repayment Covenant:</strong> Borrower unconditionally promises to repay principal and accrued interest on or before each scheduled due date via cash, bank transfer, UPI, or online payment checkout.</div>
            <div><strong>2. Collateral &amp; Custody:</strong> Pledged collateral remains secured under lien/custody until complete settlement of principal and interest, subject to physical and legal verification.</div>
            <div><strong>3. Overdue &amp; Default:</strong> Unpaid dues past the scheduled date are marked Overdue in the ledger and require immediate settlement upon lender notice.</div>
            <div><strong>4. Auditable Record:</strong> All disbursements, repayments, and reversals are permanently logged in the GVN Finance ACID transaction ledger with PDF receipts.</div>
            <div class="mt-2 text-strong">
              ${l.agreement_accepted
                ? `Digital Consent Recorded: Accepted on ${LV.formatDateTime(l.agreement_accepted_at)}`
                : 'Digital Consent Status: Pending Borrower Acceptance'}
            </div>
          </div>

          ${role === 'borrower' && !l.agreement_accepted ? `
            <div class="flex justify-between items-center mt-3" style="flex-wrap:wrap;gap:10px;">
              <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600;cursor:pointer;">
                <input type="checkbox" id="agreeTermsCheckbox" />
                I have read and agree to the GVN Finance Loan Agreement terms above
              </label>
              <button type="button" id="acceptAgreementBtn" class="btn btn-primary btn-sm" disabled data-loan-id="${l.id}">Accept Loan Agreement</button>
            </div>
          ` : ''}
        </div>

        <h4 style="font-size:14px;margin-bottom:8px;">Repayment Schedule</h4>
        <div class="table-responsive">
          <table class="data-table">
            <thead><tr><th>#</th><th>Type</th><th>Due Date</th><th>Principal</th><th>Interest</th><th>Total Due</th><th>Remaining</th><th>Status</th>${role === 'borrower' ? '<th>Pay</th>' : ''}</tr></thead>
            <tbody>
              ${data.schedules.map((s) => `
                <tr>
                  <td>#${s.installment_number}</td>
                  <td style="text-transform:capitalize;">${LV.escapeHtml(s.payment_type)}</td>
                  <td>${LV.formatDate(s.due_date)}</td>
                  <td class="font-mono">${LV.formatINR(s.principal_due)}</td>
                  <td class="font-mono">${LV.formatINR(s.interest_due)}</td>
                  <td class="font-mono text-strong">${LV.formatINR(s.total_due)}</td>
                  <td class="font-mono text-strong">${LV.formatINR(s.remaining_due)}</td>
                  <td>${LV.badge(s.status)}</td>
                  ${role === 'borrower'
                    ? `<td>${s.status !== 'Paid' && Number(s.remaining_due) > 0 && ['Active', 'Overdue'].includes(l.status)
                        ? `<button type="button" class="btn btn-primary btn-sm" data-sch-pay="${s.id}" data-loan-id="${l.id}" data-amount="${s.remaining_due}" data-loan-code="${LV.escapeHtml(l.loan_code)}">Pay Online</button>`
                        : '—'}</td>`
                    : ''}
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;

      body.querySelector('[data-modal-loan-dl]')?.addEventListener('click', (e) => {
        this.downloadAgreement(Number(e.currentTarget.getAttribute('data-modal-loan-dl')), e.currentTarget.getAttribute('data-loan-code') || 'loan');
      });
      body.querySelector('#modalActivateLoanBtn')?.addEventListener('click', (e) => {
        this.activateLoan(Number(e.currentTarget.getAttribute('data-loan-id')));
      });
      body.querySelector('#acceptAgreementBtn')?.addEventListener('click', (e) => {
        this.acceptAgreement(Number(e.currentTarget.getAttribute('data-loan-id')));
      });
      body.querySelectorAll('[data-sch-pay]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const loanId = Number(btn.getAttribute('data-loan-id'));
          LVOnlinePay.openCheckout({
            loanId,
            scheduleId: Number(btn.getAttribute('data-sch-pay')),
            amount: Number(btn.getAttribute('data-amount')),
            loanCode: btn.getAttribute('data-loan-code') || '',
            onSuccess: async () => {
              await this.openLoanDetail(loanId, 'borrower');
              await this.loadLoans('borrower');
            },
          });
        });
      });

      const agreeChk = document.getElementById('agreeTermsCheckbox');
      const acceptBtn = document.getElementById('acceptAgreementBtn');
      agreeChk?.addEventListener('change', () => {
        if (acceptBtn) acceptBtn.disabled = !agreeChk.checked;
      });
      if (window.lucide) window.lucide.createIcons();
    } catch (err) {
      body.innerHTML = `<div class="text-danger">${LV.escapeHtml(err.message)}</div>`;
    }
  },

  async downloadAgreement(loanId, loanCode) {
    try {
      await LV.downloadAuthenticatedFile(`/loans/${loanId}/agreement`, `GVN-Finance-Agreement-${loanCode}.pdf`);
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async acceptAgreement(loanId) {
    try {
      const res = await LV.request(`/loans/${loanId}/accept-agreement`, { method: 'POST' });
      LV.toast(res.message, 'success');
      this.openLoanDetail(loanId, 'borrower');
      this.loadLoans('borrower');
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async activateLoan(loanId) {
    let payoutMode = 'online_gateway';

    if (window.Swal) {
      const choice = await Swal.fire({
        title: 'Activate & Send Loan Money',
        html: `
          <div style="text-align:left;font-size:13.5px;">
            <label style="display:block;margin-bottom:8px;font-weight:600;">Choose Disbursement Method:</label>
            <select id="swalPayoutMode" class="swal2-select" style="width:100%;margin:0;">
              <option value="online_gateway">Send Money Online to Customer Bank Account</option>
              <option value="manual">Manual / Offline Bank Transfer</option>
            </select>
          </div>
        `,
        showCancelButton: true,
        confirmButtonColor: '#16A34A',
        confirmButtonText: 'Confirm Disbursement',
        preConfirm: () => ({
          payout_mode: document.getElementById('swalPayoutMode').value,
        }),
      });
      if (!choice.isConfirmed) return;
      payoutMode = choice.value.payout_mode;
    } else {
      const ok = window.confirm('Activate loan and send disbursement?');
      if (!ok) return;
    }

    const finalizeActivate = async (paymentProof = {}, extraPayload = {}) => {
      try {
        const res = await LV.request(`/loans/${loanId}/activate`, {
          method: 'POST',
          body: JSON.stringify({
            payment_method: payoutMode === 'online_gateway' ? 'online_gateway' : 'bank_transfer',
            payout_mode: payoutMode,
            ...paymentProof,
            ...extraPayload,
          }),
        });
        LV.toast(res.message, 'success');
        this.openLoanDetail(loanId, 'admin');
        this.loadLoans('admin');
      } catch (err) {
        if (err.details?.security_gate && window.Swal) {
          const promptRes = await window.Swal.fire({
            title: 'Pre-Disbursement Security Gate',
            html: `<div style="text-align:left;font-size:13px;line-height:1.5;">${LV.escapeHtml(err.message)}</div>`,
            input: 'textarea',
            inputPlaceholder: 'Enter documented override reason (min 10 chars)...',
            icon: 'warning',
            showCancelButton: true,
            confirmButtonColor: '#DC2626',
            confirmButtonText: 'Override & Disburse',
            inputValidator: (v) => (!v || v.trim().length < 10 ? 'Enter at least 10 characters.' : null),
          });
          if (promptRes.isConfirmed && promptRes.value) {
            return finalizeActivate(paymentProof, { ...extraPayload, security_override: true, override_reason: promptRes.value.trim() });
          }
          return undefined;
        }
        throw err;
      }
    };

    try {
      if (payoutMode === 'online_gateway' && window.LVOnlinePay) {
        const loanDetail = await LV.request(`/loans/${loanId}`);
        const l = loanDetail.loan;
        await LVOnlinePay.openDisbursementCheckout({
          borrowerId: l.borrower_id,
          principalAmount: l.principal_amount,
          loanId: l.id,
          onVerified: finalizeActivate,
        });
      } else {
        await finalizeActivate();
      }
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },
};

window.LVLoans = LVLoans;
