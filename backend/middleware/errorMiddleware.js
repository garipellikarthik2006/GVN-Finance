class AppError extends Error {
  constructor(message, statusCode = 400, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function notFoundHandler(req, res, next) {
  if (req.originalUrl.startsWith('/api/')) {
    return next(new AppError(`API route not found: ${req.method} ${req.originalUrl}`, 404));
  }
  return res.status(404).sendFile(require('path').resolve(__dirname, '../../frontend/index.html'));
}

function errorHandler(err, req, res, next) {
  let statusCode = err.statusCode || 500;
  let message = err.message || 'Internal server error';

  // Multer file upload errors
  if (err.code === 'LIMIT_FILE_SIZE') {
    statusCode = 400;
    message = 'File size exceeds the 10 MB limit.';
  } else if (err.code === 'ER_DUP_ENTRY') {
    statusCode = 409;
    message = 'A record with this unique identifier already exists.';
  } else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid authentication token.';
  } else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Your session has expired. Please sign in again.';
  }

  if (statusCode >= 500) {
    console.error('Unhandled Server Error:', err);
    try {
      const errorMonitor = require('../services/errorMonitorService');
      errorMonitor.captureException(err, { method: req.method, path: req.originalUrl, user_role: req.user?.role || null });
    } catch { /* ignore */ }
    if (process.env.NODE_ENV !== 'development') {
      message = 'Internal server error. Please try again later.';
    }
  }

  res.status(statusCode).json({
    success: false,
    message,
    ...(err.details ? { details: err.details } : {}),
    ...(process.env.NODE_ENV === 'development' && statusCode >= 500 ? { stack: err.stack } : {}),
  });
}

module.exports = {
  AppError,
  asyncHandler,
  notFoundHandler,
  errorHandler,
};
