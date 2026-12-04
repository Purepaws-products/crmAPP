// Couriers used for manual shipments, and reading an AWB number from a photo of the slip.

export interface CourierCompany {
  key: string;
  name: string;
  /** The courier's own website, where customers can enter the AWB. */
  site: string;
  /** Words on a slip or message that identify this courier (lower case). */
  words: string[];
}

export const COURIER_COMPANIES: CourierCompany[] = [
  { key: 'dtdc', name: 'DTDC', site: 'https://www.dtdc.in', words: ['dtdc'] },
  { key: 'delhivery', name: 'Delhivery', site: 'https://www.delhivery.com', words: ['delhivery'] },
  { key: 'bluedart', name: 'Blue Dart', site: 'https://www.bluedart.com', words: ['blue dart', 'bluedart'] },
  { key: 'indiapost', name: 'India Post', site: 'https://www.indiapost.gov.in', words: ['india post', 'indiapost', 'speed post', 'speedpost'] },
  { key: 'professional', name: 'The Professional Couriers', site: 'https://www.tpcindia.com', words: ['professional courier', 'tpc'] },
  { key: 'stcourier', name: 'ST Courier', site: 'https://stcourier.com', words: ['st courier', 'stcourier'] },
  { key: 'trackon', name: 'Trackon', site: 'https://trackon.in', words: ['trackon'] },
  { key: 'shreemaruti', name: 'Shree Maruti', site: 'https://www.shreemaruti.com', words: ['maruti'] },
  { key: 'ekart', name: 'Ekart', site: 'https://ekartlogistics.com', words: ['ekart'] },
  { key: 'xpressbees', name: 'Xpressbees', site: 'https://www.xpressbees.com', words: ['xpressbees', 'xpress bees'] },
  { key: 'shadowfax', name: 'Shadowfax', site: 'https://www.shadowfax.in', words: ['shadowfax'] },
  { key: 'amazon', name: 'Amazon Shipping', site: 'https://track.amazon.in', words: ['amazon'] },
  { key: 'ecom',name: 'Ecom Express', site: 'https://ecomexpress.in', words: ['ecom express', 'ecomexpress'] },
];

/**
 * A web link that is safe to put in an href, or null. Couriers, the store and webhooks supply
 * tracking links; anything that isn't plain http(s) (javascript:, data: ...) is dropped.
 */
export function safeLink(url: string | null | undefined): string | null {
  const s = (url ?? '').trim();
  if (!/^https?:\/\//i.test(s) || s.length > 500 || /[\s<>"']/.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
}

export const courierByName =(name: string | null | undefined) => {
  const n = (name ?? '').trim().toLowerCase();
  if (!n) return null;
  return COURIER_COMPANIES.find((c) => c.name.toLowerCase() === n || c.words.some((w) => n.includes(w))) ?? null;
};

/** Which courier a slip or message mentions, if any. */
export function guessCourier(text: string): CourierCompany | null {
  const t = text.toLowerCase();
  return COURIER_COMPANIES.find((c) => c.words.some((w) => (w.length <= 3 ? new RegExp(`\\b${w}\\b`).test(t) : t.includes(w)))) ?? null;
}

const AWB_WORDS = /(awb|a\.w\.b|waybill|way bill|consignment|docket|tracking|track|c\/n|cn\s*no|article|ref(erence)?\s*no)/i;

/**
 * Likely AWB / tracking numbers in text read from a slip, best first. AWBs are 8–20 letters and
 * digits, mostly digits. Indian mobile numbers, PIN codes and dates are left out.
 */
export function awbCandidates(text: string): string[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const scored = new Map<string, number>();
  lines.forEach((line, i) => {
    const near = AWB_WORDS.test(line) || AWB_WORDS.test(lines[i - 1] ?? '');
    // Join digit groups split by spaces ("1234 5678 9012") before matching.
    const joined = line.replace(/(\d)[ -](?=\d)/g, '$1');
    for (const m of joined.toUpperCase().matchAll(/\b[A-Z0-9]{8,20}\b/g)) {
      const tok = m[0];
      const digits = tok.replace(/\D/g, '').length;
      if (digits < 7 || digits < tok.length - 4) continue;
      if (/^[6-9]\d{9}$/.test(tok) || /^(91|0)[6-9]\d{9}$/.test(tok)) continue; // mobile numbers
      if (/^(19|20)\d{6}$/.test(tok)) continue; // dates like 20261204
      const score = (near ? 10 : 0) + Math.min(digits, 14) + (/^[A-Z]{1,3}\d+$/.test(tok) ? 1 : 0);
      scored.set(tok, Math.max(scored.get(tok) ?? 0, score));
    }
  });
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t).slice(0, 4);
}

// ---------- syncing with Shiprocket and Nimbuspost ----------

export interface ShippingSyncResult {
  at: string;
  /** Shipments looked at (matched to an order, or tracked). */
  checked: number;
  /** Orders that changed: shipped, tracking added, delivered and so on. */
  updated: number;
  /** Recent shipments that match no order in the app. */
  unmatched: number;
  errors: string[];
}

export interface ShippingProviderStatus {
  key: 'shiprocket' | 'nimbuspost';
  name: string;
  connected: boolean;
  /** Settings missing on the server. */
  missing: string[];
  error: string | null;
}

export interface ShippingStatus {
  providers: ShippingProviderStatus[];
  last_sync: ShippingSyncResult | null;
  /** Shipping emails to customers. */
  emails: { on: boolean; configured: boolean; sent_today: number; daily_cap: number; queued: number };
  /** Where courier webhooks should post. */
  webhook_url: string | null;
  /** Shipped orders still waiting for their AWB. */
  awaiting_awb: number;
  /** When the store (Shipment Tracker plugin) last sent an AWB. */
  store_last_awb_at: string | null;
  /** The last courier webhook received. */
  last_webhook: { at: string; result: string; matched: boolean } | null;
}
