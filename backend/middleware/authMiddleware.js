const jwt = require('jsonwebtoken');
const { query } = require('../config/database');
const { AppError, asyncHandler } = require('./errorMiddleware');
const { getJwtSecret } = require('../utils/securityConfig');
const securityService = require('../services/securityService');

const FILE_QUERY_TOKEN_RE = /^\/api\/(documents\/\d+\/file|borrowers\/\d+\/face-photo|payments\/transactions\/\d+\/receipt|loans\/\d+\/agreement)(\?|$)/;

const protect = asyncHandler(async (req, res, next) => {
  let token = null;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (
    req.method === 'GET' &&
    req.query &&
    req.query.token &&
    FILE_QUERY_TOKEN_RE.test(req.originalUrl || '')
  ) {
    // Allow token query parameter strictly on authenticated GET file preview/download endpoints
    token = String(req.query.token).trim();
  }

  if (!token) {
    throw new AppError('Authentication required. Please log in.', 401);
  }

  const secret = getJwtSecret();
  const decoded = jwt.verify(token, secret);

  if (!decoded || !decoded.id || !decoded.role) {
    throw new AppError('Invalid token payload.', 401);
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

module.exports = { protect, FILE_QUERY_TOKEN_RE };
