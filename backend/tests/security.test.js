const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const app = require('../server');
const { pool } = require('../config/database');

test.after(async () => {
  await pool.end().catch(() => {});
});
const {
  isDisposableEmail,
  validateStrongPassword,
  validateIdNumber,
  isValidIpAddress,
} = require('../utils/validator');
const {
  isPathInsideDir,
  maskIdNumber,
  maskAccountNumber,
  normalizeIdNumber,
} = require('../utils/securityConfig');
const { verifyUploadedFileSignature } = require('../middleware/uploadMiddleware');
const { FILE_QUERY_TOKEN_RE } = require('../middleware/authMiddleware');
const {
  isValidVerhoeff,
  computeVerhoeffCheckDigit,
  detectDocumentTamperHints,
  verifyAadhaarProfileMatch,
} = require('../utils/aadhaarVerifier');
const securityService = require('../services/securityService');

test('Security validators reject disposable emails, weak passwords, and fake ID formats', () => {
  assert.equal(isDisposableEmail('scammer@mailinator.com'), true);
  assert.equal(isDisposableEmail('user@yopmail.com'), true);
  assert.equal(isDisposableEmail('real.person@gmail.com'), false);

  assert.equal(validateStrongPassword('short').valid, false);
  assert.equal(validateStrongPassword('Password@123').valid, false);
  assert.equal(validateStrongPassword('alllowercase123!').valid, false);
  assert.equal(validateStrongPassword('GvnVault#92K').valid, true);

  // Aadhaar rules (including UIDAI Verhoeff mathematical checksum)
  const validAadhaar = `43218765901${computeVerhoeffCheckDigit('43218765901')}`;
  const formattedValidAadhaar = `${validAadhaar.slice(0, 4)} ${validAadhaar.slice(4, 8)} ${validAadhaar.slice(8)}`;
  assert.equal(validateIdNumber('aadhaar', '123456789012').valid, false); // starts with 1
  assert.equal(validateIdNumber('aadhaar', '222222222222').valid, false); // repeated digits
  assert.equal(validateIdNumber('aadhaar', 'AMB-003').valid, false);
  assert.equal(validateIdNumber('aadhaar', '432187659010').valid, validAadhaar.endsWith('0'));
  assert.equal(isValidVerhoeff(validAadhaar), true);
  assert.equal(isValidVerhoeff(`43218765901${(Number(validAadhaar[11]) + 1) % 10}`), false);
  assert.equal(validateIdNumber('aadhaar', formattedValidAadhaar).valid, true);
  assert.equal(validateIdNumber('aadhaar', formattedValidAadhaar).normalized, validAadhaar);

  // PAN rules
  assert.equal(validateIdNumber('pan', '12345').valid, false);
  assert.equal(validateIdNumber('pan', 'ABCPK4821D').valid, true);

  // IP validation
  assert.equal(isValidIpAddress('203.0.113.45'), true);
  assert.equal(isValidIpAddress('999.999.1.1'), false);
  assert.equal(isValidIpAddress('2001:db8::1'), true);
});

test('Path confinement and PII masking prevent traversal and bulk PII exposure', () => {
  const baseDir = path.resolve(__dirname, '../uploads/private');
  assert.equal(isPathInsideDir(path.join(baseDir, '1/doc.pdf'), baseDir), true);
  assert.equal(isPathInsideDir(path.join(baseDir, '../../.env'), baseDir), false);
  assert.equal(isPathInsideDir(baseDir, baseDir), false);

  assert.equal(maskIdNumber('432187659012'), 'XXXXXXXX9012');
  assert.equal(maskIdNumber('ABCPK4821D'), 'XXXXXX821D');
  assert.equal(maskIdNumber('XXXX-XXXX-4412'), 'XXXX-XXXX-4412');
  assert.equal(maskAccountNumber('36161184066'), '*******4066');
  assert.equal(normalizeIdNumber('4321-8765 9012'), '432187659012');
});

