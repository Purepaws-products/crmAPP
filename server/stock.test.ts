import { after, before, describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp, stockPage } from './app.ts';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { adjustStock, consume, ensureCatalogue, getItemBySku, onHand, updateItem } from './inventory.ts';
import { createOfflineOrder } from './orders.ts';
import { recentEntries, recordStock, reviewEntry, stockAlerts, stockOverview, stockRows, undoEntry } from './stock.ts';

// All names and numbers below are made up.
const NOW = new Date('2026-12-04T06:00:00Z');
const id = (db: Db, sku: string) => getItemBySku(db, sku)!.id;
const fresh = () => {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  return db;
};
const row = (db: Db, sku: string) => stockRows(db, NOW).find((r) => r.sku === sku)!;
const order = (db: Db, sku: string, quantity: number) =>
  createOfflineOrder(db, {
    channel: 'direct',
    customer_name: 'Test Buyer',
    phone: null,
    email: null,
    address_1: null,
    address_2: null,
    city: null,
    state: null,
    postcode: null,
    payment_status: 'paid',
    notes: null,
    lead_id: null,
    items: [{ item_id: id(db, sku), quantity, unit_price: 300 }],
  });

describe('staff stock entries', () => {
  test('add and remove change stock at once and keep who did it', () => {
    const db = fresh();
    const a = recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'add', quantity: 200, reason: 'received', by: 'Asrid' }, NOW);
    assert.equal(a.change, 200);
    assert.equal(a.entered_by, 'Asrid');
    assert.equal(onHand(db, id(db, 'SHIP-LABEL')), 200);
    const r = recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'remove', quantity: 15, reason: 'wastage', by: 'Asrid' }, NOW);
    assert.equal(r.change, -15);
    assert.equal(onHand(db, id(db, 'SHIP-LABEL')), 185);
    const reasons = db.prepare("SELECT reason FROM stock_movements WHERE ref_type = 'stock_entry' ORDER BY id").all() as { reason: string }[];
    assert.deepEqual(reasons.map((x) => x.reason), ['received', 'wastage']);
  });

  test('removing more than is on record is refused', () => {
    const db = fresh();
    recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'add', quantity: 5, by: 'Asrid' }, NOW);
    assert.throws(() => recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'remove', quantity: 6, by: 'Asrid' }, NOW), /Only 5/);
    assert.equal(onHand(db, id(db, 'SHIP-LABEL')), 5);
  });

  test('combos and blank names are refused', () => {
    const db = fresh();
    assert.throws(() => recordStock(db, { item_id: id(db, 'CMBO_ALL'), mode: 'add', quantity: 1, by: 'Asrid' }, NOW), /Combo/);
    assert.throws(() => recordStock(db, { item_id: id(db, 'OGB'), mode: 'add', quantity: 1, by: '  ' }, NOW), /name/);
  });

  test('a first count is opening stock and is not flagged', () => {
    const db = fresh();
    const c = recordStock(db, { item_id: id(db, 'OGB'), mode: 'count', quantity: 40, by: 'Asrid' }, NOW);
    assert.equal(c.reason, 'opening');
    assert.equal(c.flagged, false);
    assert.equal(onHand(db, id(db, 'OGB')), 40);
  });

  test('a count sets stock to the shelf figure and flags gaps over 10%', () => {
    const db = fresh();
    recordStock(db, { item_id: id(db, 'OGB'), mode: 'count', quantity: 100, by: 'Asrid' }, NOW);
    const small = recordStock(db, { item_id: id(db, 'OGB'), mode: 'count', quantity: 95, by: 'Asrid' }, NOW);
    assert.equal(small.change, -5);
    assert.equal(small.expected, 100);
    assert.equal(small.flagged, false);
    const big = recordStock(db, { item_id: id(db, 'OGB'), mode: 'count', quantity: 70, by: 'Asrid' }, NOW);
    assert.equal(big.change, -25);
    assert.equal(big.flagged, true);
    assert.equal(onHand(db, id(db, 'OGB')), 70);
    const up = recordStock(db, { item_id: id(db, 'OGB'), mode: 'count', quantity: 90, by: 'Asrid' }, NOW);
    assert.equal(up.change, 20);
    assert.equal(up.flagged, true);
    assert.equal(onHand(db, id(db, 'OGB')), 90);

    const gaps = stockAlerts(db, NOW).filter((a) => a.kind === 'count_gap');
    assert.equal(gaps.length, 2);
    reviewEntry(db, big.id, NOW);
    assert.equal(stockAlerts(db, NOW).filter((a) => a.kind === 'count_gap').length, 1);
    assert.equal(stockOverview(db, NOW).to_review, 1);
    assert.equal(row(db, 'OGB').last_count_at, NOW.toISOString());
  });

  test('a count matching the app changes nothing', () => {
    const db = fresh();
    recordStock(db, { item_id: id(db, 'OGB'), mode: 'add', quantity: 10, by: 'Asrid' }, NOW);
    const c = recordStock(db, { item_id: id(db, 'OGB'), mode: 'count', quantity: 10, by: 'Asrid' }, NOW);
    assert.equal(c.change, 0);
    assert.equal(c.flagged, false);
    assert.equal(c.can_undo, false);
  });

  test('undo puts stock back, once, and not after the stock was used', () => {
    const db = fresh();
    const add = recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'add', quantity: 50, by: 'Asrid' }, NOW);
    const rem = recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'remove', quantity: 10, by: 'Asrid' }, NOW);
    assert.equal(rem.can_undo, true);
    const u = undoEntry(db, rem.id, 'Asrid', NOW);
    assert.ok(u.undone_at);
    assert.equal(onHand(db, id(db, 'SHIP-LABEL')), 50);
    undoEntry(db, rem.id, 'Asrid', NOW); // twice is harmless
    assert.equal(onHand(db, id(db, 'SHIP-LABEL')), 50);

    consume(db, id(db, 'SHIP-LABEL'), 1, 'dispatch');
    assert.throws(() => undoEntry(db, add.id, 'Asrid', NOW), /already been used/);
    assert.equal(recentEntries(db, {}, NOW).find((e) => e.id === add.id)!.can_undo, false);

    const later = new Date(NOW.getTime() + 49 * 3_600_000);
    const add2 = recordStock(db, { item_id: id(db, 'OGB'), mode: 'add', quantity: 5, by: 'Asrid' }, NOW);
    assert.throws(() => undoEntry(db, add2.id, 'Asrid', later), /48 hours/);
  });

  test('added stock can carry an expiry date', () => {
    const db = fresh();
    recordStock(db, { item_id: id(db, 'OGB'), mode: 'add', quantity: 5, expires_at: '2027-01-10', by: 'Asrid' }, NOW);
    assert.equal(row(db, 'OGB').next_expiry?.slice(0, 10), '2027-01-10');
  });
});

