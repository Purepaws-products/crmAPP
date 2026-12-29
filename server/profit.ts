// Profit on each order, from what actually happened:
//  - revenue: what the customer paid, less refunds. Nothing for a parcel that came back (RTO) or a full refund.
//  - product and packing: the cost of the lots taken from stock at shipping. Where stock wasn't tracked,
//    today's average cost, then the "product cost %" in Ads settings.
//  - courier: what the courier charged (bill, receipt or typed on the order), else what the customer paid
//    for delivery, else the usual free-delivery cost.
//  - fee, and the ad spend that brought the order in.
// Gross profit is revenue less product. Contribution ("profit") also takes off packing, courier, fee and ads.
//
// Ad spend is shared out by day and platform: a day's Meta spend is split equally among that day's
// orders that came from Meta ads (Google the same). Spend on days with no matched order is shown
// apart as "ad spend with no order", so the total stays honest.
import type { Db } from './db.ts';
import { marketingSettings } from './marketing.ts';
import { sold } from './sold.ts';
import type { ProfitReport, ProfitRow } from '../shared/profit.ts';

export const ORDER_DATE = "date(o.placed_at, '+330 minutes')";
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

interface StockCost {
  cost: number;
  /** Every lot taken had a cost. */
  complete: boolean;
}

/** What shipping each order took out of stock, net of anything put back. */
function stockCosts(db: Db) {
  const rows = db
    .prepare(
      `SELECT m.ref_id id, m.reason = 'dispatch' OR (m.reason = 'return' AND i.stage != 'finished') packing,
              SUM(-m.change * COALESCE(m.unit_cost, 0)) cost, SUM(m.change < 0 AND COALESCE(m.unit_cost, 0) <= 0) uncosted
       FROM stock_movements m JOIN items i ON i.id = m.item_id WHERE m.ref_type = 'order' GROUP BY m.ref_id, packing`,
    )
    .all() as { id: number; packing: number; cost: number; uncosted: number }[];
  const product = new Map<number, StockCost>();
  const packing = new Map<number, StockCost>();
  for (const r of rows) (r.packing ? packing : product).set(r.id, { cost: r.cost, complete: !r.uncosted });
  return { product, packing };
}

export interface EconomicsOptions {
  from?: string;
  to?: string;
  /** Orders from before the app went live too (their costs are estimates). */
  history?: boolean;
}

export type OrderEconomics = ProfitRow & { phone: string | null; email: string | null; placed_at: string; attr: string | null };