test('Magic-byte upload inspector blocks disguised HTML/script files and accepts real signatures', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gvn-sec-test-'));
  try {
    const fakeJpg = path.join(tmpDir, 'fake.jpg');
    fs.writeFileSync(fakeJpg, '<script>alert(1)</script>');
    assert.equal(verifyUploadedFileSignature(fakeJpg, 'image/jpeg').valid, false);

    const realPdf = path.join(tmpDir, 'valid.pdf');
    fs.writeFileSync(realPdf, Buffer.from('%PDF-1.7\n%sample'));
    assert.equal(verifyUploadedFileSignature(realPdf, 'application/pdf').valid, true);
    assert.equal(verifyUploadedFileSignature(realPdf, 'image/jpeg').valid, false);

    const realPng = path.join(tmpDir, 'valid.png');
    fs.writeFileSync(realPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));
    assert.equal(verifyUploadedFileSignature(realPng, 'image/png').valid, true);

    const realJpg = path.join(tmpDir, 'valid.jpg');
    fs.writeFileSync(realJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
    assert.equal(verifyUploadedFileSignature(realJpg, 'image/jpeg').valid, true);

    const realWebp = path.join(tmpDir, 'valid.webp');
    const webpBuf = Buffer.alloc(12);
    webpBuf.write('RIFF', 0, 'ascii');
    webpBuf.write('WEBP', 8, 'ascii');
    fs.writeFileSync(realWebp, webpBuf);
    assert.equal(verifyUploadedFileSignature(realWebp, 'image/webp').valid, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Query token parameter is restricted strictly to file preview/download endpoints', () => {
  assert.equal(FILE_QUERY_TOKEN_RE.test('/api/documents/12/file?token=abc'), true);
  assert.equal(FILE_QUERY_TOKEN_RE.test('/api/borrowers/4/face-photo?token=abc'), true);
  assert.equal(FILE_QUERY_TOKEN_RE.test('/api/payments/transactions/9/receipt?token=abc'), true);
  assert.equal(FILE_QUERY_TOKEN_RE.test('/api/loans/3/agreement?token=abc'), true);

  assert.equal(FILE_QUERY_TOKEN_RE.test('/api/borrowers?token=abc'), false);
  assert.equal(FILE_QUERY_TOKEN_RE.test('/api/loans/approve?token=abc'), false);
  assert.equal(FILE_QUERY_TOKEN_RE.test('/api/security/overview?token=abc'), false);
});

test('HTTP security layer emits hardened headers and blocks IPs listed in firewall cache', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Hardened headers & disabled X-Powered-By
    const res = await fetch(`${baseUrl}/index.html`);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((res.headers.get('permissions-policy') || '').includes('camera=(self)'));

    // Passing ?token= to non-file endpoint must NOT authenticate (returns 401)
    const queryTokRes = await fetch(`${baseUrl}/api/borrowers?token=fake.jwt.token`);
    assert.equal(queryTokRes.status, 401);

    // Block loopback test IP temporarily in memory cache and confirm 403 firewall block
    securityService.setBlockedIpCacheForTest('127.0.0.1', {
      reason: 'Unit test block',
      source: 'manual',
      expires_at: new Date(Date.now() + 60000),
    });
    const blockedRes = await fetch(`${baseUrl}/api/borrowers`);
    assert.equal(blockedRes.status, 403);
    const blockedJson = await blockedRes.json();
    assert.ok(blockedJson.message.toLowerCase().includes('blocked'));

    // Health check stays accessible even when testing blocklist
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.ok([200, 503].includes(healthRes.status));
  } finally {
    securityService.setBlockedIpCacheForTest('127.0.0.1', null);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('IP risk scorer flags repeated failures and multi-account IP abuse', () => {
  assert.equal(securityService.computeIpRiskScore({ failedLogins: 0, distinctAccounts: 1, requestCount: 10 }), 0);
  assert.ok(securityService.computeIpRiskScore({ failedLogins: 6, distinctAccounts: 3, requestCount: 50 }) >= 45);
  assert.equal(securityService.computeIpRiskScore({ failedLogins: 10, distinctAccounts: 5, requestCount: 600, isBlocked: true }), 100);
});

test('Aadhaar verifier checks Verhoeff, profile fields, printed email mismatch, and tamper markers', () => {
  const validAadhaar = `23456789012${computeVerhoeffCheckDigit('23456789012')}`;
  const spaced = `${validAadhaar.slice(0, 4)} ${validAadhaar.slice(4, 8)} ${validAadhaar.slice(8)}`;
  const sampleOcr = `Government of India\nUnique Identification Authority of India\nArjun Sharma\nDOB: 14/05/1995\nMale\n${spaced}`;

  // Valid standard Aadhaar (no email printed -> passes with honest disclaimer & OTP required)
  const okRes = verifyAadhaarProfileMatch({
    ocrText: sampleOcr,
    extractedData: { date_matches: ['1995-05-14'], aadhaar_match: validAadhaar },
    enteredProfile: { full_name: 'Arjun Sharma', dob: '1995-05-14', id_number: validAadhaar, email: 'arjun@gmail.com' },
  });
  assert.equal(okRes.passed, true);
  assert.equal(okRes.checks.find((c) => c.key === 'email_check').status, 'not_printed_on_card');

  // Wrong name must block
  const badName = verifyAadhaarProfileMatch({
    ocrText: sampleOcr,
    extractedData: { date_matches: ['1995-05-14'], aadhaar_match: validAadhaar },
    enteredProfile: { full_name: 'Fake Scammer', dob: '1995-05-14', id_number: validAadhaar, email: 'arjun@gmail.com' },
  });
  assert.equal(badName.passed, false);
  assert.equal(badName.checks.find((c) => c.key === 'name_match').passed, false);

  // Wrong DOB must block
  const badDob = verifyAadhaarProfileMatch({
    ocrText: sampleOcr,
    extractedData: { date_matches: ['1995-05-14'], aadhaar_match: validAadhaar },
    enteredProfile: { full_name: 'Arjun Sharma', dob: '1990-01-01', id_number: validAadhaar, email: 'arjun@gmail.com' },
  });
  assert.equal(badDob.passed, false);
  assert.equal(badDob.checks.find((c) => c.key === 'dob_match').passed, false);

  // Real-world Aadhaar OCR DOB variations (spaces, dots, pipes, O->0, l->1, text month, compact digits)
  for (const dobText of [
    'DOB: 10 / 07 / 2006',
    'DOB: 10.07.2006',
    'DOB: 10|07|2006',
    'DOB: 1O/07/2OO6',
    'DOB: 10l07l2006',
    'DOB: 10072006',
    'DOB: 10 July 2006',
    'Year of Birth : 2006',
  ]) {
    const varOcr = `Government of India\nUnique Identification Authority of India\nGaripelli Karthik\n${dobText}\nMale\n${spaced}`;
    const varRes = verifyAadhaarProfileMatch({
      ocrText: varOcr,
      extractedData: { date_matches: [], aadhaar_match: validAadhaar },
      enteredProfile: { full_name: 'Garipelli Karthik', dob: '2006-07-10', id_number: validAadhaar, email: 'garipellikarthik@gmail.com' },
    });
    assert.equal(varRes.passed, true, `Expected DOB variant "${dobText}" to match 2006-07-10`);
  }

  // Printed email mismatch must block (catches edited/swapped email on document)
  const badEmail = verifyAadhaarProfileMatch({
    ocrText: `${sampleOcr}\nEmail: realowner@gmail.com`,
    extractedData: { date_matches: ['1995-05-14'], aadhaar_match: validAadhaar },
    enteredProfile: { full_name: 'Arjun Sharma', dob: '1995-05-14', id_number: validAadhaar, email: 'attacker@gmail.com' },
  });
  assert.equal(badEmail.passed, false);
  assert.equal(badEmail.checks.find((c) => c.key === 'email_check').passed, false);

  // Editing software fingerprint metadata detection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gvn-tamper-'));
  try {
    const editedPdf = path.join(tmpDir, 'edited.pdf');
    fs.writeFileSync(editedPdf, Buffer.from('%PDF-1.7\n<< /Producer (Adobe Photoshop 2026) >>\n%%EOF'));
    const tamper = detectDocumentTamperHints(editedPdf, 'application/pdf');
    assert.equal(tamper.suspicious, true);
    assert.ok(tamper.markers.includes('Adobe Photoshop'));

    const cleanPdf = path.join(tmpDir, 'clean.pdf');
    fs.writeFileSync(cleanPdf, Buffer.from('%PDF-1.7\n<< /Producer (UIDAI e-Aadhaar) >>\n%%EOF'));
    assert.equal(detectDocumentTamperHints(cleanPdf, 'application/pdf').suspicious, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Direct POST /api/auth/register bypass is blocked without Aadhaar + Email OTP flow', async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bypass@gmail.com' }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.details?.requires_aadhaar_otp, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('AES-256-GCM field encryption, tamper detection, legacy passthrough, and HMAC blind indexes work properly', () => {
  const cryptoVault = require('../utils/cryptoVault');

  const idPlain = '432187659012';
  const enc1 = cryptoVault.encryptField(idPlain);
  const enc2 = cryptoVault.encryptField(idPlain);
  assert.ok(enc1.startsWith(cryptoVault.ENC_PREFIX));
  assert.notEqual(enc1, enc2, 'Each encryption must use a fresh random 12-byte IV');
  assert.equal(cryptoVault.encryptField(enc1), enc1, 'Encrypting ciphertext must be idempotent');
  assert.equal(cryptoVault.decryptField(enc1), idPlain);
  assert.equal(cryptoVault.decryptField(idPlain), idPlain, 'Legacy plaintext must pass through');

  // Tampering with ciphertext must fail GCM authentication tag
  const parts = enc1.split(':');
  parts[4] = parts[4].slice(0, -2) + (parts[4].endsWith('aa') ? 'bb' : 'aa');
  assert.throws(() => cryptoVault.decryptField(parts.join(':')));

  // decryptBorrowerRow decrypts encrypted columns while preserving others
  const row = cryptoVault.decryptBorrowerRow({
    full_name: 'Arjun',
    id_number: cryptoVault.encryptField('432187659012'),
    bank_account_number: cryptoVault.encryptField('36161184066'),
    upi_id: cryptoVault.encryptField('arjun@okaxis'),
    emergency_contact_phone: cryptoVault.encryptField('+919876543210'),
  });
  assert.equal(row.id_number, '432187659012');
  assert.equal(row.bank_account_number, '36161184066');
  assert.equal(row.upi_id, 'arjun@okaxis');
  assert.equal(row.emergency_contact_phone, '+919876543210');

  // Blacklist hash normalization matches equivalent formatted identifiers
  assert.equal(
    cryptoVault.hashBlacklistIdentifier('aadhaar', '4321 8765 9012'),
    cryptoVault.hashBlacklistIdentifier('id_number', '4321-8765-9012')
  );
  assert.equal(
    cryptoVault.hashBlacklistIdentifier('email', '  Scammer@Example.COM '),
    cryptoVault.hashBlacklistIdentifier('email', 'scammer@example.com')
  );
  assert.equal(
    cryptoVault.hashBlacklistIdentifier('mobile', '+91 98480-11111'),
    cryptoVault.hashBlacklistIdentifier('mobile', '9848011111')
  );
});

test('RFC 6238 TOTP generation/verification and single-use recovery codes work accurately', () => {
  const cryptoVault = require('../utils/cryptoVault');

  const secret = cryptoVault.generateTotpSecret(20);
  assert.ok(secret.length >= 26);

  const nowMs = Date.now();
  const step = Math.floor(nowMs / 1000 / 30);
  const codeNow = cryptoVault.computeTotpCode(secret, step);
  assert.match(codeNow, /^\d{6}$/);
  assert.equal(cryptoVault.verifyTotpCode({ secret, code: codeNow, nowMs }), true);
  assert.equal(cryptoVault.verifyTotpCode({ secret, code: '000000', nowMs }), codeNow === '000000');

  const uri = cryptoVault.buildOtpAuthUri({ secret, accountName: 'owner@gvn.local', issuer: 'GVN Finance' });
  assert.ok(uri.startsWith('otpauth://totp/'));
  assert.ok(uri.includes(`secret=${secret}`));

  const { plainCodes, hashedCodes } = cryptoVault.generateRecoveryCodes(8);
  assert.equal(plainCodes.length, 8);
  assert.equal(hashedCodes.length, 8);

  const firstUse = cryptoVault.consumeRecoveryCode(hashedCodes, plainCodes[0]);
  assert.equal(firstUse.valid, true);
  assert.equal(firstUse.remaining.length, 7);

  // Re-using the same recovery code must fail
  const secondUse = cryptoVault.consumeRecoveryCode(firstUse.remaining, plainCodes[0]);
  assert.equal(secondUse.valid, false);
  assert.equal(secondUse.remaining.length, 7);
});

test('Cookie parser and Razorpay webhook HMAC-SHA256 signature verification work safely', async () => {
  const crypto = require('node:crypto');
  const { parseCookies } = require('../middleware/authMiddleware');
  const paymentGatewayService = require('../services/paymentGatewayService');

  const parsed = parseCookies({ headers: { cookie: 'theme=dark; lv_session=abc.def.ghi; note=hello%20world' } });
  assert.equal(parsed.theme, 'dark');
  assert.equal(parsed.lv_session, 'abc.def.ghi');
  assert.equal(parsed.note, 'hello world');

  const prevSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret_123456';
  try {
    const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: {} }), 'utf8');
    const validSig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
    assert.equal(paymentGatewayService.verifyWebhookSignature(rawBody, validSig), true);
    assert.equal(paymentGatewayService.verifyWebhookSignature(rawBody, 'deadbeef'), false);

    // Tampered raw body must fail signature check
    const tampered = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: { hacked: true } }), 'utf8');
    assert.equal(paymentGatewayService.verifyWebhookSignature(tampered, validSig), false);

    // HTTP endpoint rejects invalid signature with 400
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/webhooks/razorpay`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-razorpay-signature': 'bad_signature',
        },
        body: rawBody,
      });
      assert.equal(res.status, 400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    if (prevSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = prevSecret;
  }
});

test('UIDAI Offline Paperless e-KYC XML parser verifies iterated SHA-256 email & mobile hashes', () => {
  const { iteratedSha256, parseOfflineKycXml, decodeSecureQr } = require('../utils/aadhaarOfflineKyc');
  const shareCode = '1234';
  const emailHash = iteratedSha256('arjun@gmail.com', shareCode, 2); // refId starts with 9012 -> last digit 2
  const mobileHash = iteratedSha256('9848011111', shareCode, 2);
  const xml = `
    <OfflinePaperlessKyc referenceId="901220270101120000">
      <UidData>
        <Poi name="Arjun Sharma" dob="14-05-1995" gender="M" e="${emailHash}" m="${mobileHash}" />
        <Poa house="12-4" street="MG Road" dist="Hyderabad" state="Telangana" pc="500001" />
        <Pht>BASE64PHOTO</Pht>
      </UidData>
      <Signature><SignedInfo><Reference><DigestValue>abc</DigestValue></Reference></SignedInfo><SignatureValue>xyz</SignatureValue></Signature>
    </OfflinePaperlessKyc>
  `;
  const ok = parseOfflineKycXml(xml, {
    shareCode,
    expectedEmail: 'arjun@gmail.com',
    expectedMobile: '+919848011111',
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.has_xml_signature, true);
  assert.equal(ok.email_linked_match, true);
  assert.equal(ok.mobile_linked_match, true);
  assert.equal(ok.poi.dob, '1995-05-14');

  const badEmail = parseOfflineKycXml(xml, {
    shareCode,
    expectedEmail: 'scammer@gmail.com',
    expectedMobile: '+919848011111',
  });
  assert.equal(badEmail.email_linked_match, false);
  assert.equal(decodeSecureQr('12345').valid, false);
});

test('Active liveness evaluator, PAN/Bank validators, storage SigV4, and legal notice PDF work properly', async () => {
  const kycProviderService = require('../services/kycProviderService');
  const storageService = require('../services/storageService');
  const { buildLegalDemandNoticePdf } = require('../utils/generateLegalNotice');

  assert.equal(
    kycProviderService.evaluateLivenessProof({
      mode: 'webcam_challenge',
      duration_ms: 2100,
      motion_delta: 8.4,
      challenges: [{ passed: true }, { passed: true }],
    }).verified,
    true
  );
  assert.equal(
    kycProviderService.evaluateLivenessProof({
      mode: 'webcam_challenge',
      duration_ms: 200,
      motion_delta: 0.4,
      challenges: [{ passed: false }, { passed: false }],
    }).verified,
    false
  );

  const panRes = await kycProviderService.verifyPan({ pan: 'ABCPK4821D', expectedName: 'Arjun Sharma' });
  assert.equal(panRes.format_valid, true);
  const badPan = await kycProviderService.verifyPan({ pan: 'INVALID', expectedName: 'Arjun' });
  assert.equal(badPan.verified, false);

  const bankBadIfsc = await kycProviderService.verifyBankAccountPennyDrop({ accountNumber: '123456789012', ifsc: 'BAD' });
  assert.equal(bankBadIfsc.status, 'invalid_ifsc');

  // S3 SigV4 presigned URL generation check (without external network call)
  const prevDriver = process.env.STORAGE_DRIVER;
  const prevBucket = process.env.S3_BUCKET;
  const prevKey = process.env.S3_ACCESS_KEY_ID;
  const prevSec = process.env.S3_SECRET_ACCESS_KEY;
  process.env.STORAGE_DRIVER = 's3';
  process.env.S3_BUCKET = 'gvn-private-kyc';
  process.env.S3_REGION = 'ap-south-1';
  process.env.S3_ACCESS_KEY_ID = 'AKIAEXAMPLE';
  process.env.S3_SECRET_ACCESS_KEY = 'secret_example_key';
  try {
    const signedUrl = storageService.getSignedDownloadUrl('1/aadhaar.pdf', 300);
    assert.ok(signedUrl && signedUrl.includes('X-Amz-Signature='));
    assert.ok(signedUrl.includes('X-Amz-Expires=300'));
  } finally {
    if (prevDriver === undefined) delete process.env.STORAGE_DRIVER; else process.env.STORAGE_DRIVER = prevDriver;
    if (prevBucket === undefined) delete process.env.S3_BUCKET; else process.env.S3_BUCKET = prevBucket;
    if (prevKey === undefined) delete process.env.S3_ACCESS_KEY_ID; else process.env.S3_ACCESS_KEY_ID = prevKey;
    if (prevSec === undefined) delete process.env.S3_SECRET_ACCESS_KEY; else process.env.S3_SECRET_ACCESS_KEY = prevSec;
  }

  // Legal Demand Notice PDF generation
  const pdfBuf = await buildLegalDemandNoticePdf({
    loan: { loan_code: 'LN-2027-001', start_date: '2026-10-01', principal_amount: 100000, principal_outstanding: 100000, interest_outstanding: 4000, total_penalty_charged: 2000 },
    borrower: { full_name: 'Test Borrower', borrower_code: 'BRW-1', residential_address: 'Hyderabad', mobile: '+919848011111', email: 'b@example.com' },
    lender: { business_name: 'GVN Finance', full_name: 'Owner', email: 'owner@gvn.local', phone: '+919876543210' },
    collaterals: [{ title: 'Gold Chain 20g', collateral_type: 'gold', lien_type: 'sealed_pouch', seal_number: 'S-12' }],
    guarantors: [{ full_name: 'Test Guarantor', relationship: 'Brother', mobile: '+919848022222' }],
    noticeRef: 'LDN-2027-TEST',
    daysOverdue: 30,
  });
  assert.ok(pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-');
});
