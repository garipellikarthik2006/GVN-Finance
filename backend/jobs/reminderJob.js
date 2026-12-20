const cron = require('node-cron');
const { query } = require('../config/database');
const reminderService = require('../services/reminderService');

let activeTask = null;

async function startReminderJob() {
  try {
    const rows = await query(
      'SELECT reminder_hour, reminder_minute, timezone FROM admins ORDER BY id ASC LIMIT 1'
    );
    const hour = rows[0]?.reminder_hour ?? Number(process.env.REMINDER_CRON_HOUR ?? 8);
    const minute = rows[0]?.reminder_minute ?? Number(process.env.REMINDER_CRON_MINUTE ?? 0);
    const timezone = rows[0]?.timezone || process.env.REMINDER_TIMEZONE || 'Asia/Kolkata';

    if (activeTask) {
      activeTask.stop();
      activeTask = null;
    }

    const expression = `${minute} ${hour} * * *`;
    activeTask = cron.schedule(
      expression,
      async () => {
        try {
          console.log(`[Cron] Running daily GVN Finance repayment check (${timezone})...`);
          const summary = await reminderService.runDailyReminderCheck({ sendEmail: true });
          console.log('[Cron] Daily check completed:', summary);
        } catch (err) {
          console.error('[Cron] Reminder job failed:', err.message);
        }
      },
      { timezone }
    );

    console.log(`Smart Repayment Reminder Cron scheduled at ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} (${timezone}).`);
  } catch (err) {
    console.warn('Reminder cron initialization deferred (DB may not be initialized yet):', err.message);
  }
}

async function rescheduleFromSettings() {
  return startReminderJob();
}

module.exports = {
  startReminderJob,
  rescheduleFromSettings,
};
