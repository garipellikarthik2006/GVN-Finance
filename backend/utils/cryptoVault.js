const crypto = require('crypto');

const ENC_PREFIX = 'enc:v1:';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

let cachedKey = null;
let cachedKeySource = null;
let warnedFallbackKey = false;

function getEncryptionKey() {
  const dedicated = String(process.env.DATA_ENCRYPTION_KEY || '').trim();
  const jwtFallback = String(process.env.JWT_SECRET || '').trim();
  const source = dedicated || jwtFallback || 'dev-local-fallback-key';

  if (cachedKey && cachedKeySource === source) {
    return cachedKey;
  }

  if (!dedicated && !warnedFallbackKey) {
    warnedFallbackKey = true;
    console.warn(
      '[SECURITY WARNING] DATA_ENCRYPTION_KEY is not set; deriving AES-256-GCM key from JWT_SECRET/fallback. Set a dedicated 64-hex DATA_ENCRYPTION_KEY in .env.'
    );
  }

  if (/^[0-9a-fA-F]{64}$/.test(dedicated)) {
    cachedKey = Buffer.from(dedicated, 'hex');
  } else {
    cachedKey = crypto.createHash('sha256').update(`gvn-aes256:${source}`).digest();
  }
  cachedKeySource = source;
  return cachedKey;
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

/**
 * Encrypt sensitive PII using AES-256-GCM with a random 12-byte IV per value.
 * Idempotent: returns null/empty or already-encrypted values unchanged.
 */
function encryptField(value) {
  if (value === null || value === undefined) return value;
  const str = String(value);
  if (str === '') return '';
  if (isEncrypted(str)) return str;

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

/**
 * Decrypt an AES-256-GCM encrypted value.
 * Backward-compatible: returns unencrypted legacy strings unchanged.
 */
function decryptField(value) {
  if (value === null || value === undefined) return value;
  const str = String(value);
  if (!isEncrypted(str)) return str;

  const parts = str.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted field payload.');
  }
  const [ivHex, tagHex, ctHex] = parts;
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plain = Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]);
  return plain.toString('utf8');
}

function decryptFieldSafe(value) {
  try {
    return decryptField(value);
  } catch {
    return value;
  }
}

/**
 * Deterministic HMAC-SHA256 blind index for searching/deduplicating encrypted columns
 * without storing plaintext values.
 */
function blindIndex(value, context = 'pii') {
  const clean = String(value || '').trim();
  if (!clean) return null;
  const key = getEncryptionKey();
  return crypto
    .createHmac('sha256', key)
    .update(`${context}:${clean}`)
    .digest('hex');
}

function normalizeIdentifierForHash(type, value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  switch (String(type || '').toLowerCase()) {
    case 'email':
      return raw.toLowerCase();
    case 'mobile': {
      const digits = raw.replace(/\D/g, '');
      return digits.length > 10 ? digits.slice(-10) : digits;
    }
    case 'bank_account':
      return raw.replace(/[\s\-]/g, '').toUpperCase();
    case 'upi_id':
      return raw.toLowerCase();
    default:
      // aadhaar / pan / id_number
      return raw.replace(/[\s\-_]/g, '').toUpperCase();
  }
}

function hashBlacklistIdentifier(type, value) {
  const normalized = normalizeIdentifierForHash(type, value);
  if (!normalized) return null;
  const canonicalType = ['aadhaar', 'pan', 'passport', 'driving_license', 'voter_id', 'other', 'id_number'].includes(String(type).toLowerCase())
    ? 'id_number'
    : String(type).toLowerCase();
  return blindIndex(normalized, `blacklist:${canonicalType}`);
}

const BORROWER_ENCRYPTED_COLS = ['id_number', 'bank_account_number', 'upi_id', 'emergency_contact_phone'];

function decryptBorrowerRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const col of BORROWER_ENCRYPTED_COLS) {
    if (col in out && typeof out[col] === 'string' && isEncrypted(out[col])) {
      out[col] = decryptFieldSafe(out[col]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// RFC 4648 Base32 & RFC 6238 TOTP (Google Authenticator / Authy / 1Password)
// ---------------------------------------------------------------------------
function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpSecret(byteLen = 20) {
  return base32Encode(crypto.randomBytes(byteLen));
}

function computeTotpCode(secretBase32, timeStepCounter) {
  const key = base32Decode(secretBase32);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(timeStepCounter / 0x100000000), 0);
  buf.writeUInt32BE(timeStepCounter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

function verifyTotpCode({ secret, code, window = 1, nowMs = Date.now() }) {
  const normalizedCode = String(code || '').replace(/\s+/g, '');
  if (!secret || !/^\d{6}$/.test(normalizedCode)) return false;

  const currentStep = Math.floor(nowMs / 1000 / 30);
  const candidateBuf = Buffer.from(normalizedCode, 'utf8');
  for (let delta = -window; delta <= window; delta += 1) {
    const expected = computeTotpCode(secret, currentStep + delta);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

function buildOtpAuthUri({ secret, accountName, issuer = 'GVN Finance' }) {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

function hashRecoveryCode(code) {
  const norm = String(code || '').replace(/[\s\-]/g, '').toUpperCase();
  return crypto.createHash('sha256').update(`gvn-recovery:${norm}`).digest('hex');
}

function generateRecoveryCodes(count = 8) {
  const plainCodes = [];
  const hashedCodes = [];
  for (let i = 0; i < count; i += 1) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
    plainCodes.push(formatted);
    hashedCodes.push(hashRecoveryCode(formatted));
  }
  return { plainCodes, hashedCodes };
}

function consumeRecoveryCode(storedHashes, candidateCode) {
  if (!Array.isArray(storedHashes) || storedHashes.length === 0) {
    return { valid: false, remaining: storedHashes || [] };
  }
  const candHex = hashRecoveryCode(candidateCode);
  const candBuf = Buffer.from(candHex, 'hex');
  const idx = storedHashes.findIndex((h) => {
    const hBuf = Buffer.from(String(h || ''), 'hex');
    return hBuf.length === candBuf.length && crypto.timingSafeEqual(candBuf, hBuf);
  });
  if (idx === -1) return { valid: false, remaining: storedHashes };
  const remaining = storedHashes.filter((_, i) => i !== idx);
  return { valid: true, remaining };
}

module.exports = {
  ENC_PREFIX,
  isEncrypted,
  encryptField,
  decryptField,
  decryptFieldSafe,
  blindIndex,
  normalizeIdentifierForHash,
  hashBlacklistIdentifier,
  decryptBorrowerRow,
  base32Encode,
  base32Decode,
  generateTotpSecret,
  computeTotpCode,
  verifyTotpCode,
  buildOtpAuthUri,
  hashRecoveryCode,
  generateRecoveryCodes,
  consumeRecoveryCode,
};
