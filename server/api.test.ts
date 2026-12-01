import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb } from './db.ts';
import { createApp } from './app.ts';
import { seedDatabase } from './seed.ts';

let server: Server;
let base: string;

before(async () => {
  const db = openDb(':memory:');
  seedDatabase(db, { count: 40 });
  server = createApp(db).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(() => server.close());

const json = (method: string, body?: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const newLead = {
  first_name: 'Test',
  last_name: 'Person',
  email: 'test@example.com',
  company: 'Example Co',
  source: 'website',
  value: 5000,
  owner: 'Alex Morgan',
};

describe('leads API', () => {
  test('lists seeded leads', async () => {
    const res = await fetch(`${base}/leads`);
    assert.equal(res.status, 200);
    const leads = await res.json() as any;
    assert.equal(leads.length, 40);
  });

  test('filters by stage', async () => {
    const leads = await (await fetch(`${base}/leads?stage=won`)).json() as any;
    assert.ok(leads.every((l: { stage: string }) => l.stage === 'won'));
  });

  test('rejects an unknown sort column', async () => {
    const res = await fetch(`${base}/leads?sort=password`);
    assert.equal(res.status, 400);
  });

  test('creates, updates, logs activity and deletes a lead', async () => {
    const created = await fetch(`${base}/leads`, json('POST', newLead));
    assert.equal(created.status, 201);
    const lead = await created.json() as any;
    assert.equal(lead.stage, 'new');

    const patched = await (await fetch(`${base}/leads/${lead.id}`, json('PATCH', { stage: 'won' }))).json() as any;
    assert.equal(patched.stage, 'won');
    assert.ok(patched.closed_at, 'closed_at set when won');

    const note = await fetch(`${base}/leads/${lead.id}/activities`, json('POST', { type: 'note', description: 'Hi' }));
    assert.equal(note.status, 201);

    const detail = await (await fetch(`${base}/leads/${lead.id}`)).json() as any;
    const types = detail.activities.map((a: { type: string }) => a.type);
    assert.ok(types.includes('created'));
    assert.ok(types.includes('stage_change'));
    assert.ok(types.includes('note'));

    assert.equal((await fetch(`${base}/leads/${lead.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(`${base}/leads/${lead.id}`)).status, 404);
  });

  test('validates input', async () => {
    const res = await fetch(`${base}/leads`, json('POST', { ...newLead, email: 'nope' }));
    assert.equal(res.status, 400);
    const body = await res.json() as any;
    assert.ok(body.details.fieldErrors.email);
  });
});

describe('analytics API', () => {
  test('returns consistent totals', async () => {
    const a = await (await fetch(`${base}/analytics`)).json() as any;
    const stageSum = a.byStage.reduce((s: number, x: { count: number }) => s + x.count, 0);
    assert.equal(stageSum, a.totals.leads);
    assert.equal(a.monthly.length, 12);
  });
});
