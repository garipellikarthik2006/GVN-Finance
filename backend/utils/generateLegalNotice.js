const PDFDocument = require('pdfkit');
const { formatINR } = require('./money');

/**
 * Generates a formal, lawful Legal Demand Notice PDF buffer following Indian Fair Practices Code.
 */
function buildLegalDemandNoticePdf({ loan, borrower, lender, collaterals = [], guarantors = [], noticeRef, daysOverdue = 0 }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const today = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' });
    const principalDue = Number(loan.principal_outstanding || 0);
    const interestDue = Number(loan.interest_outstanding || 0);
    const penaltyDue = Number(loan.total_penalty_charged || 0);
    const totalClaim = principalDue + interestDue + penaltyDue;

    doc.fontSize(11).fillColor('#DC2626').font('Helvetica-Bold').text('FORMAL LEGAL DEMAND NOTICE (WITHOUT PREJUDICE)', { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(18).fillColor('#0F172A').text(lender?.business_name || 'GVN Finance', { align: 'center' });
    doc.fontSize(9.5).fillColor('#475569').font('Helvetica').text(`Ref: ${noticeRef}  |  Date: ${today}`, { align: 'center' });
    doc.moveDown(0.8);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#CBD5E1').stroke();
    doc.moveDown(1);

    doc.fontSize(10.5).fillColor('#0F172A').font('Helvetica-Bold').text('TO:');
    doc.font('Helvetica').text(`${borrower.full_name} (Borrower Code: ${borrower.borrower_code})`);
    doc.text(`Address: ${borrower.residential_address || 'On file'}`);
    doc.text(`Mobile: ${borrower.mobile}  |  Email: ${borrower.email}`);

    if (guarantors.length > 0) {
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').text('COPY TO GUARANTOR(S) / CO-BORROWER(S):');
      doc.font('Helvetica');
      guarantors.forEach((g) => {
        doc.text(`• ${g.full_name} (${g.relationship}) — ${g.mobile}${g.email ? ` | ${g.email}` : ''}`);
      });
    }

    doc.moveDown(1);
    doc.font('Helvetica-Bold').text(`SUBJECT: Demand for Immediate Settlement of Overdue Loan Facility ${loan.loan_code}`);
    doc.moveDown(0.6);
    doc.font('Helvetica').fontSize(10).text(
      `Dear ${borrower.full_name},\n\n` +
      `Under the loan facility sanctioned on ${String(loan.start_date).slice(0, 10)} (Contract Ref: ${loan.loan_code}), ` +
      `your account currently reflects an overdue balance${daysOverdue > 0 ? ` past due by ${daysOverdue} day(s)` : ''}. ` +
      `Despite prior reminders, the following lawful dues remain unpaid:`,
      { lineGap: 3 }
    );

    doc.moveDown(0.8);
    const boxY = doc.y;
    doc.rect(50, boxY, 495, 92).fillAndStroke('#F8FAFC', '#CBD5E1');
    doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(10);
    doc.text(`Sanctioned Principal:`, 66, boxY + 12).text(formatINR(loan.principal_amount), 350, boxY + 12, { align: 'right', width: 175 });
    doc.font('Helvetica').text(`Principal Outstanding:`, 66, boxY + 30).text(formatINR(principalDue), 350, boxY + 30, { align: 'right', width: 175 });
    doc.text(`Interest Outstanding:`, 66, boxY + 46).text(formatINR(interestDue), 350, boxY + 46, { align: 'right', width: 175 });
    doc.text(`Accrued Late Payment Penalty:`, 66, boxY + 62).text(formatINR(penaltyDue), 350, boxY + 62, { align: 'right', width: 175 });
    doc.font('Helvetica-Bold').fillColor('#DC2626').text(`TOTAL AMOUNT PAYABLE:`, 66, boxY + 76).text(formatINR(totalClaim), 350, boxY + 76, { align: 'right', width: 175 });
    doc.y = boxY + 106;

    if (collaterals.length > 0) {
      doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(10).text('Pledged Collateral / Lien Record:');
      doc.font('Helvetica').fontSize(9.5);
      collaterals.forEach((c) => {
        doc.text(`• ${c.title} (${String(c.collateral_type).toUpperCase()}) — Lien: ${c.lien_type || 'hypothecation'}${c.seal_number ? ` | Seal: ${c.seal_number}` : ''}${c.custody_locker_id ? ` | Locker: ${c.custody_locker_id}` : ''}`);
      });
      doc.moveDown(0.7);
    }

    doc.fillColor('#0F172A').font('Helvetica').fontSize(10).text(
      `You are hereby formally called upon to pay the total overdue sum of ${formatINR(totalClaim)} within FIFTEEN (15) calendar days ` +
      `from the date of this notice, failing which ${lender?.business_name || 'the Lender'} reserves the right to initiate lawful ` +
      `recovery, arbitration, or civil enforcement proceedings, including enforcement of pledged security/lien strictly in accordance with ` +
      `applicable Indian law and Fair Practices Code guidelines.\n\n` +
      `If you have already remitted this amount, please share your payment reference or contact our Grievance Officer immediately.`,
      { lineGap: 3 }
    );

    doc.moveDown(1.4);
    doc.font('Helvetica-Bold').text('For ' + (lender?.business_name || 'GVN Finance'));
    doc.font('Helvetica').text(`${lender?.full_name || 'Authorized Lender'}  |  ${lender?.email || ''}  |  ${lender?.phone || ''}`);
    doc.moveDown(0.5);
    doc.fontSize(8.5).fillColor('#64748B').text(
      'Notice generated via GVN Finance Lawful Recovery System. All communications and recovery actions adhere strictly to lawful, respectful, and auditable collection practices.',
      { align: 'center' }
    );

    doc.end();
  });
}

module.exports = { buildLegalDemandNoticePdf };
