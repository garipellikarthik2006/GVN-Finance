const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const { formatINR } = require('./money');

const RECEIPTS_DIR = path.resolve(__dirname, '../uploads/private/receipts');
if (!fs.existsSync(RECEIPTS_DIR)) {
  fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
}

/**
 * Generates an official PDF payment receipt using PDFKit.
 */
function generatePaymentReceipt({
  transactionCode,
  transactionDate,
  transactionType,
  amount,
  principalComponent,
  interestComponent,
  paymentMethod,
  referenceNumber,
  loanCode,
  borrowerName,
  borrowerCode,
  borrowerMobile,
  principalOutstanding,
  interestOutstanding,
  businessName = 'GVN Finance',
}) {
  return new Promise((resolve, reject) => {
    try {
      const filename = `${transactionCode}.pdf`;
      const filePath = path.join(RECEIPTS_DIR, filename);
      const doc = new PDFDocument({ margin: 48, size: 'A4' });
      const stream = fs.createWriteStream(filePath);

      doc.pipe(stream);

      // Header Banner
      doc.rect(0, 0, doc.page.width, 96).fill('#101828');
      doc.fillColor('#FFFFFF').fontSize(20).font('Helvetica-Bold').text('GVN Finance', 48, 28);
      doc.fontSize(10).font('Helvetica').fillColor('#CBD5E1').text(businessName, 48, 54);
      doc.fontSize(14).font('Helvetica-Bold').fillColor('#FFFFFF').text('PAYMENT RECEIPT', 360, 36, { align: 'right', width: 185 });

      doc.moveDown(3);
      doc.fillColor('#101828');

      // Receipt metadata box
      const topY = 120;
      doc.roundedRect(48, topY, 499, 76, 6).fillAndStroke('#F5F7FB', '#E2E8F0');
      doc.fillColor('#667085').fontSize(9).font('Helvetica-Bold');
      doc.text('RECEIPT / TXN ID', 64, topY + 14);
      doc.text('TRANSACTION DATE', 240, topY + 14);
      doc.text('LOAN ID', 410, topY + 14);

      doc.fillColor('#101828').fontSize(11).font('Helvetica-Bold');
      doc.text(transactionCode, 64, topY + 32);
      doc.text(new Date(transactionDate).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }), 240, topY + 32);
      doc.text(loanCode, 410, topY + 32);

      // Borrower Details
      doc.fillColor('#101828').fontSize(12).font('Helvetica-Bold').text('Borrower Details', 48, 222);
      doc.moveTo(48, 239).lineTo(547, 239).stroke('#E2E8F0');
      doc.fontSize(10).font('Helvetica').fillColor('#344054');
      doc.text(`Borrower Name: ${borrowerName} (${borrowerCode})`, 48, 250);
      doc.text(`Registered Mobile: ${borrowerMobile}`, 48, 268);

      // Payment Breakdown
      doc.fillColor('#101828').fontSize(12).font('Helvetica-Bold').text('Payment Breakdown', 48, 306);
      doc.moveTo(48, 323).lineTo(547, 323).stroke('#E2E8F0');

      const rows = [
        ['Transaction Type', String(transactionType).replace(/_/g, ' ').toUpperCase()],
        ['Payment Method', String(paymentMethod).replace(/_/g, ' ').toUpperCase()],
        ['Reference Number', referenceNumber || 'N/A'],
        ['Principal Component', formatINR(principalComponent)],
        ['Interest Component', formatINR(interestComponent)],
      ];

      let y = 336;
      rows.forEach(([label, val]) => {
        doc.font('Helvetica').fillColor('#667085').fontSize(10).text(label, 48, y);
        doc.font('Helvetica-Bold').fillColor('#101828').text(val, 320, y, { align: 'right', width: 227 });
        y += 22;
      });

      // Total Amount Highlight
      doc.roundedRect(48, y + 8, 499, 44, 6).fill('#EEF2FF');
      doc.fillColor('#315CFD').fontSize(12).font('Helvetica-Bold').text('TOTAL AMOUNT RECEIVED', 64, y + 23);
      doc.fontSize(14).text(formatINR(amount), 320, y + 22, { align: 'right', width: 211 });

      // Updated Balance Summary
      y += 74;
      doc.fillColor('#101828').fontSize(12).font('Helvetica-Bold').text('Updated Loan Balances', 48, y);
      doc.moveTo(48, y + 17).lineTo(547, y + 17).stroke('#E2E8F0');
      doc.fontSize(10).font('Helvetica').fillColor('#344054');
      doc.text(`Remaining Principal Outstanding: ${formatINR(principalOutstanding)}`, 48, y + 28);
      doc.text(`Remaining Interest Outstanding: ${formatINR(interestOutstanding)}`, 48, y + 46);

      // Footer
      doc.fontSize(9).fillColor('#667085').text(
        'This is an electronically generated receipt from GVN Finance Smart Lending & Collateral Management System.',
        48,
        740,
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
  generatePaymentReceipt,
  RECEIPTS_DIR,
};
