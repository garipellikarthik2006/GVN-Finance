/**
 * LoanVault Frontend Core API & UI Shell Helper
 * Pure Vanilla JS — zero frontend frameworks.
 */

const LV = {
  API_BASE: '/api',

  getToken() {
    // Session JWT lives exclusively in HttpOnly cookie (lv_session); never readable by JS.
    return '';
  },

  getUser() {
    try {
      const raw = localStorage.getItem('lv_user');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setSession(_token, user) {
    // Remove any legacy localStorage JWT from older versions
    localStorage.removeItem('lv_token');
    localStorage.setItem('lv_user', JSON.stringify(user));
  },

  clearSession() {
    localStorage.removeItem('lv_token');
    localStorage.removeItem('lv_user');
  },

  requireAuth(expectedRole = null) {
    const user = this.getUser();
    if (!user) {
      window.location.href = '/login.html';
      return null;
    }
    if (expectedRole && user.role !== expectedRole) {
      window.location.href = user.role === 'admin' ? '/admin/dashboard.html' : '/borrower/dashboard.html';
      return null;
    }
    return user;
  },

  async request(endpoint, options = {}) {
    const headers = { ...(options.headers || {}) };

    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (window.LVDeviceFingerprint && !headers['X-Device-Fingerprint']) {
      try {
        const fp = await window.LVDeviceFingerprint.get();
        if (fp) headers['X-Device-Fingerprint'] = fp;
      } catch { /* ignore */ }
    }

    const isHeavyEndpoint = /\/(verify-aadhaar|documents\/upload|face-match|rescan)/.test(endpoint);
    const timeoutMs = options.timeoutMs || (isHeavyEndpoint ? 90000 : 30000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res;
    try {
      res = await fetch(`${this.API_BASE}${endpoint}`, {
        credentials: 'include',
        ...options,
        headers,
        signal: controller.signal,
      });
    } catch (fetchErr) {
      if (fetchErr?.name === 'AbortError') {
        throw new Error(
          isHeavyEndpoint
            ? 'Verification took too long on the server. Please try again with a smaller, clearer Aadhaar image or PDF.'
            : 'Request timed out. Please check your connection and try again.'
        );
      }
      throw fetchErr;
    } finally {
      clearTimeout(timer);
    }

    const skipRefreshRedirect =
      Boolean(options.skipAuthRedirect) ||
      endpoint.startsWith('/auth/login') ||
      endpoint.startsWith('/auth/refresh') ||
      endpoint.startsWith('/auth/register') ||
      endpoint.startsWith('/auth/2fa/setup') ||
      endpoint.startsWith('/auth/2fa/disable');

    if (res.status === 401 && !skipRefreshRedirect && !options._retried) {
      // Attempt silent rotating HttpOnly refresh token exchange once
      try {
        const refreshRes = await fetch(`${this.API_BASE}/auth/refresh`, {
          method: 'POST',
          credentials: 'include',
        });
        if (refreshRes.ok) {
          return this.request(endpoint, { ...options, _retried: true });
        }
      } catch { /* fall through to login redirect */ }
      this.clearSession();
      window.location.href = '/login.html';
      throw new Error('Session expired. Please log in again.');
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = await res.json();
      if (!res.ok) {
        const err = new Error(data.message || 'Request failed');
        err.status = res.status;
        if (data.details) err.details = data.details;
        throw err;
      }
      return data;
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} error`);
    }
    return res;
  },

  formatINR(value) {
    const num = Number(value || 0);
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number.isFinite(num) ? num : 0);
  },

  formatDate(dateStr) {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return String(dateStr).slice(0, 10);
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  },

  formatDateTime(dateStr) {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return String(dateStr);
    return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  },

  escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  formatTelHref(phone) {
    const cleaned = String(phone ?? '').trim().replace(/(?!^\+)[^\d]/g, '');
    return cleaned ? `tel:${cleaned}` : '#';
  },

  badge(status) {
    const map = {
      Active: 'badge-success',
      Approved: 'badge-success',
      Verified: 'badge-success',
      Matched: 'badge-success',
      Paid: 'badge-success',
      Settled: 'badge-primary',
      'Low Risk': 'badge-success',
      Pending: 'badge-warning',
      'Under Review': 'badge-info',
      'Pending Activation': 'badge-info',
      'Due Today': 'badge-warning',
      'Needs Review': 'badge-warning',
      'No ID Face': 'badge-warning',
      Partial: 'badge-warning',
      'Medium Risk': 'badge-warning',
      'Additional Information Required': 'badge-warning',
      Inspected: 'badge-info',
      Upcoming: 'badge-neutral',
      'Not Checked': 'badge-neutral',
      Overdue: 'badge-danger',
      Rejected: 'badge-danger',
      Mismatch: 'badge-danger',
      Defaulted: 'badge-danger',
      'High Risk': 'badge-danger',
      blocked: 'badge-danger',
      active: 'badge-success',
      inactive: 'badge-neutral',
    };
    const cls = map[status] || 'badge-neutral';
    return `<span class="badge ${cls}">${this.escapeHtml(status)}</span>`;
  },

  debounce(fn, wait = 300) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  },

  renderPagination(containerOrId, { total = 0, limit = 50, offset = 0, onPageChange, onLimitChange, noun = 'records', pageSizes = [25, 50, 100, 200] } = {}) {
    const container = typeof containerOrId === 'string'
      ? document.getElementById(containerOrId)
      : containerOrId;
    if (!container) return;

    const safeTotal = Math.max(0, Number(total) || 0);
    const safeLimit = Math.max(1, Number(limit) || 50);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const totalPages = Math.max(1, Math.ceil(safeTotal / safeLimit));
    const currentPage = Math.min(totalPages, Math.floor(safeOffset / safeLimit) + 1);
    const start = safeTotal === 0 ? 0 : safeOffset + 1;
    const end = Math.min(safeTotal, safeOffset + safeLimit);

    const pages = [];
    if (totalPages <= 7) {
      for (let p = 1; p <= totalPages; p += 1) pages.push(p);
    } else {
      pages.push(1);
      if (currentPage > 3) pages.push('...');
      const winStart = Math.max(2, currentPage - 1);
      const winEnd = Math.min(totalPages - 1, currentPage + 1);
      for (let p = winStart; p <= winEnd; p += 1) pages.push(p);
      if (currentPage < totalPages - 2) pages.push('...');
      pages.push(totalPages);
    }

    const limitOptions = pageSizes.includes(safeLimit) ? pageSizes : [...pageSizes, safeLimit].sort((a, b) => a - b);

    container.classList.add('table-footer');
    container.style.flexWrap = 'wrap';
    container.style.gap = '12px';

    container.innerHTML = `
      <div>
        Showing <strong>${start}–${end}</strong> of <strong>${safeTotal}</strong> ${this.escapeHtml(noun)}
        <span class="text-muted" style="margin-left:8px;">(Page ${currentPage} of ${totalPages})</span>
      </div>
      <div class="pagination" style="flex-wrap:wrap;">
        ${onLimitChange ? `
          <label class="flex items-center gap-2" style="font-size:12px;margin-right:6px;">
            <span>Rows:</span>
            <select class="form-select" data-lv-page-limit style="width:auto;padding:5px 28px 5px 10px;font-size:12.5px;" aria-label="Rows per page">
              ${limitOptions.map((sz) => `<option value="${sz}" ${sz === safeLimit ? 'selected' : ''}>${sz}</option>`).join('')}
            </select>
          </label>
        ` : ''}
        <button type="button" class="btn btn-outline btn-sm" data-lv-page="${currentPage - 1}" ${currentPage <= 1 ? 'disabled' : ''}>Previous</button>
        ${pages.map((p) => (p === '...'
          ? '<span class="text-muted" style="padding:0 4px;">…</span>'
          : `<button type="button" class="btn ${p === currentPage ? 'btn-primary' : 'btn-outline'} btn-sm" data-lv-page="${p}" ${p === currentPage ? 'aria-current="page"' : ''}>${p}</button>`
        )).join('')}
        <button type="button" class="btn btn-outline btn-sm" data-lv-page="${currentPage + 1}" ${currentPage >= totalPages ? 'disabled' : ''}>Next</button>
      </div>
    `;

    container.querySelectorAll('[data-lv-page]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        const targetPage = Number(btn.getAttribute('data-lv-page'));
        if (!Number.isFinite(targetPage) || targetPage < 1 || targetPage > totalPages || targetPage === currentPage) return;
        onPageChange?.((targetPage - 1) * safeLimit);
      });
    });

    const limitSel = container.querySelector('[data-lv-page-limit]');
    if (limitSel && onLimitChange) {
      limitSel.addEventListener('change', () => {
        const nextLimit = Number(limitSel.value) || 50;
        onLimitChange(nextLimit);
      });
    }
  },

  toast(message, type = 'info') {
    let container = document.getElementById('lvToastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'lvToastContainer';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.innerHTML = `<div style="flex:1;font-size:13.5px;font-weight:500;">${this.escapeHtml(message)}</div>`;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateX(16px)';
      el.style.transition = 'all 180ms ease';
      setTimeout(() => el.remove(), 200);
    }, 3800);
  },

  async confirmDialog({ title, text, confirmText = 'Confirm', danger = false }) {
    if (window.Swal) {
      const res = await window.Swal.fire({
        title,
        text,
        icon: danger ? 'warning' : 'question',
        showCancelButton: true,
        confirmButtonColor: danger ? '#DC2626' : '#315CFD',
        cancelButtonColor: '#667085',
        confirmButtonText: confirmText,
      });
      return res.isConfirmed;
    }
    return window.confirm(`${title}\n${text}`);
  },

  initTheme() {
    const saved = localStorage.getItem('lv_theme') || 'light';
    document.documentElement.setAttribute('data-theme', saved);
  },

  toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('lv_theme', next);
    this.updateThemeIcon();
    window.dispatchEvent(new CustomEvent('lv:theme-change', { detail: { theme: next } }));
  },

  updateThemeIcon() {
    const btn = document.getElementById('lvThemeToggle');
    if (!btn) return;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    btn.title = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
    btn.innerHTML = `<i data-lucide="${isDark ? 'sun' : 'moon'}" width="15" height="15"></i><span>${isDark ? 'Light' : 'Dark'}</span>`;
    if (window.lucide) window.lucide.createIcons();
  },

  async downloadAuthenticatedFile(url, filename, _retried = false) {
    const res = await fetch(`${this.API_BASE}${url}`, {
      credentials: 'include',
    });
    if (res.status === 401 && !_retried) {
      const refreshRes = await fetch(`${this.API_BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });
      if (refreshRes.ok) return this.downloadAuthenticatedFile(url, filename, true);
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(errText || 'Download failed');
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objectUrl);
  },

  renderShell({ role, activeKey, title, subtitle = '' }) {
    this.initTheme();
    const user = this.requireAuth(role);
    if (!user) return null;

    const adminNav = [
      { section: 'Overview' },
      { key: 'dashboard', label: 'Dashboard', icon: 'layout-dashboard', href: '/admin/dashboard.html' },
      { key: 'calendar', label: 'Payment Calendar', icon: 'calendar-days', href: '/admin/calendar.html' },
      { key: 'notifications', label: 'Reminders & Alerts', icon: 'bell-ring', href: '/admin/notifications.html', badgeId: 'navNotifBadge' },
      { section: 'Lending Operations' },
      { key: 'applications', label: 'Loan Applications', icon: 'file-text', href: '/admin/applications.html' },
      { key: 'loans', label: 'Loans & Calculator', icon: 'landmark', href: '/admin/loans.html' },
      { key: 'payments', label: 'Payments & Ledger', icon: 'indian-rupee', href: '/admin/payments.html' },
      { key: 'borrowers', label: 'Borrowers', icon: 'users', href: '/admin/borrowers.html' },
      { section: 'Verification & Reports' },
      { key: 'collateral', label: 'Collateral Vault', icon: 'shield-check', href: '/admin/collateral.html' },
      { key: 'documents', label: 'Document & OCR', icon: 'scan-text', href: '/admin/documents.html' },
      { key: 'reports', label: 'Financial Reports', icon: 'bar-chart-3', href: '/admin/reports.html' },
      { key: 'audit-logs', label: 'Audit Logs', icon: 'scroll-text', href: '/admin/audit-logs.html' },
      { key: 'recovery', label: 'Recovery Center', icon: 'scale', href: '/admin/recovery.html' },
      { key: 'security', label: 'Security & IP Monitor', icon: 'shield-alert', href: '/admin/security.html' },
      { key: 'compliance', label: 'Compliance & Readiness', icon: 'file-check-2', href: '/admin/compliance.html' },
      { key: 'settings', label: 'Settings', icon: 'settings', href: '/admin/settings.html' },
    ];

    const borrowerNav = [
      { section: 'My Portal' },
      { key: 'dashboard', label: 'Dashboard', icon: 'layout-dashboard', href: '/borrower/dashboard.html' },
      { key: 'apply', label: 'Apply for Loan', icon: 'file-plus-2', href: '/borrower/apply-loan.html' },
      { key: 'loans', label: 'My Loans & Schedule', icon: 'landmark', href: '/borrower/my-loans.html' },
      { key: 'payments', label: 'Payment History', icon: 'receipt', href: '/borrower/payments.html' },
      { key: 'documents', label: 'My Documents', icon: 'folder-up', href: '/borrower/documents.html' },
      { key: 'notifications', label: 'Notifications', icon: 'bell', href: '/borrower/notifications.html', badgeId: 'navNotifBadge' },
      { key: 'profile', label: 'My Profile', icon: 'user-cog', href: '/borrower/profile.html' },
    ];

    const items = role === 'admin' ? adminNav : borrowerNav;
    const initials = (user.full_name || 'LV').split(' ').map((w) => w[0]).join('').slice(0, 2).toUpperCase();

    const navHtml = items.map((item) => {
      if (item.section) return `<div class="nav-section-label">${item.section}</div>`;
      const active = item.key === activeKey ? 'active' : '';
      const badge = item.badgeId ? `<span class="nav-badge hidden" id="${item.badgeId}">0</span>` : '';
      return `
        <a href="${item.href}" class="nav-link ${active}">
          <i data-lucide="${item.icon}" width="18" height="18"></i>
          <span>${item.label}</span>
          ${badge}
        </a>`;
    }).join('');

    const sidebarEl = document.getElementById('lvSidebar');
    if (sidebarEl) {
      sidebarEl.innerHTML = `
        <div class="sidebar-brand">
          <div class="brand-mark">GVN</div>
          <div>
            <div class="brand-name">GVN Finance</div>
            <div class="brand-role">${role === 'admin' ? 'Lender Console' : 'Borrower Portal'}</div>
          </div>
        </div>
        <nav class="sidebar-nav">${navHtml}</nav>
        <div class="sidebar-footer">
          <div class="user-chip">
            <div class="user-avatar">${initials}</div>
            <div class="user-meta">
              <div class="user-meta-name">${this.escapeHtml(user.full_name)}</div>
              <div class="user-meta-sub">${this.escapeHtml(user.email)}</div>
            </div>
          </div>
          <button class="btn btn-ghost btn-icon" id="lvLogoutBtn" title="Sign Out" style="color:#CBD5E1;">
            <i data-lucide="log-out" width="17" height="17"></i>
          </button>
        </div>
      `;
    }

    const topbarEl = document.getElementById('lvTopbar');
    if (topbarEl) {
      const notifHref = role === 'admin' ? '/admin/notifications.html' : '/borrower/notifications.html';
      topbarEl.innerHTML = `
        <div class="topbar-left">
          <button class="btn btn-outline btn-icon mobile-menu-btn" id="lvMobileMenuBtn" aria-label="Menu">
            <i data-lucide="menu" width="18" height="18"></i>
          </button>
          <div>
            <div class="topbar-title">${this.escapeHtml(title)}</div>
            ${subtitle ? `<div class="topbar-sub">${this.escapeHtml(subtitle)}</div>` : ''}
          </div>
        </div>
        <div class="topbar-right">
          <button type="button" class="lv-cmd-trigger" id="lvCmdTrigger" title="Quick Navigation (Ctrl+K)">
            <i data-lucide="search" width="14" height="14"></i>
            <span>Quick Jump...</span>
            <kbd class="lv-cmd-kbd">Ctrl K</kbd>
          </button>
          <span class="badge ${role === 'admin' ? 'badge-primary' : 'badge-success'} lv-topbar-role-badge" style="height:32px;padding:0 12px;">
            ${role === 'admin' ? 'Authorized Lender' : 'Borrower Portal'}
          </span>
          <button class="btn btn-outline btn-sm" id="lvThemeToggle" title="Toggle Theme"></button>
          <a href="${notifHref}" class="btn btn-outline btn-icon notif-btn" title="Notifications">
            <i data-lucide="bell" width="18" height="18"></i>
            <span class="notif-dot hidden" id="topbarNotifDot">0</span>
          </a>
        </div>
      `;
    }

    // Wire events
    this.initCommandPalette(items);
    document.getElementById('lvThemeToggle')?.addEventListener('click', () => this.toggleTheme());
    document.getElementById('lvLogoutBtn')?.addEventListener('click', async () => {
      const ok = await this.confirmDialog({
        title: 'Sign Out?',
        text: 'You will be logged out of your GVN Finance session.',
        confirmText: 'Sign Out',
      });
      if (ok) {
        try {
          await this.request('/auth/logout', { method: 'POST' });
        } catch {
          // Proceed with clearing local session even if server already expired token
        }
        this.clearSession();
        window.location.href = '/login.html';
      }
    });

    const overlay = document.getElementById('lvSidebarOverlay');
    const mobileBtn = document.getElementById('lvMobileMenuBtn');
    mobileBtn?.addEventListener('click', () => {
      sidebarEl?.classList.toggle('open');
      overlay?.classList.toggle('open');
    });
    overlay?.addEventListener('click', () => {
      sidebarEl?.classList.remove('open');
      overlay?.classList.remove('open');
    });

    this.updateThemeIcon();
    if (window.lucide) window.lucide.createIcons();
    this.refreshNotificationCount();

    return user;
  },

  async refreshNotificationCount() {
    try {
      const data = await this.request('/reminders/notifications?unread=true&limit=1');
      const count = Number(data.unread_count || 0);
      const topDot = document.getElementById('topbarNotifDot');
      const navBadge = document.getElementById('navNotifBadge');
      [topDot, navBadge].forEach((el) => {
        if (!el) return;
        if (count > 0) {
          el.textContent = count > 99 ? '99+' : String(count);
          el.classList.remove('hidden');
        } else {
          el.classList.add('hidden');
        }
      });
    } catch {
      // ignore silent polling errors
    }
  },

  initCommandPalette(navItems = []) {
    if (this._cmdInitialized) return;
    this._cmdInitialized = true;

    const actions = navItems
      .filter((i) => !i.section && i.href)
      .map((i) => ({ label: i.label, icon: i.icon, href: i.href, group: 'Navigate' }));
    actions.push(
      { label: 'Toggle Light / Dark Theme', icon: 'sun-moon', action: () => this.toggleTheme(), group: 'Preferences' },
      { label: 'Sign Out of Session', icon: 'log-out', action: () => document.getElementById('lvLogoutBtn')?.click(), group: 'Account' },
    );

    let backdrop = document.getElementById('lvCmdPalette');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'lvCmdPalette';
      backdrop.className = 'lv-cmd-backdrop';
      backdrop.innerHTML = `
        <div class="lv-cmd-dialog" role="dialog" aria-modal="true" aria-label="Quick Command Palette">
          <div class="lv-cmd-input-row">
            <i data-lucide="terminal" width="17" height="17" style="color:var(--primary);"></i>
            <input type="text" id="lvCmdInput" class="lv-cmd-input" placeholder="Jump to any page or action..." autocomplete="off" />
            <kbd class="lv-cmd-kbd">ESC</kbd>
          </div>
          <div class="lv-cmd-list" id="lvCmdList"></div>
        </div>
      `;
      document.body.appendChild(backdrop);
    }

    const inputEl = document.getElementById('lvCmdInput');
    const listEl = document.getElementById('lvCmdList');
    let selectedIdx = 0;
    let filtered = actions;

    const renderList = () => {
      if (!filtered.length) {
        listEl.innerHTML = '<div class="text-muted" style="padding:20px;text-align:center;font-size:13px;">No matching commands.</div>';
        return;
      }
      listEl.innerHTML = filtered.map((item, idx) => `
        <button type="button" class="lv-cmd-item ${idx === selectedIdx ? 'selected' : ''}" data-cmd-idx="${idx}">
          <span class="flex items-center gap-3">
            <i data-lucide="${item.icon || 'arrow-right'}" width="16" height="16"></i>
            <span>${this.escapeHtml(item.label)}</span>
          </span>
          <span class="lv-cmd-kbd">${this.escapeHtml(item.group)}</span>
        </button>
      `).join('');
      if (window.lucide) window.lucide.createIcons();
      listEl.querySelectorAll('[data-cmd-idx]').forEach((btn) => {
        btn.addEventListener('click', () => execute(Number(btn.getAttribute('data-cmd-idx'))));
      });
    };

    const execute = (idx) => {
      const target = filtered[idx];
      if (!target) return;
      close();
      if (target.href) window.location.href = target.href;
      else if (target.action) target.action();
    };

    const open = () => {
      filtered = actions;
      selectedIdx = 0;
      if (inputEl) inputEl.value = '';
      backdrop.classList.add('open');
      renderList();
      setTimeout(() => inputEl?.focus(), 20);
    };

    const close = () => backdrop.classList.remove('open');

    document.getElementById('lvCmdTrigger')?.addEventListener('click', open);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    inputEl?.addEventListener('input', () => {
      const q = inputEl.value.trim().toLowerCase();
      filtered = q ? actions.filter((a) => a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)) : actions;
      selectedIdx = 0;
      renderList();
    });

    inputEl?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selectedIdx = filtered.length ? (selectedIdx + 1) % filtered.length : 0;
        renderList();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        selectedIdx = filtered.length ? (selectedIdx - 1 + filtered.length) % filtered.length : 0;
        renderList();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        execute(selectedIdx);
      } else if (e.key === 'Escape') {
        close();
      }
    });

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (backdrop.classList.contains('open')) close();
        else open();
      } else if (e.key === 'Escape' && backdrop.classList.contains('open')) {
        close();
      }
    });
  },
};

window.LV = LV;
