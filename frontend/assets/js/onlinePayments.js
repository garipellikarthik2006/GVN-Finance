/**
 * LoanVault Online Payment Checkout & AutoPay Mandate UI Module
 * Supports Razorpay Checkout (when RAZORPAY_KEY_ID is set) + Built-in Sandbox Checkout Modal.
 */
const LVOnlinePay = {
  ensureCheckoutModal() {
    let modal = document.getElementById('lvOnlineCheckoutModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'lvOnlineCheckoutModal';
    modal.className = 'modal-backdrop';
    modal.style.zIndex = '2100';
    modal.innerHTML = `
      <div class="modal-dialog">
        <div class="modal-header">
          <div>
            <h3>GVN Finance Online Payment</h3>
            <div class="text-muted" style="font-size:12px;" id="lvCoSubtitle">Secure Gateway Checkout</div>
          </div>
          <button type="button" class="btn btn-ghost btn-icon" id="lvCoCloseBtn">&times;</button>
        </div>
        <div class="modal-body" id="lvCoBody"></div>
      </div>
    `;
    document.body.appendChild(modal);
    document.getElementById('lvCoCloseBtn').addEventListener('click', () => modal.classList.remove('open'));
    return modal;
  },

  _rzpScriptPromise: null,

  loadRazorpayScript() {
    if (window.Razorpay) return Promise.resolve(true);
    if (this._rzpScriptPromise) return this._rzpScriptPromise;
    this._rzpScriptPromise = new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => {
        this._rzpScriptPromise = null;
        resolve(false);
      };
      document.head.appendChild(s);
    });
    return this._rzpScriptPromise;
  },

  /**
   * Open checkout to pay a loan / schedule online (Borrower -> Admin).
   */
  async openCheckout({ loanId, scheduleId = null, amount, loanCode = '', paymentChannel = 'upi', onSuccess = null }) {
    try {
      const data = await LV.request('/payments/online/create-order', {
        method: 'POST',
        body: JSON.stringify({
          loan_id: Number(loanId),
          schedule_id: scheduleId ? Number(scheduleId) : null,
          amount: Number(amount),
          payment_channel: paymentChannel,
        }),
      });
      const order = data.order;

      // Live Razorpay Checkout (UPI, NetBanking, Cards, Wallets) when RAZORPAY_KEY_ID is configured
      if (order.gateway_provider === 'razorpay') {
        const loaded = await this.loadRazorpayScript();
        if (!loaded || !window.Razorpay) {
          throw new Error('Could not load Razorpay Checkout script. Check your internet connection or browser blockers.');
        }
        const cleanContact = String(order.borrower?.mobile || '').replace(/[^\d+]/g, '');
        const rzp = new window.Razorpay({
          key: order.key_id,
          amount: order.amount_paise,
          currency: order.currency || 'INR',
          name: 'GVN Finance',
          description: `Repayment for ${order.loan_code || loanCode}`.slice(0, 250),
          order_id: order.gateway_order_id,
          prefill: {
            name: order.borrower?.name || '',
            email: order.borrower?.email || '',
            ...(cleanContact ? { contact: cleanContact } : {}),
          },
          theme: { color: '#315CFD' },
          handler: async (response) => {
            try {
              const verifyRes = await LV.request('/payments/online/verify', {
                method: 'POST',
                body: JSON.stringify({
                  gateway_order_id: order.gateway_order_id,
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_signature: response.razorpay_signature,
                  payment_channel: paymentChannel,
                }),
              });
              LV.toast(verifyRes.message || 'Razorpay payment verified and recorded!', 'success');
              if (onSuccess) await onSuccess();
            } catch (err) {
              LV.toast(err.message || 'Razorpay payment verification failed.', 'error');
            }
          },
          modal: {
            ondismiss: () => {
              LV.toast('Razorpay payment cancelled.', 'warning');
            },
          },
        });
        rzp.on('payment.failed', (resp) => {
          LV.toast(resp?.error?.description || 'Razorpay payment failed.', 'error');
        });
        rzp.open();
        return;
      }

      // Sandbox / Development Interactive Checkout Modal
      const modal = this.ensureCheckoutModal();
      document.getElementById('lvCoSubtitle').textContent = `Order ${order.order_code} • ${order.loan_code || loanCode}`;
      const body = document.getElementById('lvCoBody');

      body.innerHTML = `
        <div class="card mb-4" style="padding:16px;background:var(--navy);color:#fff;">
          <div style="font-size:12px;color:#94A3B8;">Amount Payable to Lender</div>
          <div style="font-size:28px;font-weight:800;margin-top:4px;font-variant-numeric:tabular-nums;">${LV.formatINR(order.amount)}</div>
          <div style="font-size:12px;color:#93C5FD;margin-top:4px;">Gateway Mode: Secure Sandbox Checkout (Order ${LV.escapeHtml(order.gateway_order_id)})</div>
        </div>

        <form id="lvSandboxPayForm">
          <div class="form-group mb-3">
            <label class="form-label">Select Payment Method</label>
            <select name="payment_channel" class="form-select" id="lvCoChannel">
              <option value="upi">UPI (GPay / PhonePe / Paytm / BHIM)</option>
              <option value="netbanking">NetBanking (HDFC / SBI / ICICI / Axis)</option>
              <option value="card">Debit / Credit Card</option>
              <option value="wallet">Digital Wallet</option>
            </select>
          </div>
          <div class="form-group mb-4">
            <label class="form-label" id="lvCoDetailLabel">Enter UPI ID / Reference</label>
            <input type="text" name="channel_ref" class="form-control" value="borrower@okaxis" required />
          </div>
          <button type="submit" class="btn btn-success btn-lg" style="width:100%;">
            Pay ${LV.formatINR(order.amount)} Now
          </button>
        </form>
      `;

      document.getElementById('lvCoChannel').addEventListener('change', (e) => {
        const lbl = document.getElementById('lvCoDetailLabel');
        const inp = document.querySelector('#lvSandboxPayForm [name="channel_ref"]');
        if (e.target.value === 'upi') { lbl.textContent = 'Enter UPI ID'; inp.value = 'borrower@okaxis'; }
        else if (e.target.value === 'card') { lbl.textContent = 'Card Last 4 Digits'; inp.value = '4242'; }
        else { lbl.textContent = 'Bank / Wallet Name'; inp.value = 'HDFC Bank'; }
      });

      document.getElementById('lvSandboxPayForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button[type="submit"]');
        btn.disabled = true;
        btn.textContent = 'Verifying Payment...';
        try {
          const res = await LV.request('/payments/online/verify', {
            method: 'POST',
            body: JSON.stringify({
              gateway_order_id: order.gateway_order_id,
              sandbox_token: order.sandbox_token,
              payment_channel: e.target.payment_channel.value,
            }),
          });
          LV.toast(res.message, 'success');
          modal.classList.remove('open');
          if (onSuccess) await onSuccess();
        } catch (err) {
          LV.toast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = `Pay ${LV.formatINR(order.amount)} Now`;
        }
      });

      modal.classList.add('open');
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  /**
   * Open Razorpay Checkout (or Sandbox Checkout) for Lender -> Customer disbursement when approving/activating a loan.
   */
  async openDisbursementCheckout({
    borrowerId,
    principalAmount,
    applicationId = null,
    loanId = null,
    bankAccountHolder = '',
    bankAccountNumber = '',
    bankIfsc = '',
    bankName = '',
    onVerified,
    onCancel = null,
  }) {
    try {
      const data = await LV.request('/loans/disbursement/create-order', {
        method: 'POST',
        body: JSON.stringify({
          borrower_id: Number(borrowerId),
          principal_amount: Number(principalAmount),
          application_id: applicationId ? Number(applicationId) : null,
          loan_id: loanId ? Number(loanId) : null,
          bank_account_holder: bankAccountHolder,
          bank_account_number: bankAccountNumber,
          bank_ifsc: bankIfsc,
          bank_name: bankName,
        }),
      });
      const order = data.order;

      if (order.provider === 'razorpay') {
        const loaded = await this.loadRazorpayScript();
        if (!loaded || !window.Razorpay) {
          throw new Error('Could not load Razorpay Checkout script. Check your internet connection or browser blockers.');
        }
        const cleanContact = String(order.lender?.phone || '').replace(/[^\d+]/g, '');
        const rzp = new window.Razorpay({
          key: order.key_id,
          amount: order.amount_paise,
          currency: order.currency || 'INR',
          name: 'GVN Finance Lender Payout',
          description: `Disburse ${LV.formatINR(order.amount)} to ${order.borrower?.name || 'Borrower'} (${order.destination_label || ''})`.slice(0, 250),
          order_id: order.gateway_order_id,
          prefill: {
            name: order.lender?.name || 'GVN Finance Owner',
            email: order.lender?.email || '',
            ...(cleanContact ? { contact: cleanContact } : {}),
          },
          theme: { color: '#16A34A' },
          handler: async (response) => {
            try {
              await onVerified({
                gateway_provider: 'razorpay',
                gateway_order_id: order.gateway_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              });
            } catch (err) {
              LV.toast(err.message || 'Disbursement verification failed.', 'error');
              if (onCancel) onCancel();
            }
          },
          modal: {
            ondismiss: () => {
              LV.toast('Razorpay payment cancelled. Loan was not disbursed.', 'warning');
              if (onCancel) onCancel();
            },
          },
        });
        rzp.on('payment.failed', (resp) => {
          LV.toast(resp?.error?.description || 'Razorpay payment failed.', 'error');
          if (onCancel) onCancel();
        });
        rzp.open();
        return;
      }

      // Sandbox Fallback Checkout Modal for Lender Payout
      const modal = this.ensureCheckoutModal();
      document.getElementById('lvCoSubtitle').textContent = `Disbursement to ${order.borrower?.name} • ${order.destination_label}`;
      const body = document.getElementById('lvCoBody');
      body.innerHTML = `
        <div class="card mb-4" style="padding:16px;background:var(--navy);color:#fff;">
          <div style="font-size:12px;color:#94A3B8;">Sending Principal to Customer</div>
          <div style="font-size:28px;font-weight:800;margin-top:4px;font-variant-numeric:tabular-nums;">${LV.formatINR(order.amount)}</div>
          <div style="font-size:12px;color:#4ADE80;margin-top:4px;">Destination: ${LV.escapeHtml(order.destination_label)}</div>
        </div>
        <form id="lvSandboxDisbForm">
          <div class="form-group mb-4">
            <label class="form-label">Pay via Gateway Channel</label>
            <select name="payment_channel" class="form-select">
              <option value="netbanking">NetBanking / IMPS</option>
              <option value="upi">UPI</option>
              <option value="card">Debit / Credit Card</option>
            </select>
          </div>
          <button type="submit" class="btn btn-success btn-lg" style="width:100%;">
            Pay &amp; Send ${LV.formatINR(order.amount)} Now
          </button>
        </form>
      `;
      document.getElementById('lvSandboxDisbForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          modal.classList.remove('open');
          await onVerified({
            gateway_provider: 'sandbox',
            gateway_order_id: order.gateway_order_id,
            sandbox_token: order.sandbox_token,
          });
        } catch (err) {
          LV.toast(err.message, 'error');
        } finally {
          btn.disabled = false;
        }
      });
      modal.classList.add('open');
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  /**
   * Render & manage Borrower AutoPay e-Mandate widget inside any target container.
   */
  async renderAutoPayWidget(containerId, { onUpdated = null } = {}) {
    const container = document.getElementById(containerId);
    if (!container) return;

    try {
      const data = await LV.request('/payments/autopay');
      const m = data.active_mandate;

      container.innerHTML = `
        <div class="card mb-4">
          <div class="card-header">
            <div>
              <div class="card-title">AutoPay Mandate (e-Mandate / UPI AutoPay)</div>
              <div class="card-subtitle">Required by the lender before sending online loan payouts to new/unknown borrowers</div>
            </div>
            ${m ? LV.badge('Active') : '<span class="badge badge-warning">Not Authorized</span>'}
          </div>
          <div class="card-body">
            ${m ? `
              <div class="card mb-3" style="padding:14px;background:var(--success-bg);border-color:var(--success);">
                <div class="flex justify-between items-center" style="flex-wrap:wrap;gap:10px;">
                  <div>
                    <strong style="color:var(--success);">Active Mandate: ${LV.escapeHtml(m.mandate_code)}</strong>
                    <div style="font-size:13px;margin-top:4px;">
                      Channel: <strong>${LV.escapeHtml(m.provider.replace(/_/g, ' ').toUpperCase())}</strong> •
                      ${m.upi_id ? `UPI: <strong>${LV.escapeHtml(m.upi_id)}</strong>` : `Bank A/C ****${LV.escapeHtml(m.bank_account_last4)} (${LV.escapeHtml(m.bank_ifsc)})`} •
                      Limit: <strong>${LV.formatINR(m.max_debit_amount)}</strong>
                    </div>
                  </div>
                  <button type="button" class="btn btn-outline btn-sm text-danger" id="lvRevokeMandateBtn">Revoke Mandate</button>
                </div>
              </div>
            ` : `
              <div class="card mb-3" style="padding:12px 14px;background:var(--warning-bg);border-color:var(--warning);font-size:13px;">
                Authorize UPI AutoPay or Bank e-Mandate below so the lender can verify your repayment channel and disburse loan funds online.
              </div>
            `}

            <form id="lvAutoPayForm" class="form-grid-3">
              <div class="form-group">
                <label class="form-label">AutoPay Method</label>
                <select name="provider" class="form-select" id="lvApProvider">
                  <option value="upi_autopay">UPI AutoPay</option>
                  <option value="razorpay_emandate">Bank e-Mandate (NetBanking / Debit)</option>
                  <option value="bank_nach">NACH Bank Mandate</option>
                </select>
              </div>
              <div class="form-group" id="lvApUpiGroup">
                <label class="form-label">UPI ID <span class="req">*</span></label>
                <input type="text" name="upi_id" class="form-control" placeholder="yourname@okaxis" />
              </div>
              <div class="form-group hidden" id="lvApBankAccGroup">
                <label class="form-label">Bank Account Number <span class="req">*</span></label>
                <input type="text" name="bank_account_number" class="form-control" placeholder="Account number" />
              </div>
              <div class="form-group hidden" id="lvApBankIfscGroup">
                <label class="form-label">Bank IFSC <span class="req">*</span></label>
                <input type="text" name="bank_ifsc" class="form-control" placeholder="HDFC0001234" />
              </div>
              <div class="form-group">
                <label class="form-label">Max Auto-Debit Limit (₹)</label>
                <input type="number" name="max_debit_amount" class="form-control" value="50000" min="500" step="500" required />
              </div>
              <div class="form-full">
                <button type="submit" class="btn btn-primary">${m ? 'Replace / Update AutoPay Mandate' : 'Authorize AutoPay Mandate'}</button>
              </div>
            </form>
          </div>
        </div>
      `;

      const providerSel = document.getElementById('lvApProvider');
      const toggleFields = () => {
        const isUpi = providerSel.value === 'upi_autopay';
        document.getElementById('lvApUpiGroup').classList.toggle('hidden', !isUpi);
        document.getElementById('lvApBankAccGroup').classList.toggle('hidden', isUpi);
        document.getElementById('lvApBankIfscGroup').classList.toggle('hidden', isUpi);
      };
      providerSel.addEventListener('change', toggleFields);

      document.getElementById('lvRevokeMandateBtn')?.addEventListener('click', async () => {
        const ok = await LV.confirmDialog({
          title: 'Revoke AutoPay Mandate?',
          text: 'The lender may require an active AutoPay mandate for future online disbursements.',
          confirmText: 'Revoke',
          danger: true,
        });
        if (!ok) return;
        await LV.request(`/payments/autopay/${m.id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'Revoked' }),
        });
        LV.toast('AutoPay mandate revoked.', 'success');
        await this.renderAutoPayWidget(containerId, { onUpdated });
        if (onUpdated) onUpdated();
      });

      document.getElementById('lvAutoPayForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        const btn = f.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          const res = await LV.request('/payments/autopay/authorize', {
            method: 'POST',
            body: JSON.stringify({
              provider: f.provider.value,
              upi_id: f.upi_id?.value?.trim(),
              bank_account_number: f.bank_account_number?.value?.trim(),
              bank_ifsc: f.bank_ifsc?.value?.trim(),
              max_debit_amount: Number(f.max_debit_amount.value),
            }),
          });
          LV.toast(res.message, 'success');
          await this.renderAutoPayWidget(containerId, { onUpdated });
          if (onUpdated) onUpdated();
        } catch (err) {
          LV.toast(err.message, 'error');
        } finally {
          btn.disabled = false;
        }
      });
    } catch (err) {
      container.innerHTML = `<div class="text-danger">${LV.escapeHtml(err.message)}</div>`;
    }
  },

  /**
   * Render Borrower Direct Online Payment Panel (UPI / NetBanking / Cards / Wallets via Razorpay or Sandbox).
   */
  async renderBorrowerPayOnlineWidget(containerId, { onSuccess = null } = {}) {
    const container = document.getElementById(containerId);
    if (!container) return;

    try {
      const [gwRes, dashRes] = await Promise.all([
        LV.request('/payments/gateway-status'),
        LV.request('/reports/borrower-dashboard'),
      ]);
      const gw = gwRes.gateway;
      const activeLoans = (dashRes.active_loans || []).filter((l) => ['Active', 'Overdue'].includes(l.status));
      const schedules = dashRes.upcoming_schedules || [];
      const isRazorpay = gw.mode === 'razorpay';

      container.innerHTML = `
        <div class="card mb-4">
          <div class="card-header">
            <div>
              <div class="card-title">Pay Loan Online (${isRazorpay ? 'Razorpay Checkout' : 'Online Payment Gateway'})</div>
              <div class="card-subtitle">Send repayments directly to the lender via UPI, NetBanking, Debit/Credit Card, or Wallet</div>
            </div>
            <span class="badge ${isRazorpay ? 'badge-success' : 'badge-primary'}">${isRazorpay ? 'Razorpay Connected' : 'Sandbox Gateway'}</span>
          </div>
          <div class="card-body">
            ${activeLoans.length === 0 ? `
              <div class="text-muted" style="font-size:13.5px;">
                You do not have an Active or Overdue loan yet. Once the lender approves and activates your loan request, you can pay installments or settle online here via <strong>UPI, NetBanking, Cards, and Wallets</strong>.
              </div>
            ` : `
              <form id="lvBorrowerDirectPayForm" class="form-grid-3">
                <div class="form-group">
                  <label class="form-label">Select Loan</label>
                  <select name="loan_id" id="lvDirectPayLoan" class="form-select" required>
                    ${activeLoans.map((l) => {
                      const out = Number(l.principal_outstanding) + Number(l.interest_outstanding);
                      return `<option value="${l.id}" data-code="${LV.escapeHtml(l.loan_code)}" data-out="${out}">${LV.escapeHtml(l.loan_code)} (Out: ${LV.formatINR(out)})</option>`;
                    }).join('')}
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label">Installment / Custom</label>
                  <select name="schedule_id" id="lvDirectPaySchedule" class="form-select">
                    <option value="">Custom / Next Due Amount</option>
                    ${schedules.map((s) => `<option value="${s.id}" data-loan="${s.loan_id}" data-amt="${s.remaining_due}">${LV.escapeHtml(s.loan_code)} #${s.installment_number} (${LV.formatDate(s.due_date)}) — ${LV.formatINR(s.remaining_due)}</option>`).join('')}
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label">Amount to Pay (₹)</label>
                  <input type="number" name="amount" id="lvDirectPayAmount" class="form-control" min="1" step="0.01" value="${schedules[0]?.remaining_due || (Number(activeLoans[0].principal_outstanding) + Number(activeLoans[0].interest_outstanding))}" required />
                </div>
                <div class="form-group form-full">
                  <label class="form-label">Choose Payment Method</label>
                  <div class="choice-grid">
                    <label class="choice-card selected" data-pay-method="upi">
                      <input type="radio" name="payment_channel" value="upi" checked class="hidden" />
                      <strong>UPI</strong>
                      <span>GPay / PhonePe / Paytm</span>
                    </label>
                    <label class="choice-card" data-pay-method="netbanking">
                      <input type="radio" name="payment_channel" value="netbanking" class="hidden" />
                      <strong>NetBanking</strong>
                      <span>SBI / HDFC / ICICI / Axis</span>
                    </label>
                    <label class="choice-card" data-pay-method="card">
                      <input type="radio" name="payment_channel" value="card" class="hidden" />
                      <strong>Card</strong>
                      <span>Visa / Mastercard / RuPay</span>
                    </label>
                    <label class="choice-card" data-pay-method="wallet">
                      <input type="radio" name="payment_channel" value="wallet" class="hidden" />
                      <strong>Wallet</strong>
                      <span>Amazon / Paytm / PhonePe</span>
                    </label>
                  </div>
                </div>
                <div class="form-full">
                  <button type="submit" class="btn btn-primary btn-lg">
                    ${isRazorpay ? 'Pay Now with Razorpay' : 'Pay Online Now'}
                  </button>
                </div>
              </form>
            `}
          </div>
        </div>
      `;

      const form = document.getElementById('lvBorrowerDirectPayForm');
      if (!form) return;

      form.querySelectorAll('[data-pay-method]').forEach((card) => {
        card.addEventListener('click', () => {
          form.querySelectorAll('[data-pay-method]').forEach((c) => c.classList.remove('selected'));
          card.classList.add('selected');
          card.querySelector('input').checked = true;
        });
      });

      const schSel = document.getElementById('lvDirectPaySchedule');
      const loanSel = document.getElementById('lvDirectPayLoan');
      const amtInput = document.getElementById('lvDirectPayAmount');

      schSel?.addEventListener('change', () => {
        const opt = schSel.selectedOptions[0];
        const amt = opt?.getAttribute('data-amt');
        const lId = opt?.getAttribute('data-loan');
        if (lId) loanSel.value = lId;
        if (amt) amtInput.value = amt;
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const loanOpt = loanSel.selectedOptions[0];
        const channel = form.querySelector('input[name="payment_channel"]:checked')?.value || 'upi';
        await this.openCheckout({
          loanId: Number(loanSel.value),
          scheduleId: schSel.value ? Number(schSel.value) : null,
          amount: Number(amtInput.value),
          loanCode: loanOpt?.getAttribute('data-code') || '',
          paymentChannel: channel,
          onSuccess: async () => {
            await this.renderBorrowerPayOnlineWidget(containerId, { onSuccess });
            if (onSuccess) await onSuccess();
          },
        });
      });
    } catch (err) {
      container.innerHTML = `<div class="text-danger">${LV.escapeHtml(err.message)}</div>`;
    }
  },
};

window.LVOnlinePay = LVOnlinePay;
