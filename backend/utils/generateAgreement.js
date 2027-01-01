const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const { formatINR } = require('./money');

const AGREEMENTS_DIR = path.resolve(__dirname, '../uploads/private/agreements');
if (!fs.existsSync(AGREEMENTS_DIR)) {
  fs.mkdirSync(AGREEMENTS_DIR, { recursive: true });
}

function fmtDate(d) {
  if (!d) return '—';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return String(d).slice(0, 10);
  return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

/**
 * Generates an official formal Secured Loan Agreement PDF using PDFKit.
 */
function generateLoanAgreementPdf({ loan, schedules = [], collaterals = [], lender = {} }) {
  return new Promise((resolve, reject) => {
    try {
      const filename = `Agreement-${loan.loan_code}.pdf`;
      const filePath = path.join(AGREEMENTS_DIR, filename);
      const doc = new PDFDocument({ margin: 48, size: 'A4' });
      const stream = fs.createWriteStream(filePath);
      doc.pipe(stream);

      const businessName = lender.business_name || 'GVN Finance';
      const lenderName = lender.full_name || 'Authorized Lender';
      const lenderContact = [lender.email, lender.phone].filter(Boolean).join(' • ') || 'Registered Office';

      // Header Banner
      doc.rect(0, 0, doc.page.width, 94).fill('#0B1120');
      doc.rect(0, 91, doc.page.width, 3).fill('#315CFD');
      doc.fillColor('#FFFFFF').fontSize(20).font('Helvetica-Bold').text(businessName, 48, 26);
      doc.fontSize(9.5).font('Helvetica').fillColor('#93C5FD').text('SECURED LENDING & COLLATERAL MANAGEMENT', 48, 52);
      doc.fontSize(12.5).font('Helvetica-Bold').fillColor('#FFFFFF').text('LOAN AGREEMENT', 360, 34, { align: 'right', width: 187 });
      doc.fontSize(9).font('Helvetica').fillColor('#CBD5E1').text(`Loan ID: ${loan.loan_code}`, 360, 52, { align: 'right', width: 187 });

      let y = 114;

      // Parties Section
      doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('1. Parties to This Agreement', 48, y);
      y += 18;
      doc.moveTo(48, y).lineTo(547, y).stroke('#E2E8F0');
      y += 10;

      doc.fontSize(9.5).font('Helvetica').fillColor('#334155');
      doc.text(`Lender: ${businessName} (Authorized Signatory: ${lenderName}) — ${lenderContact}`, 48, y, { width: 499 });
      y += 18;
      doc.text(
        `Borrower: ${loan.borrower_name} (${loan.borrower_code}) • ID: ${(loan.id_type || '').toUpperCase()} ${loan.id_number || ''} • Mobile: ${loan.borrower_mobile}`,
        48,
        y,
        { width: 499 }
      );
      y += 16;
      if (loan.residential_address) {
        doc.text(`Address: ${loan.residential_address}`, 48, y, { width: 499 });
        y += 18;
      } else {
        y += 6;
      }

      // Financial Terms Box
      y += 6;
      doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('2. Principal, Interest & Repayment Schedule Summary', 48, y);
      y += 18;
      doc.moveTo(48, y).lineTo(547, y).stroke('#E2E8F0');
      y += 10;

      const termRows = [
        ['Sanctioned Principal', formatINR(loan.principal_amount)],
        ['Interest Rate & Method', `${loan.interest_rate}% (${String(loan.interest_method || '').replace(/_/g, ' ')})`],
        ['APR (Key Fact Statement)', loan.apr_percent ? `${loan.apr_percent}% p.a.` : 'See interest terms'],
        ['Processing Fee', formatINR(loan.processing_fee || 0)],
        ['Late Payment Penalty Rate', `${loan.late_penalty_rate ?? 2.0}% / month on overdue dues`],
        ...(loan.ltv_ratio ? [['Loan-to-Value (LTV) Ratio', `${loan.ltv_ratio}%`]] : []),
        ['Duration & Frequency', `${loan.duration_months} month(s) • ${String(loan.repayment_frequency || 'monthly').replace(/_/g, ' ')}`],
        ['Start / Maturity Dates', `${fmtDate(loan.start_date)} to ${fmtDate(loan.maturity_date)}`],
        ['Total Expected Interest', formatINR(loan.total_interest_expected)],
        ['Total Contract Payable', formatINR(loan.total_payable)],
        ['Installment Count', `${schedules.length} scheduled payment(s)`],
        ['eSign / e-Stamp Status', `${loan.esign_status || 'Not Initiated'}${loan.estamp_serial ? ` • ${loan.estamp_serial}` : ''}`],
      ];

      termRows.forEach(([label, val]) => {
        doc.font('Helvetica').fillColor('#64748B').fontSize(9.5).text(label, 48, y);
        doc.font('Helvetica-Bold').fillColor('#0F172A').text(val, 260, y, { align: 'right', width: 287 });
        y += 18;
      });

      // Collateral Section
      y += 8;
      doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('3. Pledged Collateral Security', 48, y);
      y += 18;
      doc.moveTo(48, y).lineTo(547, y).stroke('#E2E8F0');
      y += 10;

      if (collaterals.length === 0) {
        doc.font('Helvetica').fontSize(9.5).fillColor('#64748B').text('Unsecured / No physical collateral linked directly to this facility.', 48, y);
        y += 18;
      } else {
        for (const c of collaterals) {
          doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#0F172A').text(
            `• ${c.title} (${String(c.collateral_type || '').toUpperCase()})`,
            48,
            y,
            { width: 499 }
          );
          y += 14;
          doc.font('Helvetica').fontSize(9).fillColor('#475569').text(
            `Est. Value: ${formatINR(c.estimated_value)} | Appraised: ${c.appraised_value ? formatINR(c.appraised_value) : 'Pending'} | Inspection: ${c.inspection_status}` +
            (c.lien_type && c.lien_type !== 'none' ? ` | Lien: ${c.lien_type}` : '') +
            (c.custody_locker_id ? ` | Locker: ${c.custody_locker_id}` : '') +
            (c.seal_number ? ` | Seal: ${c.seal_number}` : ''),
            60,
            y,
            { width: 487 }
          );
          y += 16;
        }
      }

      // Binding Terms & Clauses
      y += 8;
      doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('4. Terms, Covenants & Digital Consent', 48, y);
      y += 18;
      doc.moveTo(48, y).lineTo(547, y).stroke('#E2E8F0');
      y += 10;

      const clauses = [
        '1. Repayment Covenant: The Borrower agrees to repay principal and accrued interest strictly on or before each scheduled due date via cash, bank transfer, UPI, or online gateway checkout.',
        '2. Collateral Custody & Verification: Pledged assets remain secured in lender custody or under lien until full settlement of principal and interest. Ownership claims remain subject to physical and legal verification.',
        '3. Overdue & Default: Any installment unpaid past its due date is flagged Overdue in the ledger and requires immediate settlement upon lender notice.',
        '4. Prepayment & Settlement: Early full settlement of remaining principal and accrued interest may be recorded through the lender console with an official PDF receipt.',
        '5. Auditable Electronic Record: All disbursements, repayments, and reversals are permanently logged in the GVN Finance ACID ledger and cannot be silently deleted.',
      ];

      doc.font('Helvetica').fontSize(9).fillColor('#334155');
      for (const cl of clauses) {
        doc.text(cl, 48, y, { width: 499, lineGap: 2 });
        y = doc.y + 7;
      }

      // Signature / Consent Box
      y += 10;
      if (y > 700) {
        doc.addPage();
        y = 60;
      }
      doc.roundedRect(48, y, 499, 76, 6).fillAndStroke('#F8FAFC', '#CBD5E1');
      doc.fillColor('#0F172A').fontSize(9.5).font('Helvetica-Bold');
      doc.text('BORROWER DIGITAL CONSENT', 64, y + 14);
      doc.text('AUTHORIZED LENDER', 340, y + 14);

      doc.font('Helvetica').fontSize(9).fillColor('#334155');
      const consentLine = loan.agreement_accepted
        ? `Accepted by ${loan.borrower_name}\nTimestamp: ${new Date(loan.agreement_accepted_at || Date.now()).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`
        : `Pending Digital Consent by ${loan.borrower_name}`;
      doc.text(consentLine, 64, y + 32, { width: 240 });
      doc.text(`${lenderName}\n${businessName}`, 340, y + 32, { width: 190 });

      doc.fontSize(8.5).fillColor('#64748B').text(
        `Electronically generated Loan Agreement from ${businessName} — Smart Lending & Collateral Management System.`,
        48,
        760,
        { align: 'center', width: 499 }
      );

      doc.end();
      stream.on('finish', () => resolve({ filename, filePath }));
      stream.on('error', reject);
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  generateLoanAgreementPdf,
};
