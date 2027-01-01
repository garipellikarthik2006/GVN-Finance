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

  // If already logged in on login/register pages, redirect appropriately (verify cookie session silently without reload loop)
  const existingUser = LV.getUser();
  if (existingUser && (location.pathname.endsWith('/login.html') || location.pathname.endsWith('/register.html'))) {
    LV.request('/auth/me', { skipAuthRedirect: true })
      .then((me) => {
        if (me?.user) {
          LV.setSession(null, me.user);
          window.location.href = me.user.role === 'admin' ? '/admin/dashboard.html' : '/borrower/dashboard.html';
        }
      })
      .catch(() => {
        LV.clearSession();
      });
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

  // Lender Login Submit (supports TOTP 2FA challenge step)
  const lender2faForm = document.getElementById('lender2faForm');
  let pending2faToken = '';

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
      if (data.requires_2fa && data.challenge_token) {
        pending2faToken = data.challenge_token;
        lenderForm.classList.add('hidden');
        lender2faForm?.classList.remove('hidden');
        const info = document.getElementById('lender2faEmailInfo');
        if (info) info.textContent = `Enter the 6-digit code from your authenticator app (or a recovery code) for ${data.email_masked || 'your admin account'}.`;
        document.getElementById('lender2faCodeInput')?.focus();
        LV.toast('Two-factor authentication required.', 'info');
        btn.disabled = false;
        btn.textContent = 'Sign In to Lender Console';
        return;
      }
      LV.setSession(null, data.user);
      LV.toast('Authorized Lender session started.', 'success');
      window.location.href = '/admin/dashboard.html';
    } catch (err) {
      LV.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Sign In to Lender Console';
    }
  });

  lender2faForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = String(document.getElementById('lender2faCodeInput')?.value || '').trim();
    if (!pending2faToken || !code) {
      LV.toast('Please enter your 6-digit authenticator code or recovery code.', 'warning');
      return;
    }
    const btn = lender2faForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Verifying 2FA...';
    try {
      const data = await LV.request('/auth/login/lender/verify-2fa', {
        method: 'POST',
        body: JSON.stringify({ challenge_token: pending2faToken, code }),
      });
      pending2faToken = '';
      LV.setSession(null, data.user);
      if (data.two_factor_method === 'recovery_code') {
        LV.toast(`Signed in with recovery code (${data.recovery_codes_remaining} remaining).`, 'warning');
      } else {
        LV.toast('2FA verified! Authorized Lender session started.', 'success');
      }
      window.location.href = '/admin/dashboard.html';
    } catch (err) {
      LV.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Verify & Sign In';
    }
  });

  document.getElementById('lender2faBackBtn')?.addEventListener('click', () => {
    pending2faToken = '';
    lender2faForm?.classList.add('hidden');
    lenderForm?.classList.remove('hidden');
  });

  // Initialize live face scanner on registration page
  let faceScanner = null;
  if (document.getElementById('regFaceScannerContainer') && window.LVFaceScanner) {
    faceScanner = new LVFaceScanner('regFaceScannerContainer');
  }

  // Borrower 2-Step Registration: Step 1 (Aadhaar + OCR + Tamper + Selfie) -> Step 2 (Email OTP)
  const regForm = document.getElementById('borrowerRegisterForm');
  const otpSection = document.getElementById('regOtpSection');
  const otpForm = document.getElementById('regOtpForm');
  const reportEl = document.getElementById('aadhaarVerifyReport');
  const passedBannerEl = document.getElementById('otpAadhaarPassedBanner');
  let activeVerificationToken = sessionStorage.getItem('lv_reg_verify_token') || null;
  let otpCountdownTimer = null;

  function setVerificationSession(token, emailMasked = '', expiresIn = 600) {
    activeVerificationToken = token || null;
    if (token) {
      sessionStorage.setItem('lv_reg_verify_token', token);
      if (emailMasked) sessionStorage.setItem('lv_reg_verify_email', emailMasked);
      sessionStorage.setItem('lv_reg_verify_exp', String(Date.now() + Number(expiresIn || 600) * 1000));
    } else {
      sessionStorage.removeItem('lv_reg_verify_token');
      sessionStorage.removeItem('lv_reg_verify_email');
      sessionStorage.removeItem('lv_reg_verify_exp');
    }
  }

  function renderVerificationChecks(targetEl, verification) {
    if (!targetEl || !verification) return;
    const checks = Array.isArray(verification.checks) ? verification.checks : [];
    const passed = Boolean(verification.passed);
    targetEl.classList.remove('hidden');
    targetEl.style.borderLeft = `4px solid ${passed ? 'var(--success)' : 'var(--danger)'}`;
    targetEl.innerHTML = `
      <div style="font-weight:700;font-size:13.5px;margin-bottom:8px;color:${passed ? 'var(--success)' : 'var(--danger)'};">
        ${passed ? 'Aadhaar Profile Verification Passed' : 'Aadhaar Verification Blocked Registration'}
      </div>
      <div style="display:grid;gap:6px;font-size:12.5px;">
        ${checks.map((c) => `
          <div style="display:flex;gap:8px;align-items:flex-start;">
            <span style="font-weight:700;color:${c.passed ? 'var(--success)' : 'var(--danger)'};">${c.passed ? '✓' : '✕'}</span>
            <div><strong>${LV.escapeHtml(c.label)}:</strong> <span class="text-muted">${LV.escapeHtml(c.detail || '')}</span></div>
          </div>
        `).join('')}
      </div>
      ${verification.uidai_linkage_disclaimer ? `<div class="text-muted" style="font-size:11px;margin-top:10px;border-top:1px solid var(--border);padding-top:8px;">${LV.escapeHtml(verification.uidai_linkage_disclaimer)}</div>` : ''}
    `;
  }

  function startOtpTimer(seconds = 600, metaText = '') {
    clearInterval(otpCountdownTimer);
    let left = Math.max(0, Number(seconds) || 600);
    const metaEl = document.getElementById('regOtpMeta');
    const tick = () => {
      if (!metaEl) return;
      const m = Math.floor(left / 60);
      const s = String(left % 60).padStart(2, '0');
      metaEl.textContent = left > 0
        ? `${metaText} Expires in ${m}:${s}.`
        : 'OTP expired. Click "Resend OTP" or re-verify your Aadhaar card.';
      if (left <= 0) clearInterval(otpCountdownTimer);
      left -= 1;
    };
    tick();
    otpCountdownTimer = setInterval(tick, 1000);
  }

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
      id_number: { required: true, minLen: 12 },
      emergency_contact_name: { required: true },
      emergency_contact_phone: { required: true, phone: true },
    });
    if (!ok) return;

    const aadhaarInput = document.getElementById('regAadhaarFile');
    if (!aadhaarInput?.files || aadhaarInput.files.length === 0) {
      LV.toast('Please upload your Aadhaar card (PDF or image) to verify your identity.', 'warning');
      aadhaarInput?.focus();
      return;
    }

    const faceBlob = faceScanner?.getBlob();
    if (faceScanner && !faceBlob) {
      LV.toast('Please complete the Live Face Scan before verifying your Aadhaar card.', 'warning');
      return;
    }

    const consentDpdp = document.getElementById('consentDpdpChk');
    const consentAadhaar = document.getElementById('consentAadhaarChk');
    const consentTerms = document.getElementById('consentTermsChk');
    if (consentDpdp && (!consentDpdp.checked || !consentAadhaar?.checked || !consentTerms?.checked)) {
      LV.toast('Please accept the DPDP Privacy Policy, Aadhaar e-KYC consent, and Terms to proceed.', 'warning');
      return;
    }

    const btn = document.getElementById('regVerifyAadhaarBtn') || regForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Scanning Aadhaar & Verifying Details...';
    reportEl?.classList.add('hidden');
    try {
      const formData = new FormData(regForm);
      if (faceBlob) {
        formData.append('face_photo', faceBlob, 'face-scan.jpg');
      }
      const livenessProof = faceScanner?.getLivenessProof?.();
      if (livenessProof) {
        formData.append('liveness_proof', JSON.stringify(livenessProof));
      }
      if (window.LVDeviceFingerprint) {
        const fp = await window.LVDeviceFingerprint.get();
        if (fp) formData.append('device_fingerprint', fp);
      }
      const data = await LV.request('/auth/register/verify-aadhaar', {
        method: 'POST',
        body: formData,
      });
      setVerificationSession(data.verification_token, data.email_masked, data.expires_in_seconds || 600);
      regForm.classList.add('hidden');
      otpSection?.classList.remove('hidden');
      renderVerificationChecks(passedBannerEl, data.verification);
      const deliveryNote = data.email_delivered
        ? `OTP sent to ${data.email_masked}.`
        : `Dev mode (SMTP unset): check server console for the OTP issued for ${data.email_masked}.`;
      startOtpTimer(data.expires_in_seconds || 600, deliveryNote);
      LV.toast(data.message, 'success');
      document.getElementById('regOtpInput')?.focus();
    } catch (err) {
      if (err.details?.verification) {
        renderVerificationChecks(reportEl, err.details.verification);
      }
      LV.toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Step 1: Verify Aadhaar & Send Email OTP';
    }
  });

  otpForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const otp = String(document.getElementById('regOtpInput')?.value || '').trim();
    if (!activeVerificationToken) {
      LV.toast('Verification session missing. Please verify your Aadhaar card again.', 'warning');
      return;
    }
    if (!/^\d{6}$/.test(otp)) {
      LV.toast('Please enter the 6-digit numeric OTP sent to your email.', 'warning');
      return;
    }

    const btn = document.getElementById('regConfirmOtpBtn');
    btn.disabled = true;
    btn.textContent = 'Verifying OTP & Creating Account...';
    try {
      const data = await LV.request('/auth/register/confirm-otp', {
        method: 'POST',
        body: JSON.stringify({ verification_token: activeVerificationToken, otp }),
      });
      clearInterval(otpCountdownTimer);
      setVerificationSession(null);
      LV.setSession(data.token, data.user);
      LV.toast('Aadhaar & Email OTP verified! Account created.', 'success');
      const intentApply = new URLSearchParams(location.search).get('intent') === 'apply' || Boolean(localStorage.getItem('lv_prefill_loan'));
      window.location.href = intentApply ? '/borrower/apply-loan.html?prefill=1' : '/borrower/dashboard.html';
    } catch (err) {
      LV.toast(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Step 2: Verify OTP & Create Verified Account';
    }
  });

  document.getElementById('regResendOtpBtn')?.addEventListener('click', async () => {
    if (!activeVerificationToken) return;
    const btn = document.getElementById('regResendOtpBtn');
    btn.disabled = true;
    try {
      const data = await LV.request('/auth/register/resend-otp', {
        method: 'POST',
        body: JSON.stringify({ verification_token: activeVerificationToken }),
      });
      const deliveryNote = data.email_delivered
        ? `New OTP sent to ${data.email_masked}.`
        : `Dev mode (SMTP unset): check server console for the new OTP issued for ${data.email_masked}.`;
      startOtpTimer(data.expires_in_seconds || 600, deliveryNote);
      LV.toast(data.message, 'success');
    } catch (err) {
      LV.toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('regEditDetailsBtn')?.addEventListener('click', () => {
    clearInterval(otpCountdownTimer);
    setVerificationSession(null);
    otpSection?.classList.add('hidden');
    regForm?.classList.remove('hidden');
  });

  // Restore active OTP verification panel if mobile browser reloaded the tab while checking Gmail
  if (regForm && otpSection && activeVerificationToken) {
    const savedExp = Number(sessionStorage.getItem('lv_reg_verify_exp') || 0);
    const secsLeft = Math.floor((savedExp - Date.now()) / 1000);
    if (secsLeft > 0) {
      const savedEmail = sessionStorage.getItem('lv_reg_verify_email') || 'your email';
      regForm.classList.add('hidden');
      otpSection.classList.remove('hidden');
      startOtpTimer(secsLeft, `Enter the 6-digit OTP sent to ${savedEmail}.`);
    } else {
      setVerificationSession(null);
    }
  }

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
