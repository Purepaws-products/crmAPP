// Morning summary, profit per order, raw materials running out, B2B shops, reorder habit.
// All names, numbers and orders are made up.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { insertOrder } from './orders.ts';
import { accountByKey, ensureChart } from './accounts.ts';
import { addPayment, saveParty } from './acc-docs.ts';
import { profitReport } from './profit.ts';
import { materialForecast } from './material-forecast.ts';
import { checkCreditLimit, invoiceFromPriceList, invoicesDue, listShops, runInvoiceReminders, saveShop, setB2bRemindersOn } from './b2b.ts';
import { buildSummary, runSummary, setSummaryOn } from './owner-summary.ts';
import { reorderGap } from './whatsapp.ts';

process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
const NOW = new Date('2026-12-23T04:00:00Z'); // 9:30 am in India
const DAY = 86_400_000;

function setup(): Db {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  ensureChart(db);
  return db;
}

const finished = (db: Db) => db.prepare("SELECT id, sku, name FROM items WHERE stage = 'finished' AND is_bundle = 0 LIMIT 1").get() as { id: number; sku: string; name: string };

function order(db: Db, extra: Record<string, unknown> = {}) {
  const it = finished(db);
  return insertOrder(db, {
    channel: 'website', number: `#${Math.floor(Math.random() * 1e6)}`, lead_id: null, customer_name: 'Asha Test', phone_raw: '+919847012345', email: null,
    address_1: '12 Rose St', address_2: null, city: 'Kochi', state: 'KL', postcode: '682001', stage: 'new', payment_status: 'paid',
    payment_method: 'upi', total: 500, currency: 'INR', notes: null, placed_at: '2026-12-22T05:00:00Z',
    items: [{ item_id: it.id, sku: it.sku, name: it.name, quantity: 2, unit_price: 250, line_total: 500 }], ...extra,
  } as any);
}

describe('profit per order', () => {
  test('product cost, packing, courier, fees and the ads that brought it in', () => {
    const db = setup();
    const it = finished(db);
    db.prepare('UPDATE items SET unit_cost = 100 WHERE id = ?').run(it.id);
    setSetting(db, 'marketing_settings', JSON.stringify({ target_cpa: 40, product_cost_pct: 40, packing_cost: 20, payment_fee_pct: 2, free_ship_cost: 60 }));
    const a = order(db);
    const b = order(db);
    db.prepare("UPDATE orders SET attr_channel = 'meta_ads' WHERE id IN (?, ?)").run(a, b);
    order(db, { total: 300, items: [] }); // no items: product cost from the %
    db.prepare("INSERT INTO ad_daily (platform, ad_id, date, spend) VALUES ('meta', 'ad1', '2026-12-22', 100), ('meta', 'ad1', '2026-12-21', 70)").run();
    const r = profitReport(db, '2026-12-22', '2026-12-22');
    const ad = r.rows.find((x) => x.id === a)!;
    // 500 - 200 product - 20 packing - 60 courier - 10 fee - 50 ads (100 shared by two orders)
    assert.deepEqual([ad.product, ad.packing, ad.courier, ad.fees, ad.ads, ad.profit], [200, 20, 60, 10, 50, 160]);
    const est = r.rows.find((x) => x.revenue === 300)!;
    assert.equal(est.product_basis, 'estimated');
    assert.equal(est.product, 120);
    assert.equal(r.totals.orders, 3);
    const wide = profitReport(db, '2026-12-21', '2026-12-22');
    assert.equal(wide.totals.unmatched_ads, 70); // spend on a day with no matched order
  });
});

describe('raw materials', () => {
  test('runs out within the lead time: order now, with a draft order for the last supplier', () => {
    const db = setup();
    const raw = db.prepare("SELECT id, name, purchase_factor FROM items WHERE stage = 'pre_production' LIMIT 1").get() as { id: number; name: string; purchase_factor: number };
    db.prepare("INSERT INTO suppliers (name, phone, created_at, updated_at) VALUES ('Spice Co', '+919800000001', ?, ?)").run(NOW.toISOString(), NOW.toISOString());
    db.prepare("INSERT INTO purchases (supplier_id, purchased_at, total, created_at) VALUES (1, '2026-12-01', 500, ?)").run(NOW.toISOString());
    db.prepare('INSERT INTO purchase_lines (purchase_id, item_id, quantity, unit_price, line_total) VALUES (1, ?, 1, 500, 500)').run(raw.id);
    db.prepare("INSERT INTO stock_lots (item_id, lot_code, quantity_received, quantity_remaining, received_at, source, created_at) VALUES (?, 'L1', 5000, 500, ?, 'opening', ?)").run(raw.id, NOW.toISOString(), NOW.toISOString());
    for (let d = 1; d <= 10; d++)
      db.prepare("INSERT INTO stock_movements (item_id, change, reason, created_at) VALUES (?, -100, 'production_use', ?)").run(raw.id, new Date(NOW.getTime() - d * DAY).toISOString());
    const f = materialForecast(db, NOW);
    const l = f.lines.find((x) => x.item_id === raw.id)!;
    assert.equal(l.status, 'order_now'); // 500 left at ~71 a day: 7 days
    assert.equal(l.supplier, 'Spice Co');
    const po = f.orders.find((o) => o.supplier === 'Spice Co')!;
    assert.match(po.text, new RegExp(raw.name));
    assert.ok(l.buy_qty > 0);
  });
});

