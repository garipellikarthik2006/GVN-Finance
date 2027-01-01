async function loadRecovery() {
  try {
    const res = await LV.request('/recovery/overview');
    const s = res.summary || {};
    document.getElementById('recoveryKpis').innerHTML = `
      <div class="card kpi-card"><div class="kpi-label">Overdue Loans</div><div class="kpi-value ${s.overdue_loans > 0 ? 'text-danger' : ''}">${s.overdue_loans || 0}</div></div>
      <div class="card kpi-card"><div class="kpi-label">Total Exposure At Risk</div><div class="kpi-value font-mono">${LV.formatINR(s.total_at_risk || 0)}</div></div>
      <div class="card kpi-card"><div class="kpi-label">Penalties Applied</div><div class="kpi-value font-mono">${LV.formatINR(s.total_penalties || 0)}</div></div>
      <div class="card kpi-card"><div class="kpi-label">Legal Demand Notices</div><div class="kpi-value">${s.legal_notices_issued || 0}</div></div>
    `;

    const loansBody = document.getElementById('recoveryLoansBody');
    const loans = res.loans || [];
    if (!loans.length) {
      loansBody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:24px;" class="text-muted">No overdue loans in recovery queue.</td></tr>';
    } else {
      loansBody.innerHTML = loans.map((l) => `
        <tr>
          <td><strong>${LV.escapeHtml(l.loan_code)}</strong><div class="text-muted" style="font-size:12px;">${LV.escapeHtml(l.borrower_name)} • ${LV.escapeHtml(l.borrower_mobile)}</div></td>
          <td>${l.oldest_overdue_date ? LV.formatDate(l.oldest_overdue_date) : '—'}<div class="text-muted" style="font-size:11.5px;">${l.overdue_count} overdue • ${l.guarantor_count} guarantor(s)</div></td>
          <td class="font-mono">${LV.formatINR(Number(l.principal_outstanding) + Number(l.interest_outstanding))}</td>
          <td class="font-mono">${LV.formatINR(l.total_penalty_charged || 0)}</td>
          <td><span class="badge badge-warning">${LV.escapeHtml(String(l.recovery_stage || 'none').replace(/_/g, ' '))}</span></td>
          <td>
            <div class="flex gap-2" style="flex-wrap:wrap;">
              <button type="button" class="btn btn-outline btn-sm" data-rec-action="penalty" data-loan-id="${l.id}" data-loan-code="${LV.escapeHtml(l.loan_code)}">Penalty</button>
              <button type="button" class="btn btn-warning btn-sm" data-rec-action="notice" data-loan-id="${l.id}" data-loan-code="${LV.escapeHtml(l.loan_code)}">Send Notice</button>
              <button type="button" class="btn btn-danger btn-sm" data-rec-action="pdf" data-loan-id="${l.id}" data-loan-code="${LV.escapeHtml(l.loan_code)}">Legal PDF</button>
            </div>
          </td>
        </tr>
      `).join('');
    }

    const actBody = document.getElementById('recoveryActionsBody');
    const actions = res.actions || [];
    actBody.innerHTML = actions.length
      ? actions.map((a) => `
          <tr>
            <td style="font-size:12px;">${LV.formatDateTime(a.created_at)}</td>
            <td><strong>${LV.escapeHtml(a.loan_code)}</strong><div class="text-muted" style="font-size:11.5px;">${LV.escapeHtml(a.borrower_name)}</div></td>
            <td><span class="badge badge-info">${LV.escapeHtml(String(a.stage).replace(/_/g, ' '))}</span></td>
            <td class="font-mono">${Number(a.penalty_amount) > 0 ? LV.formatINR(a.penalty_amount) : LV.escapeHtml(a.notice_reference || '—')}</td>
            <td style="font-size:12.5px;">${LV.escapeHtml(a.notes || '—')}</td>
          </tr>
        `).join('')
      : '<tr><td colspan="5" style="text-align:center;padding:20px;" class="text-muted">No recovery actions logged yet.</td></tr>';
  } catch (err) {
    LV.toast(err.message, 'error');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  LV.renderShell({
    role: 'admin',
    activeKey: 'recovery',
    title: 'Lawful Recovery Center',
    subtitle: 'Documented penalties, guarantor notices & 15-day Legal Demand Notice PDFs',
  });
  document.getElementById('refreshRecoveryBtn')?.addEventListener('click', loadRecovery);
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-rec-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-rec-action');
    const loanId = Number(btn.getAttribute('data-loan-id'));
    const code = btn.getAttribute('data-loan-code') || 'loan';

    if (action === 'pdf') {
      LV.downloadAuthenticatedFile(`/recovery/loans/${loanId}/legal-notice.pdf`, `Legal-Demand-Notice-${code}.pdf`).catch((err) => LV.toast(err.message, 'error'));
    } else if (action === 'penalty') {
      const amtStr = window.prompt(`Enter late payment penalty amount (₹) for ${code}:`);
      const amount = Number(amtStr);
      if (!amtStr || !Number.isFinite(amount) || amount <= 0) return;
      try {
        const r = await LV.request(`/recovery/loans/${loanId}/penalty`, {
          method: 'POST',
          body: JSON.stringify({ penalty_amount: amount, notes: 'Overdue late payment penalty per agreement' }),
        });
        LV.toast(r.message, 'success');
        loadRecovery();
      } catch (err) { LV.toast(err.message, 'error'); }
    } else if (action === 'notice') {
      const stage = window.prompt('Enter notice stage (overdue_notice, legal_demand_notice, guarantor_notice, escalated_arbitration):', 'legal_demand_notice');
      if (!stage) return;
      try {
        const r = await LV.request(`/recovery/loans/${loanId}/notice`, {
          method: 'POST',
          body: JSON.stringify({ stage: stage.trim(), notes: 'Issued via Recovery Center' }),
        });
        LV.toast(r.message, 'success');
        loadRecovery();
      } catch (err) { LV.toast(err.message, 'error'); }
    }
  });
  loadRecovery();
});
