const { AppError } = require('../middleware/errorMiddleware');

function sanitizeString(val, maxLen = 500) {
  if (val === null || val === undefined) return '';
  return String(val).trim().slice(0, maxLen);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function isValidPhone(phone) {
  const cleaned = String(phone || '').replace(/[\s\-()]/g, '');
  return /^\+?[0-9]{10,15}$/.test(cleaned);
}

function normalizePhone(phone) {
  return String(phone || '').trim().replace(/(?!^\+)[^\d]/g, '').slice(0, 24);
}

function requireFields(body, fields) {
  const missing = [];
  for (const field of fields) {
    const val = body[field];
    if (val === undefined || val === null || String(val).trim() === '') {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    throw new AppError(`Missing required fields: ${missing.join(', ')}`, 400, { missing });
  }
}

function assertPositiveNumber(value, fieldName) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new AppError(`${fieldName} must be a positive number.`, 400);
  }
  return num;
}

function assertNonNegativeNumber(value, fieldName) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new AppError(`${fieldName} must be zero or greater.`, 400);
  }
  return num;
}

module.exports = {
  sanitizeString,
  isValidEmail,
  isValidPhone,
  normalizePhone,
  requireFields,
  assertPositiveNumber,
  assertNonNegativeNumber,
};
