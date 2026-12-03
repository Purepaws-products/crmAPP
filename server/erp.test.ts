import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import {
  CATALOGUE,
  adjustStock,
  consume,
  ensureCatalogue,
  getItemBySku,
  getItemDetail,
  inventoryAlerts,
  listItems,
  onHand,
  updateItem,
} from './inventory.ts';
import { createSupplier, recordPurchase } from './purchasing.ts';
import { listBackups, snapshot } from './backup.ts';

const fresh = () => {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  return db;
};
const id = (db: Db, sku: string) => getItemBySku(db, sku)!.id;

describe('catalogue', () => {
  test('loads every item once, with combos mapped and nothing invented', () => {
    const db = fresh();
    ensureCatalogue(db);
    const items = listItems(db);
    assert.equal(items.length, CATALOGUE.length);
    assert.ok(items.every((i) => i.on_hand === 0 && i.unit_cost === 0 && i.reorder_level === null));
    const all = getItemDetail(db, id(db, 'CMBO_ALL'))!;
    assert.deepEqual(all.components.map((c) => c.sku), ['FHB', 'FHC', 'GJB', 'OGB', 'OGC', 'SBB']);
    assert.deepEqual(getItemDetail(db, id(db, 'CMBO_CHKN'))!.components.map((c) => c.sku), ['FHC', 'OGC']);
    assert.equal(getItemBySku(db, 'INSTACURE')!.regulated, true);
    assert.equal(getItemBySku(db, 'OGB')!.shelf_life_days, 180);
    assert.equal(getItemBySku(db, 'GJB')!.pack_grams, 25);
  });

  test('is not re-added after the team deletes or renames items', () => {
    const db = fresh();
    updateItem(db, id(db, 'STICKERS'), { sku: 'STICKER-SHEETS' });
    ensureCatalogue(db);
    assert.equal(getItemBySku(db, 'STICKERS'), null);
  });
});

describe('stock', () => {
  test('a purchase converts purchase units, creates a lot and sets the average cost', () => {
    const db = fresh();
    const s = createSupplier(db, { name: 'Spice Co', contact: null, phone: null, email: null, gstin: null, notes: null });
    const p = recordPurchase(db, {
      supplier_id: s.id,
      invoice_ref: 'INV-1',
      purchased_at: '2026-12-01',
      notes: null,
      lines: [{ item_id: id(db, 'BLACK-PEPPER'), quantity: 2, unit_price: 800, lot_code: 'BP-A', expires_at: '2027-06-01' }],
    });
    assert.equal(p.total, 1600);
    assert.equal(p.lines![0].lot_code, 'BP-A');
    const pepper = getItemDetail(db, id(db, 'BLACK-PEPPER'))!;
    assert.equal(pepper.on_hand, 2000);
    assert.equal(pepper.unit_cost, 0.8);
    assert.equal(pepper.stock_value, 1600);
    assert.equal(pepper.movements[0].reason, 'purchase');

    // A second delivery at a higher price moves the weighted average.
    recordPurchase(db, {
      supplier_id: s.id, invoice_ref: 'INV-2', purchased_at: '2026-12-02', notes: null,
      lines: [{ item_id: pepper.id, quantity: 2, unit_price: 1000, lot_code: null, expires_at: null }],
    });
    const after = getItemDetail(db, pepper.id)!;
    assert.equal(after.on_hand, 4000);
    assert.equal(after.unit_cost, 0.9);
    assert.match(after.lots[1].lot_code, /^BLACK-PEPPER-L\d{4}$/);
  });

  test('consumption is first-expired-first-out and logs a movement per lot', () => {
    const db = fresh();
    const beef = id(db, 'BEEF');
    adjustStock(db, beef, { change: 5000, reason: 'opening', note: null, lot_code: 'LATE', expires_at: '2026-12-20' });
    adjustStock(db, beef, { change: 3000, reason: 'opening', note: null, lot_code: 'EARLY', expires_at: '2026-12-10' });
    const { allocations } = consume(db, beef, 4000, 'production_use');
    assert.deepEqual(allocations.map((a) => [a.lot_code, a.quantity]), [['EARLY', 3000], ['LATE', 1000]]);
    assert.equal(onHand(db, beef), 4000);
    const moves = getItemDetail(db, beef)!.movements;
    const sum = moves.reduce((s, m) => s + m.change, 0);
    assert.equal(sum, 4000, 'the ledger explains the stock on hand');
  });

  test('removing more than exists is refused and changes nothing', () => {
    const db = fresh();
    const sugar = id(db, 'SUGAR');
    adjustStock(db, sugar, { change: 500, reason: 'opening', note: null });
    assert.throws(() => adjustStock(db, sugar, { change: -600, reason: 'wastage', note: 'spilt' }), /Not enough Sugar/);
    assert.equal(onHand(db, sugar), 500);
    assert.equal(getItemDetail(db, sugar)!.movements.length, 1);
  });

  test('wastage can come from a chosen lot', () => {
    const db = fresh();
    const pouch = id(db, 'POUCH-50');
    adjustStock(db, pouch, { change: 100, reason: 'opening', note: null, lot_code: 'A' });
    adjustStock(db, pouch, { change: 100, reason: 'opening', note: null, lot_code: 'B' });
    const b = getItemDetail(db, pouch)!.lots.find((l) => l.lot_code === 'B')!;
    adjustStock(db, pouch, { change: -10, reason: 'wastage', note: 'torn', lot_id: b.id });
    const lots = getItemDetail(db, pouch)!.lots;
    assert.equal(lots.find((l) => l.lot_code === 'A')!.quantity_remaining, 100);
    assert.equal(lots.find((l) => l.lot_code === 'B')!.quantity_remaining, 90);
  });

  test('combos hold no stock; they show how many can be made', () => {
    const db = fresh();
    assert.throws(() => adjustStock(db, id(db, 'CMBO_CHKN'), { change: 5, reason: 'opening', note: null }), /Combo/);
    adjustStock(db, id(db, 'OGC'), { change: 7, reason: 'opening', note: null });
    adjustStock(db, id(db, 'FHC'), { change: 3, reason: 'opening', note: null });
    assert.equal(listItems(db, { stage: 'finished' }).find((i) => i.sku === 'CMBO_CHKN')!.buildable, 3);
  });

  test("the base unit can't change while there is stock", () => {
    const db = fresh();
    const beef = id(db, 'BEEF');
    adjustStock(db, beef, { change: 10, reason: 'opening', note: null });
    assert.throws(() => updateItem(db, beef, { unit: 'kg' }), /base unit/);
  });
});

