import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { getOrder } from './orders.ts';
import { createApp } from './app.ts';

// All names, phones, pincodes and AWBs below are made up.
const PASSWORD = 'a-long-test-password';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

function sell(db: ReturnType<typeof openDb>) {
  const at = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19);
  importWooOrders(db, [{
    id: 501, number: '501', status: 'processing', currency: 'INR', total: '600', date_created_gmt: at, payment_method: 'razorpay', transaction_id: 'p501',
    billing: { first_name: 'Anu', last_name: 'Varghese', email: 'anu@example.com', phone: '98470 11111', city: 'Kochi', postcode: '682030' },
    shipping: { first_name: 'Anu', last_name: 'Varghese', address_1: '1 Sample Road', city: 'Kochi', postcode: '682030', state: 'KL' },
    meta_data: [], line_items: [{ sku: 'FHB', name: 'Flaming Hot', quantity: 1, price: 600, total: '600' }],
  } as WooOrderFull], new Date());
  return (db.prepare("SELECT id FROM orders WHERE external_id = '501' OR external_id = 501").get() as { id: number }).id;
}

const serve = (app: ReturnType<typeof createApp>) => {
  const server = app.listen(0);
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
};

test('the connector is off without a long enough password', async () => {
  for (const connectorPassword of [null, 'short']) {
    const { server, url } = serve(createApp(openDb(':memory:'), { metaEnv: {}, connectorPassword }));
    try {
      const res = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 404);
    } finally {
      server.close();
    }
  }
});

test('sign in, read reports and add a tracking number', async () => {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  const orderId = sell(db);
  const { server, url } = serve(createApp(db, { metaEnv: {}, connectorPassword: PASSWORD, publicUrl: null }));
  try {
    const refused = await fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get('www-authenticate')!, /resource_metadata=".+\/\.well-known\/oauth-protected-resource\/mcp"/);

    const register = (uri: string) => fetch(`${url}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [uri] }) });
    assert.equal((await register('https://evil.example.com/cb')).status, 400);
    const { client_id } = (await (await register(CALLBACK)).json()) as { client_id: string };

    const verifier = crypto.randomBytes(32).toString('base64url');
    const ask = { client_id, redirect_uri: CALLBACK, response_type: 'code', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'xyz' };
    assert.equal((await fetch(`${url}/oauth/authorize?${new URLSearchParams({ ...ask, redirect_uri: 'https://claude.com/api/mcp/auth_callback' })}`)).status, 400);
    assert.equal((await fetch(`${url}/oauth/authorize?${new URLSearchParams(ask)}`)).status, 200);
    const signIn = (password: string) => fetch(`${url}/oauth/authorize`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...ask, password }) });
    assert.equal((await signIn('wrong')).status, 401);
    const back = new URL((await signIn(PASSWORD)).headers.get('location')!);
    assert.equal(back.searchParams.get('state'), 'xyz');

    const token = (body: Record<string, string>) => fetch(`${url}/oauth/token`, { method: 'POST', body: new URLSearchParams(body) });
    const grant = { grant_type: 'authorization_code', code: back.searchParams.get('code')!, client_id, redirect_uri: CALLBACK, code_verifier: verifier };
    const first = (await (await token(grant)).json()) as { access_token: string; refresh_token: string };
    assert.equal((await token(grant)).status, 400, 'a code works once');
    const renew = { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id };
    const next = (await (await token(renew)).json()) as { access_token: string };
    assert.equal((await token(renew)).status, 400, 'a refresh token works once');

    let id = 0;
    const rpc = async (method: string, params?: unknown) => {
      const res = await fetch(`${url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${next.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      return ((await res.json()) as { result: any }).result;
    };
    assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).protocolVersion, '2025-06-18');
    const { tools } = await rpc('tools/list');
    const call = async (name: string, args: unknown = {}) => {
      const out = await rpc('tools/call', { name, arguments: args });
      assert.ok(!out.isError, `${name}: ${out.content[0].text}`);
      return { text: out.content[0].text as string, data: JSON.parse(out.content[0].text) };
    };
    for (const t of tools.filter((t: any) => t.annotations.readOnlyHint)) {
      const { text } = await call(t.name);
      assert.doesNotMatch(text, /98470|anu@example\.com|Sample Road/, `${t.name} must not return contact details`);
    }
    assert.equal((await call('sales_report')).data.products[0].name, 'Flaming Hot');

    const { data } = await call('add_tracking_numbers', { parcels: [{ awb: 'D12345678', awb_clear: true, name: 'Anu Varghese', pincode: '682030' }] });
    assert.equal(data.saved.length, 1);
    assert.match(data.saved[0].message, /Tracking number:\nD12345678\n\nTrack it here: https:\/\/www\.dtdc\.com\/track-your-shipment\//);
    const order = getOrder(db, orderId)!;
    assert.equal(order.awb, 'D12345678');
    assert.equal(order.stage, 'shipped');

    const again = await call('assign_tracking_number', { picks: [{ order_id: orderId, tracking_number: 'D87654321' }] });
    assert.equal(again.data.results[0].saved, false);
  } finally {
    server.close();
  }
});
