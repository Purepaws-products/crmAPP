// Where a website order came from. WooCommerce (8.5+) records the visit that led to each order as
// order meta (_wc_order_attribution_*): the source type, the referring site, the UTM tags and the
// landing page. This turns that into one channel, and keeps the UTM tags so an order can be matched
// to the exact Meta campaign, ad set and ad (see META_URL_TAGS).
import type { Db } from './db.ts';
import type { OrderAttrChannel } from '../shared/marketing.ts';

export interface OrderAttribution {
  channel: OrderAttrChannel;
  source: string | null;
  medium: string | null;
  campaign: string | null;
  term: string | null;
  content: string | null;
}

type Meta = { key: string; value: unknown }[] | undefined;

const PREFIX = '_wc_order_attribution_';
const META_SITES = /(^|\.|\b)(facebook|fb|instagram|ig|meta|messenger|threads)(\.|\b|$)/i;
const GOOGLE_SITES = /(^|\.|\b)(google|youtube|gmail)(\.|\b|$)/i;
const PAID = /^(paid|cpc|ppc|cpm|ads?|paid[_-]?social|paidsocial|social[_-]?paid|display|retargeting)$/i;

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '') || null;

export function readAttribution(meta: Meta): OrderAttribution | null {
  const get = (k: string) => text((meta ?? []).find((m) => m.key === PREFIX + k)?.value);
  const type = get('source_type')?.toLowerCase() ?? null;
  const source = get('utm_source');
  const medium = get('utm_medium');
  const referrer = get('referrer');
  const entry = get('session_entry');
  if (!type && !source && !referrer && !entry) return null; // the store didn't record this visit

  const campaign = get('utm_campaign');
  const params = (() => {
    try {
      return entry ? new URL(entry).searchParams : null;
    } catch {
      return null;
    }
  })();
  const has = (k: string) => !!params?.get(k);
  const src = (source ?? '').toLowerCase();
  const med = (medium ?? '').toLowerCase();
  let refHost = '';
  try {
    refHost = referrer ? new URL(referrer).hostname : '';
  } catch {
    refHost = referrer ?? '';
  }

  let channel: OrderAttrChannel;
  const fromMeta = META_SITES.test(src) || (!src && META_SITES.test(refHost));
  const fromGoogle = GOOGLE_SITES.test(src) || (!src && GOOGLE_SITES.test(refHost));
  if (fromMeta) {
    // Meta adds fbclid to every outbound click, ads or not, so it alone doesn't prove an ad.
    channel = PAID.test(med) || (!!campaign && type === 'utm' && /^\d{6,}$/.test(campaign)) ? 'meta_ads' : 'meta_organic';
  } else if (has('gclid') || has('gbraid') || has('wbraid') || (fromGoogle && PAID.test(med))) channel = 'google_ads';
  else if (fromGoogle) channel = 'google_organic';
  else if (med === 'email' || src === 'crm' || /mail/.test(src)) channel = 'email';
  else if (/whatsapp|wa\.me/.test(src) || /whatsapp/.test(refHost)) channel = 'whatsapp';
  else if (type === 'typein') channel = 'direct';
  else if (type === 'referral' || type === 'organic') channel = 'referral';
  else channel = 'other';

  return { channel, source, medium, campaign, term: get('utm_term'), content: get('utm_content') };
}

/** Saves an order's attribution once; later syncs only fill it in when it was missing. */
export function saveAttribution(db: Db, orderId: number, meta: Meta) {
  const a = readAttribution(meta);
  const cut = (s: string | null) => (s ? s.slice(0, 200) : null);
  if (!a) {
    db.prepare("UPDATE orders SET attr_channel = 'unknown' WHERE id = ? AND attr_channel IS NULL").run(orderId);
    return;
  }
  db.prepare(
    `UPDATE orders SET attr_channel = ?, attr_source = ?, attr_medium = ?, attr_campaign = ?, attr_term = ?, attr_content = ?
     WHERE id = ? AND (attr_channel IS NULL OR attr_channel = 'unknown')`,
  ).run(a.channel, cut(a.source), cut(a.medium), cut(a.campaign), cut(a.term), cut(a.content), orderId);
}

/** The discount codes used on an order (lower case, comma separated), kept up to date with the store. */
export function couponCodes(lines: { code?: string }[] | undefined) {
  const codes = [...new Set((lines ?? []).map((l) => (l.code ?? '').trim().toLowerCase()).filter(Boolean))].sort();
  return codes.length ? codes.join(',').slice(0, 300) : null;
}

export function saveCoupons(db: Db, orderId: number, lines: { code?: string }[] | undefined) {
  db.prepare('UPDATE orders SET coupon_codes = ? WHERE id = ? AND coupon_codes IS NOT ?').run(couponCodes(lines), orderId, couponCodes(lines));
}

/** The shipping the customer paid on a store order. */
export function saveShipping(db: Db, orderId: number, shipping: string | undefined) {
  if (shipping == null || shipping === '') return;
  db.prepare('UPDATE orders SET shipping_total = ? WHERE id = ? AND shipping_total IS NOT ?').run(Number(shipping) || 0, orderId, Number(shipping) || 0);
}
