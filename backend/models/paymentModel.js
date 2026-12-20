const { query } = require('../config/database');

async function getTransactions({ borrowerId = null, loanId = null, type = '', fromDate = '', toDate = '', search = '', limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];

  if (borrowerId) {
    where.push('t.borrower_id = ?');
    params.push(borrowerId);
  }
  if (loanId) {
    where.push('t.loan_id = ?');
    params.push(loanId);
  }
  if (type) {
    where.push('t.transaction_type = ?');
    params.push(type);
  }
  if (fromDate) {
    where.push('DATE(t.transaction_date) >= ?');
    params.push(fromDate);
  }
  if (toDate) {
    where.push('DATE(t.transaction_date) <= ?');
    params.push(toDate);
  }
  if (search) {
    where.push('(t.transaction_code LIKE ? OR t.reference_number LIKE ? OR l.loan_code LIKE ? OR b.full_name LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const rows = await query(
    `SELECT t.*, b.full_name AS borrower_name, b.borrower_code, b.mobile AS borrower_mobile,
            l.loan_code
     FROM transactions t
     JOIN borrowers b ON b.id = t.borrower_id
     JOIN loans l ON l.id = t.loan_id
     ${whereSql}
     ORDER BY t.transaction_date DESC, t.id DESC
     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    params
  );

  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM transactions t
     JOIN borrowers b ON b.id = t.borrower_id
     JOIN loans l ON l.id = t.loan_id
     ${whereSql}`,
    params
  );

  return { rows, total: Number(countRows[0]?.total || 0) };
}

module.exports = { getTransactions };