describe('stock levels and alerts', () => {
  test('New orders reserve stock, combos split into their pouches', () => {
    const db = fresh();
    recordStock(db, { item_id: id(db, 'OGB'), mode: 'add', quantity: 10, by: 'Asrid' }, NOW);
    recordStock(db, { item_id: id(db, 'OGC'), mode: 'add', quantity: 10, by: 'Asrid' }, NOW);
    order(db, 'OGB', 3);
    order(db, 'CMBO_CHKN', 2); // FHC + OGC
    assert.deepEqual([row(db, 'OGB').reserved, row(db, 'OGB').available], [3, 7]);
    assert.deepEqual([row(db, 'OGC').reserved, row(db, 'OGC').available], [2, 8]);
    assert.equal(row(db, 'FHC').available, -2);
    const short = stockAlerts(db, NOW).find((a) => a.sku === 'FHC')!;
    assert.equal(short.kind, 'out_of_stock');
    assert.ok(stockRows(db, NOW).every((r) => !r.sku.startsWith('CMBO')), 'combos hold no stock');
  });

  test('short for orders when New orders need more than is on hand', () => {
    const db = fresh();
    recordStock(db, { item_id: id(db, 'OGB'), mode: 'add', quantity: 2, by: 'Asrid' }, NOW);
    order(db, 'OGB', 5);
    const a = stockAlerts(db, NOW).find((x) => x.sku === 'OGB')!;
    assert.equal(a.kind, 'short_for_orders');
    assert.match(a.message, /3 pcs more/);
  });

  test('low stock uses what is left after New orders', () => {
    const db = fresh();
    recordStock(db, { item_id: id(db, 'OGB'), mode: 'add', quantity: 12, by: 'Asrid' }, NOW);
    updateItem(db, id(db, 'OGB'), { reorder_level: 10 });
    assert.equal(stockAlerts(db, NOW).some((a) => a.sku === 'OGB'), false);
    order(db, 'OGB', 3);
    assert.equal(stockAlerts(db, NOW).find((a) => a.sku === 'OGB')!.kind, 'low_stock');
  });

  test('days left comes from the last 30 days of use', () => {
    const db = fresh();
    const start = new Date(NOW.getTime() - 20 * 86_400_000);
    recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'add', quantity: 100, by: 'Asrid' }, start);
    recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'remove', quantity: 90, reason: 'used', by: 'Asrid' }, NOW);
    // Wastage isn't use.
    recordStock(db, { item_id: id(db, 'SHIP-LABEL'), mode: 'remove', quantity: 1, reason: 'wastage', by: 'Asrid' }, NOW);
    const r = row(db, 'SHIP-LABEL');
    assert.equal(r.daily_use, 3);
    assert.equal(r.days_left, 3);
    assert.equal(stockAlerts(db, NOW).find((a) => a.sku === 'SHIP-LABEL')!.kind, 'runs_out_soon');
  });

  test('items nobody uses or watches do not raise out-of-stock alerts', () => {
    const db = fresh();
    assert.equal(stockAlerts(db, NOW).length, 0);
    updateItem(db, id(db, 'OGB'), { reorder_level: 5 });
    assert.equal(stockAlerts(db, NOW)[0].kind, 'out_of_stock');
  });

  test('expiry alerts still come through', () => {
    const db = fresh();
    adjustStock(db, id(db, 'OGB'), { change: 5, reason: 'opening', note: null, lot_code: 'L1', expires_at: '2026-12-01', unit_cost: null });
    assert.ok(stockAlerts(db, NOW).some((a) => a.kind === 'expired'));
  });
});

