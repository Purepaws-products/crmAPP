// The store's discount codes (WooCommerce coupons). Read with the store sync, so the Ads page can
// show which offers exist and count the orders each campaign's own code brought in.
import { transaction, type Db } from './db.ts';
import { fetchAll, type Fetcher } from './woocommerce.ts';
import type { StoreCoupon } from '../shared/marketing.ts';

interface WooCoupon {
  code?: string;
  amount?: string;
  discount_type?: string;
  free_shipping?: boolean;
  usage_count?: number;
  usage_limit?: number | null;
  date_expires_gmt?: string | null;
  description?: string;
  status?: string;
}

export async function syncCoupons(db: Db, fetcher: Fetcher, now = new Date()) {
  const list = await fetchAll<WooCoupon>(fetcher, 'coupons?orderby=id&order=desc');
  const at = now.toISOString();
  transaction(db, () => {
    db.prepare('DELETE FROM store_coupons').run();
    const ins = db.prepare(
      `INSERT OR REPLACE INTO store_coupons (code, amount, discount_type, free_shipping, usage_count, usage_limit, expires, description, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of list) {
      const code = (c.code ?? '').trim().toLowerCase();
      if (!code) continue;
      ins.run(
        code,
        Number(c.amount) || 0,
        c.discount_type ?? null,
        c.free_shipping ? 1 : 0,
        Number(c.usage_count) || 0,
        c.usage_limit ?? null,
        c.date_expires_gmt ? c.date_expires_gmt.slice(0, 10) : null,
        (c.description ?? '').trim().slice(0, 300) || null,
        c.status ?? null,
        at,
      );
    }
  });
  return list.length;
}

export function listCoupons(db: Db, today = new Date().toISOString().slice(0, 10)): StoreCoupon[] {
  const rows = db
    .prepare('SELECT code, amount, discount_type, free_shipping, usage_count, usage_limit, expires, description, status FROM store_coupons ORDER BY usage_count DESC, code')
    .all() as unknown as (Omit<StoreCoupon, 'active' | 'label' | 'free_shipping'> & { free_shipping: number })[];
  return rows.map((c) => ({
    ...c,
    free_shipping: !!c.free_shipping,
    active: c.status === 'publish' && (!c.expires || c.expires >= today) && (c.usage_limit == null || c.usage_count < c.usage_limit),
    label: couponLabel(c.discount_type, c.amount, !!c.free_shipping),
  }));
}

export function couponLabel(type: string | null, amount: number, freeShipping: boolean) {
  const parts = [];
  if (amount > 0) parts.push(type === 'percent' ? `${amount}% off` : `₹${amount} off${type === 'fixed_product' ? ' each item' : ''}`);
  if (freeShipping) parts.push('free shipping');
  return parts.join(' + ') || 'no discount';
}
