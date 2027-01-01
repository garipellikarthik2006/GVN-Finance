const { query } = require('../config/database');
const { decryptBorrowerRow } = require('../utils/cryptoVault');

async function findById(id) {
  const rows = await query(
    `SELECT l.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile,
            b.email AS borrower_email, b.residential_address, b.id_type, b.id_number, b.occupation
     FROM loans l
     JOIN borrowers b ON b.id = l.borrower_id
     WHERE l.id = ? LIMIT 1`,
    [id]
  );
  return rows[0] ? decryptBorrowerRow(rows[0]) : null;
}

async function findAll({ borrowerId = null, status = '', search = '', limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];

  if (borrowerId) {
    where.push('l.borrower_id = ?');
    params.push(borrowerId);
  }
  if (status) {
    const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.length === 1) {
      where.push('l.status = ?');
      params.push(statuses[0]);
    } else if (statuses.length > 1) {
      where.push(`l.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
  }
  if (search) {
    where.push('(l.loan_code LIKE ? OR b.full_name LIKE ? OR b.mobile LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const rows = await query(
    `SELECT l.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile,
            (SELECT COUNT(*) FROM payment_schedules ps WHERE ps.loan_id = l.id AND ps.status = 'Overdue') AS overdue_installments
     FROM loans l
     JOIN borrowers b ON b.id = l.borrower_id
     ${whereSql}
     ORDER BY l.created_at DESC
     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    params
  );

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM loans l JOIN borrowers b ON b.id = l.borrower_id ${whereSql}`,
    params
  );

  return { rows, total: Number(countRows[0]?.total || 0) };
}

module.exports = {
  findById,
  findAll,
};
