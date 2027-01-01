/**
 * Lender & Borrower Live Dashboards + Smart Repayment Reminder Tabs + Chart.js
 */
const LVDashboard = {
  charts: {},
  _themeBound: false,

  async initAdminDashboard() {
    LV.renderShell({
      role: 'admin',
      activeKey: 'dashboard',
      title: 'Lender Executive Dashboard',
      subtitle: 'Live portfolio metrics, smart repayment reminders & cashflow analytics',
    });

    if (!this._themeBound) {
      window.addEventListener('lv:theme-change', () => this.applyChartTheme());
      this._themeBound = true;
    }

    await this.loadAdminData();
    document.getElementById('runReminderScanBtn')?.addEventListener('click', async () => {
      try {
        const res = await LV.request('/reminders/run', { method: 'POST' });
        LV.toast(res.message, 'success');
        LV.refreshNotificationCount();
        await this.loadAdminData();
      } catch (err) {
        LV.toast(err.message, 'error');
      }
    });
  },

  async loadAdminData() {
    try {
      const [dash, rem] = await Promise.all([
        LV.request('/reports/dashboard'),
        LV.request('/reminders'),
      ]);

      this.renderAdminKPIs(dash.kpis);
      this.renderReminderBanner(rem);
      this.renderReminderBuckets(rem);
      this.renderCharts(dash.charts);
      this.renderRecentSections(dash.sections);
      if (window.lucide) window.lucide.createIcons();
    } catch (err) {
      LV.toast(`Dashboard error: ${err.message}`, 'error');
    }
  },

  renderAdminKPIs(k) {
    const overdueCount = Number(k.overdue_payments_count || 0);
    const pendingApps = Number(k.pending_applications || 0);
    const cards = [
      { label: 'Total Borrowers', value: k.total_borrowers, icon: 'users', cls: 'kpi-icon-blue', foot: 'Registered active profiles' },
      { label: 'Active Loans', value: k.active_loans, icon: 'landmark', cls: 'kpi-icon-navy', foot: 'Active & overdue portfolio' },
      { label: 'Principal Disbursed', value: LV.formatINR(k.total_principal_disbursed), icon: 'arrow-up-right', cls: 'kpi-icon-blue', foot: 'Cumulative capital lent' },
      { label: 'Total Collected', value: LV.formatINR(k.total_amount_collected), icon: 'indian-rupee', cls: 'kpi-icon-green', foot: 'Principal + interest received' },
      { label: 'Outstanding Principal', value: LV.formatINR(k.outstanding_principal), icon: 'wallet', cls: 'kpi-icon-navy', foot: 'Principal yet to recover' },
      {
        label: 'Pending Applications',
        value: pendingApps,
        icon: 'file-clock',
        cls: 'kpi-icon-amber',
        foot: pendingApps > 0 ? 'Requires underwriting review' : 'Queue is clear',
        highlight: pendingApps > 0 ? 'color:#D97706;' : '',
      },
      { label: "Today's Collection", value: LV.formatINR(k.todays_expected_collection), icon: 'calendar-check', cls: 'kpi-icon-green', foot: 'Due today across active loans' },
      {
        label: 'Overdue Payments',
        value: `${overdueCount} (${LV.formatINR(k.overdue_payments_amount)})`,
        icon: 'alert-triangle',
        cls: 'kpi-icon-red',
        foot: overdueCount > 0 ? 'Immediate follow-up required' : 'Zero overdue accounts',
        highlight: overdueCount > 0 ? 'color:var(--danger);' : '',
      },
    ];

    const grid = document.getElementById('adminKpiGrid');
    if (!grid) return;
    grid.innerHTML = cards.map((c) => `
      <div class="card card-hover kpi-card">
        <div style="min-width:0;">
          <div class="kpi-label">${c.label}</div>
          <div class="kpi-value" style="${c.highlight || ''}">${c.value}</div>
          <div class="kpi-foot">${c.foot}</div>
        </div>
        <div class="kpi-icon ${c.cls}"><i data-lucide="${c.icon}" width="20" height="20"></i></div>
      </div>
    `).join('');
  },

  renderReminderBanner(rem) {
    const s = rem.summary;
    const textEl = document.getElementById('reminderHeroText');
    if (!textEl) return;
    textEl.textContent = s.today_count > 0
      ? `Good Morning! Today, ${s.today_count} schedule(s) are due. Expected collection: ${LV.formatINR(s.today_expected)}. (${s.overdue_count} overdue • ${s.tomorrow_count} due tomorrow)`
      : `All caught up for today! ${s.tomorrow_count} payment(s) due tomorrow (${LV.formatINR(s.tomorrow_expected)}) • ${s.overdue_count} overdue.`;
  },

  renderReminderBuckets(rem) {
    const tabs = [
      { key: 'today', label: "Today's Payments", rows: rem.buckets.today },
      { key: 'tomorrow', label: "Tomorrow's Payments", rows: rem.buckets.tomorrow },
      { key: 'this_week', label: 'Due This Week', rows: rem.buckets.this_week },
      { key: 'overdue', label: 'Overdue Payments', rows: rem.buckets.overdue },
      { key: 'upcoming', label: 'Upcoming Payments', rows: rem.buckets.upcoming },
      { key: 'completed', label: 'Completed Payments', rows: rem.buckets.completed },
    ];

    const tabsEl = document.getElementById('reminderTabs');
    const bodyEl = document.getElementById('reminderTableBody');
    if (!tabsEl || !bodyEl) return;

    let activeTab = rem.buckets.today.length ? 'today' : (rem.buckets.overdue.length ? 'overdue' : 'today');

    const renderRows = (bucketKey) => {
      const target = tabs.find((t) => t.key === bucketKey)?.rows || [];
      if (target.length === 0) {
        bodyEl.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:28px;color:var(--text-muted);">No payments in this category.</td></tr>`;
        return;
      }
      bodyEl.innerHTML = target.map((r) => {
        const amt = r.payment_status === 'Paid' ? r.total_due : r.remaining_due;
        return `
          <tr>
            <td>
              <div class="text-strong">${LV.escapeHtml(r.borrower_name)}</div>
              <div class="text-muted" style="font-size:12px;">${LV.escapeHtml(r.borrower_mobile)}</div>
            </td>
            <td><a href="/admin/loans.html?loan=${r.loan_id}" class="text-strong">${LV.escapeHtml(r.loan_code)}</a></td>
            <td style="text-transform:capitalize;">${LV.escapeHtml(r.payment_type)}</td>
            <td class="text-strong font-mono">${LV.formatINR(amt)}</td>
            <td>${LV.formatDate(r.due_date)}</td>
            <td>${LV.badge(r.payment_status)}</td>
            <td class="font-mono">${LV.formatINR(r.loan_remaining_balance)}</td>
            <td>
              <div class="flex gap-2" style="flex-wrap:wrap;">
                <a href="${LV.formatTelHref(r.borrower_mobile)}" class="btn btn-outline btn-sm" title="Call Borrower">
                  <i data-lucide="phone-call" width="14" height="14"></i> Call
                </a>
                ${r.payment_status !== 'Paid'
                  ? `<a href="/admin/payments.html?loan=${r.loan_id}&schedule=${r.schedule_id}&amount=${amt}" class="btn btn-primary btn-sm">Collect</a>`
                  : ''}
                ${r.payment_status !== 'Paid' && r.active_autopay_code && Number(amt) <= Number(r.active_autopay_limit || 0)
                  ? `<button type="button" class="btn btn-success btn-sm" data-dash-autopay data-loan-id="${r.loan_id}" data-schedule-id="${r.schedule_id}" data-amount="${amt}" data-borrower-name="${LV.escapeHtml(r.borrower_name)}" title="Debit via AutoPay mandate ${LV.escapeHtml(r.active_autopay_code)}">AutoPay</button>`
                  : ''}
              </div>
            </td>
          </tr>
        `;
      }).join('');
      bodyEl.querySelectorAll('[data-dash-autopay]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.debitAutoPay(
            Number(btn.getAttribute('data-loan-id')),
            Number(btn.getAttribute('data-schedule-id')),
            Number(btn.getAttribute('data-amount')),
            btn.getAttribute('data-borrower-name') || 'Borrower'
          );
        });
      });
      if (window.lucide) window.lucide.createIcons();
    };

    const drawTabs = () => {
      tabsEl.innerHTML = tabs.map((t) => `
        <button type="button" class="tab-pill ${t.key === activeTab ? 'active' : ''}" data-rem-tab="${t.key}">
          ${t.label} <span class="tab-count">${t.rows.length}</span>
        </button>
      `).join('');
      tabsEl.querySelectorAll('[data-rem-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeTab = btn.getAttribute('data-rem-tab');
          drawTabs();
          renderRows(activeTab);
        });
      });
    };

    drawTabs();
    renderRows(activeTab);
  },

  getChartThemeColors() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    return {
      tickColor: isDark ? '#94A3B8' : '#64748B',
      gridColor: isDark ? 'rgba(148, 163, 184, 0.10)' : 'rgba(15, 23, 42, 0.06)',
      legendColor: isDark ? '#CBD5E1' : '#334155',
      surfaceColor: isDark ? '#0D1322' : '#FFFFFF',
      disbursedBarColor: isDark ? '#475569' : '#0F172A',
    };
  },

  applyChartTheme() {
    const { tickColor, gridColor, legendColor, surfaceColor, disbursedBarColor } = this.getChartThemeColors();
    if (this.charts.cashflow) {
      const ch = this.charts.cashflow;
      if (ch.data?.datasets?.[0]) ch.data.datasets[0].backgroundColor = disbursedBarColor;
      if (ch.options?.scales?.x?.ticks) ch.options.scales.x.ticks.color = tickColor;
      if (ch.options?.scales?.y?.ticks) ch.options.scales.y.ticks.color = tickColor;
      if (ch.options?.scales?.y?.grid) ch.options.scales.y.grid.color = gridColor;
      if (ch.options?.plugins?.legend?.labels) ch.options.plugins.legend.labels.color = legendColor;
      ch.update('none');
    }
    if (this.charts.dist) {
      const ch = this.charts.dist;
      if (ch.data?.datasets?.[0]) ch.data.datasets[0].borderColor = surfaceColor;
      if (ch.options?.plugins?.legend?.labels) ch.options.plugins.legend.labels.color = legendColor;
      ch.update('none');
    }
    if (this.charts.perf) {
      const ch = this.charts.perf;
      if (ch.options?.scales?.x?.ticks) ch.options.scales.x.ticks.color = tickColor;
      if (ch.options?.scales?.y?.ticks) ch.options.scales.y.ticks.color = tickColor;
      if (ch.options?.scales?.y?.grid) ch.options.scales.y.grid.color = gridColor;
      if (ch.options?.plugins?.legend?.labels) ch.options.plugins.legend.labels.color = legendColor;
      ch.update('none');
    }
  },

  renderCharts(charts) {
    if (!window.Chart) return;
    Object.values(this.charts).forEach((ch) => ch?.destroy());

    const { tickColor, gridColor, legendColor, surfaceColor, disbursedBarColor } = this.getChartThemeColors();
    const fontFamily = "'Plus Jakarta Sans', 'Inter', sans-serif";

    const tooltipBase = {
      backgroundColor: '#0B1120',
      titleColor: '#F8FAFC',
      bodyColor: '#CBD5E1',
      borderColor: 'rgba(255, 255, 255, 0.12)',
      borderWidth: 1,
      padding: 12,
      cornerRadius: 10,
      titleFont: { family: fontFamily, weight: '700', size: 12 },
      bodyFont: { family: "'JetBrains Mono', monospace", size: 12 },
    };

    const commonLegend = {
      position: 'bottom',
      labels: {
        color: legendColor,
        usePointStyle: true,
        pointStyle: 'circle',
        boxWidth: 8,
        boxHeight: 8,
        padding: 16,
        font: { family: fontFamily, size: 12, weight: '600' },
      },
    };

    const series = charts.monthly_series || [];
    const labels = series.map((s) => s.label);

    const ctxCash = document.getElementById('cashflowChart');
    if (ctxCash) {
      const ctx2d = ctxCash.getContext('2d');
      const makeGrad = (topColor, bottomColor) => {
        const g = ctx2d.createLinearGradient(0, 0, 0, 260);
        g.addColorStop(0, topColor);
        g.addColorStop(1, bottomColor);
        return g;
      };
      this.charts.cashflow = new Chart(ctxCash, {
        type: 'bar',
        data: {
          labels: labels.length ? labels : ['No Data'],
          datasets: [
            {
              label: 'Disbursed',
              data: series.map((s) => Number(s.disbursed)),
              backgroundColor: disbursedBarColor,
              borderRadius: 7,
              borderSkipped: false,
              maxBarThickness: 24,
            },
            {
              label: 'Principal Collected',
              data: series.map((s) => Number(s.principal_collected)),
              backgroundColor: makeGrad('#4F75FF', '#244CE6'),
              borderRadius: 7,
              borderSkipped: false,
              maxBarThickness: 24,
            },
            {
              label: 'Interest Collected',
              data: series.map((s) => Number(s.interest_collected)),
              backgroundColor: makeGrad('#22C55E', '#15803D'),
              borderRadius: 7,
              borderSkipped: false,
              maxBarThickness: 24,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          scales: {
            x: {
              grid: { display: false },
              border: { display: false },
              ticks: { color: tickColor, font: { family: fontFamily, size: 11.5 } },
            },
            y: {
              beginAtZero: true,
              border: { display: false, dash: [4, 4] },
              grid: { color: gridColor },
              ticks: {
                color: tickColor,
                font: { family: "'JetBrains Mono', monospace", size: 11 },
                callback: (v) => `₹${Number(v).toLocaleString('en-IN')}`,
              },
            },
          },
          plugins: {
            legend: commonLegend,
            tooltip: {
              ...tooltipBase,
              callbacks: {
                label: (ctx) => ` ${ctx.dataset.label}: ${LV.formatINR(ctx.parsed.y)}`,
              },
            },
          },
        },
      });
    }

    const dist = charts.outstanding_distribution || [];
    const ctxDist = document.getElementById('distributionChart');
    if (ctxDist) {
      this.charts.dist = new Chart(ctxDist, {
        type: 'doughnut',
        data: {
          labels: dist.length ? dist.map((d) => d.status) : ['No Loans'],
          datasets: [{
            data: dist.length ? dist.map((d) => Number(d.principal_outstanding) || Number(d.loan_count)) : [1],
            backgroundColor: ['#315CFD', '#DC2626', '#16A34A', '#F59E0B', '#64748B'],
            borderColor: surfaceColor,
            borderWidth: 3,
            hoverOffset: 6,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '70%',
          plugins: {
            legend: commonLegend,
            tooltip: {
              ...tooltipBase,
              callbacks: {
                label: (ctx) => ` ${ctx.label}: ${LV.formatINR(ctx.parsed)}`,
              },
            },
          },
        },
      });
    }

    const perf = charts.borrower_performance || [];
    const ctxPerf = document.getElementById('performanceChart');
    if (ctxPerf) {
      this.charts.perf = new Chart(ctxPerf, {
        type: 'bar',
        data: {
          labels: perf.length ? perf.map((p) => p.full_name) : ['No Borrowers'],
          datasets: [
            { label: 'Paid', data: perf.map((p) => Number(p.paid_count)), backgroundColor: '#16A34A', borderRadius: 4, maxBarThickness: 28 },
            { label: 'Pending', data: perf.map((p) => Number(p.pending_count)), backgroundColor: '#F59E0B', borderRadius: 4, maxBarThickness: 28 },
            { label: 'Overdue', data: perf.map((p) => Number(p.overdue_count)), backgroundColor: '#DC2626', borderRadius: 4, maxBarThickness: 28 },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          scales: {
            x: {
              stacked: true,
              grid: { display: false },
              border: { display: false },
              ticks: { color: tickColor, font: { family: fontFamily, size: 11.5 } },
            },
            y: {
              stacked: true,
              beginAtZero: true,
              border: { display: false },
              grid: { color: gridColor },
              ticks: { color: tickColor, precision: 0, font: { family: "'JetBrains Mono', monospace", size: 11 } },
            },
          },
          plugins: { legend: commonLegend, tooltip: tooltipBase },
        },
      });
    }
  },

  renderRecentSections(sec) {
    const appsEl = document.getElementById('recentAppsList');
    if (appsEl) {
      appsEl.innerHTML = sec.recent_applications?.length
        ? sec.recent_applications.map((a) => `
            <tr>
              <td><a href="/admin/applications.html?id=${a.id}" class="text-strong">${LV.escapeHtml(a.application_code)}</a></td>
              <td>${LV.escapeHtml(a.borrower_name)}</td>
              <td class="font-mono text-strong">${LV.formatINR(a.requested_amount)}</td>
              <td style="text-transform:capitalize;">${LV.escapeHtml(a.collateral_category)}</td>
              <td>${LV.badge(a.status)}</td>
            </tr>
          `).join('')
        : '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:20px;">No applications yet.</td></tr>';
    }

    const txEl = document.getElementById('recentTxList');
    if (txEl) {
      txEl.innerHTML = sec.recent_transactions?.length
        ? sec.recent_transactions.map((t) => `
            <tr>
              <td class="text-strong">${LV.escapeHtml(t.transaction_code)}</td>
              <td>${LV.escapeHtml(t.borrower_name)}</td>
              <td>${LV.escapeHtml(t.transaction_type.replace(/_/g, ' '))}</td>
              <td class="font-mono text-strong">${LV.formatINR(t.amount)}</td>
              <td>${LV.formatDate(t.transaction_date)}</td>
            </tr>
          `).join('')
        : '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:20px;">No transactions recorded yet.</td></tr>';
    }

    const actEl = document.getElementById('recentActivityList');
    if (actEl) {
      actEl.innerHTML = sec.recent_activity?.length
        ? sec.recent_activity.map((a) => `
            <div class="flex justify-between items-center" style="padding:10px 0;border-bottom:1px solid var(--border);">
              <div>
                <div class="text-strong" style="font-size:13px;">${LV.escapeHtml(a.action.replace(/_/g, ' '))}</div>
                <div class="text-muted" style="font-size:12px;">${LV.escapeHtml(a.borrower_name || a.actor_role)} • ${LV.escapeHtml(a.entity_type)}</div>
              </div>
              <div class="text-muted" style="font-size:12px;">${LV.formatDateTime(a.created_at)}</div>
            </div>
          `).join('')
        : '<div class="text-muted">No recent activity.</div>';
    }
  },

  async debitAutoPay(loanId, scheduleId, amount, borrowerName) {
    const ok = await LV.confirmDialog({
      title: `Debit ${LV.formatINR(amount)} via AutoPay?`,
      text: `This will charge ${borrowerName}'s authorized AutoPay mandate and record the repayment automatically.`,
      confirmText: 'Collect via AutoPay',
    });
    if (!ok) return;
    try {
      const res = await LV.request('/payments/autopay/collect', {
        method: 'POST',
        body: JSON.stringify({ loan_id: loanId, schedule_id: scheduleId, amount }),
      });
      LV.toast(res.message, 'success');
      await this.loadAdminData();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async initBorrowerDashboard() {
    LV.renderShell({
      role: 'borrower',
      activeKey: 'dashboard',
      title: 'Borrower Dashboard',
      subtitle: 'Track your loan applications, repayment schedule & online payments',
    });

    await this.loadBorrowerData();
  },

  async loadBorrowerData() {
    try {
      const data = await LV.request('/reports/borrower-dashboard');
      const k = data.kpis;
      const bannerEl = document.getElementById('borrowerAutoPayBanner');
      if (bannerEl) {
        const banners = [];
        const pendingLoans = data.pending_activation_loans || [];
        if (pendingLoans.length > 0) {
          banners.push(`
            <div class="card mb-4" style="padding:16px 20px;border-left:4px solid var(--primary);display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;">
              <div>
                <div class="text-strong" style="font-size:14px;">Loan Agreement Ready: ${LV.escapeHtml(pendingLoans.map((l) => l.loan_code).join(', '))}</div>
                <div class="text-muted" style="font-size:12.5px;">Review and accept your digital loan agreement so the lender can activate and disburse your approved loan.</div>
              </div>
              <a href="/borrower/my-loans.html" class="btn btn-primary btn-sm">Review &amp; Accept Agreement</a>
            </div>`);
        }
        if (!k.face_scan_verified) {
          banners.push(`
            <div class="card mb-4" style="padding:16px 20px;border-left:4px solid var(--warning);display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;">
              <div>
                <div class="text-strong" style="font-size:14px;">Action Recommended: Complete Your Face Scan KYC</div>
                <div class="text-muted" style="font-size:12.5px;">Your account was registered before Live Face KYC was enabled. Capture or upload a selfie so the lender can verify your identity faster.</div>
              </div>
              <a href="/borrower/profile.html#profileFaceScannerWrap" class="btn btn-primary btn-sm">Complete Face Scan</a>
            </div>`);
        }
        bannerEl.innerHTML = banners.join('');
      }
      const grid = document.getElementById('borrowerKpiGrid');
      if (grid) {
        grid.innerHTML = `
          <div class="card card-hover kpi-card">
            <div><div class="kpi-label">Active Loans</div><div class="kpi-value">${k.active_loans_count}</div><div class="kpi-foot">Current active facilities</div></div>
            <div class="kpi-icon kpi-icon-blue"><i data-lucide="landmark" width="20" height="20"></i></div>
          </div>
          <div class="card card-hover kpi-card">
            <div><div class="kpi-label">Principal Outstanding</div><div class="kpi-value">${LV.formatINR(k.principal_outstanding)}</div><div class="kpi-foot">Interest due: ${LV.formatINR(k.interest_outstanding)}</div></div>
            <div class="kpi-icon kpi-icon-navy"><i data-lucide="wallet" width="20" height="20"></i></div>
          </div>
          <div class="card card-hover kpi-card">
            <div><div class="kpi-label">Total Repaid</div><div class="kpi-value">${LV.formatINR(k.total_paid)}</div><div class="kpi-foot">Verified payments</div></div>
            <div class="kpi-icon kpi-icon-green"><i data-lucide="check-circle-2" width="20" height="20"></i></div>
          </div>
          <div class="card card-hover kpi-card">
            <div><div class="kpi-label">Next Payment Due</div><div class="kpi-value">${k.next_due ? LV.formatINR(k.next_due.remaining_due) : 'None'}</div><div class="kpi-foot">${k.next_due ? `${LV.formatDate(k.next_due.due_date)} (${k.next_due.loan_code})` : 'All dues clear'}</div></div>
            <div class="kpi-icon kpi-icon-amber"><i data-lucide="calendar-clock" width="20" height="20"></i></div>
          </div>
        `;
      }

      const appsBody = document.getElementById('borrowerAppsBody');
      if (appsBody) {
        appsBody.innerHTML = data.applications.length
          ? data.applications.map((a) => `
              <tr>
                <td class="text-strong">${LV.escapeHtml(a.application_code)}</td>
                <td>${LV.escapeHtml(a.loan_purpose)}</td>
                <td class="font-mono text-strong">${LV.formatINR(a.requested_amount)}</td>
                <td style="text-transform:capitalize;">${LV.escapeHtml(a.collateral_category)}</td>
                <td>${LV.badge(a.status)}</td>
                <td>${LV.formatDate(a.submitted_at)}</td>
              </tr>
            `).join('')
          : '<tr><td colspan="6" style="text-align:center;padding:24px;" class="text-muted">No loan applications yet. <a href="/borrower/apply-loan.html">Apply now</a></td></tr>';
      }

      const schBody = document.getElementById('borrowerSchedulesBody');
      if (schBody) {
        schBody.innerHTML = data.upcoming_schedules.length
          ? data.upcoming_schedules.map((s) => `
              <tr>
                <td class="text-strong">${LV.escapeHtml(s.loan_code)}</td>
                <td>#${s.installment_number} (${LV.escapeHtml(s.payment_type)})</td>
                <td>${LV.formatDate(s.due_date)}</td>
                <td class="font-mono text-strong">${LV.formatINR(s.remaining_due)}</td>
                <td>${LV.badge(s.status)}</td>
                <td>
                  <button type="button" class="btn btn-primary btn-sm" data-dash-pay-online data-loan-id="${s.loan_id}" data-schedule-id="${s.id}" data-amount="${s.remaining_due}" data-loan-code="${LV.escapeHtml(s.loan_code)}">
                    Pay Online
                  </button>
                </td>
              </tr>
            `).join('')
          : '<tr><td colspan="6" style="text-align:center;padding:24px;" class="text-muted">No upcoming schedules.</td></tr>';
        schBody.querySelectorAll('[data-dash-pay-online]').forEach((btn) => {
          btn.addEventListener('click', () => {
            LVOnlinePay.openCheckout({
              loanId: Number(btn.getAttribute('data-loan-id')),
              scheduleId: Number(btn.getAttribute('data-schedule-id')),
              amount: Number(btn.getAttribute('data-amount')),
              loanCode: btn.getAttribute('data-loan-code') || '',
              onSuccess: () => this.loadBorrowerData(),
            });
          });
        });
      }

      if (window.lucide) window.lucide.createIcons();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },
};

window.LVDashboard = LVDashboard;
