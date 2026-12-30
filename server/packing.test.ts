import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { adjustStock, ensureCatalogue, getItemBySku } from './inventory.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { getOrder, moveOrder, shipOrder } from './orders.ts';
import { packingList, setPacked } from './packing.ts';
import { flavourOf, meatOf, packingSummary, packingText } from '../shared/packing.ts';

// All names, phones and numbers below are made up.
const NOW = new Date('2026-12-25T06:00:00Z');
let wooId = 5000;
function sell(db: Db, items: [string, number, string?][], over: Partial<WooOrderFull> = {}) {
  const id = wooId++;
  importWooOrders(db, [{
    id, number: String(id), status: 'processing', currency: 'INR', total: '600', date_created_gmt: '2026-12-24T10:00:00', payment_method: 'razorpay', transaction_id: `p${id}`,
    billing: { first_name: 'Sample', email: `s${id}@example.com`, phone: '98470 00000', city: 'Kochi' }, shipping: {}, meta_data: [],
    line_items: items.map(([sku, quantity, name]) => ({ sku, name: name ?? sku, quantity, price: 300, total: String(300 * quantity) })), ...over,
  } as WooOrderFull], NOW);
  return (db.prepare('SELECT id FROM orders WHERE external_id = ?').get(id) as { id: number }).id;
}
function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  return db;
}
const stock = (db: Db, sku: string, n: number) => adjustStock(db, getItemBySku(db, sku)!.id, { change: n, reason: 'opening', note: null, lot_code: `${sku}1`, expires_at: '2027-05-01', unit_cost: 50 });
const totals = (db: Db, o = {}) => Object.fromEntries(packingSummary(packingList(db), o).groups.flatMap((g) => g.rows.map((r) => [r.sku || r.name, r.quantity])));

