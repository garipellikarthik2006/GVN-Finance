/**
 * Admin Borrowers Directory & Detailed Borrower Profile Modal (with Risk Assessment)
 */
const LVBorrowers = {
  rows: [],
  sortKey: 'created_at',
  sortAsc: false,
  pagination: { limit: 25, offset: 0, total: 0 },

  async init() {
    LV.renderShell({
      role: 'admin',
      activeKey: 'borrowers',
      title: 'Borrowers Directory',
      subtitle: 'Manage borrower profiles, loan exposure, KYC status & risk scores',
    });

    const searchInput = document.getElementById('borrowerSearch');
    const statusFilter = document.getElementById('borrowerStatusFilter');

    const resetAndLoad = () => {
      this.pagination.offset = 0;
      this.load();
    };
    searchInput?.addEventListener('input', LV.debounce(resetAndLoad, 300));
    statusFilter?.addEventListener('change', resetAndLoad);

    document.querySelectorAll('[data-sort]').forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.getAttribute('data-sort');
        if (this.sortKey === key) this.sortAsc = !this.sortAsc;
        else { this.sortKey = key; this.sortAsc = true; }
        this.pagination.offset = 0;
        this.load();
      });
    });

    document.getElementById('closeProfileModal')?.addEventListener('click', () => {
      document.getElementById('borrowerProfileModal')?.classList.remove('open');
    });

    await this.load();
  },

  async load() {
    const search = document.getElementById('borrowerSearch')?.value.trim() || '';
    const status = document.getElementById('borrowerStatusFilter')?.value || '';
    const { limit, offset } = this.pagination;
    try {
      const qs = new URLSearchParams({
        search,
        status,
        sort_by: this.sortKey,
        sort_dir: this.sortAsc ? 'ASC' : 'DESC',
        limit: String(limit),
        offset: String(offset),
      });
      const data = await LV.request(`/borrowers?${qs.toString()}`);
      this.rows = data.rows || [];
      this.pagination.total = Number(data.total ?? this.rows.length);

      if (this.pagination.offset > 0 && this.rows.length === 0 && this.pagination.total > 0) {
        this.pagination.offset = Math.max(0, Math.floor((this.pagination.total - 1) / this.pagination.limit) * this.pagination.limit);
        return this.load();
      }

      this.renderTable();
      LV.renderPagination('borrowersPagination', {
        total: this.pagination.total,
        limit: this.pagination.limit,
        offset: this.pagination.offset,
        noun: 'borrowers',
        onPageChange: (nextOffset) => {
          this.pagination.offset = nextOffset;
          this.load();
        },
        onLimitChange: (nextLimit) => {
          this.pagination.limit = nextLimit;
          this.pagination.offset = 0;
          this.load();
        },
      });
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  renderTable() {
    const body = document.getElementById('borrowersTableBody');
    if (!body) return;

    const sorted = this.rows;

    if (sorted.length === 0) {
      body.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:30px;" class="text-muted">No borrowers found.</td></tr>';
      return;
    }

    body.innerHTML = sorted.map((b) => {
      const faceThumb = b.has_face_photo
        ? `<img src="/api/borrowers/${b.id}/face-photo" alt="" style="width:36px;height:36px;border-radius:50%;object-fit:cover;border:1.5px solid var(--success);flex-shrink:0;" />`
        : `<div class="user-avatar" style="width:36px;height:36px;font-size:12px;">${LV.escapeHtml((b.full_name || 'B').slice(0, 2).toUpperCase())}</div>`;
      return `
      <tr>
        <td>
          <div class="flex items-center gap-2">
            ${faceThumb}
            <div>
              <div class="text-strong">${LV.escapeHtml(b.full_name)} ${b.face_scan_verified ? '<span class="badge badge-success" style="font-size:10px;">Face ID</span>' : ''}</div>
              <div class="text-muted" style="font-size:12px;">${LV.escapeHtml(b.borrower_code)} • ${LV.escapeHtml(b.occupation)}</div>
            </div>
          </div>
        </td>
        <td>
          <div>${LV.escapeHtml(b.mobile)}</div>
          <div class="text-muted" style="font-size:12px;">${LV.escapeHtml(b.email)}</div>
        </td>
        <td class="font-mono">${LV.formatINR(b.monthly_income)}</td>
        <td class="text-strong">${b.active_loans_count}</td>
        <td class="font-mono text-strong">${LV.formatINR(Number(b.total_principal_outstanding) + Number(b.total_interest_outstanding))}</td>
        <td>${LV.badge(b.status)}</td>
        <td>
          <div class="flex gap-2">
            <button type="button" class="btn btn-outline btn-sm" data-brw-profile="${b.id}">View Profile</button>
            <a href="${LV.formatTelHref(b.mobile)}" class="btn btn-ghost btn-sm" title="Call"><i data-lucide="phone" width="14" height="14"></i></a>
            <button type="button" class="btn btn-danger btn-sm" title="Remove fake account" data-brw-remove="${b.id}"><i data-lucide="trash-2" width="14" height="14"></i></button>
          </div>
        </td>
      </tr>
    `;
    }).join('');
    body.querySelectorAll('[data-brw-profile]').forEach((btn) => {
      btn.addEventListener('click', () => this.openProfile(Number(btn.getAttribute('data-brw-profile'))));
    });
    body.querySelectorAll('[data-brw-remove]').forEach((btn) => {
      btn.addEventListener('click', () => this.confirmRemove(Number(btn.getAttribute('data-brw-remove'))));
    });

    if (window.lucide) window.lucide.createIcons();
  },

  async openProfile(id) {
    const modal = document.getElementById('borrowerProfileModal');
    const content = document.getElementById('borrowerProfileContent');
    if (!modal || !content) return;
    modal.classList.add('open');
    content.innerHTML = '<div class="skeleton skeleton-title"></div><div class="skeleton skeleton-text"></div><div class="skeleton skeleton-text"></div>';

    try {
      const data = await LV.request(`/borrowers/${id}`);
      const p = data.profile;
      const risk = data.risk_assessment;
      const s = data.summary;

      const faceUrl = p.has_face_photo
        ? `/api/borrowers/${p.id}/face-photo`
        : null;
      const faceMatchDetails = typeof p.face_match_details === 'object' && p.face_match_details
        ? p.face_match_details
        : (() => { try { return JSON.parse(p.face_match_details || 'null'); } catch { return null; } })();
      const faceScoreTxt = p.face_match_score !== null && p.face_match_score !== undefined ? `${Math.round(Number(p.face_match_score))}% similarity` : '';

      content.innerHTML = `
        <div class="flex justify-between items-center mb-4" style="flex-wrap:wrap;gap:12px;">
          <div class="flex items-center gap-3">
            ${faceUrl
              ? `<img src="${faceUrl}" alt="Customer Face Scan" style="width:76px;height:76px;border-radius:14px;object-fit:cover;border:2px solid var(--success);" />`
              : `<div style="width:76px;height:76px;border-radius:14px;background:var(--surface-alt);border:1px dashed var(--border-strong);display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--text-muted);text-align:center;">No Face Scan</div>`}
            <div>
              <h3 style="font-size:18px;">${LV.escapeHtml(p.full_name)} <span class="badge badge-neutral">${LV.escapeHtml(p.borrower_code)}</span> ${p.face_scan_verified ? '<span class="badge badge-success">Face Scanned</span>' : ''}</h3>
              <p class="text-muted" style="font-size:13px;">${LV.escapeHtml(p.occupation)} • Income: ${LV.formatINR(p.monthly_income)}/mo • ID: ${LV.escapeHtml(p.id_type.toUpperCase())} (${LV.escapeHtml(p.id_number)})</p>
            </div>
          </div>
          <div class="flex gap-2 items-center" style="flex-wrap:wrap;">
            ${risk ? LV.badge(risk.risk_level) : ''}
            <select class="form-select" style="width:auto;" id="brwProfileStatusSel" data-brw-id="${p.id}">
              <option value="active" ${p.status === 'active' ? 'selected' : ''}>Active</option>
              <option value="inactive" ${p.status === 'inactive' ? 'selected' : ''}>Inactive</option>
              <option value="blocked" ${p.status === 'blocked' ? 'selected' : ''}>Blocked</option>
            </select>
            <button type="button" class="btn btn-danger btn-sm" id="brwProfileRemoveBtn" data-brw-id="${p.id}">
              Remove Fake Account
            </button>
          </div>
        </div>

        <div class="card mb-4" style="padding:14px;background:var(--surface-alt);">
          <div class="flex justify-between items-center" style="flex-wrap:wrap;gap:10px;">
            <div>
              <div class="flex items-center gap-2" style="flex-wrap:wrap;">
                <strong>Server Biometric Selfie vs ID Card Match:</strong>
                ${LV.badge(p.face_match_status || 'Not Checked')}
                ${faceScoreTxt ? `<span class="badge badge-neutral font-mono">${LV.escapeHtml(faceScoreTxt)}</span>` : ''}
                ${faceMatchDetails?.distance !== null && faceMatchDetails?.distance !== undefined ? `<span class="text-muted font-mono" style="font-size:12px;">dist=${LV.escapeHtml(faceMatchDetails.distance)}</span>` : ''}
              </div>
              <div class="text-muted" style="font-size:12.5px;margin-top:4px;">
                ${LV.escapeHtml(faceMatchDetails?.reason || 'Click "Run Biometric ID Match" to compare the borrower selfie against their uploaded Aadhaar/PAN/ID card photo.')}
              </div>
            </div>
            ${p.has_face_photo ? `<button type="button" id="brwRunFaceMatchBtn" class="btn btn-primary btn-sm" data-brw-id="${p.id}">Run Biometric ID Match</button>` : ''}
          </div>
        </div>

        <div class="grid-3 mb-4">
          <div class="card" style="padding:14px;"><div class="text-muted" style="font-size:12px;">Active Loans</div><div class="text-strong" style="font-size:18px;">${s.active_loans_count}</div></div>
          <div class="card" style="padding:14px;"><div class="text-muted" style="font-size:12px;">Total Outstanding</div><div class="text-strong font-mono" style="font-size:18px;">${LV.formatINR(s.total_outstanding)}</div></div>
          <div class="card" style="padding:14px;"><div class="text-muted" style="font-size:12px;">Previous Settled</div><div class="text-strong" style="font-size:18px;">${s.previous_loans_count}</div></div>
        </div>

        ${risk ? `
          <div class="card mb-4" style="padding:14px;background:var(--surface-alt);">
            <div class="flex justify-between items-center mb-2">
              <strong>AI-Assisted Risk Assessment (Score: ${risk.score}/100)</strong>
              ${LV.badge(risk.risk_level)}
            </div>
            <ul style="margin:6px 0 6px 18px;padding:0;font-size:12.5px;display:grid;gap:4px;">
              ${risk.factors.map((f) => `<li><strong>${LV.escapeHtml(f.indicator)} (${f.points}):</strong> ${LV.escapeHtml(f.explanation)}</li>`).join('')}
            </ul>
            <div class="text-muted" style="font-size:11.5px;">${LV.escapeHtml(risk.disclaimer)}</div>
          </div>
        ` : ''}

        <div class="form-grid mb-4" style="font-size:13px;">
          <div><strong>Address:</strong> ${LV.escapeHtml(p.residential_address)}</div>
          <div><strong>Emergency Contact:</strong> ${LV.escapeHtml(p.emergency_contact_name)} (${LV.escapeHtml(p.emergency_contact_relation)}) — ${LV.escapeHtml(p.emergency_contact_phone)}</div>
        </div>

        <h4 style="font-size:14px;margin-bottom:8px;">Loans (${data.active_loans.length + data.previous_loans.length})</h4>
        <div class="table-responsive mb-4">
          <table class="data-table">
            <thead><tr><th>Loan ID</th><th>Principal</th><th>Rate</th><th>Outstanding</th><th>Status</th></tr></thead>
            <tbody>
              ${[...data.active_loans, ...data.previous_loans].map((l) => `
                <tr>
                  <td class="text-strong">${LV.escapeHtml(l.loan_code)}</td>
                  <td class="font-mono">${LV.formatINR(l.principal_amount)}</td>
                  <td>${l.interest_rate}%</td>
                  <td class="font-mono">${LV.formatINR(Number(l.principal_outstanding) + Number(l.interest_outstanding))}</td>
                  <td>${LV.badge(l.status)}</td>
                </tr>
              `).join('') || '<tr><td colspan="5" class="text-muted">No loans yet.</td></tr>'}
            </tbody>
          </table>
        </div>

        <h4 style="font-size:14px;margin-bottom:8px;">Collateral (${data.collaterals.length}) &amp; Documents (${data.documents.length})</h4>
        <p class="text-muted" style="font-size:12.5px;">
          ${data.collaterals.map((c) => `${LV.escapeHtml(c.title)} (${c.inspection_status})`).join(' • ') || 'No collateral recorded.'}
        </p>
      `;
      content.querySelector('#brwProfileStatusSel')?.addEventListener('change', (e) => {
        this.changeStatus(Number(e.currentTarget.getAttribute('data-brw-id')), e.currentTarget.value);
      });
      content.querySelector('#brwProfileRemoveBtn')?.addEventListener('click', (e) => {
        this.confirmRemove(Number(e.currentTarget.getAttribute('data-brw-id')), { closeProfile: true });
      });
      content.querySelector('#brwRunFaceMatchBtn')?.addEventListener('click', (e) => {
        this.runFaceMatch(Number(e.currentTarget.getAttribute('data-brw-id')));
      });
    } catch (err) {
      content.innerHTML = `<div class="text-danger">${LV.escapeHtml(err.message)}</div>`;
    }
  },

  async runFaceMatch(id) {
    const btn = document.getElementById('brwRunFaceMatchBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Comparing Faces...'; }
    try {
      const res = await LV.request(`/borrowers/${id}/face-match`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      LV.toast(res.message, res.face_match?.matched ? 'success' : 'warning');
      await this.openProfile(id);
      this.load();
    } catch (err) {
      LV.toast(err.message, 'error');
      if (btn) { btn.disabled = false; btn.textContent = 'Run Biometric ID Match'; }
    }
  },

  async changeStatus(id, status) {
    try {
      await LV.request(`/borrowers/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      LV.toast(`Borrower status updated to ${status}`, 'success');
      this.load();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async confirmRemove(id, { closeProfile = false } = {}) {
    const b = this.rows.find((r) => Number(r.id) === Number(id)) || { id, full_name: `Borrower #${id}`, borrower_code: '', email: '' };
    const safeName = LV.escapeHtml(b.full_name || `Borrower #${id}`);
    const safeCode = LV.escapeHtml(b.borrower_code || '');
    const safeEmail = LV.escapeHtml(b.email || '');
    const candidateIp = b.registration_ip || b.last_login_ip || '';
    const canBlockIp = Boolean(candidateIp && !['127.0.0.1', '::1', 'localhost'].includes(candidateIp));

    let reason = 'Fake / fraudulent borrower account';
    let blockIp = false;
    let addToBlacklist = true;

    if (window.Swal) {
      const res = await window.Swal.fire({
        title: 'Remove Fake User Account?',
        html: `
          <div style="text-align:left;font-size:13px;line-height:1.55;">
            <p style="margin:0 0 10px;">Permanently delete <strong>${safeName}</strong>${safeCode ? ` (${safeCode})` : ''}${safeEmail ? ` • ${safeEmail}` : ''} and their pending applications/KYC uploads.</p>
            <p class="text-muted" style="font-size:12px;margin:0 0 12px;">Accounts with existing loans or financial transactions cannot be deleted — set them to <strong>Blocked</strong> instead to protect accounting records.</p>
            <label style="display:block;font-weight:600;margin-bottom:4px;">Reason for removal (min 5 chars)</label>
            <input id="swalRemoveReason" class="swal2-input" style="margin:0 0 10px;width:100%;font-size:13px;" value="Fake / fraudulent identity" placeholder="e.g., Fake Aadhaar / impostor account" />
            <label style="display:flex;gap:8px;align-items:center;font-size:12.5px;cursor:pointer;margin-top:6px;"><input type="checkbox" id="swalAddBlacklist" checked /> <span>Also add Aadhaar/email/mobile/bank hash to defaulter blacklist</span></label>
            ${canBlockIp ? `<label style="display:flex;gap:8px;align-items:center;font-size:12.5px;cursor:pointer;margin-top:6px;"><input type="checkbox" id="swalBlockIp" checked /> <span>Also block IP <strong>${LV.escapeHtml(candidateIp)}</strong> from re-registering</span></label>` : ''}
          </div>
        `,
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#DC2626',
        confirmButtonText: 'Permanently Remove',
        cancelButtonText: 'Cancel',
        preConfirm: () => {
          const val = String(document.getElementById('swalRemoveReason')?.value || '').trim();
          if (val.length < 5) {
            window.Swal.showValidationMessage('Please enter a removal reason (at least 5 characters).');
            return false;
          }
          return {
            reason: val,
            block_ip: Boolean(document.getElementById('swalBlockIp')?.checked),
            add_to_blacklist: Boolean(document.getElementById('swalAddBlacklist')?.checked),
          };
        },
      });
      if (!res.isConfirmed || !res.value) return;
      reason = res.value.reason;
      blockIp = res.value.block_ip;
      addToBlacklist = res.value.add_to_blacklist;
    } else {
      const ok = window.confirm(`Permanently remove ${b.full_name} (${b.borrower_code}) as a fake account?`);
      if (!ok) return;
    }

    try {
      const res = await LV.request(`/borrowers/${id}`, {
        method: 'DELETE',
        body: JSON.stringify({ reason, block_ip: blockIp, add_to_blacklist: addToBlacklist }),
      });
      LV.toast(res.message, 'success');
      if (closeProfile) {
        document.getElementById('borrowerProfileModal')?.classList.remove('open');
      }
      this.load();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },
};

window.LVBorrowers = LVBorrowers;
