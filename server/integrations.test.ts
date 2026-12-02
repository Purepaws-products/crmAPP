import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, type Db } from './db.ts';
import { createApp, type AppOptions } from './app.ts';
import type { Fetcher, WooCustomer, WooOrder } from './woocommerce.ts';

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function start(opts: AppOptions, db: Db = openDb(':memory:')) {
  const server = createApp(db, opts).listen(0);
  servers.push(server);
  await new Promise((r) => server.once('listening', r));
  return { db, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api` };
}

const post = (body: unknown, cookie?: string) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(body),
});

describe('team password', () => {
  test('blocks the API until signed in', async () => {
    const { base } = await start({ auth: { password: 'correct horse', secret: 'test-secret' } });

    assert.equal((await fetch(`${base}/health`)).status, 200, 'health stays public');
    assert.equal((await fetch(`${base}/leads`)).status, 401);
    const me = (await (await fetch(`${base}/auth/me`)).json()) as { required: boolean; authenticated: boolean };
    assert.deepEqual(me, { required: true, authenticated: false });

    assert.equal((await fetch(`${base}/auth/login`, post({ password: 'wrong' }))).status, 401);

    const ok = await fetch(`${base}/auth/login`, post({ password: 'correct horse' }));
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await fetch(`${base}/leads`, { headers: { cookie } })).status, 200);

    // A forged cookie is rejected.
    const forged = cookie.replace(/\.[^.]+$/, '.AAAA');
    assert.equal((await fetch(`${base}/leads`, { headers: { cookie: forged } })).status, 401);
  });
});

// ---------- fake WooCommerce store ----------

const customers: WooCustomer[] = [
  {
    id: 1,
    email: 'Anu@Example.com',
    first_name: 'Anu',
    last_name: 'Varghese',
    date_created_gmt: '2026-03-01T10:00:00',
    billing: { phone: '+91 98470 00001', company: '' },
  },
  { id: 2, email: 'no.orders@example.com', first_name: 'Rahul', last_name: 'Nair', date_created_gmt: '2026-05-01T10:00:00' },
];

let orders: WooOrder[] = [
  { id: 101, number: '101', status: 'completed', currency: 'INR', total: '1200.00', customer_id: 1, date_created_gmt: '2026-03-02T10:00:00', billing: { email: 'anu@example.com' } },
  { id: 102, number: '102', status: 'processing', currency: 'INR', total: '800.00', customer_id: 1, date_created_gmt: '2026-06-02T10:00:00', billing: { email: 'anu@example.com' } },
  { id: 103, number: '103', status: 'cancelled', currency: 'INR', total: '500.00', customer_id: 1, date_created_gmt: '2026-06-03T10:00:00', billing: { email: 'anu@example.com' } },
  // Guest checkout: no customer account.
  { id: 104, number: '104', status: 'completed', currency: 'INR', total: '650.00', customer_id: 0, date_created_gmt: '2026-07-01T10:00:00', billing: { email: 'guest@example.com', first_name: 'Meera', last_name: 'Pillai', phone: '+91 98470 00002', company: 'Pillai Stores' } },
];

const fakeStore: Fetcher = async (path) => ({
  items: path.startsWith('customers') ? customers : orders,
  totalPages: 1,
});

const woo = { url: 'https://shop.example', key: 'ck', secret: 'cs', defaultOwner: 'Unassigned' };

describe('WooCommerce sync', () => {
  test('refuses to import customer data while the app has no password', async () => {
    const { base } = await start({ auth: { secret: 's' }, woo, wooFetcher: fakeStore, requirePasswordForSync: true });
    const res = await fetch(`${base}/integrations/woocommerce/sync`, { method: 'POST' });
    assert.equal(res.status, 403);
  });

  test('imports customers and orders, idempotently', async () => {
    const { base, db } = await start({ auth: { secret: 's' }, woo, wooFetcher: fakeStore, requirePasswordForSync: false });

    const sync = async () => {
      const res = await fetch(`${base}/integrations/woocommerce/sync`, { method: 'POST' });
      assert.equal(res.status, 200);
      return (await res.json()) as { last: { ok: boolean; created: number; message: string } };
    };

    const first = await sync();
    assert.ok(first.last.ok, first.last.message);
    assert.equal(first.last.created, 3, 'two registered customers + one guest');

    type Row = { email: string; stage: string; value: number; orders_count: number; source: string; company: string };
    const rows = () => db.prepare('SELECT email, stage, value, orders_count, source, company FROM leads ORDER BY email').all() as Row[];
    const byEmail = Object.fromEntries(rows().map((r) => [r.email, r]));

    assert.equal(byEmail['anu@example.com'].stage, 'won');
    assert.equal(byEmail['anu@example.com'].value, 2000, 'completed + processing, not cancelled');
    assert.equal(byEmail['anu@example.com'].orders_count, 2);
    assert.equal(byEmail['anu@example.com'].source, 'online_store');
    assert.equal(byEmail['guest@example.com'].stage, 'won');
    assert.equal(byEmail['guest@example.com'].company, 'Pillai Stores');
    assert.equal(byEmail['no.orders@example.com'].stage, 'new');

    // Store currency is picked up for display.
    const meta = (await (await fetch(`${base}/meta`)).json()) as { currency: string };
    assert.equal(meta.currency, 'INR');

    // Someone edits a lead in the CRM; a later sync must not undo it or duplicate anything.
    db.prepare("UPDATE leads SET owner = 'Asrid', notes = 'VIP' WHERE email = 'anu@example.com'").run();
    orders = [...orders, { id: 105, number: '105', status: 'completed', currency: 'INR', total: '300.00', customer_id: 1, date_created_gmt: '2026-08-01T10:00:00', billing: { email: 'anu@example.com' } }];

    const second = await sync();
    assert.equal(second.last.created, 0);
    assert.equal(rows().length, 3);
    const anu = db.prepare("SELECT owner, notes, value, orders_count FROM leads WHERE email = 'anu@example.com'").get() as { owner: string; notes: string; value: number; orders_count: number };
    assert.equal(anu.owner, 'Asrid');
    assert.equal(anu.notes, 'VIP');
    assert.equal(anu.value, 2300);
    assert.equal(anu.orders_count, 3);

    const orderActivities = db.prepare("SELECT COUNT(*) AS n FROM activities WHERE type = 'order'").get() as { n: number };
    assert.equal(orderActivities.n, 5, 'one timeline entry per order, no duplicates');
  });
});
