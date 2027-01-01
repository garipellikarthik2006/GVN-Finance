const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { query, pool } = require('../config/database');
const { encryptField, decryptField } = require('../utils/cryptoVault');

/**
 * Automated AES-256-GCM encrypted logical backup & restore verifier.
 * Usage:
 *   node backend/scripts/backupDb.js backup
 *   node backend/scripts/backupDb.js verify <path-to-backup.json.enc>
 */
const TABLES = [
  'admins', 'borrowers', 'loan_applications', 'borrower_documents', 'collaterals',
  'loans', 'payment_schedules', 'transactions', 'notifications', 'verification_records',
  'audit_logs', 'autopay_mandates', 'payment_orders', 'blocked_ips', 'security_events',
  'defaulter_blacklist', 'webhook_events', 'loan_guarantors', 'disbursement_approvals',
  'recovery_actions', 'user_consents', 'grievances', 'data_erasure_requests',
];

async function runBackup() {
  const backupDir = path.resolve(__dirname, '../backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const dump = { created_at: new Date().toISOString(), tables: {} };

  for (const t of TABLES) {
    try {
      dump.tables[t] = await query(`SELECT * FROM ${t}`);
    } catch {
      dump.tables[t] = [];
    }
  }

  const rawJson = JSON.stringify(dump);
  const checksum = crypto.createHash('sha256').update(rawJson).digest('hex');
  const envelope = JSON.stringify({ checksum, payload: encryptField(rawJson) });
  const outName = `gvn-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.enc`;
  const outPath = path.join(backupDir, outName);
  fs.writeFileSync(outPath, envelope, { mode: 0o600 });
  console.log(`Encrypted backup written: ${outPath} (${Buffer.byteLength(envelope)} bytes, sha256=${checksum})`);
}

async function verifyBackup(filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('Backup file not found.');
  const env = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const rawJson = decryptField(env.payload);
  const checksum = crypto.createHash('sha256').update(rawJson).digest('hex');
  if (checksum !== env.checksum) throw new Error('Checksum mismatch — backup file tampered or wrong key.');
  const parsed = JSON.parse(rawJson);
  console.log(`Backup VERIFIED OK! Created: ${parsed.created_at}`);
  for (const [t, rows] of Object.entries(parsed.tables || {})) {
    console.log(`  - ${t}: ${rows.length} row(s)`);
  }
}

const cmd = process.argv[2] || 'backup';
(cmd === 'verify' ? verifyBackup(process.argv[3]) : runBackup())
  .then(async () => { await pool.end().catch(() => {}); process.exit(0); })
  .catch(async (err) => { console.error('Backup error:', err.message); await pool.end().catch(() => {}); process.exit(1); });
