/**
 * Authentication Handlers: Separate Lender & Borrower Login + Borrower Registration + Password Reset
 */
document.addEventListener('DOMContentLoaded', () => {
  LV.initTheme();
  LV.updateThemeIcon();
  document.getElementById('lvThemeToggle')?.addEventListener('click', () => LV.toggleTheme());

  // Show saved loan quote banner on register page if arriving from landing estimator
  const quoteBanner = document.getElementById('prefillQuoteBanner');
  if (quoteBanner) {
    try {
      const raw = localStorage.getItem('lv_prefill_loan');
      if (raw) {
        const p = JSON.parse(raw);
        quoteBanner.innerHTML = `<strong>Saved Loan Request:</strong> ${LV.formatINR(p.requested_amount)} (${LV.escapeHtml(p.collateral_category)} collateral, ${p.preferred_duration_months} mo). Complete registration below to submit directly to the lender.`;
        quoteBanner.classList.remove('hidden');
      }
    } catch { /* ignore */ }
  }

  // If already logged in on login/register pages, redirect appropriately
  const existingUser = LV.getUser();
  if (existingUser && LV.getToken() && (location.pathname.endsWith('/login.html') || location.pathname.endsWith('/register.html'))) {
    window.location.href = existingUser.role === 'admin' ? '/admin/dashboard.html' : '/borrower/dashboard.html';
    return;
  }

  // Login Role Tabs (Separate experiences for Borrower vs Lender)
  const roleTabs = document.querySelectorAll('[data-login-role]');
  const borrowerForm = document.getElementById('borrowerLoginForm');
  const lenderForm = document.getElementById('lenderLoginForm');

  roleTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      roleTabs.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const role = btn.getAttribute('data-login-role');
      if (role === 'admin') {
        borrowerForm?.classList.add('hidden');
        lenderForm?.classList.remove('hidden');
      } else {
        lenderForm?.classList.add('hidden');
        borrowerForm?.classList.remove('hidden');
      }
    });
  });

  // Allow deep-link ?role=lender
  if (new URLSearchParams(location.search).get('role') === 'lender') {
    document.querySelector('[data-login-role="admin"]')?.click();
  }

  // Borrower Login Submit
  borrowerForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = LVValidator.validateRequired(borrowerForm, {
      identifier: { required: true, message: 'Email or mobile number is required.' },
      password: { required: true, message: 'Password is required.' },
    });
    if (!ok) return;

    const btn = borrowerForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      const data = await LV.request('/auth/login/borrower', {
        method: 'POST',
        body: JSON.stringify({
          identifier: borrowerForm.identifier.value.trim(),
          password: borrowerForm.password.value,
        }),
      });
      LV.setSession(data.token, data.user);
      LV.toast('Welcome back!', 'success');
      const hasPrefill = Boolean(localStorage.getItem('lv_prefill_loan'));
      window.location.href = hasPrefill ? '/borrower/apply-loan.html?prefill=1' : '/borrower/dashboard.html';
    } catch (err) {
      LV.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Sign In as Borrower';
    }
  });

  // Lender Login Submit
  lenderForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = LVValidator.validateRequired(lenderForm, {
      email: { required: true, email: true },
      password: { required: true },
    });
    if (!ok) return;

    const btn = lenderForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Authenticating...';
    try {
      const data = await LV.request('/auth/login/lender', {
        method: 'POST',
        body: JSON.stringify({
          email: lenderForm.email.value.trim(),
          password: lenderForm.password.value,
        }),
      });
      LV.setSession(data.token, data.user);
      LV.toast('Authorized Lender session started.', 'success');
      window.location.href = '/admin/dashboard.html';
    } catch (err) {
      LV.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Sign In to Lender Console';
    }
  });

  // Initialize live face scanner on registration page
  let faceScanner = null;
  if (document.getElementById('regFaceScannerContainer') && window.LVFaceScanner) {
    faceScanner = new LVFaceScanner('regFaceScannerContainer');
  }

  // Borrower Registration Submit
  const regForm = document.getElementById('borrowerRegisterForm');
  regForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = LVValidator.validateRequired(regForm, {
      full_name: { required: true, minLen: 2 },
      dob: { required: true },
      mobile: { required: true, phone: true },
      email: { required: true, email: true },
      password: { required: true, minLen: 8 },
      residential_address: { required: true, minLen: 6 },
      occupation: { required: true },
      monthly_income: { required: true },
      id_type: { required: true },
      id_number: { required: true, minLen: 4 },
      emergency_contact_name: { required: true },
      emergency_contact_phone: { required: true, phone: true },
    });
    if (!ok) return;

    const faceBlob = faceScanner?.getBlob();
    if (faceScanner && !faceBlob) {
      LV.toast('Please complete the Live Face Scan before creating your account.', 'warning');
      return;
    }

    const btn = regForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Creating Account...';
    try {
      const formData = new FormData(regForm);
      if (faceBlob) {
        formData.append('face_photo', faceBlob, 'face-scan.jpg');
      }
      const data = await LV.request('/auth/register', {
        method: 'POST',
        body: formData,
      });
      LV.setSession(data.token, data.user);
      LV.toast('Account registered successfully!', 'success');
      const intentApply = new URLSearchParams(location.search).get('intent') === 'apply' || Boolean(localStorage.getItem('lv_prefill_loan'));
      window.location.href = intentApply ? '/borrower/apply-loan.html?prefill=1' : '/borrower/dashboard.html';
    } catch (err) {
      LV.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Create Borrower Account';
    }
  });

  // Password Reset Modal Logic
  const forgotModal = document.getElementById('forgotPasswordModal');
  document.getElementById('openForgotBtn')?.addEventListener('click', (e) => {
    e.preventDefault();
    forgotModal?.classList.add('open');
  });
  document.getElementById('closeForgotBtn')?.addEventListener('click', () => {
    forgotModal?.classList.remove('open');
  });

  document.getElementById('forgotRequestForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    try {
      const data = await LV.request('/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email: form.email.value.trim(), role: form.role.value }),
      });
      LV.toast(data.message, 'success');
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  });

  document.getElementById('forgotConfirmForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    try {
      const data = await LV.request('/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({
          role: form.role.value,
          token: form.token.value.trim(),
          new_password: form.new_password.value,
        }),
      });
      LV.toast(data.message, 'success');
      forgotModal?.classList.remove('open');
    } catch (err) {
      LV.toast(err.message, 'error');
    }
  });

  // Password show/hide toggle
  document.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.querySelector(btn.getAttribute('data-toggle-pw'));
      if (!target) return;
      const show = target.type === 'password';
      target.type = show ? 'text' : 'password';
      btn.innerHTML = `<i data-lucide="${show ? 'eye-off' : 'eye'}" width="16" height="16"></i>`;
      if (window.lucide) window.lucide.createIcons();
    });
  });

  if (window.lucide) window.lucide.createIcons();
});
