// Synthetic sample data only. Also exercises the /api/accounts routes end to end.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb } from './db.ts';
import { createApp } from './app.ts';
import { accountByKey } from './accounts.ts';

let server: Server;
let base = '';
let dir = '';
const db = openDb(':memory:');

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-exp-'));
  server = createApp(db, { uploadsDir: dir, auth: { secret: 'test-secret' } }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/accounts`;
});
after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (p: string, method = 'GET', body?: unknown) => {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as any };
};

test('expense with a receipt, then void', async () => {
  const exp = await call('/expenses', 'POST', {
    date: '2026-11-15', account_id: accountByKey(db, 'misc_expense').id, paid_from_id: accountByKey(db, 'cash').id,
    amount: 118000, tax: 18000, description: 'Weighing scale calibration',
  });
  assert.equal(exp.status, 201, JSON.stringify(exp.body));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const up = await fetch(`${base}/expenses/${exp.body.id}/attachments?name=receipt.png`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: png });
  assert.equal(up.status, 201);
  const bad = await fetch(`${base}/expenses/${exp.body.id}/attachments`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'not a file' });
  assert.equal(bad.status, 415);
  const list = await call('/expenses');
  assert.equal(list.body[0].attachments.length, 1);
  const file = await fetch(`${base}/attachments/${list.body[0].attachments[0].id}/file`);
  assert.equal(file.status, 200);
  const v = await call(`/expenses/${exp.body.id}/void`, 'POST');
  assert.equal(v.body.void, true);
  const tb = await call('/trial-balance');
  assert.ok(tb.body.every((r: { balance: number }) => r.balance === 0));
});
