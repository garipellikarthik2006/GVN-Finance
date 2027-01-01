const { query } = require('../config/database');
const { hashBlacklistIdentifier } = require('../utils/cryptoVault');
const { maskIdNumber, maskAccountNumber } = require('../utils/securityConfig');

function maskPreview(type, value) {
  const s = String(value || '').trim();
  if (!s) return '***';
  switch (String(type).toLowerCase()) {
    case 'email': {
      const at = s.indexOf('@');
      return at > 1 ? `${s.slice(0, 2)}****${s.slice(at)}` : '***';
    }
    case 'mobile': {
      const d = s.replace(/\D/g, '');
      return d.length >= 4 ? `******${d.slice(-4)}` : '***';
    }
    case 'bank_account':
      return maskAccountNumber(s);
    case 'upi_id': {
      const at = s.indexOf('@');
      return at > 1 ? `${s.slice(0, 2)}***${s.slice(at)}` : '***';
    }
    default:
      return maskIdNumber(s);
  }
}

function canonicalType(type) {
  const t = String(type || '').toLowerCase();
  if (['aadhaar', 'pan', 'passport', 'driving_license', 'voter_id', 'other', 'id_number'].includes(t)) {
    return t === 'aadhaar' || t === 'pan' ? t : 'id_number';
  }
  if (['email', 'mobile', 'bank_account', 'upi_id'].includes(t)) return t;
  return 'id_number';
}

async function addToBlacklist({ type, value, reason, sourceBorrowerCode = null, addedBy = null }) {
  const hash = hashBlacklistIdentifier(type, value);
  if (!hash) return null;
  const dbType = canonicalType(type);
  const preview = maskPreview(dbType, value);
  const safeReason = String(reason || 'Flagged as fraudulent/defaulter').trim().slice(0, 500);

  await query(
    `INSERT INTO defaulter_blacklist (identifier_type, identifier_hash, masked_preview, reason, source_borrower_code, added_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       reason = VALUES(reason),
       source_borrower_code = COALESCE(VALUES(source_borrower_code), source_borrower_code),
       added_by = COALESCE(VALUES(added_by), added_by)`,
    [dbType, hash, preview, safeReason, sourceBorrowerCode, addedBy]
  );

  return { identifier_type: dbType, identifier_hash: hash, masked_preview: preview, reason: safeReason };
}

async function blacklistBorrowerIdentifiers(borrower, reason, addedBy = null) {
  if (!borrower) return [];
  const entries = [
    { type: borrower.id_type || 'id_number', value: borrower.id_number },
    { type: 'email', value: borrower.email },
    { type: 'mobile', value: borrower.mobile },
    { type: 'bank_account', value: borrower.bank_account_number },
    { type: 'upi_id', value: borrower.upi_id },
  ].filter((e) => e.value && String(e.value).trim() !== '');

  const results = [];
  for (const e of entries) {
    const res = await addToBlacklist({
      type: e.type,
      value: e.value,
      reason,
      sourceBorrowerCode: borrower.borrower_code || null,
      addedBy,
    });
    if (res) results.push(res);
  }
  return results;
}

async function checkRegistrationBlacklist({ idNumber, email, mobile }) {
  const checks = [];
  if (idNumber) checks.push(hashBlacklistIdentifier('id_number', idNumber));
  if (email) checks.push(hashBlacklistIdentifier('email', email));
  if (mobile) checks.push(hashBlacklistIdentifier('mobile', mobile));
  const validHashes = checks.filter(Boolean);
  if (validHashes.length === 0) return { blacklisted: false, match: null };

  const placeholders = validHashes.map(() => '?').join(',');
  try {
    const rows = await query(
      `SELECT id, identifier_type, masked_preview, reason, created_at
       FROM defaulter_blacklist
       WHERE identifier_hash IN (${placeholders})
       LIMIT 1`,
      validHashes
    );
    if (rows.length > 0) {
      return { blacklisted: true, match: rows[0] };
    }
  } catch (err) {
    console.warn('[Blacklist] check skipped:', err.message);
  }
  return { blacklisted: false, match: null };
}

module.exports = {
  maskPreview,
  addToBlacklist,
  blacklistBorrowerIdentifiers,
  checkRegistrationBlacklist,
};
