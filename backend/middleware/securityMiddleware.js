const { getClientIp } = require('../utils/securityConfig');
const securityService = require('../services/securityService');

/**
 * Global IP Firewall & Continuous Monitoring Middleware.
 * - Blocks any IP listed in `blocked_ips` (manual or auto brute-force block).
 * - Continuously tracks IP request activity, paths, and user agents asynchronously.
 */
async function ipSecurityMiddleware(req, res, next) {
  const ip = getClientIp(req);
  const pathStr = req.originalUrl || req.url || '';

  // Never block health checks or static assets (CSS/JS/fonts/images)
  if (pathStr === '/api/health' || /^\/assets\/|\.(css|js|png|jpg|jpeg|webp|svg|ico|woff2?)$/i.test(pathStr.split('?')[0])) {
    return next();
  }

  // Refresh cache periodically without blocking if already warm
  await securityService.refreshBlockedIps(false);

  const blocked = securityService.getBlockedEntrySync(ip);
  if (blocked) {
    securityService.logSecurityEvent({
      eventType: 'BLOCKED_IP_ATTEMPT',
      severity: 'high',
      actorRole: 'anonymous',
      ipAddress: ip,
      req,
      details: { path: pathStr.split('?')[0].slice(0, 120), reason: blocked.reason, source: blocked.source },
    }).catch(() => {});

    if (pathStr.startsWith('/api/')) {
      return res.status(403).json({
        success: false,
        message: 'Access blocked from this IP address due to security policy. Contact the lender administrator if this is a mistake.',
      });
    }
    return res.status(403).type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Access Blocked – GVN Finance</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}.box{max-width:460px;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:32px;text-align:center}h1{margin:0 0 10px;font-size:22px;color:#f87171}p{color:#cbd5e1;font-size:14px;line-height:1.6}</style></head><body><div class="box"><h1>Access Restricted</h1><p>Your IP address has been temporarily or permanently blocked by GVN Finance security protection.</p><p>If you are an authorized customer, please contact the lender.</p></div></body></html>`);
  }

  // Track API requests (skip static asset noise so monitoring stays focused and clean)
  if (pathStr.startsWith('/api/')) {
    securityService.recordIpHit(req);
  }

  return next();
}

/**
 * Extra security headers not emitted by default Helmet config.
 * Allows camera on same-origin for live KYC selfie capture; disables unused browser sensors.
 */
function extraSecurityHeaders(req, res, next) {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=(self "https://checkout.razorpay.com"), usb=()');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
}

module.exports = {
  ipSecurityMiddleware,
  extraSecurityHeaders,
};
