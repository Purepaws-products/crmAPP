// Synthetic sample data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, trialBalance } from './accounts.ts';
import { autopost, setAutopostFrom } from './acc-autopost.ts';
import { listDocs } from './acc-docs.ts';

test('auto-posting orders and purchases is idempotent and follows changes', () => {
  const db = openDb(':memory:');
  ensureChart(db);
  assert.equal(autopost(db).orders, 0); // nothing until the start date is set
  setAutopostFrom(db, '2026-04-01');
  const t = '2026-11-01T00:00:00Z';
  const order = db.prepare(`INSERT INTO orders (channel, external_source, number, customer_name, stage, payment_status, total, placed_at, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, '${t}', '${t}')`);
  order.run('website', 'woocommerce', '1001', 'Rahul Menon', 'delivered', 'paid', 1250, '2026-11-02T05:00:00Z');
  order.run('website', 'woocommerce', '1002', 'Anu Joseph', 'shipped', 'cod', 899.5, '2026-11-03T05:00:00Z');
  order.run('website', 'woocommerce', '1003', 'Pending Person', 'new', 'pending', 500, '2026-11-03T06:00:00Z');
  order.run('direct', 'zoho_invoice', 'INV-000042', 'Wholesale Buyer Pvt Ltd', 'delivered', 'unpaid', 40000, '2026-11-04T05:00:00Z');
  order.run('website', 'woocommerce', '0999', 'Old Order', 'delivered', 'paid', 700, '2026-03-30T05:00:00Z'); // before books start
  db.prepare(`INSERT INTO items (sku, name, stage, category, unit, purchase_unit, created_at, updated_at) VALUES ('BEEF', 'Beef', 'pre_production', 'meat', 'g', 'kg', '${t}', '${t}'), ('POUCH', 'Pouch', 'packing', 'pouch', 'pcs', 'pcs', '${t}', '${t}')`).run();
  db.prepare(`INSERT INTO suppliers (name, gstin, created_at, updated_at) VALUES ('Kochi Meats', '32ABCDE1234F1Z5', '${t}', '${t}')`).run();
  db.prepare(`INSERT INTO purchases (supplier_id, invoice_ref, purchased_at, total, created_at) VALUES (1, 'KM/88', '2026-11-05', 15500, '${t}')`).run();
  db.prepare('INSERT INTO purchase_lines (purchase_id, item_id, quantity, unit_price, line_total) VALUES (1, 1, 30, 450, 13500), (1, 2, 1000, 2, 2000)').run();

  const id = (k: string) => accountByKey(db, k).id;
  const bal = (k: string) => trialBalance(db, null).find((r) => r.account_id === id(k))?.balance ?? 0;
  const r1 = autopost(db);
  assert.deepEqual([r1.orders, r1.purchases, r1.errors.length], [3, 1, 0]);
  assert.equal(bal('gateway_clearing'), 125000);
  assert.equal(bal('cod_clearing'), 89950);
  assert.equal(bal('receivable'), 4000000);
  assert.equal(bal('sales_online'), -214950);
  assert.equal(bal('purchases_raw'), 1350000);
  assert.equal(bal('purchases_packaging'), 200000);
  assert.equal(listDocs(db, { kind: 'invoice' })[0].number, 'INV-000042');

  const r2 = autopost(db);
  assert.deepEqual([r2.orders, r2.purchases, r2.reversed], [0, 0, 0]);

  // Order cancelled; pending order paid; purchase deleted.
  db.prepare("UPDATE orders SET stage = 'cancelled' WHERE number = '1001'").run();
  db.prepare("UPDATE orders SET payment_status = 'paid' WHERE number = '1003'").run();
  db.prepare('DELETE FROM purchases WHERE id = 1').run();
  const r3 = autopost(db);
  assert.deepEqual([r3.orders, r3.reversed], [1, 2]);
  assert.equal(bal('gateway_clearing'), 50000);
  assert.equal(bal('payable'), 0);
  assert.equal(trialBalance(db, null).reduce((s, r) => s + r.balance, 0), 0);
});

test('moving the start date later takes back earlier bookings', () => {
  const db = openDb(':memory:');
  ensureChart(db);
  const t = '2026-11-01T00:00:00Z';
  db.prepare(`INSERT INTO orders (channel, number, customer_name, stage, payment_status, total, placed_at, created_at, updated_at) VALUES ('website', '1', 'A', 'delivered', 'paid', 100, '2026-05-02T05:00:00Z', '${t}', '${t}')`).run();
  setAutopostFrom(db, '2026-04-01');
  assert.equal(autopost(db).orders, 1);
  setAutopostFrom(db, '2026-06-01');
  assert.equal(autopost(db).reversed, 1);
  assert.equal(trialBalance(db, null).every((r) => r.balance === 0), true);
});
