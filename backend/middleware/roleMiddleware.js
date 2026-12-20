const { AppError } = require('./errorMiddleware');

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(new AppError('Access denied. Insufficient permissions for this operation.', 403));
    }
    return next();
  };
}

/**
 * Ensures either the user is the single Lender (admin) or the borrower accessing their own record.
 */
function requireAdminOrSelfBorrower(paramName = 'id') {
  return (req, res, next) => {
    if (!req.user) {
      return next(new AppError('Authentication required.', 401));
    }
    if (req.user.role === 'admin') {
      return next();
    }
    const targetId = Number(req.params[paramName]);
    if (req.user.role === 'borrower' && Number.isInteger(targetId) && req.user.id === targetId) {
      return next();
    }
    return next(new AppError('Access denied. You can only access your own records.', 403));
  };
}

module.exports = {
  requireRole,
  requireAdminOrSelfBorrower,
};
