// Sales reporting from the orders table: website (online) and Zoho Books / WhatsApp / B2B / direct (offline).
// A sale is any order that isn't cancelled, refunded or still waiting for payment. Months are Indian time.
import type { Db } from './db.ts';
import {
  ORDER_SCOPES,
  SALES_SOURCES,
  type OrderChannel,
  type OrderListPage,
  type OrderListRow,
  type OrderScope,
  type OrderStage,
  addMonths,
  quarterOf,
  type QuarterlySales,
  type QuarterTotals,
  type SalesAnalytics,
  type SalesSource,
  type SalesTotals,
} from '../shared/orders.ts';

const IST_MS = 5.5 * 3_600_000;
const monthOf = (iso: string) => new Date(new Date(iso).getTime() + IST_MS).toISOString().slice(0, 7);

interface SaleRow {
  id: number;
  channel: OrderChannel;
  external_source: string | null;
  customer_name: string;
  email: string | null;
  phone: string | null;
  total: number;
  placed_at: string;
}

const saleWhere = (t = '') => `${t}stage != 'cancelled' AND ${t}payment_status NOT IN ('refunded', 'pending', 'unpaid')`;
const SALE_WHERE = saleWhere();

const online = (r: { channel: OrderChannel }) => r.channel === 'website';
const matches = (scope: OrderScope, r: { channel: OrderChannel }) => scope === 'all' || (scope === 'online') === online(r);
const sourceOf = (r: SaleRow): SalesSource => (r.external_source?.startsWith('zoho') ? 'zoho' : r.channel === 'website' ? 'website' : r.channel);
/** One customer across orders: email, else mobile, else the name (B2B stores). */
const customerKey = (r: SaleRow) => (r.email?.toLowerCase() || r.phone || r.customer_name.trim().toLowerCase());

function totalsOf(rows: SaleRow[]): SalesTotals {
  const revenue = rows.reduce((s, r) => s + r.total, 0);
  const perCustomer = new Map<string, number>();
  for (const r of rows) perCustomer.set(customerKey(r), (perCustomer.get(customerKey(r)) ?? 0) + 1);
  return {
    revenue,
    orders: rows.length,
    aov: rows.length ? revenue / rows.length : null,
    customers: perCustomer.size,
    repeat_customers: [...perCustomer.values()].filter((n) => n > 1).length,
  };
}

export function computeSales(db: Db, now = new Date()): SalesAnalytics {
  const rows = db
    .prepare(`SELECT id, channel, external_source, customer_name, email, phone, total, placed_at FROM orders WHERE ${SALE_WHERE}`)
    .all() as unknown as SaleRow[];

  const thisMonth = monthOf(now.toISOString());
  const months: string[] = [];
  const [y, m] = thisMonth.split('-').map(Number);
  for (let i = 11; i >= 0; i--) months.push(new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7));
  const lastMonth = months[10];
  const inYear = new Set(months);
  const year = rows.filter((r) => inYear.has(monthOf(r.placed_at)));

  const monthly = months.map((month) => monthRow(year, month));

  const totals = Object.fromEntries(
    ORDER_SCOPES.map((scope) => {
      const sc = year.filter((r) => matches(scope, r));
      return [
        scope,
        {
          year: totalsOf(sc),
          this_month: totalsOf(sc.filter((r) => monthOf(r.placed_at) === thisMonth)),
          last_month: totalsOf(sc.filter((r) => monthOf(r.placed_at) === lastMonth)),
        },
      ];
    }),
  ) as SalesAnalytics['totals'];

  // Products sold in the last 12 months, by line revenue.
  const since = monthStartIso(months[0]);
  const { products, offline_without_items: offlineWithoutItems } = linesBetween(db, since, monthStartIso(addMonths(thisMonth, 1)));

  return {
    months: monthly,
    totals,
    sources: sourcesOf(year),
    products,
    customers: topCustomers(year),
    offline_without_items: offlineWithoutItems,
    first_order_at: (db.prepare(`SELECT MIN(placed_at) AS t FROM orders WHERE ${SALE_WHERE}`).get() as { t: string | null }).t,
  };
}

