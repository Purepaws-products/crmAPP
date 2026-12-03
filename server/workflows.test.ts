import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import { createLead } from './repository.ts';
import { renderEmail, SendError, unsubscribeToken, type EmailConfig, type OutgoingEmail, type Sender } from './email.ts';
import {
  createWorkflow,
  DEFAULT_WORKFLOWS,
  ensureDefaultWorkflows,
  getWorkflowDetail,
  listWorkflows,
  runWorkflows,
  setWorkflowStatus,
} from './workflows.ts';

const DAY = 86_400_000;
const NOW = new Date('2026-06-15T05:00:00Z'); // 10:30 in Kochi, inside sending hours
const at = (days: number) => new Date(NOW.getTime() + days * DAY);
const SECRET = 'test-secret';

const cfg: EmailConfig = {
  apiKey: 're_test',
  from: 'Kochin Jerky Co. <hello@example.com>',
  publicUrl: 'https://crm.example.com',
  shopUrl: 'https://shop.example.com/store/',
  dailyLimit: 90,
  timezone: 'Asia/Kolkata',
  sendHours: [9, 19],
  address: 'Kochi, Kerala',
  brand: 'Kochin Jerky Co.',
  pauseMs: 0,
};

function fakeSender() {
  const sent: OutgoingEmail[] = [];
  let fail: SendError | null = null;
  const sender: Sender = async (msg) => {
    if (fail) throw fail;
    sent.push(msg);
    return { id: `email_${sent.length}` };
  };
  return { sent, sender, failWith: (e: SendError | null) => (fail = e) };
}

function addLead(db: Db, email: string, opts: { createdDaysAgo?: number; lastOrderDaysAgo?: number; stage?: string; first?: string } = {}) {
  const lead = createLead(db, {
    first_name: opts.first ?? 'Asha',
    last_name: 'Menon',
    email,
    phone: null,
    company: 'Individual',
    title: null,
    source: 'online_store',
    stage: 'new',
    value: 0,
    owner: 'Unassigned',
    notes: null,
    expected_close_date: null,
  });
  const created = at(-(opts.createdDaysAgo ?? 200)).toISOString();
  const lastOrder = opts.lastOrderDaysAgo == null ? null : at(-opts.lastOrderDaysAgo).toISOString();
  db.prepare('UPDATE leads SET created_at = ?, last_order_at = ?, orders_count = ?, stage = ?, closed_at = ? WHERE id = ?').run(
    created,
    lastOrder,
    lastOrder ? 1 : 0,
    opts.stage ?? (lastOrder ? 'won' : 'new'),
    lastOrder,
    lead.id,
  );
  return lead.id;
}

const steps = [
  { delay_days: 0, subject: 'We miss you', body: 'Hi {{first_name}},\n\nCome back soon.', button_label: 'Shop' },
  { delay_days: 7, subject: 'Second note', body: 'Hi {{first_name}},\n\nStill here.', button_label: null },
];

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
});

