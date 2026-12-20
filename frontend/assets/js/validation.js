/**
 * Inline form validation helpers for LoanVault.
 */
const LVValidator = {
  setError(inputEl, message) {
    if (!inputEl) return;
    inputEl.classList.add('is-invalid');
    const errEl = inputEl.parentElement?.querySelector('.field-error');
    if (errEl) errEl.textContent = message;
  },

  clearError(inputEl) {
    if (!inputEl) return;
    inputEl.classList.remove('is-invalid');
    const errEl = inputEl.parentElement?.querySelector('.field-error');
    if (errEl) errEl.textContent = '';
  },

  clearAll(formEl) {
    formEl.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));
    formEl.querySelectorAll('.field-error').forEach((el) => { el.textContent = ''; });
  },

  validateEmail(val) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val || '').trim());
  },

  validatePhone(val) {
    return /^\+?[0-9]{10,15}$/.test(String(val || '').replace(/[\s\-()]/g, ''));
  },

  validateRequired(formEl, rules) {
    this.clearAll(formEl);
    let valid = true;

    for (const [name, rule] of Object.entries(rules)) {
      const el = formEl.querySelector(`[name="${name}"]`);
      if (!el) continue;
      const val = el.value.trim();

      if (rule.required && !val) {
        this.setError(el, rule.message || 'This field is required.');
        valid = false;
        continue;
      }
      if (val && rule.email && !this.validateEmail(val)) {
        this.setError(el, 'Enter a valid email address.');
        valid = false;
        continue;
      }
      if (val && rule.phone && !this.validatePhone(val)) {
        this.setError(el, 'Enter a valid 10–15 digit phone number.');
        valid = false;
        continue;
      }
      if (val && rule.minLen && val.length < rule.minLen) {
        this.setError(el, `Must be at least ${rule.minLen} characters.`);
        valid = false;
        continue;
      }
      if (val && rule.positive && Number(val) <= 0) {
        this.setError(el, 'Must be greater than 0.');
        valid = false;
      }
    }
    return valid;
  },
};

window.LVValidator = LVValidator;
