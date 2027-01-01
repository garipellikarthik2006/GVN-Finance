const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const app = require('../server');
const { pool } = require('../config/database');

test.after(async () => {
  await pool.end().catch(() => {});
});

function startTestServer() {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('HTTP layer: serves frontend pages, protects private APIs with 401, and returns 404 JSON for unknown API routes', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    // 1. Static frontend index.html & admin audit logs page (verify strict nonce CSP)
    const indexRes = await fetch(`${baseUrl}/index.html`);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
    const csp = indexRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes('https://checkout.razorpay.com'));
    assert.ok(csp.includes('form-action') && csp.includes('https://api.razorpay.com'));
    assert.ok(csp.includes("script-src-attr 'none'"), `Expected script-src-attr 'none' in CSP: ${csp}`);
    const scriptSrcDirective = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src '));
    assert.ok(scriptSrcDirective && !scriptSrcDirective.includes("'unsafe-inline'"), `script-src must NOT contain 'unsafe-inline': ${scriptSrcDirective}`);
    const nonceMatch = scriptSrcDirective.match(/'nonce-([^']+)'/);
    assert.ok(nonceMatch, `script-src must include a cryptographic nonce: ${scriptSrcDirective}`);
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('GVN Finance'));
    assert.ok(indexHtml.includes(`nonce="${nonceMatch[1]}"`), 'Served HTML <script> tags must include the matching CSP nonce');

    const auditPageRes = await fetch(`${baseUrl}/admin/audit-logs.html`);
    assert.equal(auditPageRes.status, 200);
    const auditCsp = auditPageRes.headers.get('content-security-policy') || '';
    const auditNonceMatch = auditCsp.match(/'nonce-([^']+)'/);
    assert.ok(auditNonceMatch);
    assert.notEqual(auditNonceMatch[1], nonceMatch[1], 'CSP nonce must be unique per request');
    const auditHtml = await auditPageRes.text();
    assert.ok(auditHtml.includes('Audit Logs'));
    assert.ok(auditHtml.includes('/reports/audit-logs'));
    assert.ok(auditHtml.includes(`nonce="${auditNonceMatch[1]}"`));

    for (const [pagePath, footerId] of [
      ['/admin/applications.html', 'appsPagination'],
      ['/admin/borrowers.html', 'borrowersPagination'],
      ['/admin/calendar.html', 'reminderEmailModal'],
      ['/admin/collateral.html', 'collateralPagination'],
      ['/admin/documents.html', 'documentsPagination'],
      ['/admin/loans.html', 'loansPagination'],
      ['/admin/payments.html', 'transactionsPagination'],
      ['/admin/recovery.html', 'recoveryLoansBody'],
      ['/admin/compliance.html', 'readinessMatrixBody'],
      ['/admin/security.html', 'securityEventsPagination'],
      ['/privacy.html', 'DPDP Act 2023'],
      ['/terms.html', 'Fair Practices Code'],
      ['/grievance.html', 'grievanceForm'],
      ['/borrower/my-loans.html', 'loansPagination'],
      ['/borrower/payments.html', 'transactionsPagination'],
      ['/borrower/profile.html', 'profileAutoPayWrap'],
    ]) {
      const pageRes = await fetch(`${baseUrl}${pagePath}`);
      assert.equal(pageRes.status, 200, `Expected 200 for ${pagePath}`);
      const pageHtml = await pageRes.text();
      assert.ok(pageHtml.includes(footerId), `Expected ${footerId} in ${pagePath}`);
    }

    // 2. Private uploads are NOT exposed statically
    const privRes = await fetch(`${baseUrl}/uploads/private/anything.pdf`);
    assert.equal(privRes.status, 404);

    // 3. Protected routes require JWT (401 without token/cookie)
    for (const path of ['/api/borrowers', '/api/loans', '/api/applications', '/api/payments/transactions', '/api/reminders', '/api/reports/dashboard', '/api/reports/audit-logs', '/api/security/overview', '/api/security/ips', '/api/security/events', '/api/security/blacklist', '/api/security/readiness', '/api/auth/2fa/status', '/api/verification/providers', '/api/recovery/overview', '/api/compliance/overview', '/api/compliance/my-data']) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${path}`);
    }
    const faceMatchUnauth = await fetch(`${baseUrl}/api/borrowers/1/face-match`, { method: 'POST' });
    assert.equal(faceMatchUnauth.status, 401, 'Expected 401 for unauthenticated POST /api/borrowers/1/face-match');
    const remEmailUnauth = await fetch(`${baseUrl}/api/reminders/schedule/1/email`, { method: 'POST' });
    assert.equal(remEmailUnauth.status, 401, 'Expected 401 for unauthenticated POST /api/reminders/schedule/1/email');
    const delBrwUnauth = await fetch(`${baseUrl}/api/borrowers/1`, { method: 'DELETE' });
    assert.equal(delBrwUnauth.status, 401, 'Expected 401 for unauthenticated DELETE /api/borrowers/1');

    // 4. Unknown API route returns JSON 404
    const notFoundRes = await fetch(`${baseUrl}/api/nonexistent-endpoint`);
    assert.equal(notFoundRes.status, 404);
    const notFoundJson = await notFoundRes.json();
    assert.equal(notFoundJson.success, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