describe('workflow runs', () => {
  test('enrols only matching people, then sends each email on schedule', async () => {
    const quiet = addLead(db, 'quiet@example.com', { lastOrderDaysAgo: 90 });
    addLead(db, 'recent@example.com', { lastOrderDaysAgo: 10 }); // ordered recently
    addLead(db, 'never@example.com', { createdDaysAgo: 90 }); // not a customer
    addLead(db, 'lost@example.com', { lastOrderDaysAgo: 90, stage: 'lost' });
    const optedOut = addLead(db, 'optout@example.com', { lastOrderDaysAgo: 90 });
    db.prepare('UPDATE leads SET email_opt_out_at = ? WHERE id = ?').run(at(-1).toISOString(), optedOut);

    const wf = createWorkflow(db, { name: 'Win back', description: null, audience: 'customers', inactive_days: 60, steps });
    assert.equal(wf.status, 'paused', 'new workflows start paused');
    assert.equal(getWorkflowDetail(db, wf.id, NOW)!.stats.waiting, 1);

    const { sent, sender } = fakeSender();
    let r = await runWorkflows(db, cfg, sender, SECRET, { now: NOW });
    assert.equal(r.enrolled, 0, 'paused workflows enrol nobody');
    assert.equal(sent.length, 0);

    setWorkflowStatus(db, wf.id, 'active');
    r = await runWorkflows(db, cfg, sender, SECRET, { now: NOW });
    assert.equal(r.enrolled, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'quiet@example.com');
    assert.equal(sent[0].subject, 'We miss you');
    assert.match(sent[0].text, /Hi Asha,/);
    assert.match(sent[0].headers!['List-Unsubscribe'], new RegExp(`/unsubscribe\\?t=${quiet}\\.`));
    assert.equal(sent[0].idempotencyKey, 'crm-enrollment-1-email-0');

    r = await runWorkflows(db, cfg, sender, SECRET, { now: at(1) });
    assert.equal(sent.length, 1, 'second email waits 7 days');

    r = await runWorkflows(db, cfg, sender, SECRET, { now: at(7) });
    assert.equal(sent.length, 2);
    const detail = getWorkflowDetail(db, wf.id, at(7))!;
    assert.equal(detail.enrollments[0].status, 'completed');
    assert.equal(detail.stats.sent, 2);

    r = await runWorkflows(db, cfg, sender, SECRET, { now: at(30) });
    assert.equal(r.enrolled, 0, 'does not re-enrol until they order and go quiet again');
  });

  test('stops the sequence when the person orders again', async () => {
    const id = addLead(db, 'back@example.com', { lastOrderDaysAgo: 90 });
    const wf = createWorkflow(db, { name: 'Win back', description: null, audience: 'customers', inactive_days: 60, steps });
    setWorkflowStatus(db, wf.id, 'active');
    const { sent, sender } = fakeSender();
    await runWorkflows(db, cfg, sender, SECRET, { now: NOW });
    db.prepare('UPDATE leads SET last_order_at = ? WHERE id = ?').run(at(3).toISOString(), id); // store sync saw a new order

    const r = await runWorkflows(db, cfg, sender, SECRET, { now: at(7) });
    assert.equal(r.stopped, 1);
    assert.equal(sent.length, 1, 'no further emails');
    const d = getWorkflowDetail(db, wf.id, at(7))!;
    assert.equal(d.enrollments[0].status, 'ordered');
    assert.equal(d.stats.ordered, 1);
  });

  test('sends nothing outside sending hours and respects the daily limit', async () => {
    for (let i = 0; i < 5; i++) addLead(db, `c${i}@example.com`, { lastOrderDaysAgo: 90 });
    const wf = createWorkflow(db, { name: 'Win back', description: null, audience: 'customers', inactive_days: 60, steps });
    setWorkflowStatus(db, wf.id, 'active');
    const { sent, sender } = fakeSender();

    const night = new Date('2026-06-14T18:30:00Z'); // midnight in Kochi, the night before
    let r = await runWorkflows(db, cfg, sender, SECRET, { now: night });
    assert.equal(r.enrolled, 5);
    assert.equal(sent.length, 0);
    assert.match(r.note ?? '', /Outside sending hours/);

    r = await runWorkflows(db, { ...cfg, dailyLimit: 3 }, sender, SECRET, { now: NOW });
    assert.equal(sent.length, 3);
    r = await runWorkflows(db, { ...cfg, dailyLimit: 3 }, sender, SECRET, { now: at(0.1) });
    assert.equal(sent.length, 3, 'limit reached for the day');
    assert.match(r.note ?? '', /Daily limit/);
    await runWorkflows(db, { ...cfg, dailyLimit: 3 }, sender, SECRET, { now: at(1.05) });
    assert.equal(sent.length, 5, 'the rest go out the next day');
  });

  test('a bad address fails one person; an account problem pauses without failing anyone', async () => {
    addLead(db, 'bad@example.com', { lastOrderDaysAgo: 90 });
    const wf = createWorkflow(db, { name: 'Win back', description: null, audience: 'customers', inactive_days: 60, steps });
    setWorkflowStatus(db, wf.id, 'active');
    const fake = fakeSender();

    fake.failWith(new SendError('Domain not verified', true, true));
    let r = await runWorkflows(db, cfg, fake.sender, SECRET, { now: NOW });
    assert.match(r.note ?? '', /Domain not verified/);
    assert.equal(getWorkflowDetail(db, wf.id, NOW)!.enrollments[0].status, 'active', 'retried later');

    fake.failWith(new SendError('Invalid `to` field', false));
    r = await runWorkflows(db, cfg, fake.sender, SECRET, { now: NOW });
    assert.equal(r.failed, 1);
    const d = getWorkflowDetail(db, wf.id, NOW)!;
    assert.equal(d.enrollments[0].status, 'failed');
    assert.equal(d.sends[0].status, 'failed');
  });

  test('one sequence at a time per person', async () => {
    addLead(db, 'both@example.com', { lastOrderDaysAgo: 90 });
    const a = createWorkflow(db, { name: 'A', description: null, audience: 'customers', inactive_days: 60, steps });
    const b = createWorkflow(db, { name: 'B', description: null, audience: 'everyone', inactive_days: 30, steps });
    setWorkflowStatus(db, a.id, 'active');
    setWorkflowStatus(db, b.id, 'active');
    const r = await runWorkflows(db, cfg, fakeSender().sender, SECRET, { now: NOW });
    assert.equal(r.enrolled, 1);
  });
});

