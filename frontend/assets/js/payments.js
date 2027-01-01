/**
 * Payment Ledger, Recording Payments, Auditable Reversals & PDF Receipts
 */
const LVPayments = {
  pagination: { limit: 25, offset: 0, total: 0 },

  async init(role) {
    LV.renderShell({
      role,
      activeKey: 'payments',
      title: role === 'admin' ? 'Payments & Financial Ledger' : 'My Payment History & Receipts',
      subtitle: role === 'admin' ? 'Record collections, issue PDF receipts & maintain auditable ledger' : 'View transactions and download official PDF receipts',
    });

    if (role === 'admin') {
      await this.loadGatewayStatus();
      await this.populateActiveLoansDropdown();
      this.bindRecordForm();
    }

    const resetAndLoad = () => {
      this.pagination.offset = 0;
      this.loadTransactions(role);
    };
    document.getElementById('txTypeFilter')?.addEventListener('change', resetAndLoad);
    document.getElementById('txSearchInput')?.addEventListener('input', LV.debounce(resetAndLoad, 300));

    await this.loadTransactions(role);
  },

  async loadGatewayStatus() {
    const el = document.getElementById('adminGatewayStatusCard');
    if (!el) return;
    try {
      const data = await LV.request('/payments/gateway-status');
      const g = data.gateway;
      const isRazorpay = g.mode === 'razorpay';
      el.innerHTML = `
        <div class="card" style="padding:14px 20px;border-left:4px solid ${isRazorpay ? 'var(--success)' : 'var(--primary)'};">
          <div class="flex justify-between items-center" style="flex-wrap:wrap;gap:12px;">
            <div>
              <div class="flex items-center gap-2">
                <strong>Payment Gateway Integration: ${isRazorpay ? 'Razorpay Live/Test API Active' : 'Built-in Sandbox Gateway Active (Razorpay Ready)'}</strong>
                <span class="badge ${isRazorpay ? 'badge-success' : 'badge-primary'}">${isRazorpay ? 'Razorpay Connected' : 'Sandbox Mode'}</span>
              </div>
              <div class="text-muted" style="font-size:12.5px;margin-top:4px;">
                ${isRazorpay
                  ? `Checkout Key: ${LV.escapeHtml(g.key_id_preview)} (Active) • Bank Payouts: ${g.razorpayx_payout_available ? 'RazorpayX Enabled & Verified' : (g.razorpayx_payout_configured ? 'Sandbox Payout Fallback Active (RazorpayX add-on not enabled on key)' : 'Add RAZORPAY_ACCOUNT_NUMBER in .env for live IMPS payouts')}`
                  : 'Borrowers can pay via UPI/NetBanking/Cards in Sandbox Checkout & authorize AutoPay. To switch to live Razorpay Checkout, paste RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env.'}
              </div>
            </div>
          </div>
        </div>
      `;
    } catch { /* ignore */ }
  },

  async populateActiveLoansDropdown() {
    const select = document.getElementById('payLoanSelect');
    if (!select) return;
    try {
      const data = await LV.request('/loans?status=Active,Overdue&limit=200');
      const eligible = data.rows || [];
      select.innerHTML = `<option value="">Select active loan...</option>` + eligible.map((l) => `
        <option value="${l.id}">
          ${LV.escapeHtml(l.loan_code)} — ${LV.escapeHtml(l.borrower_name)} (Out: ${LV.formatINR(Number(l.principal_outstanding) + Number(l.interest_outstanding))})
        </option>
      `).join('');

      const params = new URLSearchParams(location.search);
      const loanParam = params.get('loan');
      const amtParam = params.get('amount');
      const schParam = params.get('schedule');

      if (loanParam) {
        select.value = loanParam;
        await this.loadSchedulesForLoan(loanParam, schParam);
      }
      if (amtParam && document.getElementById('payAmountInput')) {
        document.getElementById('payAmountInput').value = amtParam;
      }

      select.addEventListener('change', () => this.loadSchedulesForLoan(select.value));
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async loadSchedulesForLoan(loanId, preselectScheduleId = null) {
    const schSel = document.getElementById('payScheduleSelect');
    if (!schSel) return;
    if (!loanId) {
      schSel.innerHTML = '<option value="">Auto-allocate FIFO (Oldest Due First)</option>';
      return;
    }
    try {
      const data = await LV.request(`/loans/${loanId}`);
      const open = (data.schedules || []).filter((s) => s.status !== 'Paid' && Number(s.remaining_due) > 0);
      schSel.innerHTML = '<option value="">Auto-allocate FIFO (Oldest Due First)</option>' + open.map((s) => `
        <option value="${s.id}" data-amt="${s.remaining_due}">
          #${s.installment_number} (${s.payment_type}) — Due ${LV.formatDate(s.due_date)} — ${LV.formatINR(s.remaining_due)}
        </option>
      `).join('');

      if (preselectScheduleId) schSel.value = preselectScheduleId;
      schSel.onchange = () => {
        const opt = schSel.selectedOptions[0];
        const amt = opt?.getAttribute('data-amt');
        if (amt && document.getElementById('payAmountInput')) {
          document.getElementById('payAmountInput').value = amt;
        }
      };
    } catch { /* ignore */ }
  },

  bindRecordForm() {
    const form = document.getElementById('recordPaymentForm');
    if (!form) return;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      btn.textContent = 'Recording...';

      try {
        const payload = {
          loan_id: Number(form.loan_id.value),
          schedule_id: form.schedule_id.value ? Number(form.schedule_id.value) : null,
          amount: Number(form.amount.value),
          principal_component: form.principal_component.value !== '' ? Number(form.principal_component.value) : null,
          interest_component: form.interest_component.value !== '' ? Number(form.interest_component.value) : null,
          payment_method: form.payment_method.value,
          reference_number: form.reference_number.value.trim(),
          description: form.description.value.trim(),
        };
        const res = await LV.request('/payments/record', { method: 'POST', body: JSON.stringify(payload) });
        LV.toast(res.message, 'success');
        form.reset();
        await this.populateActiveLoansDropdown();
        await this.loadTransactions('admin');
      } catch (err) {
        LV.toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Record Payment';
      }
    });
  },

  async loadTransactions(role) {
    const type = document.getElementById('txTypeFilter')?.value || '';
    const search = document.getElementById('txSearchInput')?.value.trim() || '';
    const { limit, offset } = this.pagination;
    try {
      const qs = new URLSearchParams({
        type,
        search,
        limit: String(limit),
        offset: String(offset),
      });
      const data = await LV.request(`/payments/transactions?${qs.toString()}`);
      this.pagination.total = Number(data.total ?? data.rows.length);

      if (this.pagination.offset > 0 && data.rows.length === 0 && this.pagination.total > 0) {
        this.pagination.offset = Math.max(0, Math.floor((this.pagination.total - 1) / this.pagination.limit) * this.pagination.limit);
        return this.loadTransactions(role);
      }

      const tbody = document.getElementById('transactionsTableBody');
      if (!tbody) return;

      tbody.innerHTML = data.rows.length
        ? data.rows.map((t) => `
            <tr>
              <td class="text-strong">${LV.escapeHtml(t.transaction_code)}</td>
              <td>${LV.escapeHtml(t.loan_code)}</td>
              ${role === 'admin' ? `<td>${LV.escapeHtml(t.borrower_name)}</td>` : ''}
              <td style="text-transform:capitalize;">${LV.escapeHtml(t.transaction_type.replace(/_/g, ' '))}</td>
              <td class="font-mono text-strong">${LV.formatINR(t.amount)}</td>
              <td class="font-mono">${LV.formatINR(t.principal_component)} / ${LV.formatINR(t.interest_component)}</td>
              <td style="text-transform:uppercase;">${LV.escapeHtml(t.payment_method.replace(/_/g, ' '))}</td>
              <td>${LV.formatDateTime(t.transaction_date)}</td>
              <td>
                <div class="flex gap-2">
                  <button type="button" class="btn btn-outline btn-sm" data-tx-receipt="${t.id}" data-tx-code="${LV.escapeHtml(t.transaction_code)}">
                    <i data-lucide="download" width="14" height="14"></i> Receipt
                  </button>
                  ${role === 'admin' && !['loan_disbursement', 'reversal'].includes(t.transaction_type)
                    ? `<button type="button" class="btn btn-ghost btn-sm text-danger" data-tx-reverse="${t.id}" data-tx-code="${LV.escapeHtml(t.transaction_code)}">Reverse</button>`
                    : ''}
                </div>
              </td>
            </tr>
          `).join('')
        : `<tr><td colspan="${role === 'admin' ? 9 : 8}" style="text-align:center;padding:28px;" class="text-muted">No transactions found.</td></tr>`;

      tbody.querySelectorAll('[data-tx-receipt]').forEach((btn) => {
        btn.addEventListener('click', () => this.downloadReceipt(Number(btn.getAttribute('data-tx-receipt')), btn.getAttribute('data-tx-code') || 'receipt'));
      });
      tbody.querySelectorAll('[data-tx-reverse]').forEach((btn) => {
        btn.addEventListener('click', () => this.reverseTx(Number(btn.getAttribute('data-tx-reverse')), btn.getAttribute('data-tx-code') || ''));
      });

      LV.renderPagination('transactionsPagination', {
        total: this.pagination.total,
        limit: this.pagination.limit,
        offset: this.pagination.offset,
        noun: 'transactions',
        onPageChange: (nextOffset) => {
          this.pagination.offset = nextOffset;
          this.loadTransactions(role);
        },
        onLimitChange: (nextLimit) => {
          this.pagination.limit = nextLimit;
          this.pagination.offset = 0;
          this.loadTransactions(role);
        },
      });

      if (window.lucide) window.lucide.createIcons();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async downloadReceipt(txId, code) {
    try {
      await LV.downloadAuthenticatedFile(`/payments/transactions/${txId}/receipt`, `Receipt-${code}.pdf`);
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async reverseTx(txId, code) {
    let reason = '';
    if (window.Swal) {
      const res = await Swal.fire({
        title: `Reverse ${code}?`,
        input: 'text',
        inputLabel: 'Enter audit reason for reversal (transactions are never deleted)',
        inputPlaceholder: 'e.g., Duplicate UPI entry',
        showCancelButton: true,
        confirmButtonColor: '#DC2626',
        confirmButtonText: 'Post Reversal Entry',
      });
      if (!res.isConfirmed) return;
      reason = res.value || '';
    } else {
      reason = window.prompt(`Reason for reversing ${code}:`) || '';
    }
    if (reason.trim().length < 5) {
      LV.toast('Reversal reason must be at least 5 characters.', 'warning');
      return;
    }
    try {
      const res = await LV.request(`/payments/${txId}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      LV.toast(res.message, 'success');
      this.loadTransactions('admin');
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },
};

window.LVPayments = LVPayments;
