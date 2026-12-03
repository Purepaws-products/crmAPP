import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { insertOrder, type NewOrderRow } from './orders.ts';
import { computeSales, listAllOrders } from './sales.ts';

// All names and numbers are made up.
const NOW = new Date('2026-12-03T06:00:00Z');

let n = 1;
function order(db: Db, over: Partial<NewOrderRow>) {
  return insertOrder(db, {
    channel: 'website',
    number: String(n++),
    lead_id: null,
    customer_name: 'Asha Test',
    phone_raw: '9847012345',
    email: 'asha@example.com',
    address_1: null,
    address_2: null,
    city: 'Kochi',
    state: null,
    postcode: null,
    stage: 'delivered',
    payment_status: 'paid',
    payment_method: null,
    total: 600,
    currency: 'INR',
    history_only: true,
    notes: null,
    placed_at: '2026-12-01T10:00:00Z',
    items: [{ item_id: null, sku: 'OGB', name: 'Original Smoked Beef Jerky', quantity: 2, unit_price: 300, line_total: 600 }],
    ...over,
  });
}

describe('sales', () => {
  test('online and offline revenue, sources, repeat customers; unpaid and cancelled left out', () => {
    const db = openDb(':memory:');
    order(db, {});
    order(db, { total: 300, items: [{ item_id: null, sku: 'FHB', name: 'Flaming Hot', quantity: 1, unit_price: 300, line_total: 300 }] });
    order(db, { placed_at: '2026-11-10T10:00:00Z', email: 'ravi@example.com', phone_raw: '9847099999' });
    order(db, { stage: 'cancelled' });
    order(db, { payment_status: 'pending' });
    // 30 Nov 20:00 UTC is 1 Dec in India.
    order(db, { channel: 'offline_retail', external_source: 'zoho_invoice', external_id: 'zb_1', number: 'INV-1', customer_name: 'Sample Store', email: null, phone_raw: null, total: 2400, payment_status: 'credit', placed_at: '2026-11-30T20:00:00Z', items: [] });
    order(db, { channel: 'whatsapp', number: 'WA-0001', customer_name: 'Test Buyer', email: null, phone_raw: '9876543210', total: 900, placed_at: '2026-10-05T10:00:00Z' });
    order(db, { placed_at: '2025-06-01T10:00:00Z' }); // outside the 12 months

    const s = computeSales(db, NOW);
    assert.equal(s.months.length, 12);
    assert.equal(s.months.at(-1)!.month, '2026-12');
    assert.deepEqual(s.months.at(-1), { month: '2026-12', online: 900, offline: 2400, online_orders: 2, offline_orders: 1 });
    assert.equal(s.totals.all.year.revenue, 600 + 300 + 600 + 2400 + 900);
    assert.equal(s.totals.online.year.orders, 3);
    assert.equal(s.totals.offline.year.revenue, 3300);
    assert.equal(s.totals.online.year.repeat_customers, 1, 'Asha ordered twice');
    assert.equal(s.totals.all.this_month.revenue, 3300);
    assert.equal(s.totals.all.last_month.revenue, 600);
    assert.deepEqual(
      s.sources.map((x) => x.source),
      ['website', 'zoho', 'whatsapp'],
    );
    assert.equal(s.products.online[0].sku, 'OGB');
    assert.equal(s.products.online[0].quantity, 4);
    assert.equal(s.customers.offline[0].name, 'Sample Store');
    assert.equal(s.offline_without_items, 1);
  });

  test('all-orders list filters by online/offline and pages', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 60; i++) order(db, { placed_at: new Date(Date.UTC(2026, 10, 1 + (i % 28))).toISOString() });
    order(db, { channel: 'offline_retail', external_source: 'zoho_invoice', external_id: 'zb_9', number: 'INV-9', customer_name: 'Sample Store', items: [] });
    const all = listAllOrders(db, {});
    assert.equal(all.total, 61);
    assert.equal(all.rows.length, 50);
    assert.equal(listAllOrders(db, { page: 2 }).rows.length, 11);
    const off = listAllOrders(db, { scope: 'offline' });
    assert.equal(off.total, 1);
    assert.equal(off.rows[0].number, 'INV-9');
    assert.equal(listAllOrders(db, { scope: 'online' }).total, 60);
    assert.equal(all.rows.find((r) => r.channel === 'website')!.items, '2× OGB');
    assert.equal(listAllOrders(db, { search: 'Sample' }).total, 1);
  });
});
