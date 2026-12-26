// Profit on each order: what the customer paid, less the product (its cost from production, or the
// "product cost %" in Ads settings when a product has no cost yet), packing, the courier, the
// payment fee, and the ad spend that brought it in.
//
// Ad spend is shared out by day and platform: a day's Meta spend is split equally among that day's
// orders that came from Meta ads (Google the same). Spend on days with no matched order is shown
// apart as "ad spend with no order", so the total stays honest.
import type { Db } from './db.ts';
import { marketingSettings } from './marketing.ts';
import type { ProfitReport, ProfitRow } from '../shared/profit.ts';

const SOLD = "o.payment_status IN ('paid', 'credit') AND o.stage != 'cancelled'";
const ORDER_DATE = "date(o.placed_at, '+330 minutes')";
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Cost of one unit of a finished product (a combo: its parts). Null when unknown. */
function unitCosts(db: Db) {
  const items = new Map(
    (db.prepare('SELECT id, unit_cost, is_bundle FROM items').all() as { id: number; unit_cost: number; is_bundle: number }[]).map((i) => [i.id, i]),
  );
  const parts = db.prepare('SELECT component_id, quantity FROM bundle_components WHERE bundle_id = ?');
  const cache = new Map<number, number | null>();
  return (id: number | null): number | null => {
    if (id == null) return null;
    if (cache.has(id)) return cache.get(id)!;
    const it = items.get(id);
    let cost: number | null = null;
    if (it?.is_bundle) {
      const ps = parts.all(id) as { component_id: number; quantity: number }[];
      const each = ps.map((p) => ({ c: items.get(p.component_id)?.unit_cost ?? 0, q: p.quantity }));
      cost = ps.length && each.every((e) => e.c > 0) ? each.reduce((s, e) => s + e.c * e.q, 0) : null;
    } else if (it && it.unit_cost > 0) cost = it.unit_cost;
    cache.set(id, cost);
    return cost;
  };
}

export function profitReport(db: Db, from: string, to: string): ProfitReport {
  const s = marketingSettings(db);
  const orders = db
    .prepare(
      `SELECT o.id, o.number, o.channel, o.customer_name, o.total, COALESCE(o.shipping_total, 0) shipping_paid, o.payment_status,
              o.attr_channel, ${ORDER_DATE} day
       FROM orders o WHERE ${SOLD} AND o.history_only = 0 AND o.total > 0 AND ${ORDER_DATE} BETWEEN ? AND ?
       ORDER BY o.placed_at DESC`,
    )
    .all(from, to) as {
    id: number;
    number: string;
    channel: string;
    customer_name: string;
    total: number;
    shipping_paid: number;
    payment_status: string;
    attr_channel: string | null;
    day: string;
  }[];
  const lines = db.prepare('SELECT item_id, quantity, line_total FROM order_items WHERE order_id = ?');
  const cost = unitCosts(db);

  // Ad spend per day and platform, and how many orders each is shared among.
  const spend = new Map<string, number>();
  for (const r of db.prepare('SELECT platform, date, SUM(spend) spend FROM ad_daily WHERE date BETWEEN ? AND ? GROUP BY platform, date').all(from, to) as {
    platform: string;
    date: string;
    spend: number;
  }[])
    spend.set(`${r.platform}:${r.date}`, r.spend);
  const platformOf = (c: string | null) => (c === 'meta_ads' ? 'meta' : c === 'google_ads' ? 'google' : null);
  const shareCount = new Map<string, number>();
  for (const o of orders) {
    const p = platformOf(o.attr_channel);
    if (p) shareCount.set(`${p}:${o.day}`, (shareCount.get(`${p}:${o.day}`) ?? 0) + 1);
  }

  let estimated = 0;
  const rows: ProfitRow[] = orders.map((o) => {
    let product = 0;
    let guessed = false;
    const ls = lines.all(o.id) as { item_id: number | null; quantity: number; line_total: number }[];
    for (const l of ls) {
      const c = cost(l.item_id);
      if (c == null) {
        product += (l.line_total * s.product_cost_pct) / 100;
        guessed = true;
      } else product += c * l.quantity;
    }
    if (!ls.length) {
      product = ((o.total - o.shipping_paid) * s.product_cost_pct) / 100;
      guessed = true;
    }
    if (guessed) estimated++;
    const courier = o.shipping_paid > 0 ? o.shipping_paid : s.free_ship_cost;
    const fee = o.payment_status === 'paid' && o.channel !== 'offline_retail' ? (o.total * s.payment_fee_pct) / 100 : 0;
    const p = platformOf(o.attr_channel);
    const ads = p ? (spend.get(`${p}:${o.day}`) ?? 0) / (shareCount.get(`${p}:${o.day}`) ?? 1) : 0;
    const packing = o.channel === 'offline_retail' ? 0 : s.packing_cost;
    const profit = o.total - product - packing - courier - fee - ads;
    return {
      id: o.id,
      number: o.number,
      day: o.day,
      channel: o.channel,
      customer: o.customer_name,
      from_ads: p,
      revenue: r2(o.total),
      product: r2(product),
      product_estimated: guessed,
      packing: r2(packing),
      courier: r2(courier),
      fees: r2(fee),
      ads: r2(ads),
      profit: r2(profit),
      margin_pct: o.total ? Math.round((profit / o.total) * 1000) / 10 : 0,
    };
  });

  let unmatched = 0;
  for (const [k, v] of spend) if (!shareCount.get(k)) unmatched += v;
  const sum = (f: (r: ProfitRow) => number) => r2(rows.reduce((a, r) => a + f(r), 0));
  const profit = sum((r) => r.profit);
  return {
    from,
    to,
    rows,
    totals: {
      orders: rows.length,
      revenue: sum((r) => r.revenue),
      product: sum((r) => r.product),
      packing: sum((r) => r.packing),
      courier: sum((r) => r.courier),
      fees: sum((r) => r.fees),
      ads: sum((r) => r.ads),
      profit,
      unmatched_ads: r2(unmatched),
      profit_after_all_ads: r2(profit - unmatched),
      losing: rows.filter((r) => r.profit < 0).length,
    },
    estimated_cost_orders: estimated,
    settings: { product_cost_pct: s.product_cost_pct, packing_cost: s.packing_cost, payment_fee_pct: s.payment_fee_pct, free_ship_cost: s.free_ship_cost },
  };
}
