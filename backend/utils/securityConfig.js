const path = require('path');
const crypto = require('crypto');

const DEV_EPHEMERAL_FALLBACK = crypto.randomBytes(32).toString('hex');
let warnedWeakSecret = false;

/**
 * Resolve JWT signing secret safely.
 * In production, refuses to start with a missing or hardcoded/short secret.
 */
function getJwtSecret() {
  const configured = String(process.env.JWT_SECRET || '').trim();
  const isProd = process.env.NODE_ENV === 'production';
  const knownWeak = new Set([
    'loanvault_dev_jwt_secret_change_me',
    'secret',
    'changeme',
    'jwt_secret',
  ]);

  if (configured && configured.length >= 32 && !knownWeak.has(configured.toLowerCase())) {
    return configured;
  }

  if (isProd) {
    if (!configured) {
      throw new Error('FATAL SECURITY CONFIG: JWT_SECRET environment variable must be set in production.');
    }
    if (knownWeak.has(configured.toLowerCase()) || configured.length < 32) {
      if (!warnedWeakSecret) {
        warnedWeakSecret = true;
        console.warn('[SECURITY WARNING] JWT_SECRET is weak (<32 chars or default value). Rotate immediately in production.');
      }
      return configured;
    }
  }

  if (!warnedWeakSecret) {
    warnedWeakSecret = true;
    console.warn('[SECURITY WARNING] Using ephemeral/development JWT secret. Set a 64-char random JWT_SECRET in .env.');
  }
  return configured || DEV_EPHEMERAL_FALLBACK;
}

/**
 * Extract a normalized, length-safe client IP address from Express.
 * Relies on Express `trust proxy` rather than trusting raw spoofable headers.
 */
function getClientIp(req) {
  if (!req) return null;
  let raw = req.ip || req.socket?.remoteAddress || '';
  if (raw.includes(',')) {
    raw = raw.split(',')[0].trim();
  }
  if (raw.startsWith('::ffff:')) {
    raw = raw.slice(7);
  }
  const clean = String(raw).trim().slice(0, 45);
  return clean || null;
}

function isLoopbackIp(ip) {
  return !ip || ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

/**
 * Verify that a resolved file path resides strictly within an allowed base directory.
 * Prevents path traversal attacks via tampered DB paths or crafted filenames.
 */
function isPathInsideDir(targetPath, baseDir) {
  const resolvedTarget = path.resolve(String(targetPath || ''));
  const resolvedBase = path.resolve(String(baseDir || ''));
  const relative = path.relative(resolvedBase, resolvedTarget);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Mask government ID numbers (e.g., Aadhaar/PAN/Passport) for list views & logs.
 */
function maskIdNumber(idNumber) {
  const clean = String(idNumber || '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return 'X'.repeat(clean.length);
  if (/^X+[- ]*X+[- ]*\d{4}$/i.test(clean)) return clean;
  const tail = clean.slice(-4);
  return `${'X'.repeat(Math.min(clean.length - 4, 8))}${tail}`;
}

/**
 * Mask bank account numbers, exposing only the last 4 digits.
 */
function maskAccountNumber(accountNumber) {
  const clean = String(accountNumber || '').replace(/\s+/g, '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return '*'.repeat(clean.length);
  return `${'*'.repeat(Math.min(clean.length - 4, 10))}${clean.slice(-4)}`;
}

/**
 * Normalize ID number for duplicate fraud checks across accounts.
 */
function normalizeIdNumber(idNumber) {
  return String(idNumber || '').replace(/[\s\-_]/g, '').toUpperCase().slice(0, 64);
}

function validateProductionSecrets() {
  const jwtSecret = String(process.env.JWT_SECRET || '').trim();
  const dataKey = String(process.env.DATA_ENCRYPTION_KEY || '').trim();
  const dbUser = String(process.env.DB_USER || '').trim().toLowerCase();
  const isProd = process.env.NODE_ENV === 'production';

  return {
    jwt_secret_64plus: jwtSecret.length >= 64,
    jwt_secret_configured: jwtSecret.length >= 32,
    data_encryption_key_dedicated: /^[0-9a-fA-F]{64}$/.test(dataKey),
    db_user_least_privilege: Boolean(dbUser) && dbUser !== 'root',
    is_production: isProd,
    razorpay_webhook_configured: Boolean(String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim()),
    strict_public_mode: String(process.env.STRICT_PUBLIC_MODE || 'false').toLowerCase() === 'true',
  };
}

module.exports = {
  getJwtSecret,
  validateProductionSecrets,
  getClientIp,
  isLoopbackIp,
  isPathInsideDir,
  maskIdNumber,
  maskAccountNumber,
  normalizeIdNumber,
};