/** Midnight in India on the 1st of a 'YYYY-MM' month, as a UTC ISO time. */
const monthStartIso = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1) - IST_MS).toISOString();
};

function monthRow(rows: SaleRow[], month: string) {
  const inMonth = rows.filter((r) => monthOf(r.placed_at) === month);
  const on = inMonth.filter(online);
  const off = inMonth.filter((r) => !online(r));
  return {
    month,
    online: on.reduce((s, r) => s + r.total, 0),
    offline: off.reduce((s, r) => s + r.total, 0),
    online_orders: on.length,
    offline_orders: off.length,
  };
}

function sourcesOf(rows: SaleRow[]) {
  return SALES_SOURCES.map((source) => {
    const s = rows.filter((r) => sourceOf(r) === source);
    return { source, revenue: s.reduce((a, r) => a + r.total, 0), orders: s.length };
  }).filter((s) => s.orders > 0);
}

function topCustomers(rows: SaleRow[]) {
  return Object.fromEntries(
    ORDER_SCOPES.map((scope) => {
      const by = new Map<string, { name: string; orders: number; revenue: number; online: boolean }>();
      for (const r of rows.filter((x) => matches(scope, x))) {
        const c = by.get(customerKey(r)) ?? { name: r.customer_name, orders: 0, revenue: 0, online: online(r) };
        c.orders++;
        c.revenue += r.total;
        by.set(customerKey(r), c);
      }
      return [scope, [...by.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 8)];
    }),
  ) as SalesAnalytics['customers'];
}

