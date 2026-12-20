/**
 * LoanVault Landing Page: Live Loan Studio, Amount Presets & 60-Second Fast Request Routing
 */
document.addEventListener('DOMContentLoaded', () => {
  LV.initTheme();

  // Theme toggle on landing navbar
  const themeBtn = document.getElementById('lvHomeThemeToggle');
  const syncThemeBtn = () => {
    if (!themeBtn) return;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    themeBtn.innerHTML = `<i data-lucide="${isDark ? 'sun' : 'moon'}" width="17" height="17"></i>`;
    if (window.lucide) window.lucide.createIcons();
  };
  themeBtn?.addEventListener('click', () => {
    LV.toggleTheme();
    syncThemeBtn();
  });
  syncThemeBtn();

  const amountRange = document.getElementById('estAmountRange');
  const amountDisplay = document.getElementById('estAmountDisplay');
  const principalSummary = document.getElementById('estPrincipalSummary');
  const durationSel = document.getElementById('estDuration');
  const rateInput = document.getElementById('estRate');
  const purposeInput = document.getElementById('estPurpose');
  const monthlyOut = document.getElementById('estMonthlyInterest');
  const periodicLabel = document.getElementById('estPeriodicLabel');
  const totalOut = document.getElementById('estTotalPayable');
  const colSummary = document.getElementById('estCollateralSummary');
  const principalBar = document.getElementById('estPrincipalBar');
  const interestBar = document.getElementById('estInterestBar');
  const principalShareLabel = document.getElementById('estPrincipalShareLabel');
  const interestShareLabel = document.getElementById('estInterestShareLabel');
  let selectedCollateral = 'gold';
  let selectedMethod = 'simple_monthly';

  function updateEstimate() {
    const P = Number(amountRange?.value || 100000);
    const months = Math.max(1, Number(durationSel?.value || 12));
    const rate = Math.max(0, Number(rateInput?.value || 2));

    if (amountRange) {
      const min = Number(amountRange.min || 5000);
      const max = Number(amountRange.max || 1000000);
      const pct = Math.max(0, Math.min(100, ((P - min) / Math.max(1, max - min)) * 100));
      amountRange.style.setProperty('--range-pct', `${pct.toFixed(1)}%`);
    }

    let periodicAmount = 0;
    let totalInterest = 0;
    if (selectedMethod === 'installment_emi') {
      const r = rate / 100;
      if (r === 0) {
        periodicAmount = P / months;
        totalInterest = 0;
      } else {
        const pow = Math.pow(1 + r, months);
        periodicAmount = (P * r * pow) / (pow - 1);
        totalInterest = Math.max(0, periodicAmount * months - P);
      }
      if (periodicLabel) periodicLabel.textContent = 'Estimated Monthly EMI';
    } else if (selectedMethod === 'simple_annual') {
      totalInterest = P * (rate / 100) * (months / 12);
      periodicAmount = totalInterest / months;
      if (periodicLabel) periodicLabel.textContent = 'Avg. Monthly Interest';
    } else {
      periodicAmount = (P * rate) / 100;
      totalInterest = periodicAmount * months;
      if (periodicLabel) periodicLabel.textContent = 'Monthly Interest';
    }

    const totalPayable = P + totalInterest;
    const pPct = totalPayable > 0 ? (P / totalPayable) * 100 : 100;
    const iPct = Math.max(0, 100 - pPct);

    if (amountDisplay) amountDisplay.textContent = `₹${P.toLocaleString('en-IN')}`;
    if (principalSummary) principalSummary.textContent = LV.formatINR(P);
    if (monthlyOut) monthlyOut.textContent = LV.formatINR(periodicAmount);
    if (totalOut) totalOut.textContent = LV.formatINR(totalPayable);
    if (colSummary) colSummary.textContent = selectedCollateral;
    if (principalBar) principalBar.style.width = `${pPct.toFixed(1)}%`;
    if (interestBar) interestBar.style.width = `${iPct.toFixed(1)}%`;
    if (principalShareLabel) principalShareLabel.textContent = `Principal: ${pPct.toFixed(1)}%`;
    if (interestShareLabel) interestShareLabel.textContent = `Interest: ${iPct.toFixed(1)}%`;

    document.querySelectorAll('[data-preset-amt]').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-preset-amt')) === P);
    });
  }

  document.querySelectorAll('[data-est-method]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-est-method]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      selectedMethod = btn.getAttribute('data-est-method') || 'simple_monthly';
      updateEstimate();
    });
  });

  document.querySelectorAll('[data-preset-amt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (amountRange) amountRange.value = btn.getAttribute('data-preset-amt');
      updateEstimate();
    });
  });

  document.querySelectorAll('[data-est-col]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-est-col]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      selectedCollateral = btn.getAttribute('data-est-col') || 'gold';
      updateEstimate();
    });
  });

  amountRange?.addEventListener('input', updateEstimate);
  durationSel?.addEventListener('change', updateEstimate);
  rateInput?.addEventListener('input', updateEstimate);
  updateEstimate();

  function launchFastRequest(overrideCollateral = null) {
    const prefill = {
      requested_amount: Number(amountRange?.value || 100000),
      preferred_duration_months: Number(durationSel?.value || 12),
      proposed_interest_rate: Number(rateInput?.value || 2),
      interest_method: selectedMethod,
      loan_purpose: (purposeInput?.value || 'Working Capital').trim(),
      collateral_category: overrideCollateral || selectedCollateral,
    };
    localStorage.setItem('lv_prefill_loan', JSON.stringify(prefill));

    const user = LV.getUser();
    if (user && LV.getToken() && user.role === 'borrower') {
      window.location.href = '/borrower/apply-loan.html?prefill=1';
    } else {
      window.location.href = '/register.html?intent=apply';
    }
  }

  document.getElementById('estLaunchBtn')?.addEventListener('click', () => launchFastRequest());
  document.getElementById('heroQuickApplyBtn')?.addEventListener('click', () => launchFastRequest());

  document.querySelectorAll('[data-quick-col]').forEach((btn) => {
    btn.addEventListener('click', () => {
      launchFastRequest(btn.getAttribute('data-quick-col'));
    });
  });

  if (window.lucide) window.lucide.createIcons();
});
