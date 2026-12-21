import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import { addAsset, getBrand, saveBrand } from './content.ts';
import { adjustCredits, getFreeCredits, getRun, planVideo } from './content-video.ts';
import { claimNext, expireQueue, failRun, getQueue, makeRunnerKey, queuePlan, queueRun, refFiles, revokeRunnerKey, unqueueRun } from './content-video-auto.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const NOW = new Date('2026-12-21T04:00:00Z'); // 9:30 AM in India
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kj-auto-'));

const box = (type: string, body: Buffer) => {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, body]);
};
function mp4() {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(8000, 16);
  return Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', box('mvhd', mvhd)), box('mdat', Buffer.alloc(64))]);
}

function setup(dir = tmp()) {
  const db = openDb(':memory:');
  const sheet = addAsset(db, dir, PNG, { kind: 'character', label: 'Toro' });
  addAsset(db, dir, PNG, { kind: 'pack', sku: 'FHB' });
  saveBrand(db, { ...getBrand(db), characters: [{ name: 'Toro', look: 'A black clay bull.', personality: '', never_changes: '', refs: [sheet.id] }] });
  return db;
}
const plan = (db: Db, seconds = 16) => planVideo(db, null, { kind: 'ad', idea: 'Toro finds the pack', characters: ['Toro'], sku: 'FHB', seconds, aspect: '9:16' }, NOW);

describe('Auto queue', () => {
  test('shots go one at a time in order, and can be taken back', async () => {
    const db = setup();
    const p = await plan(db);
    assert.equal(queuePlan(db, p.id, NOW), 2);
    const first = claimNext(db, NOW)!;
    assert.equal(first.run.shot_no, 1);
    assert.equal(first.run.status, 'running');
    assert.equal(claimNext(db, later(1))!.run.id, first.run.id, 'the shot being made comes back until it is done');
    assert.match(first.steps.join('\n'), /toro-1\.png/);
    assert.ok(refFiles(db).some((r) => r.name === 'pack-fhb.png'), 'the pack in the last ad shot gets a fixed name too');
    assert.equal(first.prompt, first.run.prompt);
    const second = p.runs[1];
    assert.equal(unqueueRun(db, second.id, NOW).status, 'planned');
    assert.throws(() => unqueueRun(db, second.id, NOW), /not waiting/);
    assert.throws(() => queueRun(db, first.run.id, NOW), /still to make/);
  });

  test('it refuses during Flow peak hours and when free credits are short, without starting the shot', async () => {
    const db = setup();
    const p = await plan(db, 8);
    queuePlan(db, p.id, NOW);
    adjustCredits(db, 45, 'used by hand', NOW);
    assert.throws(() => claimNext(db, later(1)), /Not enough free credits: this shot needs 10 and 5 are left.*Stop/);
    assert.equal(getRun(db, p.runs[0].id)!.status, 'queued');
    assert.equal(getFreeCredits(db, later(1)).left, 5, 'nothing spent by refusing');
    unqueueRun(db, p.runs[0].id, NOW);
    queueRun(db, p.runs[0].id, new Date('2026-12-21T14:30:00Z'));
    assert.throws(() => claimNext(db, new Date('2026-12-21T15:00:00Z')), /pauses free video/);
    assert.equal(getRun(db, p.runs[0].id)!.status, 'queued');
  });

  test('failures: 3 real tries send the shot back to by-hand; pauses and sign-outs do not count', async () => {
    const db = setup();
    const p = await plan(db, 8);
    queuePlan(db, p.id, NOW);
    const id = p.runs[0].id;
    claimNext(db, NOW);
    assert.equal(failRun(db, id, 'peak_pause', NOW).attempts, 0);
    claimNext(db, NOW);
    assert.equal(failRun(db, id, 'login_expired', NOW).status, 'queued');
    for (let i = 1; i <= 3; i++) {
      claimNext(db, NOW);
      const r = failRun(db, id, 'safety_refusal', NOW);
      assert.equal(r.attempts, i);
      assert.equal(r.status, i < 3 ? 'queued' : 'needs_manual');
    }
    assert.throws(() => failRun(db, id, 'other', NOW), /not being made/);
    assert.equal(claimNext(db, NOW), null, 'nothing left to make');
  });

  test('timeouts are worked out when the queue is read: 30 minutes making, 6 hours waiting', async () => {
    const db = setup();
    const p = await plan(db);
    queuePlan(db, p.id, NOW);
    const [a, b] = p.runs;
    claimNext(db, NOW);
    expireQueue(db, later(31));
    assert.equal(getRun(db, a.id)!.status, 'queued');
    assert.equal(getRun(db, a.id)!.fail_reason, 'timed_out');
    assert.equal(getRun(db, a.id)!.attempts, 1);
    const q = getQueue(db, later(6 * 60 + 1));
    assert.equal(getRun(db, b.id)!.status, 'needs_manual', 'waited over 6 hours');
    assert.equal(getRun(db, a.id)!.status, 'queued', 'shot a was re-queued at 31 minutes, so its clock restarted');
    assert.equal(q.shots.length, 1);
  });

  test('reference pictures have fixed names the PC folder and Flow can share', () => {
    const db = setup();
    assert.deepEqual(refFiles(db).map((r) => r.name), ['toro-1.png']);
  });
});

