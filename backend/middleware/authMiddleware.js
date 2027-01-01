const jwt = require('jsonwebtoken');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('./errorMiddleware');
const { getJwtSecret } = require('../utils/securityConfig');
const securityService = require('../services/securityService');

const SESSION_COOKIE_NAME = 'lv_session';
const REFRESH_COOKIE_NAME = 'lv_refresh';
const SESSION_MAX_AGE_SECONDS = Number(process.env.JWT_ACCESS_MAX_AGE_SECONDS || 20 * 60); // 20 min short-lived access token
const REFRESH_MAX_AGE_SECONDS = Number(process.env.JWT_REFRESH_DAYS || 7) * 24 * 60 * 60; // 7 days rotating refresh token
const FILE_QUERY_TOKEN_RE = /^\/api\/(documents\/\d+\/file|borrowers\/\d+\/face-photo|payments\/transactions\/\d+\/receipt|loans\/\d+\/agreement)(\?|$)/;

function parseCookies(req) {
  const header = req?.headers?.cookie;
  const cookies = {};
  if (!header || typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function shouldUseSecureCookie(req) {
  const mode = String(process.env.COOKIE_SECURE || 'auto').trim().toLowerCase();
  if (mode === 'true' || mode === '1') return true;
  if (mode === 'false' || mode === '0') return false;
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (req?.secure || xfProto === 'https') return true;
  const host = String(req?.get?.('host') || '').toLowerCase();
  const isLocalHost = host.startsWith('localhost') || host.startsWith('127.0.0.1') || host.startsWith('[::1]');
  return process.env.NODE_ENV === 'production' && !isLocalHost;
}

function setSessionCookie(res, token, req) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  ];
  if (shouldUseSecureCookie(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function setRefreshCookie(res, refreshToken, req) {
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}`,
    'Path=/api/auth',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${REFRESH_MAX_AGE_SECONDS}`,
  ];
  if (shouldUseSecureCookie(req)) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res, req) {
  const sec = shouldUseSecureCookie(req) ? '; Secure' : '';
  res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${sec}`);
  res.append('Set-Cookie', `${REFRESH_COOKIE_NAME}=; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${sec}`);
}

function isSameOriginForCookieCsrf(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;

  const origin = req.headers.origin;
  const referer = req.headers.referer;
  const source = origin || referer;
  if (!source) return true; // Non-browser clients / same-origin form posts omitting Origin

  try {
    const sourceUrl = new URL(source);
    const reqHost = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim().toLowerCase();
    if (reqHost && sourceUrl.host.toLowerCase() === reqHost) return true;
    if (process.env.APP_URL) {
      const appUrl = new URL(process.env.APP_URL);
      if (sourceUrl.host.toLowerCase() === appUrl.host.toLowerCase()) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const protect = asyncHandler(async (req, res, next) => {
  let token = null;
  let authSource = null;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
    authSource = 'bearer';
  } else {
    const cookies = parseCookies(req);
    if (cookies[SESSION_COOKIE_NAME]) {
      token = String(cookies[SESSION_COOKIE_NAME]).trim();
      authSource = 'cookie';
    } else if (
      req.method === 'GET' &&
      req.query &&
      req.query.token &&
      FILE_QUERY_TOKEN_RE.test(req.originalUrl || '')
    ) {
      // Allow token query parameter strictly on authenticated GET file preview/download endpoints
      token = String(req.query.token).trim();
      authSource = 'query';
    }
  }

  if (!token) {
    throw new AppError('Authentication required. Please log in.', 401);
  }

  if (authSource === 'cookie' && !isSameOriginForCookieCsrf(req)) {
    securityService.logSecurityEvent({
      eventType: 'CSRF_ORIGIN_MISMATCH',
      severity: 'high',
      actorRole: 'anonymous',
      req,
      details: { origin: req.headers.origin || null, referer: req.headers.referer || null, path: req.originalUrl },
    }).catch(() => {});
    throw new AppError('Cross-origin request blocked by CSRF protection.', 403);
  }

  const secret = getJwtSecret();
  const decoded = jwt.verify(token, secret);

  if (!decoded || !decoded.id || !decoded.role) {
    throw new AppError('Invalid token payload.', 401);
  }
  if (decoded.purpose === 'admin_2fa') {
    throw new AppError('Two-factor authentication verification is required before accessing this resource.', 401);
  }

  if (decoded.role === 'admin') {
    const admins = await query(
      'SELECT id, full_name, email, phone, business_name, COALESCE(token_version, 0) AS token_version FROM admins WHERE id = ? LIMIT 1',
      [decoded.id]
    );
    if (admins.length === 0) {
      throw new AppError('Authorized lender account not found.', 401);
    }
    if (decoded.tv !== undefined && Number(decoded.tv) !== Number(admins[0].token_version)) {
      throw new AppError('Session has been revoked. Please sign in again.', 401);
    }
    req.user = {
      id: admins[0].id,
      role: 'admin',
      full_name: admins[0].full_name,
      email: admins[0].email,
      phone: admins[0].phone,
      business_name: admins[0].business_name,
      token_version: Number(admins[0].token_version || 0),
    };
    return next();
  }

  if (decoded.role === 'borrower') {
    const borrowers = await query(
      'SELECT id, borrower_code, full_name, email, mobile, status, COALESCE(token_version, 0) AS token_version FROM borrowers WHERE id = ? LIMIT 1',
      [decoded.id]
    );
    if (borrowers.length === 0) {
      throw new AppError('Borrower account not found.', 401);
    }
    if (borrowers[0].status === 'blocked') {
      throw new AppError('Your account has been suspended. Please contact the lender.', 403);
    }
    if (decoded.tv !== undefined && Number(decoded.tv) !== Number(borrowers[0].token_version)) {
      throw new AppError('Session has been revoked. Please sign in again.', 401);
    }
    req.user = {
      id: borrowers[0].id,
      role: 'borrower',
      borrower_code: borrowers[0].borrower_code,
      full_name: borrowers[0].full_name,
      email: borrowers[0].email,
      mobile: borrowers[0].mobile,
      status: borrowers[0].status,
      token_version: Number(borrowers[0].token_version || 0),
    };
    return next();
  }

  securityService.logSecurityEvent({
    eventType: 'INVALID_ROLE_TOKEN',
    severity: 'high',
    actorRole: 'anonymous',
    req,
    details: { role: String(decoded.role).slice(0, 40) },
  }).catch(() => {});

  throw new AppError('Unrecognized user role.', 403);
});

module.exports = {
  protect,
  SESSION_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  REFRESH_MAX_AGE_SECONDS,
  parseCookies,
  shouldUseSecureCookie,
  setSessionCookie,
  setRefreshCookie,
  clearSessionCookie,
  FILE_QUERY_TOKEN_RE,
};
