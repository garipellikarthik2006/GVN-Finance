/**
 * Decimal-safe monetary arithmetic helpers (INR / paise integer math).
 */

function toPaise(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

function fromPaise(paise) {
  return Number((Math.round(paise) / 100).toFixed(2));
}

function roundMoney(value) {
  return fromPaise(toPaise(value));
}

function addMoney(a, b) {
  return fromPaise(toPaise(a) + toPaise(b));
}

function subtractMoney(a, b) {
  return fromPaise(toPaise(a) - toPaise(b));
}

function multiplyMoney(amount, factor) {
  const paise = toPaise(amount);
  return fromPaise(Math.round(paise * Number(factor)));
}

function formatINR(value) {
  const amount = roundMoney(value);
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

function getTodayIST() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function addDaysToISODate(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function addMonthsToISODate(isoDate, months) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  const finalDate = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), day));
  return finalDate.toISOString().slice(0, 10);
}

module.exports = {
  toPaise,
  fromPaise,
  roundMoney,
  addMoney,
  subtractMoney,
  multiplyMoney,
  formatINR,
  getTodayIST,
  addDaysToISODate,
  addMonthsToISODate,
};
