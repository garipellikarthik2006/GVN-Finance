const { query } = require('../config/database');
const notificationService = require('./notificationService');
const { logAudit } = require('../utils/auditLogger');
const { getTodayIST, addDaysToISODate, formatINR, roundMoney } = require('../utils/money');

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatReadableDate(isoDate) {
  if (!isoDate) return '—';
  const d = new Date(`${String(isoDate).slice(0, 10)}T00:00:00+05:30`);
  if (Number.isNaN(d.getTime())) return String(isoDate).slice(0, 10);
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

function getDaysBetweenISO(fromIso, toIso) {
  const a = new Date(`${String(fromIso).slice(0, 10)}T00:00:00Z`);
  const b = new Date(`${String(toIso).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function formatPaymentCategoryLabel(paymentType) {
  const map = {
    interest: 'Interest Payment',
    principal: 'Principal Repayment',
    installment: 'Loan Installment (EMI)',
    settlement: 'Final Settlement (Principal + Interest)',
  };
  return map[paymentType] || String(paymentType || 'Loan Payment').replace(/_/g, ' ');
}

/**
 * Composes a formal, structured payment reminder email (both plain-text and HTML)
 * containing exact customer details and exact amount due breakdown.
 */
function buildFormalPaymentReminderEmail({ schedule, lender, customNote = '' }) {
  const today = getTodayIST();
  const dueIso = String(schedule.due_date).slice(0, 10);
  const daysDelta = getDaysBetweenISO(today, dueIso);
  const formattedDue = formatReadableDate(dueIso);
  const paymentCategory = formatPaymentCategoryLabel(schedule.payment_type);
  const businessName = lender?.business_name || 'GVN Finance';
  const lenderName = lender?.full_name || 'Authorized Lender';
  const lenderPhone = lender?.phone || '—';
  const lenderEmail = lender?.email || '—';

  const principalDue = roundMoney(schedule.principal_due || 0);
  const interestDue = roundMoney(schedule.interest_due || 0);
  const totalScheduledDue = roundMoney(schedule.total_due || 0);
  const amountPaid = roundMoney(schedule.amount_paid || 0);
  const remainingDue = roundMoney(schedule.remaining_due || 0);
  const loanPrincipalOut = roundMoney(schedule.principal_outstanding || 0);
  const loanInterestOut = roundMoney(schedule.interest_outstanding || 0);
  const totalLoanBalance = roundMoney(loanPrincipalOut + loanInterestOut);

  let timingPhrase = `scheduled for ${formattedDue}`;
  let urgencyLabel = 'UPCOMING PAYMENT REMINDER';
  if (daysDelta === 1) {
    timingPhrase = `due tomorrow (${formattedDue})`;
    urgencyLabel = 'ADVANCE PAYMENT REMINDER — DUE TOMORROW';
  } else if (daysDelta > 1) {
    timingPhrase = `due in ${daysDelta} days (${formattedDue})`;
    urgencyLabel = `ADVANCE PAYMENT REMINDER — DUE IN ${daysDelta} DAYS`;
  } else if (daysDelta === 0) {
    timingPhrase = `due today (${formattedDue})`;
    urgencyLabel = 'PAYMENT DUE TODAY';
  } else if (daysDelta !== null && daysDelta < 0) {
    timingPhrase = `overdue since ${formattedDue} (${Math.abs(daysDelta)} day(s) past due)`;
    urgencyLabel = 'OVERDUE PAYMENT NOTICE';
  }

  const subject = daysDelta !== null && daysDelta < 0
    ? `Overdue Payment Notice: ${schedule.loan_code} — ${formatINR(remainingDue)} Due (${formattedDue}) | ${businessName}`
    : `Formal Payment Reminder: ${schedule.loan_code} — ${formatINR(remainingDue)} Due on ${formattedDue} | ${businessName}`;

  const noteSectionText = customNote && customNote.trim()
    ? `\nAdditional Note from Lender:\n${customNote.trim()}\n`
    : '';

  const text = [
    `Dear ${schedule.borrower_name},`,
    '',
    `This is a formal reminder from ${businessName} regarding your upcoming ${paymentCategory.toLowerCase()} for Loan Account ${schedule.loan_code}, which is ${timingPhrase}.`,
    '',
    'CUSTOMER DETAILS:',
    `- Full Name: ${schedule.borrower_name}`,
    `- Borrower ID: ${schedule.borrower_code}`,
    `- Mobile Number: ${schedule.borrower_mobile}`,
    `- Email Address: ${schedule.borrower_email}`,
    ...(schedule.residential_address ? [`- Residential Address: ${schedule.residential_address}`] : []),
    '',
    'PAYMENT & LOAN SUMMARY:',
    `- Loan Account Number: ${schedule.loan_code}`,
    `- Installment Number: #${schedule.installment_number} (${paymentCategory})`,
    `- Scheduled Due Date: ${formattedDue}`,
    `- Principal Component Due: ${formatINR(principalDue)}`,
    `- Interest Component Due: ${formatINR(interestDue)}`,
    `- Scheduled Installment Total: ${formatINR(totalScheduledDue)}`,
    ...(amountPaid > 0 ? [`- Amount Already Paid: ${formatINR(amountPaid)}`] : []),
    `- TOTAL AMOUNT PAYABLE: ${formatINR(remainingDue)}`,
    `- Remaining Loan Principal Outstanding: ${formatINR(loanPrincipalOut)}`,
    `- Total Loan Balance (Principal + Interest): ${formatINR(totalLoanBalance)}`,
    noteSectionText ? noteSectionText.trimEnd() : null,
    '',
    'HOW TO PAY:',
    'Please ensure timely settlement on or before the due date via your GVN Finance Borrower Portal (UPI, NetBanking, Debit/Credit Card, or Wallet) or by contacting our office directly.',
    '',
    'Regards,',
    `${lenderName}`,
    `${businessName}`,
    `Phone: ${lenderPhone} | Email: ${lenderEmail}`,
  ].filter((line) => line !== null).join('\n');

  const rowHtml = (label, value, highlight = false) => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #E2E8F0;color:#475569;font-size:13px;width:46%;">${escapeHtml(label)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #E2E8F0;color:${highlight ? '#1D4ED8' : '#0F172A'};font-size:13px;font-weight:${highlight ? '800' : '600'};text-align:right;">${escapeHtml(value)}</td>
    </tr>
  `;

  const html = `
    <div style="margin:0;padding:24px;background:#F4F6FA;font-family:'Inter',Arial,sans-serif;color:#1E293B;">
      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:640px;margin:0 auto;background:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #E2E8F0;">
        <tr>
          <td style="background:#0B1120;padding:22px 28px;border-bottom:3px solid #315CFD;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#93C5FD;">${escapeHtml(businessName)} • ${escapeHtml(urgencyLabel)}</div>
            <div style="font-size:20px;font-weight:800;color:#FFFFFF;margin-top:6px;">Payment Due: ${escapeHtml(formatINR(remainingDue))} on ${escapeHtml(formattedDue)}</div>
          </td>
        </tr>
        <tr>
          <td style="padding:26px 28px;font-size:14px;line-height:1.65;color:#334155;">
            <p style="margin:0 0 14px;">Dear <strong>${escapeHtml(schedule.borrower_name)}</strong>,</p>
            <p style="margin:0 0 18px;">
              This is a formal reminder from <strong>${escapeHtml(businessName)}</strong> regarding your <strong>${escapeHtml(paymentCategory)}</strong> for Loan Account <strong>${escapeHtml(schedule.loan_code)}</strong>, which is <strong>${escapeHtml(timingPhrase)}</strong>.
            </p>

            <div style="margin:0 0 18px;padding:16px 18px;background:#EFF4FF;border:1px solid #BFDBFE;border-radius:10px;display:flex;justify-content:space-between;align-items:center;">
              <div>
                <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#1E40AF;">Total Amount Payable</div>
                <div style="font-size:24px;font-weight:800;color:#0F172A;margin-top:2px;">${escapeHtml(formatINR(remainingDue))}</div>
              </div>
              <div style="text-align:right;font-size:12.5px;color:#1E3A8A;">
                <div><strong>Due Date:</strong> ${escapeHtml(formattedDue)}</div>
                <div><strong>Loan ID:</strong> ${escapeHtml(schedule.loan_code)}</div>
              </div>
            </div>

            <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#64748B;margin:0 0 6px;">Customer Details</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid #E2E8F0;border-radius:8px;border-collapse:collapse;margin-bottom:18px;">
              ${rowHtml('Customer Name', schedule.borrower_name)}
              ${rowHtml('Borrower ID', schedule.borrower_code)}
              ${rowHtml('Mobile Number', schedule.borrower_mobile)}
              ${rowHtml('Email Address', schedule.borrower_email)}
              ${schedule.residential_address ? rowHtml('Residential Address', schedule.residential_address) : ''}
            </table>

            <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#64748B;margin:0 0 6px;">Exact Payment &amp; Loan Breakdown</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid #E2E8F0;border-radius:8px;border-collapse:collapse;margin-bottom:18px;">
              ${rowHtml('Loan Account Number', schedule.loan_code)}
              ${rowHtml('Installment & Category', `#${schedule.installment_number} — ${paymentCategory}`)}
              ${rowHtml('Scheduled Due Date', formattedDue)}
              ${rowHtml('Principal Component Due', formatINR(principalDue))}
              ${rowHtml('Interest Component Due', formatINR(interestDue))}
              ${rowHtml('Scheduled Installment Total', formatINR(totalScheduledDue))}
              ${amountPaid > 0 ? rowHtml('Already Paid', formatINR(amountPaid)) : ''}
              ${rowHtml('Total Amount Payable Now', formatINR(remainingDue), true)}
              ${rowHtml('Remaining Loan Principal', formatINR(loanPrincipalOut))}
              ${rowHtml('Total Loan Balance', formatINR(totalLoanBalance))}
            </table>

            ${customNote && customNote.trim() ? `
              <div style="margin:0 0 18px;padding:12px 14px;background:#F8FAFC;border-left:3px solid #315CFD;border-radius:6px;font-size:13px;">
                <strong>Note from Lender:</strong> ${escapeHtml(customNote.trim())}
              </div>
            ` : ''}

            <p style="margin:0 0 14px;font-size:13.5px;">
              Please ensure timely payment on or before <strong>${escapeHtml(formattedDue)}</strong> via your GVN Finance Borrower Portal (UPI, NetBanking, Card, or Wallet) or contact our office for assistance.
            </p>
            <p style="margin:0;font-size:13px;color:#475569;">
              Regards,<br />
              <strong>${escapeHtml(lenderName)}</strong> • ${escapeHtml(businessName)}<br />
              Phone: ${escapeHtml(lenderPhone)} • Email: ${escapeHtml(lenderEmail)}
            </p>
          </td>
        </tr>
        <tr>
          <td style="padding:14px 28px;background:#F8FAFC;border-top:1px solid #E2E8F0;font-size:11.5px;color:#64748B;">
            Official payment reminder issued by ${escapeHtml(businessName)}. Please disregard if you have already completed this payment.
          </td>
        </tr>
      </table>
    </div>
  `;

  return {
    subject,
    text,
    html,
    formattedDue,
    paymentCategory,
    remainingDue,
    daysDelta,
  };
}

/**
 * Synchronizes payment_schedules statuses and parent loan overdue status
 * against today's date in Asia/Kolkata timezone.
 */
async function syncScheduleStatuses() {
  const today = getTodayIST();

  // Mark past due schedules as Overdue
  await query(
    `UPDATE payment_schedules
     SET status = 'Overdue'
     WHERE remaining_due > 0
       AND status IN ('Upcoming', 'Due Today', 'Partial')
       AND due_date < ?`,
    [today]
  );

  // Mark today's schedules as Due Today (unless already Partial/Paid)
  await query(
    `UPDATE payment_schedules
     SET status = 'Due Today'
     WHERE remaining_due > 0
       AND status = 'Upcoming'
       AND due_date = ?`,
    [today]
  );

  // Sync Active loans with overdue schedules -> Overdue
  await query(
    `UPDATE loans l
     SET l.status = 'Overdue'
     WHERE l.status = 'Active'
       AND EXISTS (
         SELECT 1 FROM payment_schedules ps
         WHERE ps.loan_id = l.id AND ps.status = 'Overdue' AND ps.remaining_due > 0
       )`
  );

  return { syncedAt: new Date().toISOString(), today };
}

/**
 * Returns the 6 structured reminder buckets for the Smart Repayment Reminder dashboard.
 */
async function getReminderBuckets() {
  await syncScheduleStatuses();

  const today = getTodayIST();
  const tomorrow = addDaysToISODate(today, 1);
  const weekEnd = addDaysToISODate(today, 7);

  const baseSelect = `
    SELECT
      ps.id AS schedule_id,
      ps.loan_id,
      ps.borrower_id,
      ps.installment_number,
      ps.payment_type,
      ps.due_date,
      ps.principal_due,
      ps.interest_due,
      ps.total_due,
      ps.amount_paid,
      ps.remaining_due,
      ps.status AS payment_status,
      ps.paid_at,
      l.loan_code,
      l.principal_outstanding,
      l.interest_outstanding,
      (l.principal_outstanding + l.interest_outstanding) AS loan_remaining_balance,
      b.full_name AS borrower_name,
      b.borrower_code,
      b.mobile AS borrower_mobile,
      b.email AS borrower_email,
      (SELECT am.mandate_code FROM autopay_mandates am WHERE am.borrower_id = b.id AND am.status = 'Active' ORDER BY am.id DESC LIMIT 1) AS active_autopay_code,
      (SELECT am.max_debit_amount FROM autopay_mandates am WHERE am.borrower_id = b.id AND am.status = 'Active' ORDER BY am.id DESC LIMIT 1) AS active_autopay_limit
    FROM payment_schedules ps
    JOIN loans l ON l.id = ps.loan_id
    JOIN borrowers b ON b.id = ps.borrower_id
    WHERE l.status IN ('Active', 'Overdue', 'Settled')
  `;

  const [todayRows, tomorrowRows, thisWeekRows, upcomingRows, overdueRows, completedRows] = await Promise.all([
    query(`${baseSelect} AND ps.remaining_due > 0 AND ps.due_date = ? AND ps.status != 'Paid' ORDER BY ps.due_date ASC`, [today]),
    query(`${baseSelect} AND ps.remaining_due > 0 AND ps.due_date = ? AND ps.status != 'Paid' ORDER BY ps.due_date ASC`, [tomorrow]),
    query(`${baseSelect} AND ps.remaining_due > 0 AND ps.due_date >= ? AND ps.due_date <= ? AND ps.status != 'Paid' ORDER BY ps.due_date ASC`, [today, weekEnd]),
    query(`${baseSelect} AND ps.remaining_due > 0 AND ps.due_date > ? AND ps.status != 'Paid' ORDER BY ps.due_date ASC LIMIT 50`, [tomorrow]),
    query(`${baseSelect} AND ps.remaining_due > 0 AND (ps.status = 'Overdue' OR ps.due_date < ?) AND ps.status != 'Paid' ORDER BY ps.due_date ASC`, [today]),
    query(`${baseSelect} AND ps.status = 'Paid' ORDER BY ps.paid_at DESC, ps.due_date DESC LIMIT 50`),
  ]);

  const sumRemaining = (rows) => roundMoney(rows.reduce((acc, r) => acc + Number(r.remaining_due || 0), 0));

  return {
    today_date: today,
    tomorrow_date: tomorrow,
    summary: {
      today_count: todayRows.length,
      today_expected: sumRemaining(todayRows),
      tomorrow_count: tomorrowRows.length,
      tomorrow_expected: sumRemaining(tomorrowRows),
      this_week_count: thisWeekRows.length,
      this_week_expected: sumRemaining(thisWeekRows),
      overdue_count: overdueRows.length,
      overdue_amount: sumRemaining(overdueRows),
      upcoming_count: upcomingRows.length,
      completed_count: completedRows.length,
    },
    buckets: {
      today: todayRows,
      tomorrow: tomorrowRows,
      this_week: thisWeekRows,
      upcoming: upcomingRows,
      overdue: overdueRows,
      completed: completedRows,
    },
  };
}

/**
 * Automated daily reminder engine (called by Node Cron or manual trigger).
 * Prevents duplicate reminders using dedup_key per day & schedule.
 */
async function runDailyReminderCheck({ sendEmail = true } = {}) {
  await syncScheduleStatuses();

  const today = getTodayIST();
  const tomorrow = addDaysToISODate(today, 1);
  const admin = await notificationService.getPrimaryAdmin();
  if (!admin) return { skipped: true, reason: 'No admin account configured.' };

  const shouldEmail = sendEmail && Boolean(admin.email_reminders_enabled);

  const dueRows = await query(
    `SELECT ps.id AS schedule_id, ps.loan_id, ps.borrower_id, ps.installment_number, ps.payment_type,
            ps.due_date, ps.principal_due, ps.interest_due, ps.total_due, ps.amount_paid, ps.remaining_due, ps.status,
            l.loan_code, l.principal_outstanding, l.interest_outstanding,
            b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile, b.email AS borrower_email,
            b.residential_address
     FROM payment_schedules ps
     JOIN loans l ON l.id = ps.loan_id
     JOIN borrowers b ON b.id = ps.borrower_id
     WHERE l.status IN ('Active', 'Overdue')
       AND ps.remaining_due > 0
       AND ps.status != 'Paid'
       AND ps.due_date <= ?`,
    [tomorrow]
  );

  const dueToday = dueRows.filter((r) => r.due_date === today);
  const dueTomorrow = dueRows.filter((r) => r.due_date === tomorrow);
  const overdue = dueRows.filter((r) => r.due_date < today);

  let createdCount = 0;

  // 1. Daily summary notification to Lender (Exact prompt phrasing)
  if (dueToday.length > 0 || overdue.length > 0) {
    const todayTotal = roundMoney(dueToday.reduce((sum, r) => sum + Number(r.remaining_due), 0));
    const uniqueBorrowersToday = new Set(dueToday.map((r) => r.borrower_id)).size;

    const summaryMsg =
      dueToday.length > 0
        ? `Good Morning! Today, ${uniqueBorrowersToday} borrower${uniqueBorrowersToday === 1 ? '' : 's'} ${uniqueBorrowersToday === 1 ? 'has' : 'have'} payments due. Expected collection: ${formatINR(todayTotal)}.`
        : `Good Morning! ${overdue.length} overdue payment(s) require follow-up today.`;

    const res = await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      type: 'daily_summary',
      title: 'Daily Repayment Summary',
      message: summaryMsg,
      dedupKey: `admin-daily-summary-${today}`,
      emailTo: admin.email,
      sendEmail: shouldEmail && Boolean(admin.daily_digest_enabled),
    });
    if (res.created) createdCount += 1;
  }

  // 2. Per-schedule notifications (Today, Tomorrow, Overdue) for both Lender & Borrower
  for (const row of dueToday) {
    const amt = formatINR(row.remaining_due);
    const adminNotif = await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      loanId: row.loan_id,
      scheduleId: row.schedule_id,
      type: 'payment_due_today',
      title: `Due Today: ${row.borrower_name} (${amt})`,
      message: `${row.borrower_name} (${row.borrower_mobile}) has a ${row.payment_type} payment of ${amt} due today for ${row.loan_code}.`,
      dedupKey: `admin-today-${row.schedule_id}-${today}`,
    });
    if (adminNotif.created) createdCount += 1;

    const emailPayload = buildFormalPaymentReminderEmail({ schedule: row, lender: admin });
    const brwNotif = await notificationService.createNotification({
      recipientRole: 'borrower',
      recipientId: row.borrower_id,
      loanId: row.loan_id,
      scheduleId: row.schedule_id,
      type: 'payment_due_today',
      title: `Payment Due Today (${amt})`,
      message: emailPayload.text,
      html: emailPayload.html,
      subject: emailPayload.subject,
      dedupKey: `borrower-today-${row.schedule_id}-${today}`,
      emailTo: row.borrower_email,
      sendEmail: shouldEmail,
    });
    if (brwNotif.created) createdCount += 1;
  }

  for (const row of dueTomorrow) {
    const amt = formatINR(row.remaining_due);
    const adminNotif = await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      loanId: row.loan_id,
      scheduleId: row.schedule_id,
      type: 'payment_due_tomorrow',
      title: `Due Tomorrow: ${row.borrower_name} (${amt})`,
      message: `Upcoming tomorrow: ${row.borrower_name} (${row.borrower_mobile}) owes ${amt} (${row.payment_type}) on ${row.loan_code}.`,
      dedupKey: `admin-tomorrow-${row.schedule_id}-${today}`,
    });
    if (adminNotif.created) createdCount += 1;

    const emailPayload = buildFormalPaymentReminderEmail({ schedule: row, lender: admin });
    const brwNotif = await notificationService.createNotification({
      recipientRole: 'borrower',
      recipientId: row.borrower_id,
      loanId: row.loan_id,
      scheduleId: row.schedule_id,
      type: 'payment_due_tomorrow',
      title: `Upcoming Payment Tomorrow (${amt})`,
      message: emailPayload.text,
      html: emailPayload.html,
      subject: emailPayload.subject,
      dedupKey: `borrower-tomorrow-${row.schedule_id}-${today}`,
      emailTo: row.borrower_email,
      sendEmail: shouldEmail,
    });
    if (brwNotif.created) createdCount += 1;
  }

  for (const row of overdue) {
    const amt = formatINR(row.remaining_due);
    const adminNotif = await notificationService.createNotification({
      recipientRole: 'admin',
      recipientId: admin.id,
      loanId: row.loan_id,
      scheduleId: row.schedule_id,
      type: 'payment_overdue',
      title: `Overdue: ${row.borrower_name} (${amt})`,
      message: `Overdue since ${row.due_date}: ${row.borrower_name} (${row.borrower_mobile}) owes ${amt} on ${row.loan_code}.`,
      dedupKey: `admin-overdue-${row.schedule_id}-${today}`,
    });
    if (adminNotif.created) createdCount += 1;

    const emailPayload = buildFormalPaymentReminderEmail({ schedule: row, lender: admin });
    const brwNotif = await notificationService.createNotification({
      recipientRole: 'borrower',
      recipientId: row.borrower_id,
      loanId: row.loan_id,
      scheduleId: row.schedule_id,
      type: 'payment_overdue',
      title: `Overdue Payment Notice (${amt})`,
      message: emailPayload.text,
      html: emailPayload.html,
      subject: emailPayload.subject,
      dedupKey: `borrower-overdue-${row.schedule_id}-${today}`,
      emailTo: row.borrower_email,
      sendEmail: shouldEmail,
    });
    if (brwNotif.created) createdCount += 1;
  }

  return {
    date: today,
    dueTodayCount: dueToday.length,
    dueTomorrowCount: dueTomorrow.length,
    overdueCount: overdue.length,
    notificationsCreated: createdCount,
  };
}

/**
 * Sends a formal, lender-triggered payment reminder email for a specific schedule row.
 */
async function sendFormalScheduleReminder(scheduleId, { customNote = '', adminId = null, previewOnly = false, req = null } = {}) {
  await syncScheduleStatuses();

  const rows = await query(
    `SELECT ps.id AS schedule_id, ps.loan_id, ps.borrower_id, ps.installment_number, ps.payment_type,
            ps.due_date, ps.principal_due, ps.interest_due, ps.total_due, ps.amount_paid, ps.remaining_due, ps.status,
            l.loan_code, l.principal_outstanding, l.interest_outstanding,
            b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile, b.email AS borrower_email,
            b.residential_address
     FROM payment_schedules ps
     JOIN loans l ON l.id = ps.loan_id
     JOIN borrowers b ON b.id = ps.borrower_id
     WHERE ps.id = ? LIMIT 1`,
    [Number(scheduleId)]
  );
  if (rows.length === 0) {
    const err = new Error('Payment schedule not found.');
    err.statusCode = 404;
    throw err;
  }
  const schedule = rows[0];
  if (schedule.status === 'Paid' || Number(schedule.remaining_due) <= 0) {
    const err = new Error('This scheduled payment is already settled.');
    err.statusCode = 400;
    throw err;
  }
  if (!schedule.borrower_email) {
    const err = new Error('Borrower does not have an email address on file.');
    err.statusCode = 400;
    throw err;
  }

  const lender = await notificationService.getPrimaryAdmin();
  const emailPayload = buildFormalPaymentReminderEmail({ schedule, lender, customNote });

  if (previewOnly) {
    return {
      preview: true,
      to: schedule.borrower_email,
      borrower_name: schedule.borrower_name,
      loan_code: schedule.loan_code,
      due_date: schedule.due_date,
      remaining_due: roundMoney(schedule.remaining_due),
      subject: emailPayload.subject,
      text: emailPayload.text,
      html: emailPayload.html,
    };
  }

  const mailRes = await notificationService.sendEmailSafe({
    to: schedule.borrower_email,
    subject: emailPayload.subject,
    text: emailPayload.text,
    html: emailPayload.html,
  });

  if (!mailRes.delivered && !mailRes.fallback) {
    const err = new Error(`Failed to send reminder email: ${mailRes.error || 'SMTP delivery error'}`);
    err.statusCode = 502;
    throw err;
  }

  const notifType = emailPayload.daysDelta === 0
    ? 'payment_due_today'
    : (emailPayload.daysDelta !== null && emailPayload.daysDelta < 0 ? 'payment_overdue' : 'payment_due_tomorrow');

  await query(
    `INSERT INTO notifications (
      recipient_role, recipient_id, loan_id, schedule_id,
      notification_type, title, message, dedup_key, email_sent, email_sent_at
    ) VALUES ('borrower', ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    [
      schedule.borrower_id,
      schedule.loan_id,
      schedule.schedule_id,
      notifType,
      `Payment Reminder (${formatINR(schedule.remaining_due)} due ${emailPayload.formattedDue})`,
      emailPayload.text,
      mailRes.delivered ? 1 : 0,
      mailRes.delivered ? new Date() : null,
    ]
  );

  await logAudit({
    actorRole: 'admin',
    actorId: adminId,
    action: 'SEND_PAYMENT_REMINDER_EMAIL',
    entityType: 'payment_schedule',
    entityId: schedule.schedule_id,
    details: {
      loan_code: schedule.loan_code,
      borrower_name: schedule.borrower_name,
      to: schedule.borrower_email,
      due_date: schedule.due_date,
      amount_due: roundMoney(schedule.remaining_due),
      delivered: Boolean(mailRes.delivered),
      fallback: Boolean(mailRes.fallback),
    },
    req,
  });

  return {
    sent: true,
    delivered: Boolean(mailRes.delivered),
    fallback: Boolean(mailRes.fallback),
    messageId: mailRes.messageId || null,
    to: schedule.borrower_email,
    borrower_name: schedule.borrower_name,
    loan_code: schedule.loan_code,
    amount_due: roundMoney(schedule.remaining_due),
    due_date: emailPayload.formattedDue,
    subject: emailPayload.subject,
  };
}

module.exports = {
  syncScheduleStatuses,
  getReminderBuckets,
  runDailyReminderCheck,
  buildFormalPaymentReminderEmail,
  sendFormalScheduleReminder,
};
