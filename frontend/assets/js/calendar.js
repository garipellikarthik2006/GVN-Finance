/**
 * FullCalendar Payment Schedule Integration + Upcoming Dues Window + Formal Reminder Email Sender
 */
const LVCalendar = {
  calendar: null,
  reminderData: null,
  activeWindow: 'tomorrow',
  activeScheduleId: null,

  async init() {
    LV.renderShell({
      role: 'admin',
      activeKey: 'calendar',
      title: 'Repayment Calendar',
      subtitle: 'Track upcoming dues across days and send formal advance reminder emails',
    });

    document.getElementById('closeCalModal')?.addEventListener('click', () => {
      document.getElementById('calendarEventModal')?.classList.remove('open');
    });

    const closeEmailModal = () => {
      document.getElementById('reminderEmailModal')?.classList.remove('open');
    };
    document.getElementById('closeRemEmailModal')?.addEventListener('click', closeEmailModal);
    document.getElementById('cancelRemEmailBtn')?.addEventListener('click', closeEmailModal);
    document.getElementById('remRefreshPreviewBtn')?.addEventListener('click', () => {
      if (this.activeScheduleId) this.loadEmailPreview(this.activeScheduleId);
    });
    document.getElementById('confirmSendRemEmailBtn')?.addEventListener('click', () => this.sendReminderEmail());

    await this.loadUpcomingDues();

    const el = document.getElementById('paymentCalendarEl');
    if (!el || !window.FullCalendar) return;

    this.calendar = new FullCalendar.Calendar(el, {
      initialView: 'dayGridMonth',
      height: 'auto',
      headerToolbar: {
        left: 'prev,next today',
        center: 'title',
        right: 'dayGridMonth,timeGridWeek,listDay',
      },
      events: async (fetchInfo, successCallback, failureCallback) => {
        try {
          const data = await LV.request(`/payments/calendar?start=${fetchInfo.startStr.slice(0, 10)}&end=${fetchInfo.endStr.slice(0, 10)}`);
          successCallback(data.events || []);
        } catch (err) {
          LV.toast(err.message, 'error');
          failureCallback(err);
        }
      },
      eventClick: (info) => {
        this.showEventDetail(info.event.extendedProps);
      },
    });

    this.calendar.render();
  },

  async loadUpcomingDues() {
    try {
      const rem = await LV.request('/reminders');
      this.reminderData = rem;
      if (!rem.buckets?.tomorrow?.length && rem.buckets?.this_week?.length) {
        this.activeWindow = 'this_week';
      } else if (!rem.buckets?.tomorrow?.length && (rem.buckets?.today?.length || rem.buckets?.overdue?.length)) {
        this.activeWindow = 'today_overdue';
      }
      this.renderUpcomingPanel();
    } catch (err) {
      const body = document.getElementById('calUpcomingBody');
      if (body) body.innerHTML = `<tr><td colspan="7" class="text-danger" style="text-align:center;padding:20px;">${LV.escapeHtml(err.message)}</td></tr>`;
    }
  },

  getWindowRows(windowKey) {
    const b = this.reminderData?.buckets || {};
    const todayIso = this.reminderData?.today_date || new Date().toISOString().slice(0, 10);
    const addDays = (iso, d) => {
      const dt = new Date(`${iso}T00:00:00Z`);
      dt.setUTCDate(dt.getUTCDate() + d);
      return dt.toISOString().slice(0, 10);
    };

    if (windowKey === 'tomorrow') return b.tomorrow || [];
    if (windowKey === 'next_3_days') {
      const end3 = addDays(todayIso, 3);
      return (b.this_week || []).filter((r) => String(r.due_date).slice(0, 10) > todayIso && String(r.due_date).slice(0, 10) <= end3);
    }
    if (windowKey === 'this_week') {
      return (b.this_week || []).filter((r) => String(r.due_date).slice(0, 10) > todayIso);
    }
    if (windowKey === 'today_overdue') {
      return [...(b.overdue || []), ...(b.today || [])];
    }
    return [];
  },

  renderUpcomingPanel() {
    const tabsEl = document.getElementById('calUpcomingTabs');
    const bodyEl = document.getElementById('calUpcomingBody');
    if (!tabsEl || !bodyEl || !this.reminderData) return;

    const tabs = [
      { key: 'tomorrow', label: 'Due Tomorrow', count: this.getWindowRows('tomorrow').length },
      { key: 'next_3_days', label: 'Next 3 Days', count: this.getWindowRows('next_3_days').length },
      { key: 'this_week', label: 'Next 7 Days', count: this.getWindowRows('this_week').length },
      { key: 'today_overdue', label: 'Today & Overdue', count: this.getWindowRows('today_overdue').length },
    ];

    tabsEl.innerHTML = tabs.map((t) => `
      <button type="button" class="tab-pill ${t.key === this.activeWindow ? 'active' : ''}" data-cal-win="${t.key}">
        ${t.label} <span class="tab-count">${t.count}</span>
      </button>
    `).join('');

    tabsEl.querySelectorAll('[data-cal-win]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeWindow = btn.getAttribute('data-cal-win');
        this.renderUpcomingPanel();
      });
    });

    const rows = this.getWindowRows(this.activeWindow);
    if (!rows.length) {
      bodyEl.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:24px;" class="text-muted">No scheduled dues in this window.</td></tr>';
      return;
    }

    bodyEl.innerHTML = rows.map((r) => {
      const dueAmt = Number(r.remaining_due || 0);
      return `
        <tr>
          <td>
            <div class="text-strong">${LV.escapeHtml(r.borrower_name)}</div>
            <div class="text-muted" style="font-size:12px;">${LV.escapeHtml(r.borrower_mobile)} • ${LV.escapeHtml(r.borrower_email || 'No email')}</div>
          </td>
          <td>
            <a href="/admin/loans.html?loan=${r.loan_id}" class="text-strong">${LV.escapeHtml(r.loan_code)}</a>
            <div class="text-muted" style="font-size:12px;text-transform:capitalize;">#${r.installment_number} • ${LV.escapeHtml(r.payment_type)}</div>
          </td>
          <td>${LV.formatDate(r.due_date)}</td>
          <td class="font-mono" style="font-size:12.5px;">
            <div>Int: ${LV.formatINR(r.interest_due)}</div>
            <div class="text-muted">Prin: ${LV.formatINR(r.principal_due)}</div>
          </td>
          <td class="font-mono text-strong">${LV.formatINR(dueAmt)}</td>
          <td>${LV.badge(r.payment_status)}</td>
          <td>
            <div class="flex gap-2" style="flex-wrap:wrap;">
              <a href="${LV.formatTelHref(r.borrower_mobile)}" class="btn btn-outline btn-sm" title="Call Borrower">
                <i data-lucide="phone-call" width="14" height="14"></i> Call
              </a>
              <button type="button" class="btn btn-navy btn-sm" data-cal-remind="${r.schedule_id}">
                <i data-lucide="mail" width="14" height="14"></i> Send Mail
              </button>
              <a href="/admin/payments.html?loan=${r.loan_id}&schedule=${r.schedule_id}&amount=${dueAmt}" class="btn btn-primary btn-sm">Collect</a>
            </div>
          </td>
        </tr>
      `;
    }).join('');
    bodyEl.querySelectorAll('[data-cal-remind]').forEach((btn) => {
      btn.addEventListener('click', () => this.openReminderModal(Number(btn.getAttribute('data-cal-remind'))));
    });
    if (window.lucide) window.lucide.createIcons();
  },

  showEventDetail(p) {
    const modal = document.getElementById('calendarEventModal');
    const body = document.getElementById('calendarEventBody');
    if (!modal || !body) return;

    const amtPayable = p.status === 'Paid' ? p.total_due : p.remaining_due;
    const canRemind = p.status !== 'Paid' && Number(p.remaining_due || 0) > 0;

    body.innerHTML = `
      <div class="flex justify-between items-center mb-3" style="flex-wrap:wrap;gap:8px;">
        <div>
          <h3 style="font-size:18px;">${LV.escapeHtml(p.borrower_name)}</h3>
          <div class="text-muted" style="font-size:13px;">${LV.escapeHtml(p.borrower_code)} • ${LV.escapeHtml(p.borrower_mobile)}</div>
          ${p.borrower_email ? `<div class="text-muted" style="font-size:12.5px;">${LV.escapeHtml(p.borrower_email)}</div>` : ''}
        </div>
        ${LV.badge(p.status)}
      </div>

      <div class="grid-2 mb-4" style="gap:12px;">
        <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Loan ID</div><div class="text-strong">${LV.escapeHtml(p.loan_code)}</div></div>
        <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Payment Type</div><div class="text-strong" style="text-transform:capitalize;">${p.installment_number ? `#${p.installment_number} • ` : ''}${LV.escapeHtml(p.payment_type)}</div></div>
        <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Interest / Principal Due</div><div class="text-strong font-mono">${LV.formatINR(p.interest_due || 0)} / ${LV.formatINR(p.principal_due || 0)}</div></div>
        <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Total Amount Due</div><div class="text-strong font-mono">${LV.formatINR(amtPayable)}</div></div>
        <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Due Date</div><div class="text-strong">${LV.formatDate(p.due_date)}</div></div>
        <div class="card" style="padding:12px;"><div class="text-muted" style="font-size:12px;">Loan Outstanding Balance</div><div class="text-strong font-mono">${LV.formatINR(p.outstanding_balance)}</div></div>
      </div>

      <div class="flex gap-2" style="flex-wrap:wrap;">
        <a href="${LV.formatTelHref(p.borrower_mobile)}" class="btn btn-outline">
          <i data-lucide="phone-call" width="15" height="15"></i> Call Borrower
        </a>
        ${canRemind ? `
          <button type="button" class="btn btn-navy" id="calModalRemindBtn" data-cal-remind="${p.schedule_id}">
            <i data-lucide="mail" width="15" height="15"></i> Send Reminder Email
          </button>
        ` : ''}
        ${p.status !== 'Paid'
          ? `<a href="/admin/payments.html?loan=${p.loan_id}&schedule=${p.schedule_id}&amount=${p.remaining_due}" class="btn btn-primary">Record Payment</a>`
          : ''}
        <a href="/admin/loans.html?loan=${p.loan_id}" class="btn btn-ghost">View Loan</a>
      </div>
    `;
    body.querySelector('#calModalRemindBtn')?.addEventListener('click', (e) => {
      this.openReminderModal(Number(e.currentTarget.getAttribute('data-cal-remind')));
    });
    if (window.lucide) window.lucide.createIcons();
    modal.classList.add('open');
  },

  async openReminderModal(scheduleId) {
    this.activeScheduleId = Number(scheduleId);
    document.getElementById('calendarEventModal')?.classList.remove('open');
    const noteInput = document.getElementById('remCustomNote');
    if (noteInput) noteInput.value = '';
    document.getElementById('remEmailTo').textContent = 'Loading...';
    document.getElementById('remEmailSubject').textContent = 'Loading...';
    document.getElementById('remEmailPreviewText').textContent = 'Composing formal reminder with exact customer and amount details...';
    document.getElementById('reminderEmailModal')?.classList.add('open');
    if (window.lucide) window.lucide.createIcons();
    await this.loadEmailPreview(this.activeScheduleId);
  },

  async loadEmailPreview(scheduleId) {
    const customNote = document.getElementById('remCustomNote')?.value?.trim() || '';
    try {
      const res = await LV.request(`/reminders/schedule/${scheduleId}/email`, {
        method: 'POST',
        body: JSON.stringify({ preview: true, custom_note: customNote }),
      });
      document.getElementById('remEmailSub').textContent = `${res.borrower_name} • ${res.loan_code} • Due ${LV.formatDate(res.due_date)}`;
      document.getElementById('remEmailTo').textContent = `${res.borrower_name} <${res.to}>`;
      document.getElementById('remEmailSubject').textContent = res.subject;
      document.getElementById('remEmailPreviewText').textContent = res.text;
    } catch (err) {
      LV.toast(err.message, 'error');
      document.getElementById('reminderEmailModal')?.classList.remove('open');
    }
  },

  async sendReminderEmail() {
    if (!this.activeScheduleId) return;
    const btn = document.getElementById('confirmSendRemEmailBtn');
    const customNote = document.getElementById('remCustomNote')?.value?.trim() || '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Sending...';
    }
    try {
      const res = await LV.request(`/reminders/schedule/${this.activeScheduleId}/email`, {
        method: 'POST',
        body: JSON.stringify({ custom_note: customNote }),
      });
      LV.toast(res.message, 'success');
      document.getElementById('reminderEmailModal')?.classList.remove('open');
      LV.refreshNotificationCount();
    } catch (err) {
      LV.toast(err.message, 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = '<i data-lucide="send" width="15" height="15"></i> Send Reminder Email';
        if (window.lucide) window.lucide.createIcons();
      }
    }
  },
};

window.LVCalendar = LVCalendar;
