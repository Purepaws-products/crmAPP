// How customers buy, from the app's own orders: habits (how often they come back), when they order,
// what goes in the basket together, which first product brings people back, where repeat buyers
// live, and the free-delivery nudge. Each finding comes with what to do about it.
//
// "Ask Claude" sends only these totals (no names, phones or addresses) for a written read on the
// buying psychology behind them and a few things to try.
import { z } from 'zod';
import type { Db } from './db.ts';
import { shippingRules } from './wa-shop.ts';
import type { ContentCaller } from './content-ai.ts';
import type { BuyerInsights } from '../shared/prospects.ts';

const SOLD = "payment_status IN ('paid', 'cod', 'credit') AND stage != 'cancelled'";
const DAY = 86_400_000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

export function buyerInsights(db: Db, now = new Date()): BuyerInsights {
  const orders = db
    .prepare(
      `SELECT id, COALESCE(phone, lower(email), 'order:' || id) who, total, COALESCE(shipping_total, 0) ship, placed_at, state, city, channel
       FROM orders WHERE ${SOLD} AND total > 0 AND channel != 'offline_retail' ORDER BY placed_at`,
    )
    .all() as { id: number; who: string; total: number; ship: number; placed_at: string; state: string | null; city: string | null; channel: string }[];
  const lines = db.prepare('SELECT order_id, name, quantity FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE ' + SOLD + ')').all() as { order_id: number; name: string; quantity: number }[];
  const byOrder = new Map<number, { name: string; quantity: number }[]>();
  for (const l of lines) byOrder.set(l.order_id, [...(byOrder.get(l.order_id) ?? []), l]);

  const people = new Map<string, typeof orders>();
  for (const o of orders) people.set(o.who, [...(people.get(o.who) ?? []), o]);
  const customers = [...people.values()];
  const repeaters = customers.filter((c) => c.length > 1);

  // Habit: days between orders (split orders a day apart don't count).
  const gaps: number[] = [];
  const second: number[] = [];
  for (const c of repeaters) {
    for (let i = 1; i < c.length; i++) {
      const g = (Date.parse(c[i].placed_at) - Date.parse(c[i - 1].placed_at)) / DAY;
      if (g >= 2) gaps.push(g);
    }
    const g2 = (Date.parse(c[1].placed_at) - Date.parse(c[0].placed_at)) / DAY;
    if (g2 >= 2) second.push(g2);
  }
  gaps.sort((a, b) => a - b);
  const median = gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)]) : null;
  const within = (d: number) => pct(customers.filter((c) => c.length > 1 && (Date.parse(c[1].placed_at) - Date.parse(c[0].placed_at)) / DAY <= d).length, customers.length);

  // Segments by how recently and how often they bought.
  const seg = new Map<string, { customers: number; revenue: number }>();
  const put = (k: string, c: typeof orders) => {
    const s = seg.get(k) ?? { customers: 0, revenue: 0 };
    s.customers++;
    s.revenue += c.reduce((a, o) => a + o.total, 0);
    seg.set(k, s);
  };
  for (const c of customers) {
    const since = (now.getTime() - Date.parse(c[c.length - 1].placed_at)) / DAY;
    const n = c.length;
    put(n >= 3 && since <= 60 ? 'champions' : n >= 2 && since <= 90 ? 'loyal' : n === 1 && since <= 30 ? 'new' : n >= 2 && since <= 180 ? 'at_risk' : since <= 180 ? 'one_time' : 'lost', c);
  }
  const SEG: Record<string, [string, string]> = {
    champions: ['Champions', '3+ orders, bought in the last 2 months. Ask them for reviews and referrals; early access to new flavours.'],
    loyal: ['Loyal', 'Came back at least once lately. A reorder reminder just before their usual gap keeps the habit.'],
    new: ['New this month', 'First order in the last 30 days. The second order is the hardest: a thank-you and a next-flavour suggestion.'],
    at_risk: ['Slipping away', 'Repeat buyers quiet for 3–6 months. A personal "we miss you" with a small reason to come back.'],
    one_time: ['Tried once', 'One order, 1–6 months ago. Usually a taste or price question: a sampler or a different flavour.'],
    lost: ['Gone quiet', 'Nothing for 6+ months. Cheapest to reach with ads to a customer list, not discounts.'],
  };
  const segments = Object.entries(SEG).map(([key, [label, hint]]) => ({ key, label, hint, customers: seg.get(key)?.customers ?? 0, revenue: Math.round(seg.get(key)?.revenue ?? 0) }));

  // When they order (India time).
  const wd = Array(7).fill(0);
  const hr = Array(24).fill(0);
  for (const o of orders) {
    const t = new Date(Date.parse(o.placed_at) + 330 * 60_000);
    wd[t.getUTCDay()]++;
    hr[t.getUTCHours()]++;
  }

  // Basket.
  let packs = 0;
  let multi = 0;
  const pairCount = new Map<string, number>();
  for (const o of orders) {
    const ls = byOrder.get(o.id) ?? [];
    const q = ls.reduce((a, l) => a + l.quantity, 0);
    packs += q;
    if (q > 1) multi++;
    const names = [...new Set(ls.map((l) => l.name))].sort();
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) pairCount.set(`${names[i]}|${names[j]}`, (pairCount.get(`${names[i]}|${names[j]}`) ?? 0) + 1);
  }
  const pairs = [...pairCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => ({ a: k.split('|')[0], b: k.split('|')[1], orders: n }));

  // The first product someone bought, and how often they came back.
  const entryMap = new Map<string, { n: number; back: number }>();
  for (const c of customers) {
    const first = (byOrder.get(c[0].id) ?? []).sort((a, b) => b.quantity - a.quantity)[0]?.name;
    if (!first) continue;
    const e = entryMap.get(first) ?? { n: 0, back: 0 };
    e.n++;
    if (c.length > 1) e.back++;
    entryMap.set(first, e);
  }
  const entry = [...entryMap.entries()].filter(([, e]) => e.n >= 5).map(([product, e]) => ({ product, customers: e.n, repeat_rate: pct(e.back, e.n) })).sort((a, b) => b.repeat_rate - a.repeat_rate).slice(0, 8);

  // Where repeat buyers live.
  const placeMap = new Map<string, { n: number; back: number }>();
  for (const c of customers) {
    const p = c[0].city?.trim() || c[0].state || null;
    if (!p) continue;
    const e = placeMap.get(p) ?? { n: 0, back: 0 };
    e.n++;
    if (c.length > 1) e.back++;
    placeMap.set(p, e);
  }
  const places = [...placeMap.entries()].filter(([, e]) => e.n >= 5).map(([place, e]) => ({ place, customers: e.n, repeat_rate: pct(e.back, e.n) })).sort((a, b) => b.customers - a.customers).slice(0, 8);

  // The free-delivery nudge: how many orders land just over the line.
  const free = shippingRules(db).zones.flatMap((z) => z.rules.filter((r) => r.cost === 0 && r.min > 0).map((r) => r.min)).sort((a, b) => a - b)[0] ?? null;
  const goods = (o: (typeof orders)[number]) => o.total - o.ship;
  const free_ship = free
    ? { threshold: free, just_above: orders.filter((o) => goods(o) >= free && goods(o) < free * 1.15).length, just_below: orders.filter((o) => goods(o) < free && goods(o) >= free * 0.85).length }
    : null;

  const aov = orders.length ? orders.reduce((a, o) => a + o.total, 0) / orders.length : 0;
  const peakDay = wd.indexOf(Math.max(...wd));
  const peakHour = hr.indexOf(Math.max(...hr));
  const findings: string[] = [];
  if (customers.length) findings.push(`${pct(repeaters.length, customers.length)}% of customers have ordered more than once.`);
  if (median) findings.push(`Repeat buyers usually come back after about ${median} days: that's the moment for a reorder reminder (sent a few days before).`);
  if (orders.length >= 20) findings.push(`Most orders come on ${WEEKDAYS[peakDay]}s and around ${peakHour}:00–${peakHour + 1}:00. Snacks are an impulse buy: posts, ads and WhatsApp messages land best just before then.`);
  if (orders.length) findings.push(`An order averages ${(packs / orders.length).toFixed(1)} packs (${rupees(aov)}); ${pct(multi, orders.length)}% buy more than one pack.`);
  if (pairs[0]) findings.push(`The most common pair is ${pairs[0].a} with ${pairs[0].b} (${pairs[0].orders} orders): a ready-made combo for people who stick to one pack.`);
  if (entry[0] && entry.length > 1) findings.push(`People whose first pack was ${entry[0].product} come back most (${entry[0].repeat_rate}%); lead new-customer ads with it.`);
  if (free_ship && free_ship.just_above > free_ship.just_below * 1.3)
    findings.push(`Free delivery from ${rupees(free_ship.threshold)} works as a nudge: ${free_ship.just_above} orders sit just above it against ${free_ship.just_below} just below.`);
  const atRisk = segments.find((s) => s.key === 'at_risk');
  if (atRisk?.customers) findings.push(`${atRisk.customers} repeat customers are slipping away (${rupees(atRisk.revenue)} bought so far). Winning back a past buyer costs less than finding a new one.`);

  return {
    customers: customers.length,
    orders: orders.length,
    repeat_rate: pct(repeaters.length, customers.length),
    median_gap_days: median,
    reorder_within: { d30: within(30), d60: within(60), d90: within(90) },
    segments,
    weekdays: WEEKDAYS.map((day, i) => ({ day, orders: wd[i] })),
    hours: hr.map((orders, hour) => ({ hour, orders })),
    basket: { avg_packs: orders.length ? Math.round((packs / orders.length) * 10) / 10 : 0, aov: Math.round(aov), multi_pack_share: pct(multi, orders.length) },
    pairs,
    entry,
    places,
    free_ship,
    findings,
  };
}

const analysisSchema = z.object({
  headline: z.string(),
  psychology: z.array(z.object({ pattern: z.string(), why: z.string() })),
  actions: z.array(z.object({ action: z.string(), where: z.string(), expected: z.string() })),
});
export type BuyerAnalysis = z.infer<typeof analysisSchema>;

/** Claude's read on the totals: the buying psychology behind them and things to try. */
export async function analyseBuyers(db: Db, caller: ContentCaller) {
  const i = buyerInsights(db);
  if (i.orders < 10) throw new Error('There are too few orders yet to read patterns from');
  const system = `You are a consumer-behaviour analyst for Kochin Jerky Company, a small Indian maker of meat jerky sold online (website, WhatsApp) and to shops.
From the order totals given, explain the buying psychology at work (habit loops, impulse timing, anchoring, free-shipping thresholds, variety-seeking, social proof, loss aversion) in plain English, only where the numbers support it.
Then give 4 to 6 concrete things to try in the business's own channels (WhatsApp messages, reorder reminders, ads, combos, website), each with where to do it and what change to expect. No health claims and never "no preservatives". Indian rupees.`;
  return caller(system, JSON.stringify(i), analysisSchema);
}
