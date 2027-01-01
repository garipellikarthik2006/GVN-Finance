/**
 * Notification Center (Admin & Borrower) + Smart Reminder Trigger
 */
const LVNotifications = {
  async init(role) {
    LV.renderShell({
      role,
      activeKey: 'notifications',
      title: role === 'admin' ? 'Smart Reminders & Notification Center' : 'My Notifications',
      subtitle: 'Repayment alerts, application updates, and automated reminder history',
    });

    document.getElementById('notifUnreadFilter')?.addEventListener('change', () => this.load());
    document.getElementById('notifTypeFilter')?.addEventListener('change', () => this.load());
    document.getElementById('markAllReadBtn')?.addEventListener('click', async () => {
      await LV.request('/reminders/notifications/read-all', { method: 'PATCH' });
      LV.toast('All notifications marked as read.', 'success');
      LV.refreshNotificationCount();
      this.load();
    });

    document.getElementById('runCronNowBtn')?.addEventListener('click', async () => {
      try {
        const res = await LV.request('/reminders/run', { method: 'POST' });
        LV.toast(res.message, 'success');
        LV.refreshNotificationCount();
        this.load();
      } catch (err) {
        LV.toast(err.message, 'error');
      }
    });

    await this.load();
  },

  async load() {
    const unread = document.getElementById('notifUnreadFilter')?.value || '';
    const type = document.getElementById('notifTypeFilter')?.value || '';
    try {
      const data = await LV.request(`/reminders/notifications?unread=${encodeURIComponent(unread)}&type=${encodeURIComponent(type)}`);
      const container = document.getElementById('notificationsList');
      if (!container) return;

      container.innerHTML = data.rows.length
        ? data.rows.map((n) => `
            <div class="card mb-3" style="padding:16px;border-left:4px solid ${n.is_read ? 'var(--border)' : 'var(--primary)'};opacity:${n.is_read ? '0.82' : '1'};">
              <div class="flex justify-between items-center gap-3" style="flex-wrap:wrap;">
                <div>
                  <div class="flex items-center gap-2">
                    <strong style="font-size:14.5px;">${LV.escapeHtml(n.title)}</strong>
                    ${!n.is_read ? '<span class="badge badge-primary">Unread</span>' : '<span class="badge badge-neutral">Read</span>'}
                    <span class="badge badge-info">${LV.escapeHtml(n.notification_type.replace(/_/g, ' '))}</span>
                  </div>
                  <p style="margin-top:6px;font-size:13.5px;">${LV.escapeHtml(n.message)}</p>
                  <div class="text-muted" style="font-size:12px;margin-top:6px;">
                    ${LV.formatDateTime(n.created_at)} ${n.loan_code ? `• Loan ${LV.escapeHtml(n.loan_code)}` : ''}
                  </div>
                </div>
                ${!n.is_read
                  ? `<button type="button" class="btn btn-outline btn-sm" data-notif-read="${n.id}">Mark Read</button>`
                  : ''}
              </div>
            </div>
          `).join('')
        : `<div class="empty-state"><h4>No notifications</h4><p>You're all caught up.</p></div>`;
      container.querySelectorAll('[data-notif-read]').forEach((btn) => {
        btn.addEventListener('click', () => this.markRead(Number(btn.getAttribute('data-notif-read'))));
      });
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },

  async markRead(id) {
    try {
      await LV.request(`/reminders/notifications/${id}/read`, { method: 'PATCH' });
      LV.refreshNotificationCount();
      this.load();
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  },
};

window.LVNotifications = LVNotifications;
