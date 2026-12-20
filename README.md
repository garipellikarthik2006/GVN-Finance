# LoanVault – Smart Lending & Collateral Management System

A production-quality fintech web application built for a single authorized money lender (Owner/Admin) managing multiple borrowers, loan applications, KYC/OCR document verification, collateral appraisals (gold, vehicle, property, other), transactional ledgers, FullCalendar schedules, PDF receipts, financial reports, and an intelligent daily repayment reminder system.

## Tech Stack
- **Frontend:** Pure HTML5, CSS3, Vanilla JavaScript, Fetch API, Chart.js, FullCalendar, Lucide Icons, SweetAlert2 (zero frontend frameworks)
- **Backend:** Node.js, Express.js, JWT, bcryptjs, Multer, Node Cron, Nodemailer, Tesseract.js (OCR), PDFKit
- **Database:** MySQL (`mysql2/promise`) with normalized 11-table schema, foreign keys, indexes, `DECIMAL(15,2)` financial columns, and ACID transactions

## Quick Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment variables:**
   Copy `.env.example` to `.env` and update MySQL credentials, `JWT_SECRET`, and initial single-lender credentials:
   ```bash
   cp .env.example .env
   ```
   Required `.env` variables:
   - `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`
   - `JWT_SECRET`
   - `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PHONE`, `ADMIN_PASSWORD`, `ADMIN_BUSINESS_NAME`
   - Optional SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` (falls back to console email logging in development if unset)

3. **Initialize MySQL schema & create the single authorized Lender account:**
   ```bash
   npm run db:init
   ```

4. *(Optional)* **Seed sample borrowers, loans, collaterals, and payment schedules:**
   ```bash
   npm run db:seed
   ```
   Sample borrower login password (for seeded accounts): `Borrower@123`.

5. **Start the server:**
   ```bash
   npm start
   ```
   Open `http://localhost:5000` in your browser.

## Testing
```bash
npm test
```
