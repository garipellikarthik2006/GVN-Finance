const { AppError } = require('../middleware/errorMiddleware');
const { isValidVerhoeff } = require('./aadhaarVerifier');

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com',
  'tempmail.com',
  'temp-mail.org',
  'guerrillamail.com',
  'guerrillamail.net',
  '10minutemail.com',
  'yopmail.com',
  'throwawaymail.com',
  'trashmail.com',
  'fakeinbox.com',
  'sharklasers.com',
  'getnada.com',
  'dispostable.com',
  'maildrop.cc',
  'mohmal.com',
  'mintemail.com',
  'tempail.com',
]);

const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password123',
  'password@123',
  '12345678',
  '123456789',
  'qwerty123',
  'admin123',
  'admin@123',
  'welcome123',
  'test@123',
  'borrower@123',
]);

function sanitizeString(val, maxLen = 500) {
  if (val === null || val === undefined) return '';
  return String(val).trim().slice(0, maxLen);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function isDisposableEmail(email) {
  const parts = String(email || '').trim().toLowerCase().split('@');
  if (parts.length !== 2) return false;
  return DISPOSABLE_EMAIL_DOMAINS.has(parts[1]);
}

function validateStrongPassword(password) {
  const pw = String(password || '');
  if (pw.length < 8) {
    return { valid: false, message: 'Password must be at least 8 characters long.' };
  }
  if (pw.length > 128) {
    return { valid: false, message: 'Password must be 128 characters or fewer.' };
  }
  if (COMMON_WEAK_PASSWORDS.has(pw.toLowerCase())) {
    return { valid: false, message: 'This password is too common. Please choose a stronger password.' };
  }
  const hasUpper = /[A-Z]/.test(pw);
  const hasLower = /[a-z]/.test(pw);
  const hasDigit = /\d/.test(pw);
  const hasSpecial = /[^A-Za-z0-9]/.test(pw);
  if (!hasUpper || !hasLower || !hasDigit || !hasSpecial) {
    return {
      valid: false,
      message: 'Password must include uppercase, lowercase, a number, and a special character (e.g., @, #, $, !).',
    };
  }
  return { valid: true };
}

function validateIdNumber(idType, idNumber) {
  const raw = String(idNumber || '').trim();
  const compact = raw.replace(/[\s\-]/g, '').toUpperCase();
  if (!compact || compact.length < 5 || compact.length > 24) {
    return { valid: false, message: 'Please provide a valid government ID number (5–24 characters).' };
  }

  switch (String(idType || '').toLowerCase()) {
    case 'aadhaar': {
      if (!/^[2-9][0-9]{11}$/.test(compact)) {
        return {
          valid: false,
          message: 'Please provide a valid 12-digit Aadhaar number (cannot start with 0 or 1).',
        };
      }
      if (/^(\d)\1{11}$/.test(compact)) {
        return { valid: false, message: 'Aadhaar number cannot consist of repeated identical digits.' };
      }
      if (!isValidVerhoeff(compact)) {
        return {
          valid: false,
          message: 'Invalid Aadhaar number (failed UIDAI Verhoeff checksum verification).',
        };
      }
      return { valid: true, normalized: compact };
    }
    case 'pan': {
      if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(compact)) {
        return {
          valid: false,
          message: 'Please provide a valid 10-character PAN number (format: ABCDE1234F).',
        };
      }
      return { valid: true, normalized: compact };
    }
    case 'passport': {
      if (!/^[A-Z0-9]{6,15}$/.test(compact)) {
        return { valid: false, message: 'Please provide a valid Passport number (6–15 alphanumeric characters).' };
      }
      return { valid: true, normalized: compact };
    }
    case 'driving_license': {
      if (!/^[A-Z0-9]{8,20}$/.test(compact)) {
        return { valid: false, message: 'Please provide a valid Driving License number (8–20 alphanumeric characters).' };
      }
      return { valid: true, normalized: compact };
    }
    case 'voter_id': {
      if (!/^[A-Z0-9]{6,16}$/.test(compact)) {
        return { valid: false, message: 'Please provide a valid Voter ID number (6–16 alphanumeric characters).' };
      }
      return { valid: true, normalized: compact };
    }
    default: {
      if (!/^[A-Z0-9]{5,24}$/.test(compact)) {
        return { valid: false, message: 'ID number must contain only letters and numbers (5–24 characters).' };
      }
      return { valid: true, normalized: compact };
    }
  }
}

function isValidIpAddress(ip) {
  const s = String(ip || '').trim();
  const ipv4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
  const ipv6 = /^[0-9a-fA-F:]{2,45}$/;
  return ipv4.test(s) || (s.includes(':') && ipv6.test(s));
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
  isDisposableEmail,
  validateStrongPassword,
  validateIdNumber,
  isValidIpAddress,
  isValidPhone,
  normalizePhone,
  requireFields,
  assertPositiveNumber,
  assertNonNegativeNumber,
};
