const express = require('express');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const { testConnection, query } = require('./config/database');
const { initDatabase } = require('./database/init');
const { ensureOnlinePaymentSchema } = require('./database/migratePayments');
const { ensureSecuritySchema } = require('./database/migrateSecurity');
const { notFoundHandler, errorHandler } = require('./middleware/errorMiddleware');
const { ipSecurityMiddleware, extraSecurityHeaders } = require('./middleware/securityMiddleware');
const { startReminderJob } = require('./jobs/reminderJob');

const authRoutes = require('./routes/authRoutes');
const borrowerRoutes = require('./routes/borrowerRoutes');
const applicationRoutes = require('./routes/applicationRoutes');
const collateralRoutes = require('./routes/collateralRoutes');
const documentRoutes = require('./routes/documentRoutes');
const loanRoutes = require('./routes/loanRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const reminderRoutes = require('./routes/reminderRoutes');
const reportRoutes = require('./routes/reportRoutes');
const securityRoutes = require('./routes/securityRoutes');

const app = express();

// Hide framework signature header
app.disable('x-powered-by');

// Trust first reverse proxy hop (Nginx, Railway, Render, Cloudflare Tunnel)
app.set('trust proxy', 1);

// Security HTTP headers (allowing CDN libs for Chart.js, FullCalendar, Lucide, SweetAlert2, Google Fonts, and Razorpay Checkout)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://cdn.jsdelivr.net',
          'https://unpkg.com',
          'https://checkout.razorpay.com',
          'https://cdn.razorpay.com',
          'https://*.razorpay.com',
        ],
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://fonts.googleapis.com',
          'https://cdn.jsdelivr.net',
          'https://*.razorpay.com',
        ],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://*.razorpay.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.razorpay.com', 'https://*.rzp.io'],
        frameSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://api.razorpay.com',
          'https://checkout.razorpay.com',
          'https://*.razorpay.com',
          'https://*.rzp.io',
        ],
        connectSrc: [
          "'self'",
          'https://api.razorpay.com',
          'https://lumberjack.razorpay.com',
          'https://lumberjack-cx.razorpay.com',
          'https://*.razorpay.com',
          'https://*.rzp.io',
          'wss://*.razorpay.com',
        ],
        formAction: [
          "'self'",
          'https://api.razorpay.com',
          'https://checkout.razorpay.com',
          'https://*.razorpay.com',
          'https://*.rzp.io',
        ],
        upgradeInsecureRequests: null,
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  })
);

app.use(extraSecurityHeaders);

app.use(
  cors({
    origin: process.env.APP_URL || true,
    credentials: true,
  })
);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Global IP firewall & continuous IP monitoring
app.use(ipSecurityMiddleware);

// General API rate limiter
app.use(
  '/api/',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

// Health Check (avoid leaking raw DB host/error details in production)
app.get('/api/health', async (req, res) => {
  try {
    await testConnection();
    res.json({ success: true, status: 'healthy', database: 'connected', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({
      success: false,
      status: 'degraded',
      database: 'disconnected',
      error: process.env.NODE_ENV === 'production' ? 'Database connection unavailable.' : err.message,
    });
  }
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/borrowers', borrowerRoutes);
app.use('/api/applications', applicationRoutes);
app.use('/api/collateral', collateralRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/loans', loanRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/reminders', reminderRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/security', securityRoutes);

// Static Frontend (Pure HTML/CSS/JS) — private uploads are NEVER exposed statically
const frontendDir = path.resolve(__dirname, '../frontend');
app.use(
  express.static(frontendDir, {
    setHeaders: (res, filePath) => {
      if (/\.(html|js|css)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  })
);

app.use(notFoundHandler);
app.use(errorHandler);

const PORT = Number(process.env.PORT || 5000);

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', async () => {
    console.log(`GVN Finance Server running on http://localhost:${PORT}`);
    try {
      await testConnection();
      console.log('MySQL connection verified.');
      try {
        await query('SELECT 1 FROM admins LIMIT 1');
      } catch (schemaErr) {
        if (schemaErr?.code === 'ER_NO_SUCH_TABLE' || schemaErr?.code === 'ER_BAD_DB_ERROR') {
          await initDatabase();
        } else {
          throw schemaErr;
        }
      }
      await ensureOnlinePaymentSchema();
      await ensureSecuritySchema();
      await startReminderJob();
    } catch (err) {
      console.warn('MySQL not yet connected:', err?.code || '', err?.message || err);
      console.warn('Run `npm run db:init` once MySQL is running and configured in .env.');
    }
  });
}

module.exports = app;
