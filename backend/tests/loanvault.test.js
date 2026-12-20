const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { calculateLoanSchedule } = require('../services/interestService');
const { roundMoney, addMoney, subtractMoney, toPaise, fromPaise, formatINR } = require('../utils/money');
const { extractStructuredFields, analyzeUploadedDocument } = require('../services/verificationService');
const { generatePaymentReceipt } = require('../utils/generateReceipt');
const { generateLoanAgreementPdf } = require('../utils/generateAgreement');
const paymentGatewayService = require('../services/paymentGatewayService');
const faceMatchService = require('../services/faceMatchService');
const reminderService = require('../services/reminderService');
const { addDaysToISODate, getTodayIST } = require('../utils/money');

test('Decimal-safe money arithmetic prevents floating point drift', () => {
  assert.equal(toPaise(100000.01), 10000001);
  assert.equal(fromPaise(10000001), 100000.01);
  assert.equal(addMoney(0.1, 0.2), 0.3);
  assert.equal(subtractMoney(100000, 33333.33), 66666.67);
  assert.equal(roundMoney(1234.567), 1234.57);
  assert.match(formatINR(100000), /1,00,000\.00/);
});

test('Simple monthly interest matches prompt example: ₹1,00,000 @ 2% = ₹2,000/month', () => {
  const res = calculateLoanSchedule({
    principal: 100000,
    interestRate: 2,
    interestMethod: 'simple_monthly',
    durationMonths: 12,
    paymentFrequency: 'monthly',
    startDate: '2026-12-01',
  });

  assert.equal(res.monthlyInterest, 2000);
  assert.equal(res.interestPayable, 24000);
  assert.equal(res.totalPayable, 124000);
  assert.equal(res.installmentCount, 12);
  assert.equal(res.schedule[0].interest_due, 2000);
  assert.equal(res.schedule[0].principal_due, 0);
  assert.equal(res.schedule[11].principal_due, 100000);
  assert.equal(res.schedule[11].total_due, 102000);
});

test('Installment EMI schedule amortizes principal completely to zero', () => {
  const res = calculateLoanSchedule({
    principal: 80000,
    interestRate: 1.8,
    interestMethod: 'installment_emi',
    durationMonths: 12,
    paymentFrequency: 'monthly',
    startDate: '2026-12-01',
  });

  assert.equal(res.installmentCount, 12);
  const sumPrincipal = res.schedule.reduce((acc, s) => addMoney(acc, s.principal_due), 0);
  const sumInterest = res.schedule.reduce((acc, s) => addMoney(acc, s.interest_due), 0);
  assert.equal(sumPrincipal, 80000);
  assert.equal(sumInterest, res.interestPayable);
  assert.equal(addMoney(sumPrincipal, sumInterest), res.totalPayable);
});

test('Simple annual & quarterly schedules compute accurately', () => {
  const res = calculateLoanSchedule({
    principal: 120000,
    interestRate: 12,
    interestMethod: 'simple_annual',
    durationMonths: 12,
    paymentFrequency: 'quarterly',
    startDate: '2026-01-01',
  });

  assert.equal(res.interestPayable, 14400);
  assert.equal(res.installmentCount, 4);
  assert.equal(res.schedule[0].interest_due, 3600);
});

test('OCR structured field extraction parses Aadhaar, PAN, vehicle reg, IFSC, gold & expiry', () => {
  const sampleText = `
    GOVERNMENT OF INDIA
    Name: Ramu Naidu
    Aadhaar: 4123 5678 9012
    PAN: ABCPK4821D
    IFSC: SBIN0001234
    Vehicle Reg: KA-03-MN-4829
    22K Gold Ring 15.5 grams
    Phone: +91 9848011111
    Valid Till: 15/08/2030
  `;
  const extracted = extractStructuredFields(sampleText, 92);
  assert.equal(extracted.aadhaar_match, '412356789012');
  assert.equal(extracted.pan_match, 'ABCPK4821D');
  assert.equal(extracted.ifsc_match, 'SBIN0001234');
  assert.equal(extracted.vehicle_reg_match, 'KA-03-MN-4829');
  assert.equal(extracted.gold_purity_match, '22K');
  assert.equal(extracted.gold_weight_match, '15.5 g');
  assert.equal(extracted.ocr_confidence, 92);
  assert.ok(extracted.phone_matches.includes('9848011111'));
  assert.equal(extracted.expiry_date, '2030-08-15');
});