describe('alerts', () => {
  test('flags out of stock, low stock, expired and expiring lots', () => {
    const db = fresh();
    const now = new Date('2026-12-03T06:00:00Z');
    updateItem(db, id(db, 'O2-ABSORBER'), { reorder_level: 200 });
    updateItem(db, id(db, 'POUCH-25'), { reorder_level: 100 });
    adjustStock(db, id(db, 'POUCH-25'), { change: 80, reason: 'opening', note: null });
    adjustStock(db, id(db, 'CHICKEN'), { change: 1000, reason: 'opening', note: null, lot_code: 'C1', expires_at: '2026-12-01' });
    adjustStock(db, id(db, 'BEEF'), { change: 1000, reason: 'opening', note: null, lot_code: 'B1', expires_at: '2026-12-08' });
    adjustStock(db, id(db, 'SOY-SAUCE'), { change: 1000, reason: 'opening', note: null, lot_code: 'S1', expires_at: '2027-06-01' });
    const alerts = inventoryAlerts(db, now);
    assert.deepEqual(
      alerts.map((a) => [a.kind, a.sku]),
      [['out_of_stock', 'O2-ABSORBER'], ['expired', 'CHICKEN'], ['low_stock', 'POUCH-25'], ['expiring', 'BEEF']],
    );
    assert.equal(alerts[3].message, 'Lot B1 expires in 4 days');
  });
});