export function orderEconomics(db: Db, opts: EconomicsOptions = {}) {
  const s = marketingSettings(db);
  const from = opts.from ?? '0000-01-01';
  const to = opts.to ?? '9999-12-31';
  const orders = db
    .prepare(
      `SELECT o.id, o.number, o.channel, o.customer_name, o.phone, o.email, o.total, COALESCE(o.shipping_total, 0) shipping_paid,
              o.payment_status, o.attr_channel, o.placed_at, ${ORDER_DATE} day, o.shipped_at, o.delivered_at, o.exception,
              COALESCE(o.refund_amount, 0) refunded, o.courier_cost, o.awb
       FROM orders o
       WHERE (${sold('o')} OR (o.shipped_at IS NOT NULL AND (o.exception = 'rto' OR o.payment_status = 'refunded')))
         ${opts.history ? '' : 'AND o.history_only = 0'} AND o.total > 0 AND ${ORDER_DATE} BETWEEN ? AND ?
       ORDER BY o.placed_at DESC`,
    )
    .all(from, to) as {
    id: number;
    number: string;
    channel: string;
    customer_name: string;
    phone: string | null;
    email: string | null;
    total: number;
    shipping_paid: number;
    payment_status: string;
    attr_channel: string | null;
    placed_at: string;
    day: string;
    shipped_at: string | null;
    delivered_at: string | null;
    exception: string | null;
    refunded: number;
    courier_cost: number | null;
    awb: string | null;
  }[];
  const lines = db.prepare('SELECT item_id, quantity, line_total FROM order_items WHERE order_id = ?');
  const cost = unitCosts(db);
  const taken = stockCosts(db);
  const charges = new Map((db.prepare('SELECT awb, amount FROM courier_charges').all() as { awb: string; amount: number }[]).map((c) => [c.awb, c.amount]));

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

  const rows: OrderEconomics[] = orders.map((o) => {
    const outcome: ProfitRow['outcome'] = o.exception === 'rto' && !o.delivered_at ? 'rto' : o.payment_status === 'refunded' ? 'refund' : 'sale';
    const revenue = outcome === 'rto' ? 0 : outcome === 'refund' ? (o.refunded > 0 ? Math.max(0, o.total - o.refunded) : 0) : Math.max(0, o.total - o.refunded);

    const ls = lines.all(o.id) as { item_id: number | null; quantity: number; line_total: number }[];
    const pct = (amount: number) => (amount * s.product_cost_pct) / 100;
    const shipped = taken.product.get(o.id);
    let product = 0;
    let basis: ProfitRow['product_basis'] = 'actual';
    if (shipped && shipped.complete) {
      product = shipped.cost;
      // Lines the app doesn't keep stock for took nothing from stock: estimate them.
      for (const l of ls)
        if (l.item_id == null) (product += pct(l.line_total), (basis = 'estimated'));
    } else if (!ls.length) {
      product = pct(o.total - o.shipping_paid);
      basis = 'estimated';
    } else {
      basis = 'average';
      for (const l of ls) {
        const c = cost(l.item_id);
        if (c == null) (product += pct(l.line_total), (basis = 'estimated'));
        else product += c * l.quantity;
      }
    }

    const offline = o.channel === 'offline_retail';
    const used = taken.packing.get(o.id);
    const packing = used && used.complete && used.cost > 0 ? used.cost : offline ? 0 : s.packing_cost;
    const charged = o.courier_cost ?? (o.awb ? charges.get(o.awb.toUpperCase().replace(/[^A-Z0-9]/g, '')) : undefined);
    const courier = charged ?? (o.shipping_paid > 0 ? o.shipping_paid : s.free_ship_cost);
    const fee = (o.payment_status === 'paid' || o.payment_status === 'refunded') && !offline ? (o.total * s.payment_fee_pct) / 100 : 0;
    const p = platformOf(o.attr_channel);
    const ads = p ? (spend.get(`${p}:${o.day}`) ?? 0) / (shareCount.get(`${p}:${o.day}`) ?? 1) : 0;
    const profit = revenue - product - packing - courier - fee - ads;
    return {
      id: o.id,
      number: o.number,
      day: o.day,
      channel: o.channel,
      customer: o.customer_name,
      phone: o.phone,
      email: o.email,
      placed_at: o.placed_at,
      attr: o.attr_channel,
      from_ads: p,
      outcome,
      refunded: r2(o.refunded),
      revenue: r2(revenue),
      product: r2(product),
      product_basis: basis,
      gross: r2(revenue - product),
      packing: r2(packing),
      courier: r2(courier),
      courier_actual: charged != null,
      fees: r2(fee),
      ads: r2(ads),
      profit: r2(profit),
      margin_pct: revenue ? Math.round((profit / revenue) * 1000) / 10 : 0,
    };
  });

  let unmatched = 0;
  for (const [k, v] of spend) if (!shareCount.get(k)) unmatched += v;
  return { rows, unmatched, settings: s };
}

export function profitReport(db: Db, from: string, to: string): ProfitReport {
  const { rows: all, unmatched, settings: s } = orderEconomics(db, { from, to });
  const rows: ProfitRow[] = all.map(({ phone: _p, email: _e, placed_at: _a, attr: _c, ...r }) => r);
  const sum = (f: (r: ProfitRow) => number) => r2(rows.reduce((a, r) => a + f(r), 0));
  const profit = sum((r) => r.profit);
  return {
    from,
    to,
    rows,
    totals: {
      orders: rows.filter((r) => r.outcome === 'sale').length,
      returned: rows.filter((r) => r.outcome !== 'sale').length,
      lost_on_returns: r2(-rows.filter((r) => r.outcome !== 'sale').reduce((a, r) => a + r.profit, 0)),
      refunded: sum((r) => r.refunded),
      revenue: sum((r) => r.revenue),
      product: sum((r) => r.product),
      gross: sum((r) => r.gross),
      packing: sum((r) => r.packing),
      courier: sum((r) => r.courier),
      fees: sum((r) => r.fees),
      ads: sum((r) => r.ads),
      profit,
      unmatched_ads: r2(unmatched),
      profit_after_all_ads: r2(profit - unmatched),
      losing: rows.filter((r) => r.profit < 0).length,
    },
    estimated_cost_orders: rows.filter((r) => r.product_basis === 'estimated').length,
    courier_estimated_orders: rows.filter((r) => !r.courier_actual).length,
    settings: { product_cost_pct: s.product_cost_pct, packing_cost: s.packing_cost, payment_fee_pct: s.payment_fee_pct, free_ship_cost: s.free_ship_cost },
  };
}