test('Document analyzer extracts PDF text and matches borrower profile', async () => {
  const out = await generatePaymentReceipt({
    transactionCode: 'TXN-PDF-OCR',
    transactionDate: new Date().toISOString(),
    transactionType: 'interest_received',
    amount: 3000,
    principalComponent: 0,
    interestComponent: 3000,
    paymentMethod: 'upi',
    referenceNumber: 'UPI-123',
    loanCode: 'LN-2026-0001',
    borrowerName: 'Ramu Naidu',
    borrowerCode: 'BRW-1001',
    borrowerMobile: '+919848011111',
    principalOutstanding: 150000,
    interestOutstanding: 33000,
  });

  try {
    const analysis = await analyzeUploadedDocument({
      filePath: out.filePath,
      mimeType: 'application/pdf',
      borrower: { full_name: 'Ramu Naidu', mobile: '+919848011111', id_number: 'XXXX-4412' },
      documentType: 'income_proof',
    });
    assert.ok(analysis.ocrText.includes('Ramu Naidu'));
    assert.ok(analysis.matchedFields.some((m) => m.includes('Borrower name matched')));
    assert.equal(analysis.mismatchedFields.length, 0);
    assert.equal(analysis.extractedData.match_confidence, 100);

    // Mismatched borrower profile must never show 100% profile match confidence
    const mismatchAnalysis = await analyzeUploadedDocument({
      filePath: out.filePath,
      mimeType: 'application/pdf',
      borrower: { full_name: 'Different Person', mobile: '+919999999999', id_number: 'ZZZ9999' },
      documentType: 'identity_proof',
    });
    assert.ok(mismatchAnalysis.mismatchedFields.length > 0);
    assert.ok(mismatchAnalysis.extractedData.match_confidence < 50);
  } finally {
    if (fs.existsSync(out.filePath)) fs.unlinkSync(out.filePath);
  }
});

test('PDFKit receipt generator writes a valid PDF file', async () => {
  const out = await generatePaymentReceipt({
    transactionCode: 'TXN-TEST-001',
    transactionDate: new Date().toISOString(),
    transactionType: 'interest_received',
    amount: 3000,
    principalComponent: 0,
    interestComponent: 3000,
    paymentMethod: 'upi',
    referenceNumber: 'UPI-TEST-123',
    loanCode: 'LN-2026-0001',
    borrowerName: 'Ramu Naidu',
    borrowerCode: 'BRW-1001',
    borrowerMobile: '+919848011111',
    principalOutstanding: 150000,
    interestOutstanding: 33000,
  });

  assert.ok(fs.existsSync(out.filePath));
  const header = fs.readFileSync(out.filePath).slice(0, 5).toString('utf8');
  assert.equal(header, '%PDF-');
  fs.unlinkSync(out.filePath);
});

test('PDFKit loan agreement generator writes a valid PDF contract', async () => {
  const out = await generateLoanAgreementPdf({
    loan: {
      loan_code: 'LN-TEST-AGREE',
      borrower_name: 'Ramu Naidu',
      borrower_code: 'BRW-1001',
      borrower_mobile: '+919848011111',
      id_type: 'aadhaar',
      id_number: 'XXXX-4412',
      residential_address: 'MG Road, Vijayawada',
      principal_amount: 100000,
      interest_rate: 2,
      interest_method: 'simple_monthly',
      duration_months: 12,
      repayment_frequency: 'monthly',
      start_date: '2026-12-20',
      maturity_date: '2027-12-20',
      total_interest_expected: 24000,
      total_payable: 124000,
      agreement_accepted: 1,
      agreement_accepted_at: new Date().toISOString(),
    },
    schedules: [{ installment_number: 1 }],
    collaterals: [{ title: '22K Gold Bangles', collateral_type: 'gold', estimated_value: 160000, inspection_status: 'Verified' }],
    lender: { business_name: 'GVN Finance', full_name: 'Karthik', email: 'owner@gvnfinance.local' },
  });
  assert.ok(fs.existsSync(out.filePath));
  const header = fs.readFileSync(out.filePath).slice(0, 5).toString('utf8');
  assert.equal(header, '%PDF-');
  fs.unlinkSync(out.filePath);
});

