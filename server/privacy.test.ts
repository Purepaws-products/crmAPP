import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { goLive } from './orders.ts';
import { syncWooCommerce, type Fetcher } from './woocommerce.ts';
import { erasePerson, exportPerson, previewErase } from './privacy.ts';
import { isSuppressed } from './suppression.ts';
import { applyResendEvent, validSignature } from './resend-hook.ts';

const NOW = new Date('2026-12-10T08:00:00Z');
// All names and numbers are made up.
const order = (): WooOrderFull => ({
  id: 7, number: '7', status: 'completed', total: '500', date_created_gmt: '2026-12-01T06:00:00', date_paid_gmt: '2026-12-01T06:00:00',
  billing: { first_name: 'Test', last_name: 'Person', email: 'gone@example.com', phone: '9000000021', address_1: '1 Test Road' }, line_items: [],
});
const store: Fetcher = async (path) => ({ items: path.startsWith('orders') ? [order()] : [], totalPages: 1 });

describe('Customer data requests', () => {
  test('export gathers it, erasing removes who they are, and a store sync keeps it that way', async () => {
    const db = openDb(':memory:');
    ensureCatalogue(db);
    goLive(db, new Date('2026-11-01T00:00:00Z'));
    await syncWooCommerce(db, store, 'Owner');
    const lead = db.prepare('SELECT id FROM leads').get() as { id: number };

    const data = exportPerson(db, { lead_id: lead.id });
    assert.equal(data.orders.length, 1);
    assert.deepEqual(previewErase(db, { phone: '90000 00021' }).emails, ['gone@example.com']);

    erasePerson(db, { lead_id: lead.id }, null);
    const left = () => JSON.stringify([db.prepare('SELECT * FROM leads').all(), db.prepare('SELECT * FROM orders').all(), db.prepare('SELECT * FROM activities').all()]);
    assert.doesNotMatch(left(), /gone@example|9000000021|Test Road|Test Person/);
    assert.equal((db.prepare('SELECT total FROM orders').get() as { total: number }).total, 500);
    assert.ok(isSuppressed(db, 'gone@example.com'));

    await syncWooCommerce(db, store, 'Owner');
    await syncWooCommerce(db, store, 'Owner');
    assert.doesNotMatch(left(), /gone@example|9000000021|Test Road/);
    assert.equal((db.prepare('SELECT COUNT(*) n FROM leads').get() as { n: number }).n, 1); // the sync reuses the erased row
  });

  test('an order still on its way blocks erasing', () => {
    const db = openDb(':memory:');
    goLive(db, new Date('2026-11-01T00:00:00Z'));
    importWooOrders(db, [{ ...order(), status: 'processing' }], NOW);
    assert.throws(() => erasePerson(db, { email: 'gone@example.com' }, null), /still on its way/);
  });

  test('only a signed, permanent bounce or a complaint stops email', () => {
    const secret = `whsec_${Buffer.from('test-key').toString('base64')}`;
    const body = Buffer.from('{}');
    const ts = String(NOW.getTime() / 1000);
    const sig = `v1,${crypto.createHmac('sha256', 'test-key').update(`msg_1.${ts}.{}`).digest('base64')}`;
    assert.ok(validSignature(secret, 'msg_1', ts, body, sig, NOW));
    assert.ok(!validSignature(secret, 'msg_2', ts, body, sig, NOW));
    const db = openDb(':memory:');
    applyResendEvent(db, { type: 'email.bounced', data: { to: ['soft@example.com'], bounce: { type: 'Transient' } } });
    applyResendEvent(db, { type: 'email.bounced', data: { to: ['hard@example.com'], bounce: { type: 'Permanent' } } });
    assert.deepEqual([isSuppressed(db, 'soft@example.com'), isSuppressed(db, 'hard@example.com')], [false, true]);
  });
});
