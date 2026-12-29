// Customer lifetime value, acquisition cost and repeat-purchase cohorts, from the app's own orders.
// One person is one customer even if they gave a phone on one order and an email on another.
// "Value" is contribution before ads (see server/profit.ts); ad spend is counted separately as the
// cost of winning customers, so it isn't taken off twice.
import type { Db } from './db.ts';
import { orderEconomics, type OrderEconomics } from './profit.ts';
import type { AcquisitionMonth, Cohort, CustomerReport } from '../shared/customers.ts';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);

export const phoneKey = (phone: string | null) => (phone ?? '').replace(/\D/g, '').slice(-10);
export const emailKey = (email: string | null) => (email ?? '').trim().toLowerCase();

export interface Customer {
  /** Stable for one set of orders: the first phone or email seen. */
  key: string;
  phone: string | null;
  email: string | null;
  name: string;
  /** Oldest first. */
  orders: OrderEconomics[];
}

/** Groups sales into people: orders sharing a phone number or an email address are one customer. */
export function groupCustomers(rows: OrderEconomics[]): Customer[] {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let p = parent.get(k) ?? k;
    if (p !== k) parent.set(k, (p = find(p)));
    return p;
  };
  const ids = (o: OrderEconomics) => {
    const p = phoneKey(o.phone);
    const e = emailKey(o.email);
    const out = [p.length === 10 ? `p:${p}` : '', e ? `e:${e}` : ''].filter(Boolean);
    return out.length ? out : [`o:${o.id}`];
  };
  const sorted = [...rows].sort((a, b) => a.placed_at.localeCompare(b.placed_at) || a.id - b.id);
  for (const o of sorted) {
    const [first, ...rest] = ids(o);
    for (const k of rest) parent.set(find(k), find(first));
  }
  const people = new Map<string, Customer>();
  for (const o of sorted) {
    const key = find(ids(o)[0]);
    let c = people.get(key);
    if (!c) people.set(key, (c = { key, phone: null, email: null, name: o.customer, orders: [] }));
    c.phone = o.phone ?? c.phone;
    c.email = o.email ?? c.email;
    c.name = o.customer || c.name;
    c.orders.push(o);
  }
  return [...people.values()];
}

/** Every customer with at least one sale. Shops buying wholesale are left out unless asked for. */
export function allCustomers(db: Db, opts: { shops?: boolean } = {}) {
  const rows = orderEconomics(db, { history: true }).rows.filter((r) => r.outcome === 'sale' && (opts.shops || r.channel !== 'offline_retail'));
  return { customers: groupCustomers(rows), rows };
}

const monthOf = (day: string) => day.slice(0, 7);
const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;

export function customerReport(db: Db, opts: { shops?: boolean; months?: number; now?: Date } = {}): CustomerReport {
  const now = opts.now ?? new Date();
  const span = opts.months ?? 12;
  const { customers, rows } = allCustomers(db, opts);
  const value = (o: OrderEconomics) => o.profit + o.ads;
  const thisMonth = monthIndex(new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 7));
  const monthName = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
  const shown = Array.from({ length: span }, (_, i) => thisMonth - span + 1 + i);

  const repeaters = customers.filter((c) => c.orders.length > 1);
  const second = repeaters.map((c) => (Date.parse(c.orders[1].placed_at) - Date.parse(c.orders[0].placed_at)) / DAY).sort((a, b) => a - b);
  const aged = customers.filter((c) => now.getTime() - Date.parse(c.orders[0].placed_at) >= 90 * DAY);
  const within90 = (c: Customer) => c.orders.filter((o) => Date.parse(o.placed_at) - Date.parse(c.orders[0].placed_at) <= 90 * DAY);

  const cohorts: Cohort[] = [];
  for (const m of shown) {
    const group = customers.filter((c) => monthIndex(monthOf(c.orders[0].day)) === m);
    if (!group.length) continue;
    const active: number[] = [];
    const worth: number[] = [];
    let running = 0;
    for (let k = 0; k <= thisMonth - m; k++) {
      let came = 0;
      for (const c of group) {
        const inMonth = c.orders.filter((o) => monthIndex(monthOf(o.day)) === m + k);
        if (inMonth.length) came++;
        running += inMonth.reduce((s, o) => s + value(o), 0);
      }
      active.push(pct(came, group.length));
      worth.push(r2(running / group.length));
    }
    cohorts.push({ month: monthName(m), customers: group.length, active_pct: active, value: worth });
  }

  const spend = new Map(
    (db.prepare('SELECT substr(date, 1, 7) m, SUM(spend) s FROM ad_daily GROUP BY m').all() as { m: string; s: number }[]).map((r) => [r.m, r.s]),
  );
  let unknown = 0;
  let newShown = 0;
  const acquisition: AcquisitionMonth[] = shown.map((m) => {
    const month = monthName(m);
    const firsts = customers.map((c) => c.orders[0]).filter((o) => monthOf(o.day) === month);
    const fromAds = firsts.filter((o) => o.from_ads).length;
    newShown += firsts.length;
    unknown += firsts.filter((o) => o.channel === 'website' && (!o.attr || o.attr === 'unknown')).length;
    const s = r2(spend.get(month) ?? 0);
    return {
      month,
      ad_spend: s,
      new_customers: firsts.length,
      from_ads: fromAds,
      cost_per_ad_customer: s && fromAds ? r2(s / fromAds) : null,
      blended_cost: s && firsts.length ? r2(s / firsts.length) : null,
    };
  });

  const total = (f: (o: OrderEconomics) => number) => customers.reduce((s, c) => s + c.orders.reduce((a, o) => a + f(o), 0), 0);
  return {
    customers: customers.length,
    repeat_customers: repeaters.length,
    repeat_rate: pct(repeaters.length, customers.length),
    repeat_90d_rate: aged.length ? pct(aged.filter((c) => within90(c).length > 1).length, aged.length) : null,
    median_days_to_second: second.length ? Math.round(second[Math.floor(second.length / 2)]) : null,
    revenue_per_customer: customers.length ? r2(total((o) => o.revenue) / customers.length) : 0,
    value_per_customer: customers.length ? r2(total(value) / customers.length) : 0,
    value_90d: aged.length ? r2(aged.reduce((s, c) => s + within90(c).reduce((a, o) => a + value(o), 0), 0) / aged.length) : null,
    value_90d_customers: aged.length,
    cohorts,
    acquisition: acquisition.filter((a) => a.new_customers || a.ad_spend),
    unknown_source_pct: pct(unknown, newShown),
    estimated_pct: pct(rows.filter((r) => r.product_basis === 'estimated').length, rows.length),
  };
}