test('SQL schema defines all 11 required normalized tables', () => {
  const schemaPath = path.resolve(__dirname, '../database/schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const requiredTables = [
    'admins',
    'borrowers',
    'loan_applications',
    'borrower_documents',
    'collaterals',
    'loans',
    'payment_schedules',
    'transactions',
    'notifications',
    'verification_records',
    'audit_logs',
    'autopay_mandates',
    'payment_orders',
  ];
  for (const tbl of requiredTables) {
    assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `Missing table ${tbl}`);
  }
});

test('Payment gateway sandbox order creation & HMAC signature verification', async () => {
  const prevMode = process.env.PAYMENT_GATEWAY_MODE;
  process.env.PAYMENT_GATEWAY_MODE = 'sandbox';
  try {
    const order = await paymentGatewayService.createOrder({
      amount: 3000,
      receipt: 'ORD-TEST-001',
    });
    assert.equal(order.provider, 'sandbox');
    assert.equal(order.amount_paise, 300000);
    assert.ok(order.sandbox_token);

    const valid = paymentGatewayService.verifyCheckoutPayment({
      provider: 'sandbox',
      gatewayOrderId: order.gateway_order_id,
      amountPaise: order.amount_paise,
      sandboxToken: order.sandbox_token,
    });
    assert.equal(valid, true);

    const tampered = paymentGatewayService.verifyCheckoutPayment({
      provider: 'sandbox',
      gatewayOrderId: order.gateway_order_id,
      amountPaise: 100, // tampered amount
      sandboxToken: order.sandbox_token,
    });
    assert.equal(tampered, false);
  } finally {
    if (prevMode === undefined) delete process.env.PAYMENT_GATEWAY_MODE;
    else process.env.PAYMENT_GATEWAY_MODE = prevMode;
  }

  // Razorpay HMAC-SHA256 signature verification & minimum amount validation
  const crypto = require('crypto');
  const prevSecret = process.env.RAZORPAY_KEY_SECRET;
  process.env.RAZORPAY_KEY_SECRET = 'test_secret_for_hmac_check';
  try {
    const rzpOrderId = 'order_test_123456';
    const rzpPayId = 'pay_test_654321';
    const validSig = crypto
      .createHmac('sha256', 'test_secret_for_hmac_check')
      .update(`${rzpOrderId}|${rzpPayId}`)
      .digest('hex');

    assert.equal(
      paymentGatewayService.verifyCheckoutPayment({
        provider: 'razorpay',
        gatewayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPayId,
        razorpaySignature: validSig,
      }),
      true
    );
    assert.equal(
      paymentGatewayService.verifyCheckoutPayment({
        provider: 'razorpay',
        gatewayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPayId,
        razorpaySignature: 'bad_signature',
      }),
      false
    );
    await assert.rejects(
      () => paymentGatewayService.createOrder({ amount: 0.5, receipt: 'ORD-TINY' }),
      /Minimum online payment amount/i
    );
  } finally {
    if (prevSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = prevSecret;
  }
});

test('AutoPay debit enforces active mandate and max debit limit', async () => {
  await assert.rejects(
    () => paymentGatewayService.chargeAutoPayMandate({
      amount: 5000,
      mandate: { status: 'Paused', max_debit_amount: 50000 },
      loanCode: 'LN-TEST-1',
    }),
    /active AutoPay mandate/i
  );

  await assert.rejects(
    () => paymentGatewayService.chargeAutoPayMandate({
      amount: 60000,
      mandate: { status: 'Active', max_debit_amount: 50000, provider: 'upi_autopay' },
      loanCode: 'LN-TEST-1',
    }),
    /exceeds borrower's AutoPay mandate limit/i
  );

  const ok = await paymentGatewayService.chargeAutoPayMandate({
    amount: 3000,
    mandate: { status: 'Active', max_debit_amount: 50000, provider: 'upi_autopay' },
    loanCode: 'LN-TEST-1',
  });
  assert.equal(ok.success, true);
  assert.ok(ok.paymentId.startsWith('ap_sbx_'));
});

test('Biometric face matching calibrates similarity scores and rejects non-face images on server', async () => {
  assert.equal(faceMatchService.distanceToSimilarityScore(0), 100);
  assert.equal(faceMatchService.distanceToSimilarityScore(0.25), 95);
  assert.equal(faceMatchService.distanceToSimilarityScore(0.55), 75);
  assert.equal(faceMatchService.distanceToSimilarityScore(0.65), 55);
  assert.ok(faceMatchService.distanceToSimilarityScore(0.90) < 20);

  const missingRes = await faceMatchService.compareSelfieWithIdDocument({
    selfiePath: path.resolve(__dirname, 'does-not-exist-selfie.jpg'),
    documentPath: path.resolve(__dirname, 'does-not-exist-id.jpg'),
  });
  assert.equal(missingRes.status, 'Not Checked');
  assert.equal(missingRes.matched, false);

  const { Jimp } = require('jimp');
  const tmpBlankPath = path.resolve(__dirname, 'tmp-blank-test.jpg');
  const blankImg = new Jimp({ width: 240, height: 240, color: 0xddddddff });
  await blankImg.write(tmpBlankPath);
  try {
    const selfieCheck = await faceMatchService.verifySelfiePresence(tmpBlankPath, 'image/jpeg');
    assert.equal(selfieCheck.valid, false);
    assert.equal(selfieCheck.detected, false);
  } finally {
    if (fs.existsSync(tmpBlankPath)) fs.unlinkSync(tmpBlankPath);
  }
});

test('Formal payment reminder email includes exact customer details and amount breakdown before due date', () => {
  const tomorrow = addDaysToISODate(getTodayIST(), 1);
  const built = reminderService.buildFormalPaymentReminderEmail({
    schedule: {
      schedule_id: 12,
      loan_id: 5,
      loan_code: 'LN-2026-8899',
      installment_number: 3,
      payment_type: 'interest',
      due_date: tomorrow,
      principal_due: 0,
      interest_due: 2500,
      total_due: 2500,
      amount_paid: 0,
      remaining_due: 2500,
      principal_outstanding: 100000,
      interest_outstanding: 15000,
      borrower_name: 'Ramu Naidu',
      borrower_code: 'BRW-1001',
      borrower_mobile: '+919848011111',
      borrower_email: 'ramu.naidu@example.com',
      residential_address: 'MG Road, Vijayawada',
    },
    lender: {
      business_name: 'GVN Finance',
      full_name: 'Karthik',
      phone: '+919876543210',
      email: 'owner@gvnfinance.local',
    },
    customNote: 'Please send UTR after payment.',
  });

  assert.equal(built.daysDelta, 1);
  assert.match(built.subject, /Formal Payment Reminder: LN-2026-8899/);
  assert.ok(built.text.includes('due tomorrow'));
  assert.ok(built.text.includes('Ramu Naidu'));
  assert.ok(built.text.includes('BRW-1001'));
  assert.ok(built.text.includes('+919848011111'));
  assert.ok(built.text.includes('ramu.naidu@example.com'));
  assert.ok(built.text.includes('MG Road, Vijayawada'));
  assert.ok(built.text.includes('2,500.00'));
  assert.ok(built.text.includes('1,00,000.00'));
  assert.ok(built.text.includes('Please send UTR after payment.'));
  assert.ok(built.html.includes('ADVANCE PAYMENT REMINDER'));
  assert.ok(built.html.includes('Ramu Naidu'));
  assert.ok(built.html.includes('LN-2026-8899'));
});
