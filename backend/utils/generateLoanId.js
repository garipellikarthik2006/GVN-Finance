const crypto = require('crypto');
const { query } = require('../config/database');

async function generateUniqueCode(prefix, table, column) {
  const year = new Date().getFullYear();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const suffix = crypto.randomInt(1000, 9999);
    const code = `${prefix}-${year}-${suffix}`;
    const rows = await query(`SELECT id FROM ${table} WHERE ${column} = ? LIMIT 1`, [code]);
    if (rows.length === 0) return code;
  }
  const fallback = `${prefix}-${year}-${Date.now().toString().slice(-6)}`;
  return fallback;
}

async function generateLoanId() {
  return generateUniqueCode('LN', 'loans', 'loan_code');
}

async function generateApplicationCode() {
  return generateUniqueCode('APP', 'loan_applications', 'application_code');
}

async function generateBorrowerCode() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const code = `BRW-${crypto.randomInt(1000, 99999)}`;
    const rows = await query('SELECT id FROM borrowers WHERE borrower_code = ? LIMIT 1', [code]);
    if (rows.length === 0) return code;
  }
  return `BRW-${Date.now().toString().slice(-6)}`;
}

async function generateTransactionCode() {
  const year = new Date().getFullYear();
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `TXN-${year}-${rand}`;
}

module.exports = {
  generateLoanId,
  generateApplicationCode,
  generateBorrowerCode,
  generateTransactionCode,
};
