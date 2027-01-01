document.addEventListener('DOMContentLoaded', async () => {
  LV.initTheme();
  const infoEl = document.getElementById('grievanceOfficerInfo');
  try {
    const res = await fetch('/api/compliance/grievance-info');
    const data = await res.json();
    const go = data.grievance_officer || {};
    const reg = data.regulatory || {};
    infoEl.innerHTML = `
      <div><strong>Officer:</strong> ${LV.escapeHtml(go.name || '—')}</div>
      <div class="mt-1"><strong>Email:</strong> ${LV.escapeHtml(go.email || '—')}</div>
      <div class="mt-1"><strong>Phone:</strong> ${LV.escapeHtml(go.phone || '—')}</div>
      <div class="mt-1"><strong>SLA:</strong> ${LV.escapeHtml(go.response_sla || '')}</div>
      <div class="text-muted mt-2" style="font-size:12px;"><strong>Regulatory Disclosure:</strong> ${LV.escapeHtml(reg.license_status || '')}</div>
    `;
  } catch {
    infoEl.textContent = 'Unable to load contact details right now.';
  }

  document.getElementById('grievanceForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const btn = document.getElementById('submitGrievanceBtn');
    const out = document.getElementById('grievanceTicketResult');
    btn.disabled = true;
    try {
      const resp = await fetch('/api/compliance/grievances', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          full_name: form.full_name.value.trim(),
          email: form.email.value.trim(),
          mobile: form.mobile.value.trim(),
          category: form.category.value,
          description: form.description.value.trim(),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.message || 'Submission failed');
      out.classList.remove('hidden');
      out.innerHTML = `<strong>Ticket Created: ${LV.escapeHtml(data.ticket_code)}</strong><div class="text-muted mt-1" style="font-size:13px;">${LV.escapeHtml(data.message)}</div>`;
      form.reset();
      LV.toast(data.message, 'success');
    } catch (err) {
      LV.toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
});
