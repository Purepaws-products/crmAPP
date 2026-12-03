// Money is shown in the store's currency (from /api/meta). setCurrency swaps the formatters.
let currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
let compactCurrency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
let preciseCurrency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2 });
let currentCode = 'USD';

export function setCurrency(code: string) {
  if (!code || code === currentCode) return;
  try {
    // en-IN groups rupees the Indian way (1,00,000); other currencies use en-US grouping.
    const locale = code === 'INR' ? 'en-IN' : 'en-US';
    currency = new Intl.NumberFormat(locale, { style: 'currency', currency: code, maximumFractionDigits: 0 });
    compactCurrency = new Intl.NumberFormat(locale, { style: 'currency', currency: code, notation: 'compact', maximumFractionDigits: 1 });
    preciseCurrency = new Intl.NumberFormat(locale, { style: 'currency', currency: code, minimumFractionDigits: 0, maximumFractionDigits: 2 });
    currentCode = code;
  } catch {
    // Unknown currency code: keep the previous formatters.
  }
}
const number = new Intl.NumberFormat('en-US');
const date = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const monthFmt = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });
const monthYearFmt = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export const fmtCurrency = (n: number) => currency.format(n);
/** Money with paise/cents when they matter: unit costs like ₹1.50 a pouch. */
export const fmtPrice = (n: number) => preciseCurrency.format(n);
export const fmtCompactCurrency = (n: number) => compactCurrency.format(n);
export const fmtNumber = (n: number) => number.format(n);
export const fmtPercent = (n: number | null) => (n == null ? '–' : `${Math.round(n * 100)}%`);
export const fmtDate = (iso: string | null) => (iso ? date.format(new Date(iso.length === 10 ? `${iso}T00:00:00` : iso)) : '–');

/** "2026-03" -> "Mar" (short) or "March 2026" (long). */
export const fmtMonth = (key: string, long = false) =>
  (long ? monthYearFmt : monthFmt).format(new Date(`${key}-01T00:00:00Z`));

export function fmtRelative(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.round(months / 12)}y ago`;
}

export const daysSince = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

/** A future (or past) moment relative to now: "today", "tomorrow", "in 5 days", or a date. */
export function fmtUpcoming(iso: string | null) {
  if (!iso) return '–';
  const days = Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
  if (days <= 0) return 'due now';
  if (days === 1) return 'tomorrow';
  if (days < 30) return `in ${days} days`;
  return fmtDate(iso);
}

const qty = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
/** Stock quantities in a readable unit: 2500 g -> "2.5 kg", 1200 ml -> "1.2 l", 40 pcs -> "40 pcs". */
export function fmtQty(n: number, unit: string) {
  if (unit === 'g' && Math.abs(n) >= 1000) return `${qty.format(n / 1000)} kg`;
  if (unit === 'ml' && Math.abs(n) >= 1000) return `${qty.format(n / 1000)} l`;
  return `${qty.format(n)} ${unit}`;
}

/** Days until a date (negative when past). */
export const daysUntil = (iso: string) =>
  Math.floor((new Date(iso.length === 10 ? `${iso}T00:00:00` : iso).getTime() - Date.now()) / 86_400_000);

/** Today as YYYY-MM-DD in the browser's time zone. */
export const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
