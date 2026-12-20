const bcrypt = require('bcryptjs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { query } = require('../config/database');

async function ensureSingleAdmin({ syncExisting = false } = {}) {
  const fullName = process.env.ADMIN_NAME || 'GVN Finance Owner';
  const email = (process.env.ADMIN_EMAIL || 'owner@loanvault.local').trim().toLowerCase();
  const phone = process.env.ADMIN_PHONE || '+919876543210';
  const password = process.env.ADMIN_PASSWORD || 'ChangeMe@LoanVault2026!';
  const rawBiz = process.env.ADMIN_BUSINESS_NAME || 'GVN Finance';
  const businessName = rawBiz === 'LoanVault Private Lending' ? 'GVN Finance' : rawBiz;
  const reminderHour = Number(process.env.REMINDER_CRON_HOUR ?? 8);
  const reminderMinute = Number(process.env.REMINDER_CRON_MINUTE ?? 0);
  const timezone = process.env.REMINDER_TIMEZONE || 'Asia/Kolkata';

  const existing = await query('SELECT id, email, full_name FROM admins ORDER BY id ASC LIMIT 1');
  if (existing.length > 0) {
    if (syncExisting || existing[0].email !== email) {
      const passwordHash = await bcrypt.hash(password, 12);
      await query(
        `UPDATE admins
         SET full_name = ?, email = ?, phone = ?, password_hash = ?, business_name = ?,
             reminder_hour = ?, reminder_minute = ?, timezone = ?
         WHERE id = ?`,
        [fullName, email, phone, passwordHash, businessName, reminderHour, reminderMinute, timezone, existing[0].id]
      );
      console.log(`Authorized lender account synced from .env: ${email} (ID: ${existing[0].id})`);
      return { id: existing[0].id, email, full_name: fullName, synced: true };
    }
    console.log(`Authorized lender account already exists: ${existing[0].email}`);
    return existing[0];
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const result = await query(
    `INSERT INTO admins (
      full_name, email, phone, password_hash, business_name,
      reminder_hour, reminder_minute, timezone
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [fullName, email, phone, passwordHash, businessName, reminderHour, reminderMinute, timezone]
  );

  console.log(`Single authorized lender account created: ${email} (ID: ${result.insertId})`);
  return { id: result.insertId, email, full_name: fullName };
}

if (require.main === module) {
  ensureSingleAdmin({ syncExisting: true })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Failed to setup admin:', err);
      process.exit(1);
    });
}

module.exports = { ensureSingleAdmin };