describe('backups', () => {
  test('snapshots are written next to the database and pruned', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-bk-'));
    const file = path.join(dir, 'crm.db');
    const db = openDb(file);
    try {
      snapshot(db, file, 'manual');
      const list = listBackups(file);
      assert.equal(list.length, 1);
      assert.match(list[0].name, /^crm-.*-manual\.db$/);
      const copy = openDb(path.join(dir, 'backups', list[0].name));
      assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM items').get());
      copy.close();
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ERP API', () => {
  let server: Server;
  let base: string;
  before(async () => {
    server = createApp(fresh()).listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/erp`;
  });
  after(() => server.close());
  const send = (method: string, url: string, body?: unknown) =>
    fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  test('lists items by stage', async () => {
    const res = await fetch(`${base}/items?stage=packing`);
    const items = (await res.json()) as { stage: string }[];
    assert.equal(res.status, 200);
    assert.ok(items.length > 0 && items.every((i) => i.stage === 'packing'));
  });

  test('creates an item, rejects a duplicate SKU, and validates input', async () => {
    const item = { sku: 'mango-chilli', name: 'Mango chilli powder', stage: 'pre_production', category: 'spice', unit: 'g', purchase_unit: 'kg', purchase_factor: 1000, reorder_level: '' };
    const created = await send('POST', '/items', item);
    assert.equal(created.status, 201);
    assert.equal(((await created.json()) as { sku: string }).sku, 'MANGO-CHILLI');
    assert.equal((await send('POST', '/items', item)).status, 409);
    assert.equal((await send('POST', '/items', { ...item, sku: 'bad sku!' })).status, 400);
  });

  test('records a supplier and a purchase, then adjusts stock', async () => {
    const sup = (await (await send('POST', '/suppliers', { name: 'Packaging Hub', email: '' })).json()) as { id: number };
    const items = (await (await fetch(`${base}/items?stage=post_production`)).json()) as { id: number; sku: string }[];
    const pillow = items.find((i) => i.sku === 'PILLOW-5X7')!;
    const res = await send('POST', '/purchases', {
      supplier_id: sup.id, invoice_ref: 'PH-77', purchased_at: '2026-12-02', notes: '',
      lines: [{ item_id: pillow.id, quantity: 1000, unit_price: 1.5, lot_code: '', expires_at: '' }],
    });
    assert.equal(res.status, 201);
    const adj = await send('POST', `/items/${pillow.id}/adjust`, { change: -20, reason: 'wastage', note: 'Seal failed' });
    const detail = (await adj.json()) as { on_hand: number; stock_value: number };
    assert.equal(detail.on_hand, 980);
    assert.equal(detail.stock_value, 1470);
    assert.equal((await send('DELETE', `/suppliers/${sup.id}`)).status, 409);
  });

  test('backups are unavailable for an in-memory database', async () => {
    assert.deepEqual(await (await fetch(`${base}/backups`)).json(), []);
    assert.equal((await send('POST', '/backups')).status, 400);
  });
});

describe('bills', () => {
  let server: Server;
  let base: string;
  let dir: string;
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
  const PDF = Buffer.from('%PDF-1.7\n' + 'x'.repeat(100));
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-bills-'));
    server = createApp(fresh(), { uploadsDir: dir }).listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/erp`;
  });
  after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const upload = (body: Buffer, type = 'image/jpeg', name = 'bill.jpg') =>
    fetch(`${base}/bills`, { method: 'POST', headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name) }, body });

  test('uploads a photo and a PDF, attaches them to a purchase and serves them back', async () => {
    const a = (await (await upload(JPEG)).json()) as { id: number; mime: string; purchase_id: null };
    const b = (await (await upload(PDF, 'application/pdf', 'invoice 12.pdf')).json()) as { id: number; mime: string };
    assert.equal(a.mime, 'image/jpeg');
    assert.equal(b.mime, 'application/pdf');
    const items = (await (await fetch(`${base}/items?stage=packing`)).json()) as { id: number }[];
    const res = await fetch(`${base}/purchases`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        supplier_id: null, invoice_ref: null, purchased_at: '2026-12-02', notes: null, bill_ids: [a.id, b.id],
        lines: [{ item_id: items[0].id, quantity: 10, unit_price: 5, lot_code: null, expires_at: null }],
      }),
    });
    const p = (await res.json()) as { id: number; bills: { id: number }[]; bill_count: number };
    assert.equal(res.status, 201);
    assert.deepEqual(p.bills.map((x) => x.id), [a.id, b.id]);
    const file = await fetch(`${base}/bills/${a.id}`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), JPEG);
    // A bill can't be claimed by a second purchase.
    const again = await fetch(`${base}/purchases/${p.id}/bills`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bill_ids: [a.id] }) });
    assert.equal(again.status, 400);
  });

  test('rejects files that are not images or PDFs, whatever the browser claims', async () => {
    const res = await upload(Buffer.from('<html><script>alert(1)</script></html>'), 'image/jpeg', 'x.jpg');
    assert.equal(res.status, 415);
    assert.equal(fs.readdirSync(path.join(dir, 'bills')).length, 2);
  });

  test('deleting a bill removes the file', async () => {
    const c = (await (await upload(JPEG)).json()) as { id: number };
    assert.equal((await fetch(`${base}/bills/${c.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(`${base}/bills/${c.id}`)).status, 404);
    assert.equal(fs.readdirSync(path.join(dir, 'bills')).length, 2);
  });
});