describe('B2B shops', () => {
  test('price list invoice, credit limit, and reminders for overdue invoices', () => {
    const db = setup();
    const it = finished(db);
    const shop = saveParty(db, { kind: 'customer', name: 'Fresh Mart', gstin: null, pan: null, phone: '+919800000002', email: null, state_code: '32', tds_section: null, notes: null }, 'test');
    saveShop(db, shop.id, { credit_limit: 1000, prices: { [it.sku]: 180 }, reminders: true });
    const inv = invoiceFromPriceList(db, shop.id, { [it.sku]: 5 }, '2026-12-01');
    assert.equal(inv.total, 90000); // paise
    assert.throws(() => invoiceFromPriceList(db, shop.id, { [it.sku]: 1 }, '2026-12-02'), /over their ₹1,000 credit limit/);
    assert.doesNotThrow(() => checkCreditLimit(db, shop.id, 5000));
    const due = invoicesDue(db, shop.id, NOW)[0];
    assert.equal(due.days_overdue, 7); // due 16 Dec
    setB2bRemindersOn(db, true);
    assert.equal(runInvoiceReminders(db, NOW), 1);
    assert.equal(runInvoiceReminders(db, NOW), 0); // not again within a week
    assert.equal(runInvoiceReminders(db, new Date(NOW.getTime() + 7 * DAY)), 1);
    addPayment(db, inv.id, { date: '2026-12-29', amount: 90000, tds: 0, account_id: accountByKey(db, 'cash').id, reference: null } as any, 'test');
    assert.equal(listShops(db).find((s) => s.party_id === shop.id)!.owed, 0);
    assert.equal(runInvoiceReminders(db, new Date(NOW.getTime() + 14 * DAY)), 0);
  });
});

describe('morning summary', () => {
  test('one message a day after 8 am, to the ads report list', async () => {
    const db = setup();
    order(db);
    db.prepare("INSERT INTO orders (channel, number, customer_name, stage, payment_status, total, placed_at, shipped_at, created_at, updated_at) VALUES ('website', '#77', 'Ravi Test', 'shipped', 'paid', 400, '2026-12-20T05:00:00Z', '2026-12-21T05:00:00Z', ?, ?)").run(NOW.toISOString(), NOW.toISOString());
    const s = await buildSummary(db, [{ platform: 'meta', connected: true, left: 250, days_left: 2, source: 'meta_prepaid' } as any], NOW);
    assert.match(s.yesterday, /1 order, ₹500/);
    assert.match(s.to_pack, /1 order, 2 packs/);
    assert.match(s.missing_awb, /#77/);
    assert.match(s.ads, /Meta ₹250 left.*add funds/);
    assert.ok(s.params.every((p) => !p.includes('\n')));
    setSetting(db, 'ads_report', JSON.stringify({ phones: ['+919847000000'], emails: [] }));
    const deps = { sender: null, crmUrl: null, balances: async () => [] };
    assert.equal(await runSummary(db, deps, NOW), null); // off
    setSummaryOn(db, true);
    assert.ok(await runSummary(db, deps, new Date('2026-12-23T01:00:00Z')) === null); // 6:30 am: not yet
    assert.ok(await runSummary(db, deps, NOW));
    assert.equal(await runSummary(db, deps, NOW), null); // once a day
    assert.equal((db.prepare("SELECT COUNT(*) n FROM notifications WHERE event = 'owner_summary'").get() as { n: number }).n, 1);
  });
});

describe('reorder habit', () => {
  test('the middle gap between orders, kept between 10 and 120 days', () => {
    const d = (n: number) => Date.parse('2026-01-01') + n * DAY;
    assert.equal(reorderGap([d(0)], 45), 45);
    assert.equal(reorderGap([d(0), d(20), d(41), d(60)], 45), 20);
    assert.equal(reorderGap([d(0), d(1), d(30)], 45), 29); // a split order is ignored
    assert.equal(reorderGap([d(0), d(4)], 45), 10);
  });
});