describe('stock app API', () => {
  let server: Server;
  let root: string;
  let dir: string;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kj-stock-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><head><title>Kochin Jerky CRM</title></head><body></body></html>');
    server = createApp(fresh(), { staticDir: dir }).listen(0);
    await new Promise((r) => server.once('listening', r));
    root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const send = (method: string, url: string, body?: unknown) =>
    fetch(root + '/api/erp' + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  test('records, lists, undoes and reviews entries', async () => {
    const overview = (await (await send('GET', '/stock')).json()) as { items: { id: number; sku: string }[] };
    const label = overview.items.find((i) => i.sku === 'SHIP-LABEL')!;
    const add = await send('POST', '/stock/entries', { item_id: label.id, mode: 'add', quantity: 100, reason: 'received', by: 'Asrid' });
    assert.equal(add.status, 201);
    const bad = await send('POST', '/stock/entries', { item_id: label.id, mode: 'add', quantity: 5, reason: 'wastage', by: 'Asrid' });
    assert.equal(bad.status, 400, 'wastage is not a reason to add');
    assert.equal((await send('POST', '/stock/entries', { item_id: label.id, mode: 'add', quantity: 0, by: 'Asrid' })).status, 400);
    assert.equal((await send('POST', '/stock/entries', { item_id: label.id, mode: 'add', quantity: 3 })).status, 400, 'name needed');

    const count = (await (await send('POST', '/stock/entries', { item_id: label.id, mode: 'count', quantity: 60, by: 'Asrid' })).json()) as { id: number; flagged: boolean };
    assert.equal(count.flagged, true);
    const flagged = (await (await send('GET', '/stock/entries?flagged=1')).json()) as { id: number }[];
    assert.deepEqual(flagged.map((e) => e.id), [count.id]);
    assert.equal((await send('POST', `/stock/entries/${count.id}/review`)).status, 200);
    const undone = (await (await send('POST', `/stock/entries/${count.id}/undo`, { by: 'Asrid' })).json()) as { undone_at: string | null };
    assert.ok(undone.undone_at);
    const after = (await (await send('GET', '/stock')).json()) as { items: { sku: string; on_hand: number }[]; to_review: number };
    assert.equal(after.items.find((i) => i.sku === 'SHIP-LABEL')!.on_hand, 100);
    assert.equal(after.to_review, 0);
  });

  test('sets and clears the low-stock alert level', async () => {
    const overview = (await (await send('GET', '/stock')).json()) as { items: { id: number; sku: string }[] };
    const ogb = overview.items.find((i) => i.sku === 'OGB')!;
    const set = (await (await send('PUT', `/stock/items/${ogb.id}/level`, { reorder_level: 12 })).json()) as { reorder_level: number; low: boolean };
    assert.equal(set.reorder_level, 12);
    assert.equal(set.low, true);
    const alerts = (await (await send('GET', '/alerts')).json()) as { sku: string; kind: string }[];
    assert.equal(alerts.find((a) => a.sku === 'OGB')!.kind, 'out_of_stock');
    const cleared = (await (await send('PUT', `/stock/items/${ogb.id}/level`, { reorder_level: null })).json()) as { reorder_level: null };
    assert.equal(cleared.reorder_level, null);
  });

  test('/stock serves the page as the KJ Stock home-screen app', async () => {
    const res = await fetch(root + '/stock');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('<title>KJ Stock</title>'));
    assert.ok(html.includes('rel="manifest" href="/stock.webmanifest"'));
    assert.match(await (await fetch(root + '/stock/anything')).text(), /KJ Stock/);
    assert.doesNotMatch(await (await fetch(root + '/orders')).text(), /manifest/);
    assert.equal(stockPage('<head><title>x</title></head>').includes('apple-touch-icon'), true);
  });
});
