import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb, setSetting, type Db } from './db.ts';
import { createApp } from './app.ts';
import { ensureCatalogue } from './inventory.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { goLive } from './orders.ts';
import { abandonedCarts, failedPayments, queueRecoveryMessages, recoveryReport, saveShopEvent, sendRecoveryEmails, shopToken } from './recovery.ts';
import { funnelReport } from './funnel.ts';
import { guardSender, suppress } from './suppression.ts';
import type { EmailConfig } from './email.ts';

const NOW = new Date('2026-12-10T08:00:00Z'); // 1.30 pm in India
const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
const cfg = { publicUrl: 'https://crm.example', shopUrl: 'https://shop.example', brand: 'Test', address: 'Kochi', timezone: 'Asia/Kolkata', sendHours: [9, 19] } as unknown as EmailConfig;

function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  goLive(db, new Date('2026-12-01T00:00:00Z'));
  return db;
}
// All names, phones and numbers are made up.
const failed = (): WooOrderFull => ({
  id: 901, number: '901', status: 'failed', total: '600', date_created_gmt: '2026-12-10T06:00:00',
  billing: { first_name: 'Test', last_name: 'Buyer', email: 'f@example.com', phone: '9000000011' }, line_items: [],
});
const visit = (db: Db, session: string, events: object[], when = at(-3)) => {
  for (const e of events) assert.ok(saveShopEvent(db, { session, ...e }, when));
};
const contact = { kind: 'contact', consent: true, name: 'Asha', phone: '9000000012', email: 'c@example.com' };

describe('Unpaid and unfinished orders', () => {
  test('a failed payment is found once, until they order again', () => {
    const db = setup();
    importWooOrders(db, [failed()], NOW);
    assert.equal(failedPayments(db, NOW).length, 1);
    importWooOrders(db, [{ ...failed(), id: 902, number: '902', status: 'processing', date_paid_gmt: '2026-12-10T07:00:00', date_created_gmt: '2026-12-10T07:00:00' }], NOW);
    assert.equal(failedPayments(db, NOW).length, 0);
  });

  test('a cart is followed up only with consent and without a purchase', () => {
    const db = setup();
    visit(db, 'session-aaaa', [{ kind: 'checkout', value: 700 }, contact]);
    visit(db, 'session-bbbb', [{ kind: 'contact', consent: false, phone: '9000000013' }]);
    visit(db, 'session-cccc', [{ ...contact, phone: '9000000014', email: 'd@example.com' }, { kind: 'purchase', order_ref: 55 }]);
    assert.deepEqual(abandonedCarts(db, NOW).map((c) => [c.ref, c.value]), [['session-aaaa', 700]]);
    visit(db, 'session-aaaa', [{ kind: 'contact', consent: false }]);
    assert.equal(abandonedCarts(db, NOW).length, 0);
  });

  test('WhatsApp reminders wait for the switch, send once, and keep daytime hours', () => {
    const db = setup();
    visit(db, 'session-aaaa', [contact]);
    assert.equal(queueRecoveryMessages(db, NOW), 0);
    setSetting(db, 'wa_auto_cart_reminder', '1');
    assert.equal(queueRecoveryMessages(db, new Date('2026-12-10T20:00:00Z')), 0); // 1.30 am
    assert.equal(queueRecoveryMessages(db, NOW), 1);
    assert.equal(queueRecoveryMessages(db, at(1)), 0);
  });

  test('email reminder once, never to a suppressed address, and an order after it is counted', async () => {
    const db = setup();
    visit(db, 'session-aaaa', [contact]);
    setSetting(db, 'recovery_email', '1');
    const to: string[] = [];
    const send = async (m: { to: string }) => (to.push(m.to), { id: '1' });
    assert.equal(await sendRecoveryEmails(db, cfg, send, 's', NOW), 1);
    assert.equal(await sendRecoveryEmails(db, cfg, send, 's', at(1)), 0);
    importWooOrders(db, [{ ...failed(), id: 903, number: '903', status: 'processing', date_paid_gmt: '2026-12-10T09:00:00', date_created_gmt: '2026-12-10T09:00:00', billing: { email: 'c@example.com', phone: '9000000012' } }], at(2));
    assert.deepEqual(recoveryReport(db, at(3)).rows[1], { kind: 'cart', reminded: 1, ordered: 1, value: 600 });
    suppress(db, 'c@example.com', 'complaint');
    await assert.rejects(guardSender(db, send)({ to: 'C@example.com', subject: 's', html: '', text: '' }), /Not sent/);
    assert.deepEqual(to, ['c@example.com']);
  });

  test('the funnel counts each visit once per step and checks the order was paid', () => {
    const db = setup();
    importWooOrders(db, [{ ...failed(), id: 904, number: '904', status: 'processing', date_paid_gmt: '2026-12-10T07:00:00' }], NOW);
    visit(db, 'session-1111', [{ kind: 'view', product: 'Jerky' }, { kind: 'view', product: 'Jerky' }]);
    visit(db, 'session-2222', [{ kind: 'view', product: 'Jerky' }, { kind: 'cart', product: 'Jerky' }]);
    visit(db, 'session-3333', [{ kind: 'checkout' }, { kind: 'purchase', order_ref: 904 }]);
    const f = funnelReport(db, 30, NOW);
    assert.deepEqual(f.steps.map((s) => s.visits), [3, 2, 1, 1, 1]);
    assert.deepEqual(f.products[0], { product: 'Jerky', viewed: 2, carted: 1, cart_rate: 50 });
  });

  test('HTTP: the store posts with the secret address and nothing else is accepted', async () => {
    const db = setup();
    const server = createApp(db, { auth: { password: 'pw', secret: 'sec' } }).listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/shop/`;
    const post = (token: string, body: object) => fetch(base + token, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      assert.equal((await post(shopToken('sec'), { session: 'session-zzzz', kind: 'view' })).status, 204);
      assert.equal((await post('wrong', { session: 'session-zzzz', kind: 'view' })).status, 404);
      assert.equal((await post(shopToken('sec'), { session: 'x', kind: 'view' })).status, 400);
    } finally {
      server.close();
    }
  });
});
