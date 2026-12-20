const { query } = require('../config/database');
const { asyncHandler } = require('../middleware/errorMiddleware');
const reminderService = require('../services/reminderService');

// GET /api/reminders (Admin smart reminder buckets)
const getRemindersHandler = asyncHandler(async (req, res) => {
  const data = await reminderService.getReminderBuckets();
  res.json({ success: true, ...data });
});

// POST /api/reminders/run (Admin manual trigger for cron reminder engine)
const triggerRemindersHandler = asyncHandler(async (req, res) => {
  const summary = await reminderService.runDailyReminderCheck({ sendEmail: true });
  res.json({
    success: true,
    message: `Reminder scan complete. ${summary.notificationsCreated} new alert(s) created.`,
    summary,
  });
});

// GET /api/reminders/notifications (Admin or Borrower notifications)
const listNotificationsHandler = asyncHandler(async (req, res) => {
  const { unread = '', type = '', limit = 50 } = req.query;
  const where = ['recipient_role = ?', 'recipient_id = ?'];
  const params = [req.user.role, req.user.id];

  if (unread === 'true' || unread === '1') {
    where.push('is_read = 0');
  } else if (unread === 'false' || unread === '0') {
    where.push('is_read = 1');
  }
  if (type) {
    where.push('notification_type = ?');
    params.push(type);
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);

  const [rows, unreadCountRows] = await Promise.all([
    query(
      `SELECT n.*, l.loan_code
       FROM notifications n
       LEFT JOIN loans l ON l.id = n.loan_id
       WHERE ${where.join(' AND ')}
       ORDER BY n.created_at DESC
       LIMIT ${safeLimit}`,
      params
    ),
    query(
      'SELECT COUNT(*) AS cnt FROM notifications WHERE recipient_role = ? AND recipient_id = ? AND is_read = 0',
      [req.user.role, req.user.id]
    ),
  ]);

  res.json({
    success: true,
    unread_count: Number(unreadCountRows[0]?.cnt || 0),
    rows,
  });
});

// PATCH /api/reminders/notifications/:id/read
const markNotificationReadHandler = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  await query(
    'UPDATE notifications SET is_read = 1 WHERE id = ? AND recipient_role = ? AND recipient_id = ?',
    [id, req.user.role, req.user.id]
  );
  res.json({ success: true, message: 'Notification marked as read.' });
});

// PATCH /api/reminders/notifications/read-all
const markAllNotificationsReadHandler = asyncHandler(async (req, res) => {
  await query(
    'UPDATE notifications SET is_read = 1 WHERE recipient_role = ? AND recipient_id = ? AND is_read = 0',
    [req.user.role, req.user.id]
  );
  res.json({ success: true, message: 'All notifications marked as read.' });
});

// POST /api/reminders/schedule/:scheduleId/email (Admin sends or previews formal reminder email)
const sendScheduleReminderEmailHandler = asyncHandler(async (req, res) => {
  const scheduleId = Number(req.params.scheduleId);
  const customNote = req.body?.custom_note ? String(req.body.custom_note).slice(0, 1000) : '';
  const previewOnly = Boolean(req.body?.preview);

  const result = await reminderService.sendFormalScheduleReminder(scheduleId, {
    customNote,
    adminId: req.user.id,
    previewOnly,
    req,
  });

  if (previewOnly) {
    return res.json({ success: true, ...result });
  }

  return res.json({
    success: true,
    message: result.delivered
      ? `Formal reminder email sent to ${result.borrower_name} (${result.to}).`
      : `Reminder logged in dev fallback mode for ${result.borrower_name} (${result.to}).`,
    ...result,
  });
});

module.exports = {
  getRemindersHandler,
  triggerRemindersHandler,
  listNotificationsHandler,
  markNotificationReadHandler,
  markAllNotificationsReadHandler,
  sendScheduleReminderEmailHandler,
};