describe('runner key and the PC helper', () => {
  test('only the runner key opens /api/runner; the helper fetches pictures and hands in the clip for the shot being made', async () => {
    const uploads = tmp();
    const db = setup(path.join(uploads, 'content'));
    const server = createApp(db, { requirePasswordForSync: false, uploadsDir: uploads, contentGraph: null, contentCaller: null }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

    assert.equal((await fetch(`${base}/runner/ping`)).status, 401, 'no key made yet');
    const { key } = makeRunnerKey(db);
    assert.ok(key.startsWith('kjr_'));
    assert.equal((await fetch(`${base}/runner/ping`, { headers: { authorization: 'Bearer kjr_wrong' } })).status, 401);
    const auth = { authorization: `Bearer ${key}` };
    assert.equal((await fetch(`${base}/runner/ping`, { headers: auth })).status, 200);
    assert.ok(!JSON.stringify(db.prepare("SELECT value FROM settings WHERE key = 'video_runner_key'").get()).includes(key), 'only a hash is stored');

    const refs = (await (await fetch(`${base}/runner/refs`, { headers: auth })).json()) as { name: string }[];
    assert.deepEqual(refs.map((r) => r.name), ['toro-1.png']);
    const pic = await fetch(`${base}/runner/refs/toro-1.png`, { headers: auth });
    assert.equal(pic.status, 200);
    assert.deepEqual(Buffer.from(await pic.arrayBuffer()), PNG);
    assert.equal((await fetch(`${base}/runner/refs/..%2Fcrm.db`, { headers: auth })).status, 404);

    // No shot being made: the clip is refused and nothing is left on disk.
    const clip = { method: 'POST', headers: { ...auth, 'content-type': 'video/mp4' }, body: mp4() };
    assert.equal((await fetch(`${base}/runner/clip`, clip)).status, 409);
    assert.deepEqual(fs.readdirSync(path.join(uploads, 'content')).filter((f) => f.startsWith('.upload')), []);

    const json = { 'content-type': 'application/json' };
    const p = (await (await fetch(`${base}/content/videos/plan`, { method: 'POST', headers: json, body: JSON.stringify({ kind: 'story', idea: 'Toro wakes up', characters: ['Toro'], seconds: 8 }) })).json()) as any;
    await fetch(`${base}/content/videos/plans/${p.id}/queue`, { method: 'POST' });
    // Started directly, so the test doesn't depend on the clock (the claim refuses in Flow's peak hours; tested above).
    db.prepare("UPDATE content_video_runs SET status = 'running', claimed_at = ? WHERE plan_id = ?").run(new Date().toISOString(), p.id);
    assert.equal(((await (await fetch(`${base}/content/videos/queue`)).json()) as any).current.run.status, 'running');

    const made = await fetch(`${base}/runner/clip`, clip);
    assert.equal(made.status, 201);
    const run = (await made.json()) as any;
    assert.equal(run.status, 'made');
    assert.equal(getFreeCredits(db).used, run.credits, 'the clip is counted against free credits once');
    assert.equal(((await (await fetch(`${base}/content/videos/queue`)).json()) as any).current, null);
    assert.equal(((await (await fetch(`${base}/content/videos/queue`)).json()) as any).shots.length, 0, 'queue empty');

    revokeRunnerKey(db);
    assert.equal((await fetch(`${base}/runner/ping`, { headers: auth })).status, 401, 'a turned-off key stops working');
  });
});
