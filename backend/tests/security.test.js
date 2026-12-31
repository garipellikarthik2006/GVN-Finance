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
const securityService = require('../services/securityService');

test('Security validators reject disposable emails, weak passwords, and fake ID formats', () => {
  assert.equal(isDisposableEmail('scammer@mailinator.com'), true);
  assert.equal(isDisposableEmail('user@yopmail.com'), true);
  assert.equal(isDisposableEmail('real.person@gmail.com'), false);

  assert.equal(validateStrongPassword('short').valid, false);
  assert.equal(validateStrongPassword('Password@123').valid, false);
  assert.equal(validateStrongPassword('alllowercase123!').valid, false);
  assert.equal(validateStrongPassword('GvnVault#92K').valid, true);

  // Aadhaar rules
  assert.equal(validateIdNumber('aadhaar', '123456789012').valid, false); // starts with 1
  assert.equal(validateIdNumber('aadhaar', '222222222222').valid, false); // repeated digits
  assert.equal(validateIdNumber('aadhaar', 'AMB-003').valid, false);
  assert.equal(validateIdNumber('aadhaar', '4321 8765 9012').valid, true);
  assert.equal(validateIdNumber('aadhaar', '4321 8765 9012').normalized, '432187659012');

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
