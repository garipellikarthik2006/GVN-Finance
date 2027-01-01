const { query } = require('../config/database');
const { maskIdNumber, maskAccountNumber } = require('../utils/securityConfig');
const { decryptBorrowerRow, blindIndex } = require('../utils/cryptoVault');
const { normalizeIdNumber } = require('../utils/securityConfig');

async function findById(id) {
  const rows = await query(
    `SELECT id, borrower_code, full_name, dob, mobile, email, residential_address,
            occupation, monthly_income, id_type, id_number,
            emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
            bank_account_holder, bank_account_number, bank_ifsc, bank_name, upi_id,
            face_scan_verified, face_scanned_at,
            face_match_status, face_match_score, face_match_details, face_matched_at,
            CASE WHEN face_photo_path IS NOT NULL THEN 1 ELSE 0 END AS has_face_photo,
            status, last_login_at, created_at, updated_at
     FROM borrowers WHERE id = ? LIMIT 1`,
    [id]
  );
  return rows[0] ? decryptBorrowerRow(rows[0]) : null;
}

async function findByEmail(email) {
  const rows = await query('SELECT * FROM borrowers WHERE email = ? LIMIT 1', [email.toLowerCase()]);
  return rows[0] ? decryptBorrowerRow(rows[0]) : null;
}

async function findAllWithSummary({ search = '', status = '', sortBy = 'created_at', sortDir = 'DESC', limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];

  if (search) {
    const normSearchId = normalizeIdNumber(search);
    const searchIdHash = normSearchId.length >= 8 ? blindIndex(normSearchId, 'id_number') : null;
    if (searchIdHash) {
      where.push('(b.full_name LIKE ? OR b.mobile LIKE ? OR b.email LIKE ? OR b.borrower_code LIKE ? OR b.id_number_hash = ?)');
      const like = `%${search}%`;
      params.push(like, like, like, like, searchIdHash);
    } else {
      where.push('(b.full_name LIKE ? OR b.mobile LIKE ? OR b.email LIKE ? OR b.borrower_code LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }
  }
  if (status) {
    where.push('b.status = ?');
    params.push(status);
  }

  const SORT_MAP = {
    full_name: 'b.full_name',
    monthly_income: 'b.monthly_income',
    active_loans_count: 'active_loans_count',
    total_principal_outstanding: 'total_principal_outstanding',
    created_at: 'b.created_at',
  };
  const orderCol = SORT_MAP[sortBy] || 'b.created_at';
  const orderDir = String(sortDir).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const rows = await query(
    `SELECT b.id, b.borrower_code, b.full_name, b.dob, b.mobile, b.email,
            b.occupation, b.monthly_income, b.id_type, b.id_number,
            b.face_scan_verified, b.face_match_status, b.face_match_score, b.face_matched_at,
            b.kyc_risk_flag, b.kyc_risk_reason, b.locked_until, b.last_login_ip, b.registration_ip,
            CASE WHEN b.face_photo_path IS NOT NULL THEN 1 ELSE 0 END AS has_face_photo,
            b.status, b.created_at,
            COUNT(DISTINCT CASE WHEN l.status IN ('Active','Overdue') THEN l.id END) AS active_loans_count,
            COALESCE(SUM(CASE WHEN l.status IN ('Active','Overdue') THEN l.principal_outstanding ELSE 0 END), 0) AS total_principal_outstanding,
            COALESCE(SUM(CASE WHEN l.status IN ('Active','Overdue') THEN l.interest_outstanding ELSE 0 END), 0) AS total_interest_outstanding,
            COALESCE(SUM(l.total_paid), 0) AS total_repaid
     FROM borrowers b
     LEFT JOIN loans l ON l.borrower_id = b.id
     ${whereSql}
     GROUP BY b.id
     ORDER BY ${orderCol} ${orderDir}, b.id DESC
     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    params
  );

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM borrowers b ${whereSql}`,
    params
  );

  // Decrypt before masking so ciphertext never leaks in list views
  const maskedRows = rows.map((r) => {
    const plain = decryptBorrowerRow(r);
    return {
      ...plain,
      id_number: maskIdNumber(plain.id_number),
      bank_account_number: plain.bank_account_number ? maskAccountNumber(plain.bank_account_number) : undefined,
    };
  });

  return { rows: maskedRows, total: Number(countRows[0]?.total || 0) };
}

module.exports = {
  findById,
  findByEmail,
  findAllWithSummary,
};
