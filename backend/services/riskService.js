const { query } = require('../config/database');
const { roundMoney } = require('../utils/money');

/**
 * AI-assisted Borrower Risk Assessment (Decision-Support Only).
 * Evaluates repayment track record, overdue/delayed installments,
 * existing outstanding exposure vs income, and KYC verification status.
 */
async function assessBorrowerRisk(borrowerId) {
  const [borrower] = await query('SELECT * FROM borrowers WHERE id = ? LIMIT 1', [borrowerId]);
  if (!borrower) return null;

  const loans = await query('SELECT * FROM loans WHERE borrower_id = ?', [borrowerId]);
  const schedules = await query(
    `SELECT status, due_date, paid_at, total_due, remaining_due
     FROM payment_schedules WHERE borrower_id = ?`,
    [borrowerId]
  );
  const docs = await query('SELECT verification_status, is_expired, is_duplicate FROM borrower_documents WHERE borrower_id = ?', [borrowerId]);

  let score = 20; // Start low risk (0-100 scale: <=35 Low, 36-65 Medium, >65 High)
  const factors = [];

  // 1. Repayment Performance & Delays
  const paidSchedules = schedules.filter((s) => s.status === 'Paid');
  const overdueSchedules = schedules.filter((s) => s.status === 'Overdue');
  const latePaid = paidSchedules.filter((s) => s.paid_at && String(s.paid_at).slice(0, 10) > s.due_date);

  if (overdueSchedules.length > 0) {
    const penalty = Math.min(35, overdueSchedules.length * 18);
    score += penalty;
    factors.push({
      indicator: 'Overdue Installments',
      impact: 'negative',
      points: `+${penalty}`,
      explanation: `${overdueSchedules.length} payment schedule(s) are currently overdue.`,
    });
  } else if (paidSchedules.length > 0 && latePaid.length === 0) {
    score -= 10;
    factors.push({
      indicator: 'On-Time Track Record',
      impact: 'positive',
      points: '-10',
      explanation: `All ${paidSchedules.length} completed installment(s) were paid on or before the due date.`,
    });
  }

  if (latePaid.length > 0) {
    const penalty = Math.min(20, latePaid.length * 7);
    score += penalty;
    factors.push({
      indicator: 'Historical Payment Delays',
      impact: 'negative',
      points: `+${penalty}`,
      explanation: `${latePaid.length} past payment(s) were settled after the due date.`,
    });
  }

  // 2. Existing Outstanding Exposure vs Monthly Income
  const activeLoans = loans.filter((l) => ['Active', 'Overdue'].includes(l.status));
  const totalOutstanding = activeLoans.reduce(
    (sum, l) => sum + Number(l.principal_outstanding || 0) + Number(l.interest_outstanding || 0),
    0
  );
  const monthlyIncome = Number(borrower.monthly_income || 0);

  if (monthlyIncome <= 0) {
    score += 18;
    factors.push({
      indicator: 'Unverified / Zero Monthly Income',
      impact: 'negative',
      points: '+18',
      explanation: 'Declared monthly income is ₹0 or missing.',
    });
  } else {
    const debtToAnnualIncome = totalOutstanding / (monthlyIncome * 12);
    if (debtToAnnualIncome > 0.75) {
      score += 22;
      factors.push({
        indicator: 'High Debt-to-Income Ratio',
        impact: 'negative',
        points: '+22',
        explanation: `Outstanding balance (₹${roundMoney(totalOutstanding).toLocaleString('en-IN')}) exceeds 75% of annual declared income.`,
      });
    } else if (debtToAnnualIncome > 0.4) {
      score += 10;
      factors.push({
        indicator: 'Moderate Leverage',
        impact: 'neutral',
        points: '+10',
        explanation: `Outstanding exposure is ${Math.round(debtToAnnualIncome * 100)}% of annual declared income.`,
      });
    } else {
      score -= 5;
      factors.push({
        indicator: 'Healthy Income Coverage',
        impact: 'positive',
        points: '-5',
        explanation: 'Outstanding debt is well within declared income capacity.',
      });
    }
  }

  if (activeLoans.length >= 3) {
    score += 12;
    factors.push({
      indicator: 'Multiple Concurrent Loans',
      impact: 'negative',
      points: '+12',
      explanation: `Borrower currently holds ${activeLoans.length} active/overdue loans.`,
    });
  }

  // 3. Document Verification Status
  const verifiedDocs = docs.filter((d) => d.verification_status === 'Verified').length;
  const rejectedDocs = docs.filter((d) => d.verification_status === 'Rejected').length;
  const needsReviewDocs = docs.filter((d) => d.verification_status === 'Needs Review').length;
  const expiredOrDup = docs.filter((d) => d.is_expired || d.is_duplicate).length;

  if (docs.length === 0) {
    score += 15;
    factors.push({
      indicator: 'No Supporting Documents',
      impact: 'negative',
      points: '+15',
      explanation: 'No KYC or supporting documents uploaded yet.',
    });
  } else {
    if (rejectedDocs > 0 || expiredOrDup > 0) {
      score += 20;
      factors.push({
        indicator: 'Document Verification Flags',
        impact: 'negative',
        points: '+20',
        explanation: `${rejectedDocs} rejected and ${expiredOrDup} duplicate/expired document flag(s) detected.`,
      });
    } else if (needsReviewDocs > 0 && verifiedDocs === 0) {
      score += 8;
      factors.push({
        indicator: 'Pending Document Verification',
        impact: 'neutral',
        points: '+8',
        explanation: `${needsReviewDocs} document(s) are awaiting manual lender verification.`,
      });
    } else if (verifiedDocs > 0) {
      score -= 8;
      factors.push({
        indicator: 'Verified KYC Documentation',
        impact: 'positive',
        points: '-8',
        explanation: `${verifiedDocs} document(s) verified by lender.`,
      });
    }
  }

  // 4. Server-Side Biometric Face Matching (Selfie vs Identity Proof Photo)
  if (borrower.face_match_status === 'Mismatch') {
    score += 25;
    factors.push({
      indicator: 'Biometric Face Mismatch',
      impact: 'negative',
      points: '+25',
      explanation: `Selfie did not match identity proof photo (${borrower.face_match_score ?? 0}% similarity).`,
    });
  } else if (borrower.face_match_status === 'Needs Review') {
    score += 10;
    factors.push({
      indicator: 'Borderline Biometric Match',
      impact: 'neutral',
      points: '+10',
      explanation: `Selfie vs ID card similarity (${borrower.face_match_score ?? 0}%) requires manual visual review.`,
    });
  } else if (borrower.face_match_status === 'Matched') {
    score -= 5;
    factors.push({
      indicator: 'Biometric Face Match Confirmed',
      impact: 'positive',
      points: '-5',
      explanation: `Selfie matched identity proof photo (${borrower.face_match_score ?? 0}% similarity).`,
    });
  }

  // 5. Account / KYC / IP Security Fraud Signals
  if (Number(borrower.kyc_risk_flag) === 1) {
    score += 25;
    factors.push({
      indicator: 'KYC / IP Fraud Flag',
      impact: 'negative',
      points: '+25',
      explanation: borrower.kyc_risk_reason || 'Account flagged by automated identity/IP monitoring.',
    });
  }

  // 6. Credit Bureau Score (CIBIL / Experian / CRIF)
  if (borrower.credit_bureau_score !== null && borrower.credit_bureau_score !== undefined) {
    const cb = Number(borrower.credit_bureau_score);
    if (cb >= 750) {
      score -= 15;
      factors.push({ indicator: 'Strong Credit Bureau Score', impact: 'positive', points: '-15', explanation: `Verified score ${cb}/900 (${borrower.credit_bureau_provider || 'Bureau'}).` });
    } else if (cb >= 650) {
      score -= 5;
      factors.push({ indicator: 'Fair Credit Bureau Score', impact: 'positive', points: '-5', explanation: `Verified score ${cb}/900 (${borrower.credit_bureau_provider || 'Bureau'}).` });
    } else {
      score += 25;
      factors.push({ indicator: 'Low Credit Bureau Score', impact: 'negative', points: '+25', explanation: `Bureau score ${cb}/900 indicates elevated default risk.` });
    }
  }

  // 7. Multi-Factor Identity Trust Bonus (Mobile OTP / PAN / Penny-Drop / Active Liveness)
  let trustSignals = 0;
  if (Number(borrower.mobile_verified) === 1) trustSignals += 1;
  if (Number(borrower.pan_verified) === 1) trustSignals += 1;
  if (Number(borrower.bank_verified) === 1) trustSignals += 1;
  if (Number(borrower.liveness_verified) === 1) trustSignals += 1;
  if (trustSignals > 0) {
    const bonus = Math.min(12, trustSignals * 3);
    score -= bonus;
    factors.push({
      indicator: 'Extended KYC Trust Signals',
      impact: 'positive',
      points: `-${bonus}`,
      explanation: `${trustSignals}/4 verified (Mobile OTP, PAN API, Bank Penny-Drop, Active Liveness).`,
    });
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
  let riskLevel = 'Low Risk';
  if (clampedScore > 65) riskLevel = 'High Risk';
  else if (clampedScore > 35) riskLevel = 'Medium Risk';

  return {
    borrower_id: borrower.id,
    borrower_name: borrower.full_name,
    score: clampedScore,
    risk_level: riskLevel,
    factors,
    metrics: {
      active_loans: activeLoans.length,
      total_outstanding: roundMoney(totalOutstanding),
      monthly_income: roundMoney(monthlyIncome),
      paid_installments: paidSchedules.length,
      overdue_installments: overdueSchedules.length,
      late_payments: latePaid.length,
      verified_documents: verifiedDocs,
      total_documents: docs.length,
    },
    disclaimer: 'Decision-support assessment only. Final lending approval rests solely with the lender.',
  };
}

module.exports = {
  assessBorrowerRisk,
};