describe('packing list', () => {
  test('names: meat and flavour from the catalogue and from loose names', () => {
    assert.deepEqual(['Flaming Hot Beef Jerky', 'Ghost Jerky (Beef)', 'Original Smoked Chicken Jerky 50g', 'Beef Jerky', 'Sticker'].map((n) => [meatOf(n), flavourOf(n)]), [
      ['Beef', 'Flaming Hot'], ['Beef', 'Ghost'], ['Chicken', 'Original Smoked'], ['Beef', 'Beef Jerky'], ['Other', 'Sticker'],
    ]);
  });

  test('adds up every order, with combos as the packs inside them', () => {
    const db = setup();
    sell(db, [['FHB', 2], ['OGC', 1]]);
    sell(db, [['CMBO_BEEF', 2], ['FHB', 1]]);
    const s = packingSummary(packingList(db));
    assert.deepEqual(totals(db), { FHB: 5, OGB: 2, SBB: 2, OGC: 1 });
    assert.deepEqual(s.groups.map((g) => [g.meat, g.quantity]), [['Beef', 9], ['Chicken', 1]]);
    assert.equal(s.groups[0].rows[0].from_combo, 2);
    assert.equal(s.groups[0].rows[0].orders, 2);
    assert.equal(s.packs, 10);
    assert.equal(s.grams, 500);
    // The list and the orders under it always agree.
    assert.equal(s.todo.flatMap((o) => o.lines).reduce((n, l) => n + l.quantity, 0), s.packs);
  });

  test('nothing is dropped quietly: unknown products, combos with no contents, orders with no items', () => {
    const db = setup();
    sell(db, [['NEW-1', 3, 'Hot Honey Chicken Jerky 50g'], ['FHB', 1]]);
    db.prepare("DELETE FROM bundle_components WHERE bundle_id = (SELECT id FROM items WHERE sku = 'CMBO_ALL')").run();
    sell(db, [['CMBO_ALL', 2, 'Ultimate Jerky Pack']]);
    const bare = sell(db, [['FHB', 1]]);
    db.prepare('DELETE FROM order_items WHERE order_id = ?').run(bare);
    const s = packingSummary(packingList(db));
    const rows = s.groups.flatMap((g) => g.rows);
    assert.deepEqual(rows.find((r) => r.sku === 'NEW-1') && [rows.find((r) => r.sku === 'NEW-1')!.meat, rows.find((r) => r.sku === 'NEW-1')!.flavour, rows.find((r) => r.sku === 'NEW-1')!.problem], ['Chicken', 'Hot Honey', 'not_in_inventory']);
    assert.equal(rows.find((r) => r.sku === 'CMBO_ALL')!.problem, 'empty_combo');
    assert.equal(s.packs, 6);
    assert.deepEqual(s.empty.map((o) => o.id), [bare]);
  });

  test('payment pending is left out until asked for; shipped and cancelled never count', () => {
    const db = setup();
    sell(db, [['FHB', 1]]);
    sell(db, [['FHB', 4]], { status: 'on-hold', transaction_id: '' } as Partial<WooOrderFull>);
    const gone = sell(db, [['FHB', 9]]);
    shipOrder(db, gone, { source: 'app', courier: 'shiprocket' });
    assert.deepEqual(totals(db), { FHB: 1 });
    assert.equal(packingSummary(packingList(db)).unpaid, 1);
    assert.deepEqual(totals(db, { withUnpaid: true }), { FHB: 5 });
    assert.deepEqual(totals(db, { scope: 'offline' }), {});
  });

  test('what to make: stock minus the packs already boxed', () => {
    const db = setup();
    const first = sell(db, [['FHB', 4]]);
    sell(db, [['FHB', 5], ['SBB', 2]]);
    const row = (sku: string) => packingSummary(packingList(db)).groups.flatMap((g) => g.rows).find((r) => r.sku === sku)!;
    assert.equal(row('FHB').make, null, 'no stock counted anywhere: say nothing');
    stock(db, 'FHB', 6);
    assert.deepEqual([row('FHB').have, row('FHB').make, row('SBB').make], [6, 3, 2]);
    setPacked(db, [first], true, NOW);
    assert.deepEqual([row('FHB').quantity, row('FHB').have, row('FHB').make], [5, 2, 3], 'the four boxed packs are still on record until they ship');
    assert.equal(packingSummary(packingList(db), { scope: 'online' }).groups[0].rows[0].make, null);
  });

  test('packed orders move to Packing, leave the totals, and come back when their items change', () => {
    const db = setup();
    const id = sell(db, [['FHB', 2]]);
    const lead = getOrder(db, id)!;
    setPacked(db, [id], true, NOW);
    assert.deepEqual(totals(db), {});
    assert.equal(getOrder(db, id)!.stage, 'packing');
    assert.equal(getOrder(db, id)!.packed, true);
    assert.deepEqual(getOrder(db, id)!.notifications.slice(lead.notifications.length).map((n) => n.event), ['order_packing']);
    db.prepare('UPDATE order_items SET quantity = 3 WHERE order_id = ?').run(id);
    const back = packingList(db).orders[0];
    assert.deepEqual([back.packed_at, back.changed], [null, true]);
    assert.deepEqual(totals(db), { FHB: 3 });
    setPacked(db, [id], true, NOW);
    setPacked(db, [id], false, NOW);
    assert.deepEqual([packingList(db).orders[0].packed_at, packingList(db).orders[0].changed], [null, false]);
  });

  test('all or none, and an order sent back to New has to be packed again', () => {
    const db = setup();
    const a = sell(db, [['FHB', 1]]);
    const b = sell(db, [['FHB', 1]]);
    shipOrder(db, b, { source: 'app', courier: 'shiprocket' });
    assert.throws(() => setPacked(db, [a, b], true, NOW), /already shipped/);
    assert.equal(packingList(db).orders[0].packed_at, null);
    setPacked(db, [a], true, NOW);
    shipOrder(db, a, { source: 'app', courier: 'shiprocket' });
    moveOrder(db, a, 'new', 'app');
    const o = packingList(db).orders.find((x) => x.id === a)!;
    assert.deepEqual([o.packed_at, o.changed], [null, false]);
  });

  test('text for WhatsApp', () => {
    const db = setup();
    sell(db, [['FHB', 2], ['OGC', 1]]);
    stock(db, 'FHB', 1);
    assert.equal(packingText(packingSummary(packingList(db)), '25 Dec'), 'Packing list, 25 Dec\n3 packs for 1 order\n\nBeef: 2\n2 x Flaming Hot 50g (make 1)\n\nChicken: 1\n1 x Original Smoked 50g (make 1)');
  });
});
