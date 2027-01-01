# GVN Finance — Public Launch Security & Compliance Checklist

This checklist separates controls **already built in code** from external accounts, hosting upgrades, and legal licenses you must complete before handling real public funds.

## 1. Hosting & Database Hardening
- Upgrade Render (or move to AWS/Railway/DigitalOcean) from Free sleeping tier to **always-on ≥ 2 GB RAM** so `node-cron` reminders fire reliably and OCR/biometric workers have headroom.
- Place your domain behind **Cloudflare Proxy + WAF + DDoS Protection** (Bot Fight Mode + rate limiting rules).
- Create a **least-privilege MySQL/TiDB application user** (never `root`):
  ```sql
  CREATE USER 'gvn_app'@'%' IDENTIFIED BY 'use_strong_32char_random_password';
  GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON loanvault_db.* TO 'gvn_app'@'%';
  FLUSH PRIVILEGES;
  ```
- Schedule daily encrypted backups using `npm run db:backup` (store `.enc` files in private S3/R2) and test restores monthly with `node backend/scripts/backupDb.js verify <file.enc>`.

## 2. Production Environment Variables (Render Dashboard)
Generate strong unique secrets locally (never commit `.env`):
- `NODE_ENV=production`
- `COOKIE_SECURE=true`
- `STRICT_PUBLIC_MODE=true` *(enforces AutoPay mandate before disbursement, LTV caps, guarantor threshold, and Admin Payout 2FA)*
- `JWT_SECRET` (64+ hex chars): `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- `DATA_ENCRYPTION_KEY` (64 hex chars — **back up securely; losing it locks encrypted PII!**)
- `RAZORPAY_WEBHOOK_SECRET` (register `https://<your-domain>/api/webhooks/razorpay` with `payment.captured`, `order.paid`, `payment.failed`)
- **Cloud Storage (AWS S3 / Cloudflare R2)**: `STORAGE_DRIVER=s3`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
- **SMS OTP**: `SMS_PROVIDER=msg91|twilio|fast2sms` + provider keys
- **Email API (recommended on Render)**: `BREVO_API_KEY` or `RESEND_API_KEY`
- **Real-Time Alerts**: `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`, or `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_ID` + `ADMIN_WHATSAPP_TO`, or `SECURITY_ALERT_WEBHOOK_URL`
- **KYC / Bureau / eSign APIs**: Cashfree (`CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`), Setu/DigiLocker (`DIGILOCKER_CLIENT_ID`, `DIGILOCKER_CLIENT_SECRET`, `DIGILOCKER_REDIRECT_URI`), Credit Bureau (`CREDIT_BUREAU_PROVIDER`, `CREDIT_BUREAU_API_KEY`), eSign (`ESIGN_PROVIDER`, `ESIGN_API_KEY`)
- **Error Monitoring**: `SENTRY_DSN`

## 3. External Security Testing & Legal Compliance
- Enable **GitHub Secret Scanning** and **Dependabot Alerts** on the repository (`.github/dependabot.yml` and `.github/workflows/security-ci.yml` are ready).
- Commission an independent **VAPT / Penetration Test** (CERT-In empanelled auditor recommended for fintech) before taking public deposits or real borrower money.
- Obtain a valid **State Money Lending License** or partner with an **RBI-registered NBFC** before offering loans publicly in India.
- Update `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_EMAIL`, `GRIEVANCE_OFFICER_PHONE`, and `NBFC_LICENSE_INFO` environment variables so `/privacy.html`, `/terms.html`, and `/grievance.html` show your registered details.
- Turn on **Admin Settings → Two-Factor Authentication (TOTP)** immediately after launch and store your 8 recovery codes offline.
