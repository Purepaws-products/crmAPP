// What the Claude app can do through the connector (server/connector.ts): read reports, and put
// tracking numbers read from courier receipts on orders. Phone numbers, emails and street addresses
// are never returned.
import { z } from 'zod';
import type { Db } from './db.ts';
import { checkAwb, matchSlips, normaliseAwb } from './awb-vision.ts';
import { applyAwbs } from './manual-dispatch.ts';
import { ORDER_DATE, profitReport } from './profit.ts';
import { overview } from './overview.ts';
import { allCustomers, customerReport } from './customers.ts';
import { listItems } from './inventory.ts';
import { materialForecast } from './material-forecast.ts';
import { getOrderRow } from './orders.ts';
import { courierLabel, shippingInfo } from './tracking.ts';
import { courierByName } from '../shared/shipping.ts';
import type { AwbSlip } from '../shared/orders.ts';

export interface Tool {
  name: string;
  title: string;
  description: string;
  /** Changes orders and may message customers. Everything else only reads. */
  writes?: boolean;
  input: z.ZodType;
  run: (db: Db, args: never, now: Date) => unknown;
}

const tool = <S extends z.ZodType>(t: Omit<Tool, 'input' | 'run'> & { input: S; run: (db: Db, args: z.infer<S>, now: Date) => unknown }) => t as unknown as Tool;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const istDay = (now: Date) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const daysBefore = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const range = (a: { from?: string; to?: string }, now: Date) => {
  const to = a.to ?? istDay(now);
  return { from: a.from ?? daysBefore(to, 29), to };
};
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The message a customer gets, with the tracking number on its own line so it is easy to copy. */
export function customerMessage(db: Db, orderId: number): string | null {
  const o = getOrderRow(db, orderId);
  if (!o?.awb) return null;
  const info = shippingInfo(db, o);
  const first = o.customer_name.trim().split(/\s+/)[0] || 'there';
  return [
    `Hi ${first}, your Kochin Jerky order ${o.number} is on its way${info.courier ? ` with ${info.courier}` : ''}.`,
    `Tracking number:\n${o.awb}`,
    info.link ? `Track it here: ${info.link}` : null,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function ordersList(db: Db, a: { stage?: string; search?: string; from?: string; to?: string; missing_tracking?: boolean; limit?: number }) {
  const where = ['o.history_only = 0'];
  const params: (string | number)[] = [];
  if (a.stage) (where.push('o.stage = ?'), params.push(a.stage));
  if (a.search) (where.push('(o.number LIKE ? OR o.customer_name LIKE ? OR o.awb LIKE ?)'), params.push(...Array(3).fill(`%${a.search}%`)));
  if (a.from) (where.push(`${ORDER_DATE} >= ?`), params.push(a.from));
  if (a.to) (where.push(`${ORDER_DATE} <= ?`), params.push(a.to));
  if (a.missing_tracking) where.push("(o.awb IS NULL OR o.awb = '') AND o.stage IN ('new', 'packing', 'shipped')");
  const limit = a.limit ?? 50;
  const total = (db.prepare(`SELECT COUNT(*) n FROM orders o WHERE ${where.join(' AND ')}`).get(...params) as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT o.id AS order_id, o.number, ${ORDER_DATE} AS date, o.customer_name, o.city, o.stage, o.payment_status, o.total, o.courier, o.courier_name, o.awb,
         (SELECT GROUP_CONCAT(i.quantity || ' x ' || i.name, ', ') FROM order_items i WHERE i.order_id = o.id) AS items
       FROM orders o WHERE ${where.join(' AND ')} ORDER BY o.placed_at DESC LIMIT ?`,
    )
    .all(...params, limit) as unknown as ({ courier: never; courier_name: string | null } & Record<string, unknown>)[];
  return { total, shown: rows.length, orders: rows.map(({ courier, courier_name, ...o }) => ({ ...o, courier: courierLabel({ courier, courier_name }) })) };
}

function salesReport(db: Db, a: { from?: string; to?: string }, now: Date) {
  const { from, to } = range(a, now);
  const report = profitReport(db, from, to);
  const byMonth = report.rows.length && Date.parse(to) - Date.parse(from) > 62 * 86_400_000;
  const groups = (key: (r: (typeof report.rows)[number]) => string) => {
    const m = new Map<string, { orders: number; revenue: number; profit: number }>();
    for (const r of report.rows) {
      const g = m.get(key(r)) ?? { orders: 0, revenue: 0, profit: 0 };
      if (r.outcome === 'sale') g.orders++;
      g.revenue = r2(g.revenue + r.revenue);
      g.profit = r2(g.profit + r.profit);
      m.set(key(r), g);
    }
    return Object.fromEntries([...m].sort(([x], [y]) => x.localeCompare(y)));
  };
  const sold = new Set(report.rows.filter((r) => r.outcome === 'sale').map((r) => r.id));
  const products = new Map<string, { quantity: number; sales: number }>();
  const lines = db
    .prepare(`SELECT i.order_id, i.name, i.quantity, i.line_total FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${ORDER_DATE} BETWEEN ? AND ?`)
    .all(from, to) as { order_id: number; name: string; quantity: number; line_total: number }[];
  for (const l of lines) {
    if (!sold.has(l.order_id)) continue;
    const p = products.get(l.name) ?? { quantity: 0, sales: 0 };
    p.quantity += l.quantity;
    p.sales = r2(p.sales + l.line_total);
    products.set(l.name, p);
  }
  return {
    from,
    to,
    currency: 'INR',
    totals: report.totals,
    [byMonth ? 'by_month' : 'by_day']: groups((r) => (byMonth ? r.day.slice(0, 7) : r.day)),
    by_channel: groups((r) => r.channel),
    products: [...products].map(([name, p]) => ({ name, ...p })).sort((x, y) => y.sales - x.sales),
    estimates: {
      orders_with_estimated_product_cost: report.estimated_cost_orders,
      orders_with_estimated_courier_cost: report.courier_estimated_orders,
    },
  };
}

function customers(db: Db, now: Date) {
  const DAY = 86_400_000;
  const due = allCustomers(db)
    .customers.filter((c) => c.orders.length >= 2)
    .map((c) => {
      const first = Date.parse(c.orders[0].placed_at);
      const last = Date.parse(c.orders[c.orders.length - 1].placed_at);
      return {
        name: c.name,
        orders: c.orders.length,
        spent: r2(c.orders.reduce((s, o) => s + o.revenue, 0)),
        last_order: c.orders[c.orders.length - 1].day,
        usual_gap_days: Math.max(1, Math.round((last - first) / DAY / (c.orders.length - 1))),
        days_since: Math.round((now.getTime() - last) / DAY),
      };
    })
    .filter((c) => c.days_since > c.usual_gap_days * 1.2 && c.days_since >= 21 && c.days_since <= 365)
    .sort((x, y) => y.spent - x.spent);
  return { summary: customerReport(db, { now }), overdue_to_reorder: due.slice(0, 50), overdue_total: due.length };
}

function adsReport(db: Db, a: { from?: string; to?: string }, now: Date) {
  const { from, to } = range(a, now);
  const sum = `SUM(spend) AS spend, SUM(impressions) AS impressions, SUM(link_clicks) AS clicks, SUM(purchases) AS platform_purchases, SUM(purchase_value) AS platform_purchase_value`;
  return {
    from,
    to,
    by_platform: db.prepare(`SELECT platform, ${sum} FROM ad_daily WHERE date BETWEEN ? AND ? GROUP BY platform`).all(from, to),
    by_month: db.prepare(`SELECT substr(date, 1, 7) AS month, platform, ${sum} FROM ad_daily WHERE date BETWEEN ? AND ? GROUP BY month, platform ORDER BY month`).all(from, to),
    note: 'Purchases are what Meta or Google claim. Use sales_report for what was actually sold.',
  };
}

const parcel = z.object({
  awb: z.string().max(40).describe('Tracking / consignment number exactly as printed, read character by character'),
  awb_clear: z.boolean().describe('false if any character is smudged, cut off, handwritten unclearly or guessed'),
  name: z.string().max(80).nullish().describe('RECEIVER name (consignee, "To"). Never the sender, Kochin Jerky Company'),
  pincode: z.string().max(10).nullish().describe('Receiver pincode'),
  city: z.string().max(60).nullish().describe('Receiver city or destination'),
  phone: z.string().max(20).nullish().describe('Receiver phone'),
  order_ref: z.string().max(20).nullish().describe('Order number written on the receipt'),
  courier: z.string().max(60).nullish().describe('Courier company; DTDC if not given'),
  amount: z.number().nullish().describe('Charge in rupees for this one parcel, if printed'),
});

function addTracking(db: Db, a: { parcels: z.infer<typeof parcel>[] }, now: Date) {
  const slips: AwbSlip[] = a.parcels.map((p) => {
    const awb = normaliseAwb(p.awb);
    const courier = courierByName(p.courier)?.name ?? (p.courier?.trim() || 'DTDC');
    const check = checkAwb(awb, courier);
    return {
      awb,
      awb_clear: p.awb_clear,
      format_ok: check.ok,
      format_note: check.note,
      courier,
      name: p.name?.trim() || null,
      phone: p.phone?.replace(/\D/g, '').slice(-10) || null,
      pincode: p.pincode?.replace(/\D/g, '').slice(0, 6) || null,
      city: p.city?.trim() || null,
      order_ref: p.order_ref?.replace(/[^0-9A-Za-z-]/g, '') || null,
      amount: p.amount && p.amount > 0 && p.amount < 100_000 ? p.amount : null,
      photo: null,
    };
  });
  const out = matchSlips(db, slips, { now });
  return {
    saved: out.saved.map((s) => ({
      order: s.number,
      customer: s.customer_name,
      tracking_number: s.awb,
      courier: s.courier,
      matched_on: s.why,
      customer_told: s.told ?? 'Queued to send automatically',
      message: customerMessage(db, s.order_id),
    })),
    needs_your_choice: out.check.map((c) => ({
      tracking_number: c.slip.awb,
      receiver: c.slip.name,
      reason: c.reason,
      possible_orders: c.options.map((o) => ({ order_id: o.order_id, order: o.number, customer: o.customer_name, city: o.city, matched_on: o.why })),
    })),
    already_saved: out.already,
    orders_still_without_tracking: out.waiting.map((o) => ({ order_id: o.order_id, order: o.number, customer: o.customer_name, city: o.city })),
  };
}

function assignTracking(db: Db, a: { picks: { order_id: number; tracking_number: string; courier?: string | null }[] }) {
  return {
    results: a.picks.map((p) => {
      try {
        const awb = normaliseAwb(p.tracking_number);
        applyAwbs(db, [{ order_id: p.order_id, awb, courier: courierByName(p.courier)?.name ?? (p.courier?.trim() || 'DTDC') }]);
        return { order_id: p.order_id, tracking_number: awb, saved: true, message: customerMessage(db, p.order_id) };
      } catch (err) {
        return { order_id: p.order_id, tracking_number: p.tracking_number, saved: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  };
}

const period = z.object({
  from: day.optional().describe('YYYY-MM-DD, India time. Default: 30 days up to "to"'),
  to: day.optional().describe('YYYY-MM-DD. Default: today'),
});

export const TOOLS: Tool[] = [
  tool({
    name: 'business_snapshot',
    title: 'Business snapshot',
    description: 'Start here for advice: last 30 days against the 30 before, month by month sales and margin, how often customers reorder, things worth doing, and open orders by stage.',
    input: z.object({}),
    run: (db, _a, now) => ({
      today: istDay(now),
      currency: 'INR',
      ...overview(db, now),
      open_orders: db.prepare("SELECT stage, COUNT(*) AS orders FROM orders WHERE history_only = 0 AND stage IN ('new', 'packing', 'shipped') GROUP BY stage").all(),
    }),
  }),
  tool({
    name: 'sales_report',
    title: 'Sales and profit report',
    description: 'Revenue, costs and profit for a date range, by day or month, by channel and by product.',
    input: period,
    run: salesReport,
  }),
  tool({
    name: 'list_orders',
    title: 'List orders',
    description: 'Orders with customer name, city, stage, total, items and tracking number. No phone numbers or addresses.',
    input: z.object({
      stage: z.enum(['new', 'packing', 'shipped', 'delivered', 'cancelled']).optional(),
      search: z.string().max(60).optional().describe('Order number, customer name or tracking number'),
      from: day.optional(),
      to: day.optional(),
      missing_tracking: z.boolean().optional().describe('Only open orders that have no tracking number'),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    run: ordersList,
  }),
  tool({
    name: 'customers_report',
    title: 'Customers report',
    description: 'Repeat rate, customer value, new customers per month, and repeat buyers who are overdue to reorder.',
    input: z.object({}),
    run: (db, _a, now) => customers(db, now),
  }),
  tool({
    name: 'stock_report',
    title: 'Stock and raw materials',
    description: 'Stock on hand, and when each raw material runs out with how much to buy.',
    input: z.object({}),
    run: (db, _a, now) => ({ stock: listItems(db), materials: materialForecast(db, now).lines }),
  }),
  tool({
    name: 'ads_report',
    title: 'Advertising report',
    description: 'Meta and Google ad spend, clicks and claimed purchases for a date range.',
    input: period,
    run: adsReport,
  }),
  tool({
    name: 'add_tracking_numbers',
    title: 'Add tracking numbers from a courier receipt',
    description:
      'Give one entry per parcel read from a courier receipt photo or booking list. Clear matches to an order are saved at once: the order moves to Shipped and the customer is sent the tracking number if the CRM messaging switches are on. Doubtful ones are returned for the user to choose. Never invent or correct digits; set awb_clear to false instead. Afterwards, show the user each saved order with its copyable message.',
    writes: true,
    input: z.object({ parcels: z.array(parcel).min(1).max(60) }),
    run: addTracking,
  }),
  tool({
    name: 'assign_tracking_number',
    title: 'Put a tracking number on a chosen order',
    description: 'For parcels add_tracking_numbers could not match for sure. Use only after the user has said which order it is. Saves the number, moves the order to Shipped and sends the customer the tracking number.',
    writes: true,
    input: z.object({
      picks: z.array(z.object({ order_id: z.number().int().positive(), tracking_number: z.string().min(6).max(30), courier: z.string().max(60).nullish() })).min(1).max(60),
    }),
    run: assignTracking,
  }),
];