describe('ready-made workflows', () => {
  test('are added once, paused', () => {
    ensureDefaultWorkflows(db);
    ensureDefaultWorkflows(db);
    const all = listWorkflows(db);
    assert.equal(all.length, DEFAULT_WORKFLOWS.length);
    assert.ok(all.every((w) => w.status === 'paused' && w.steps.length >= 3));
  });
});

describe('email template', () => {
  test('escapes content, falls back to "there" and always has an unsubscribe link', () => {
    const { subject, html, text } = renderEmail(cfg, {
      subject: 'Hello <b>',
      body: 'Hi {{first_name}},\n\nTry <script>x</script> & more.',
      buttonLabel: 'Shop',
      firstName: 'there',
      buttonUrl: 'https://shop.example.com/store/?utm_source=crm',
      unsubscribeUrl: 'https://crm.example.com/unsubscribe?t=1.abc',
    });
    assert.equal(subject, 'Hello <b>');
    assert.match(html, /Hi there,/);
    assert.ok(!html.includes('<script>'));
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /unsubscribe\?t=1\.abc/);
    assert.match(text, /Unsubscribe: https:\/\/crm\.example\.com\/unsubscribe/);
  });
});

describe('HTTP', () => {
  const servers: Server[] = [];
  after(() => servers.forEach((s) => s.close()));

  async function start(email: EmailConfig | null) {
    const server = createApp(db, { auth: { password: 'pw', secret: SECRET }, email, emailSender: fakeSender().sender }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = await fetch(`${root}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'pw' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const call = (path: string, method = 'GET', body?: unknown) =>
      fetch(`${root}/api${path}`, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { root, call };
  }

  test('unsubscribe link asks first, then opts the person out of every sequence', async () => {
    const id = addLead(db, 'u@example.com', { lastOrderDaysAgo: 90 });
    const wf = createWorkflow(db, { name: 'Win back', description: null, audience: 'customers', inactive_days: 60, steps });
    setWorkflowStatus(db, wf.id, 'active');
    await runWorkflows(db, cfg, fakeSender().sender, SECRET, { now: NOW });
    const { root } = await start(cfg);
    const token = unsubscribeToken(id, SECRET);

    const page = await fetch(`${root}/unsubscribe?t=${token}`);
    assert.match(await page.text(), /Unsubscribe from our emails\?/);
    assert.equal((db.prepare('SELECT email_opt_out_at FROM leads WHERE id = ?').get(id) as { email_opt_out_at: string | null }).email_opt_out_at, null, 'viewing alone changes nothing');

    const bad = await fetch(`${root}/unsubscribe?t=${id}.forged`, { method: 'POST' });
    assert.equal(bad.status, 400);

    const done = await fetch(`${root}/unsubscribe?t=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(done.status, 200);
    assert.match(await done.text(), /You're unsubscribed/);
    assert.equal(getWorkflowDetail(db, wf.id)!.enrollments[0].status, 'unsubscribed');
  });

  test('workflows can be written without Resend, but not switched on', async () => {
    const { call } = await start(null);
    const created = await call('/workflows', 'POST', { name: 'Test', audience: 'leads', inactive_days: 14, steps });
    assert.equal(created.status, 201);
    const { id } = (await created.json()) as { id: number };

    assert.equal((await call('/workflows', 'POST', { name: '', audience: 'leads', inactive_days: 0, steps: [] })).status, 400);

    const preview = await call('/email/preview', 'POST', { step: steps[0], workflow_id: id });
    assert.equal(preview.status, 200);
    assert.match(((await preview.json()) as { html: string }).html, /Hi Asha,/);

    const on = await call(`/workflows/${id}/status`, 'POST', { status: 'active' });
    assert.equal(on.status, 400);
    assert.match(((await on.json()) as { error: string }).error, /RESEND_API_KEY/);

    const status = (await (await call('/email/status')).json()) as { configured: boolean };
    assert.equal(status.configured, false);
  });

  test('with Resend connected a workflow can be switched on and tested', async () => {
    const { call } = await start(cfg);
    const created = (await (await call('/workflows', 'POST', { name: 'Test', audience: 'leads', inactive_days: 14, steps })).json()) as { id: number };
    assert.equal((await call(`/workflows/${created.id}/status`, 'POST', { status: 'active' })).status, 200);
    assert.equal((await call(`/workflows/${created.id}/test`, 'POST', { position: 0, to: 'team@example.com' })).status, 200);
    const detail = (await (await call(`/workflows/${created.id}`)).json()) as { sends: { status: string; subject: string }[] };
    assert.equal(detail.sends[0].status, 'test');
    assert.equal(detail.sends[0].subject, '[Test] We miss you');
  });
});