/** Best-selling products between two times, and how many offline orders there have no line items. */
function linesBetween(db: Db, since: string, until: string) {
  const lines = db
    .prepare(
      `SELECT o.channel, COALESCE(i.name, oi.name) AS name, COALESCE(i.sku, oi.sku) AS sku, oi.quantity, oi.line_total
       FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN items i ON i.id = oi.item_id
       WHERE ${saleWhere('o.')} AND o.placed_at >= ? AND o.placed_at < ?`,
    )
    .all(since, until) as { channel: OrderChannel; name: string; sku: string; quantity: number; line_total: number }[];
  const products = Object.fromEntries(
    ORDER_SCOPES.map((scope) => {
      const by = new Map<string, { name: string; sku: string; quantity: number; revenue: number }>();
      for (const l of lines.filter((x) => matches(scope, x))) {
        const key = l.sku || l.name;
        const p = by.get(key) ?? { name: l.name, sku: l.sku, quantity: 0, revenue: 0 };
        p.quantity += l.quantity;
        p.revenue += l.line_total;
        by.set(key, p);
      }
      return [scope, [...by.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 8)];
    }),
  ) as SalesAnalytics['products'];
  const offline_without_items = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM orders o WHERE ${saleWhere('o.')}
         AND o.channel != 'website' AND o.placed_at >= ? AND o.placed_at < ? AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)`,
      )
      .get(since, until) as { n: number }
  ).n;
  return { products, offline_without_items };
}

/** Sales for one calendar quarter (key = its first month), against the quarter before and the same one a year earlier. */
export function computeQuarter(db: Db, quarter: string | undefined, now = new Date()): QuarterlySales {
  const rows = db
    .prepare(`SELECT id, channel, external_source, customer_name, email, phone, total, placed_at FROM orders WHERE ${SALE_WHERE} ORDER BY placed_at`)
    .all() as unknown as SaleRow[];
  const current = quarterOf(monthOf(now.toISOString()));
  const q = quarter && quarter <= current ? quarterOf(quarter) : current;
  const qOf = (r: SaleRow) => quarterOf(monthOf(r.placed_at));

  // Whose first ever order fell in which quarter (rows are oldest first).
  const firstQuarter = new Map<string, string>();
  for (const r of rows) if (!firstQuarter.has(customerKey(r))) firstQuarter.set(customerKey(r), qOf(r));

  const inQuarter = (key: string) => rows.filter((r) => qOf(r) === key);
  const qTotals = (sc: SaleRow[], key: string): QuarterTotals => ({
    ...totalsOf(sc),
    new_customers: new Set(sc.map(customerKey).filter((k) => firstQuarter.get(k) === key)).size,
  });
  const now_ = inQuarter(q);
  const prevKey = addMonths(q, -3);
  const yearKey = addMonths(q, -12);
  const prev = inQuarter(prevKey);
  const yearAgo = inQuarter(yearKey);
  const totals = Object.fromEntries(
    ORDER_SCOPES.map((scope) => {
      const f = (sc: SaleRow[]) => sc.filter((r) => matches(scope, r));
      return [scope, { now: qTotals(f(now_), q), prev: qTotals(f(prev), prevKey), year_ago: qTotals(f(yearAgo), yearKey) }];
    }),
  ) as QuarterlySales['totals'];

  const trend = Array.from({ length: 8 }, (_, i) => addMonths(q, (i - 7) * 3)).map((key) => {
    const sc = inQuarter(key);
    const on = sc.filter(online);
    const off = sc.filter((r) => !online(r));
    return {
      quarter: key,
      online: on.reduce((s, r) => s + r.total, 0),
      offline: off.reduce((s, r) => s + r.total, 0),
      online_orders: on.length,
      offline_orders: off.length,
    };
  });

  const quarters = new Set<string>([current]);
  for (const r of rows) quarters.add(qOf(r));

  const start = new Date(monthStartIso(q)).getTime();
  const end = new Date(monthStartIso(addMonths(q, 3))).getTime();
  const days_total = Math.round((end - start) / 86_400_000);
  const in_progress = q === current;
  const { products, offline_without_items } = linesBetween(db, monthStartIso(q), monthStartIso(addMonths(q, 3)));

  return {
    quarter: q,
    quarters: [...quarters].filter((k) => k <= current).sort().reverse(),
    in_progress,
    days_done: in_progress ? Math.min(days_total, Math.ceil((now.getTime() - start) / 86_400_000)) : days_total,
    days_total,
    trend,
    months: [0, 1, 2].map((i) => monthRow(now_, addMonths(q, i))),
    totals,
    sources: sourcesOf(now_),
    products,
    customers: topCustomers(now_),
    offline_without_items,
  };
}

/** Every order, newest first, paged: history and cancelled included. */
export function listAllOrders(
  db: Db,
  q: { scope?: OrderScope; search?: string; stage?: OrderStage; page?: number; pageSize?: number },
): OrderListPage {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.scope === 'online') where.push("channel = 'website'");
  if (q.scope === 'offline') where.push("channel != 'website'");
  if (q.stage) {
    where.push('stage = ?');
    params.push(q.stage);
  }
  const s = q.search?.trim();
  if (s) {
    where.push('(number LIKE ? OR customer_name LIKE ? OR phone LIKE ? OR city LIKE ? OR external_ref LIKE ?)');
    params.push(...Array(5).fill(`%${s}%`));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const pageSize = Math.min(100, q.pageSize ?? 50);
  const page = Math.max(1, q.page ?? 1);
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM orders ${w}`).get(...params) as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT id, number, channel, external_source, customer_name, city, stage, payment_status, total, placed_at, history_only,
         (SELECT group_concat(CAST(quantity AS INTEGER) || '× ' || COALESCE(NULLIF(sku, ''), name), ' · ') FROM order_items WHERE order_id = orders.id) AS items
       FROM orders ${w} ORDER BY placed_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, pageSize, (page - 1) * pageSize) as unknown as (Omit<OrderListRow, 'history_only' | 'items'> & {
    history_only: number;
    items: string | null;
  })[];
  return { rows: rows.map((r) => ({ ...r, history_only: !!r.history_only, items: r.items ?? '' })), total, page, page_size: pageSize };
}
