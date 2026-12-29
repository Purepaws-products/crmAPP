// The website funnel, from the events the store plugin sends: visits that saw a product, added to
// cart, reached checkout, placed an order, and paid for it.
import type { Db } from './db.ts';
import type { FunnelReport, FunnelStep } from '../shared/funnel.ts';

const DAY = 86_400_000;
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const istDay = "date(at, '+330 minutes')";

export function funnelReport(db: Db, days = 30, now = new Date(), hookUrl: string | null = null): FunnelReport {
  const from = new Date(now.getTime() - days * DAY).toISOString();
  const since = (db.prepare('SELECT MIN(at) at FROM checkout_events').get() as { at: string | null }).at;
  // Each visit counts once per step, and counts for the earlier steps it must have passed: someone
  // who reached checkout had something in the cart, whether or not that was seen.
  const visits = db
    .prepare(
      `SELECT session, SUM(kind = 'view') viewed, SUM(kind = 'cart') carted, SUM(kind IN ('checkout', 'contact')) checkout,
              SUM(kind = 'purchase') purchase, MAX(order_ref) ref, MIN(${istDay}) day
       FROM checkout_events WHERE at >= ? GROUP BY session`,
    )
    .all(from) as { session: string; viewed: number; carted: number; checkout: number; purchase: number; ref: string | null; day: string }[];
  const isPaid = db.prepare("SELECT 1 FROM orders WHERE number IN (?, '#' || ?) AND channel = 'website' AND payment_status IN ('paid', 'cod') LIMIT 1");
  const count = { view: 0, cart: 0, checkout: 0, purchase: 0, paid: 0 };
  const daily = new Map<string, { view: number; cart: number; checkout: number; purchase: number }>();
  for (const v of visits) {
    const purchase = v.purchase > 0;
    const checkout = purchase || v.checkout > 0;
    const cart = checkout || v.carted > 0;
    const d = daily.get(v.day) ?? { view: 0, cart: 0, checkout: 0, purchase: 0 };
    daily.set(v.day, d);
    (count.view++, d.view++);
    if (cart) (count.cart++, d.cart++);
    if (checkout) (count.checkout++, d.checkout++);
    if (purchase) (count.purchase++, d.purchase++);
    if (purchase && v.ref && isPaid.get(v.ref, v.ref)) count.paid++;
  }
  const labels: [FunnelStep['key'], string][] = [
    ['view', 'Visits'],
    ['cart', 'Added to cart'],
    ['checkout', 'Reached checkout'],
    ['purchase', 'Placed an order'],
    ['paid', 'Paid'],
  ];
  const steps = labels.map(([key, label], i) => ({ key, label, visits: count[key], from_previous: i ? pct(count[key], count[labels[i - 1][0]]) : null }));
  const products = (
    db
      .prepare(
        `SELECT product, COUNT(DISTINCT CASE WHEN kind = 'view' THEN session END) viewed, COUNT(DISTINCT CASE WHEN kind = 'cart' THEN session END) carted
         FROM checkout_events WHERE at >= ? AND product IS NOT NULL AND product != '' GROUP BY product ORDER BY viewed DESC, carted DESC LIMIT 20`,
      )
      .all(from) as { product: string; viewed: number; carted: number }[]
  ).map((p) => ({ ...p, cart_rate: pct(p.carted, p.viewed) }));
  return {
    days,
    since,
    steps,
    products,
    daily: [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([day, d]) => ({ day, ...d })),
    hook_url: hookUrl,
  };
}
