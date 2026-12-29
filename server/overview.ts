// The first Insights screen: how the last month went, who is buying, and what to do next. Every figure
// is counted from orders; nothing is forecast.
import type { Db } from './db.ts';
import { allCustomers } from './customers.ts';
import { segmentReport } from './segments.ts';
import { recoveryReport } from './recovery.ts';
import { competitorReport } from './competitors.ts';
import { isMultiPack } from '../shared/competitors.ts';
import type { Overview, OverviewPeriod } from '../shared/overview.ts';

const DAY = 86_400_000;
const month = (iso: string) => new Date(Date.parse(iso) + 330 * 60_000).toISOString().slice(0, 7);

export function overview(db: Db, now = new Date()): Overview {
  const { customers } = allCustomers(db);
  const orders = customers.flatMap((c) => c.orders.map((o, i) => ({ who: c.key, first: i === 0, at: o.placed_at, sales: o.revenue, margin: o.profit + o.ads })));
  const period = (from: number, to: number): OverviewPeriod => {
    const list = orders.filter((o) => Date.parse(o.at) > now.getTime() - from * DAY && Date.parse(o.at) <= now.getTime() - to * DAY);
    return {
      sales: Math.round(list.reduce((s, o) => s + o.sales, 0)),
      orders: list.length,
      margin: Math.round(list.reduce((s, o) => s + o.margin, 0)),
      new_buyers: list.filter((o) => o.first).length,
    };
  };

  const months = new Map<string, { new: Set<string>; back: Set<string>; sales: number; margin: number }>();
  for (const o of orders) {
    const m = months.get(month(o.at)) ?? { new: new Set<string>(), back: new Set<string>(), sales: 0, margin: 0 };
    (o.first ? m.new : m.back).add(o.who);
    m.sales += o.sales;
    m.margin += o.margin;
    months.set(month(o.at), m);
  }

  const frequency = ['1', '2', '3', '4', '5+'].map((label, i) => ({ orders: label, customers: customers.filter((c) => (i === 4 ? c.orders.length >= 5 : c.orders.length === i + 1)).length }));

  const actions: Overview['actions'] = [];
  const recovery = recoveryReport(db);
  const waiting = recovery.waiting.failed_payment + recovery.waiting.cart;
  if (waiting) actions.push({ text: `${waiting} unpaid or unfinished order${waiting === 1 ? '' : 's'} waiting`, why: 'They wanted to buy. Turn reminders on, or contact them.', tab: 'website' });
  const seg = new Map(segmentReport(db, now).segments.map((s) => [s.key, s.customers]));
  const atRisk = seg.get('at_risk') ?? 0;
  if (atRisk) actions.push({ text: `${atRisk} repeat buyer${atRisk === 1 ? ' is' : 's are'} slipping away`, why: 'Quiet for 3 to 6 months. A personal message costs least now.', tab: 'segments' });
  const fresh = seg.get('new') ?? 0;
  if (fresh) actions.push({ text: `${fresh} first-time buyer${fresh === 1 ? '' : 's'} in the last 30 days`, why: 'The second order is the hardest to win.', tab: 'segments' });
  const rivals = competitorReport(db, now);
  if (rivals.changes.length) actions.push({ text: `${rivals.changes.length} competitor change${rivals.changes.length === 1 ? '' : 's'} in 14 days`, why: 'Prices, stock and new products.', tab: 'competitors' });
  const unsized = rivals.products.filter((p) => p.price != null && !p.grams && !isMultiPack(p.name)).length;
  if (unsized) actions.push({ text: `${unsized} competitor product${unsized === 1 ? ' needs' : 's need'} a pack size`, why: 'Without it they are left out of the price comparison.', tab: 'competitors' });
  if (!db.prepare('SELECT 1 FROM checkout_events LIMIT 1').get()) actions.push({ text: 'Website visits are not being counted', why: 'Install the store plugin to see where buyers drop off.', tab: 'website' });

  return {
    now: period(30, 0),
    before: period(60, 30),
    months: [...months.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-12)
      .map(([m, v]) => ({ month: m, new_buyers: v.new.size, returning: [...v.back].filter((w) => !v.new.has(w)).length, sales: Math.round(v.sales), margin: Math.round(v.margin) })),
    frequency,
    actions: actions.slice(0, 5),
  };
}
