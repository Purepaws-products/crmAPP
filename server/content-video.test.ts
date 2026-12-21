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
import type { ContentCaller } from './content-ai.ts';
import { adjustCredits, draftRun, getFreeCredits, getPlan, matchFlow, mp4Info, planVideo, pruneDropped, setDropped, sheetFor, sniffVideo, updateRun } from './content-video.ts';
import { chooseModel, fitPlan, flowCredits, freeCredits, inFlowPeak, type LedgerEntry } from '../shared/video.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const NOW = new Date('2026-12-21T04:00:00Z'); // 9:30 in India
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kj-video-'));

const box = (type: string, body: Buffer) => {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, body]);
};
/** A minimal MP4: 720×1280, 8 seconds. */
function mp4(seconds = 8) {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(seconds * 1000, 16);
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(720 * 65536, 76);
  tkhd.writeUInt32BE(1280 * 65536, 80);
  return Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.concat([box('mvhd', mvhd), box('trak', box('tkhd', tkhd))])), box('mdat', Buffer.alloc(64))]);
}

const entry = (at: string, credits: number, over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id: 0,
  kind: 'run',
  model: null,
  resolution: null,
  seconds: null,
  credits,
  run_id: null,
  note: '',
  created_at: at,
  ...over,
});

/** A brand whose Toro has a reference sheet, and a pack shot for FHB. */
function cast(db: Db, dir: string) {
  const sheet = addAsset(db, dir, PNG, { kind: 'character', label: 'Toro' });
  const pack = addAsset(db, dir, PNG, { kind: 'pack', sku: 'FHB' });
  const b = getBrand(db);
  saveBrand(db, {
    ...b,
    characters: [
      { name: 'Toro', look: 'A black clay bull with gold horns.', personality: 'Brave', never_changes: 'Gold horns', refs: [sheet.id] },
      { name: 'Cock', look: 'A red clay rooster.', personality: 'Loud', never_changes: '', refs: [] },
    ],
    video_rules: 'Clay stop-motion look.\nVertical 9:16.',
  });
  return { sheet, pack };
}

describe('free credits', () => {
  test('a window opens with the first spend and lasts 24 hours', () => {
    const es = [entry('2026-12-20T04:40:00Z', 10), entry('2026-12-20T06:00:00Z', 24)];
    const c = freeCredits(es, '2026-12-20T09:00:00Z');
    assert.equal(c.used, 34);
    assert.equal(c.left, 16);
    assert.equal(c.refreshes_at, '2026-12-21T04:40:00.000Z', 'refreshes 24 hours after the first spend (10:10 AM India)');
    assert.equal(c.entries.length, 2);

    // After the window closes, everything is back.
    const next = freeCredits(es, '2026-12-21T05:00:00Z');
    assert.equal(next.used, 0);
    assert.equal(next.refreshes_at, null);

    // A new spend opens a new window; a give-back alone never does.
    const later = freeCredits([...es, entry('2026-12-21T05:30:00Z', 10), entry('2026-12-21T05:40:00Z', -4, { kind: 'adjust' })], '2026-12-21T06:00:00Z');
    assert.equal(later.used, 6);
    assert.equal(later.refreshes_at, '2026-12-22T05:30:00.000Z');
    assert.equal(freeCredits([entry('2026-12-21T05:00:00Z', -5, { kind: 'adjust' })], '2026-12-21T06:00:00Z').used, 0);
  });

  test('costs, model choice, peak hours and fitting shots into what is left', () => {
    assert.equal(flowCredits('veo-3.1-lite', '720p', 8), 10);
    assert.equal(flowCredits('omni-flash-1.2', '720p', 8), 24);
    assert.equal(flowCredits('omni-flash-1.2', '360p', 8), 8);
    assert.deepEqual(chooseModel({ seconds: 5, dialogue: '' }), { model: 'veo-3.1-lite', resolution: '720p', seconds: 6 });
    assert.deepEqual(chooseModel({ seconds: 5, dialogue: 'Fair warning.' }), { model: 'omni-flash-1.2', resolution: '720p', seconds: 5 });
    assert.equal(inFlowPeak('2026-12-21T15:00:00Z'), true, '8:30 PM India');
    assert.equal(inFlowPeak('2026-12-21T04:00:00Z'), false);

    const runs = [
      { id: 1, credits: 10, status: 'made' as const, tier: 'free' as const },
      { id: 2, credits: 10, status: 'planned' as const, tier: 'free' as const },
      { id: 3, credits: 24, status: 'planned' as const, tier: 'free' as const },
      { id: 4, credits: 10, status: 'planned' as const, tier: 'free' as const },
    ];
    const fit = fitPlan(runs, 25, null);
    assert.equal(fit.credits, 44, 'made shots do not count');
    assert.deepEqual(fit.over, [3], 'the shot that does not fit is flagged; a later cheaper one still fits');
    assert.equal(fit.fits, false);
  });

  test('adjusting and matching what Flow says', () => {
    const db = openDb(':memory:');
    adjustCredits(db, 10, 'Failed try', NOW);
    assert.equal(getFreeCredits(db, NOW).left, 40);
    assert.equal(matchFlow(db, 30, NOW).left, 30);
    assert.equal(matchFlow(db, 30, NOW).entries.length, 2, 'no entry when it already matches');
    assert.equal(matchFlow(db, 50, NOW).left, 50);
  });
});

describe('video plans', () => {
  test('without Claude the idea is split into clips that carry the cast, the rules and the sheets', async () => {
    const db = openDb(':memory:');
    const { sheet, pack } = cast(db, tmp());
    const p = await planVideo(db, null, { kind: 'ad', idea: 'Toro tears into Flaming Hot', characters: ['toro'], sku: 'FHB', seconds: 24, aspect: '9:16' }, NOW);
    assert.equal(p.runs.length, 3);
    assert.ok(p.runs.every((r) => r.model === 'veo-3.1-lite' && r.seconds === 8 && r.credits === 10));
    assert.match(p.notes, /Claude is not set up/);
    const r = p.runs[0];
    assert.match(r.prompt, /vertical 9:16/);
    assert.match(r.prompt, /Toro: A black clay bull with gold horns\. Always: Gold horns Match the attached reference sheet exactly\./);
    assert.match(r.prompt, /Clay stop-motion look/);
    assert.match(r.prompt, /No on-screen text/);
    assert.deepEqual(r.refs, [sheet.id]);
    assert.deepEqual(p.runs[2].refs, [pack.id, sheet.id], 'the last ad shot shows the pack');
    assert.equal(r.file_name, `kj-v${p.id}-s1-toro-tears-into-flaming-hot.mp4`);
    assert.deepEqual(p.fit, { credits: 30, left: 50, fits: true, over: [], refreshes_at: null });

    const story = await planVideo(db, null, { kind: 'story', idea: 'A wink', characters: [], sku: null, seconds: 20, aspect: '9:16' }, NOW);
    assert.equal(story.runs.length, 1);
    await assert.rejects(planVideo(db, null, { kind: 'short', idea: 'x y z', characters: ['Nobody'], sku: null, seconds: 8, aspect: '9:16' }), /No character called Nobody/);
  });

  test("Claude's storyboard: speech uses Omni, unknown names are dropped, and never-say words are flagged", async () => {
    const db = openDb(':memory:');
    cast(db, tmp());
    let asked = '';
    const call = (async (_system: string, user: string, schema: { parse: (x: unknown) => unknown }) => {
      asked = user;
      return schema.parse({
        title: 'Protein flex',
        caption: 'The cheapest protein in town.',
        shots: [
          { action: 'Toro flexes on a rattan mat.', seconds: 6, dialogue: '', speaker: null, characters: ['Toro', 'Ghost'], shows_pack: false },
          { action: 'Cock shouts at the camera.', seconds: 5, dialogue: 'Twenty-four grams!', speaker: 'Cock', characters: ['Cock'], shows_pack: true },
        ],
      });
    }) as unknown as ContentCaller;
    const p = await planVideo(db, call, { kind: 'short', idea: 'Protein', characters: ['Toro', 'Cock'], sku: null, seconds: 12, aspect: '9:16' }, NOW);
    assert.match(asked, /Toro: A black clay bull/);
    assert.match(asked, /Clay stop-motion look/);
    assert.deepEqual(p.runs[0].characters, ['Toro']);
    assert.equal(p.runs[1].model, 'omni-flash-1.2');
    assert.equal(p.runs[1].credits, 15);
    assert.match(p.runs[1].prompt, /Cock says: "Twenty-four grams!"/);
    assert.equal(p.runs[1].shows_pack, false, 'no product picked, so no pack');
    assert.ok(p.warnings.some((w) => /cheapest/.test(w)));
  });

  test('editing a shot rebuilds its prompt and cost; drafts are 360p Omni; made shots are locked', async () => {
    const db = openDb(':memory:');
    cast(db, tmp());
    const p = await planVideo(db, null, { kind: 'short', idea: 'A chase', characters: ['Toro'], sku: null, seconds: 8, aspect: '9:16' }, NOW);
    const r = updateRun(db, p.runs[0].id, { action: 'Toro chases Cock round a clay pot.', characters: ['Toro', 'Cock'], model: 'omni-flash-1.2', seconds: 7 }, NOW);
    assert.equal(r.credits, 21);
    assert.match(r.prompt, /Toro chases Cock/);
    assert.match(r.prompt, /Cock: A red clay rooster\./);
    assert.doesNotMatch(r.prompt, /Cock: A red clay rooster\. Match/, 'Cock has no sheet to match');
    assert.equal(updateRun(db, r.id, { model: 'veo-3.1-lite', resolution: '360p' }, NOW).resolution, '720p', 'Veo Lite is 720p only');

    const d = draftRun(db, r.id, NOW);
    assert.equal(d.model, 'omni-flash-1.2');
    assert.equal(d.resolution, '360p');
    assert.equal(d.credits, 8);
    assert.equal(d.draft_of, r.id);
    assert.match(d.file_name, /-s1-draft-/);
    assert.throws(() => draftRun(db, d.id, NOW), /already a draft/);

    const sheet = sheetFor(db, r.id, NOW);
    assert.match(sheet.text, /RUN SHEET: A chase, shot 1 of 1/);
    assert.match(sheet.text, /choose "Veo 3\.1 Lite"/);
    assert.match(sheet.text, /a\. kj-v\d+-s1-ref1-toro\.png \(Toro reference sheet\)/);
    assert.match(sheet.text, /save it as kj-v\d+-s1-a-chase\.mp4/);
    assert.ok(sheet.text.endsWith(`${getPlan(db, p.id)!.runs[0].prompt}\n------`));
  });
});

describe('clips', () => {
  test('MP4 headers give size and length; the first bytes must be a video', () => {
    const dir = tmp();
    const f = path.join(dir, 'a.mp4');
    fs.writeFileSync(f, mp4(8));
    assert.deepEqual(mp4Info(f), { width: 720, height: 1280, duration_s: 8 });
    assert.equal(sniffVideo(mp4()), 'mp4');
    assert.equal(sniffVideo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])), 'webm');
    assert.equal(sniffVideo(PNG), null);
  });

  test('uploading a clip makes the shot, spends its credits once, and replacing it does not count twice', async () => {
    const db = openDb(':memory:');
    const uploads = tmp();
    cast(db, path.join(uploads, 'content'));
    const server = createApp(db, { requirePasswordForSync: false, uploadsDir: uploads, contentGraph: null, contentCaller: null }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/content/videos`;
    const json = { 'content-type': 'application/json' };

    const plan = (await (await fetch(`${api}/plan`, { method: 'POST', headers: json, body: JSON.stringify({ kind: 'short', idea: 'Toro at the beach', characters: ['Toro'], seconds: 16 }) })).json()) as any;
    assert.equal(plan.runs.length, 2);
    const run = plan.runs[0];

    // Not a video, or not what it says: refused, and nothing is spent.
    assert.equal((await fetch(`${api}/runs/${run.id}/upload`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).status, 415);
    assert.equal((await fetch(`${api}/runs/${run.id}/upload`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: PNG })).status, 415);
    assert.equal(((await (await fetch(`${api}/free`)).json()) as any).used, 0);
    assert.deepEqual(fs.readdirSync(path.join(uploads, 'content')).filter((f) => f.startsWith('.upload')), [], 'no temporary files left');

    const up = await fetch(`${api}/runs/${run.id}/upload`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: mp4(8) });
    assert.equal(up.status, 201);
    const made = (await up.json()) as any;
    assert.equal(made.status, 'made');
    const asset = (await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/content/assets?kind=video`)).json()) as any[];
    assert.equal(asset.length, 1);
    assert.deepEqual([asset[0].width, asset[0].height, asset[0].duration_s, asset[0].source], [720, 1280, 8, 'ai']);
    assert.equal(((await (await fetch(`${api}/free`)).json()) as any).used, 10);

    // A better take replaces the clip; the credits are counted once, or set to what it really used.
    await fetch(`${api}/runs/${run.id}/upload`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: mp4(8) });
    assert.equal(((await (await fetch(`${api}/free`)).json()) as any).used, 10);
    await fetch(`${api}/runs/${run.id}/upload?credits=20`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: mp4(8) });
    assert.equal(((await (await fetch(`${api}/free`)).json()) as any).used, 20);
    const videos = (await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/content/assets?kind=video`)).json()) as any[];
    assert.equal(videos.length, 1, 'the replaced clips are gone');

    // The plan's fit now reflects what is left.
    const after = (await (await fetch(`${api}/plans/${plan.id}`)).json()) as any;
    assert.deepEqual([after.fit.credits, after.fit.left], [10, 30]);

    // Made shots can't be edited; a failed try is noted by hand.
    assert.equal((await fetch(`${api}/runs/${run.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ seconds: 4 }) })).status, 409);
    const adj = (await (await fetch(`${api}/free/adjust`, { method: 'POST', headers: json, body: JSON.stringify({ credits: 10, note: 'Blurry try' }) })).json()) as any;
    assert.equal(adj.used, 30);

    // A hand-made vlog goes straight into the library.
    const vlog = await fetch(`${api}/upload?label=Kochi%20vlog`, { method: 'POST', headers: { 'content-type': 'video/quicktime' }, body: mp4(30) });
    assert.equal(vlog.status, 201);
    assert.deepEqual([((await vlog.json()) as any).duration_s], [30]);

    // The image upload can't be used for videos.
    assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/content/assets?kind=video`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).status, 400);
  });

  test('dropped clips are deleted after two weeks; a dropped shot can come back', async () => {
    const db = openDb(':memory:');
    const dir = tmp();
    cast(db, dir);
    const p = await planVideo(db, null, { kind: 'story', idea: 'A wink', characters: [], sku: null, seconds: 8, aspect: '9:16' }, NOW);
    const id = p.runs[0].id;
    const { attachClip } = await import('./content-video.ts');
    const f = path.join(dir, '.upload-test');
    fs.writeFileSync(f, mp4());
    attachClip(db, dir, id, { tmp: f, mime: 'video/mp4', ext: 'mp4', width: 720, height: 1280, duration_s: 8 }, null, NOW);
    setDropped(db, id, true, NOW);
    assert.equal(pruneDropped(db, dir, new Date(NOW.getTime() + 13 * 86_400_000)), 0);
    assert.equal(setDropped(db, id, false, NOW).status, 'made');
    setDropped(db, id, true, NOW);
    assert.equal(pruneDropped(db, dir, new Date(NOW.getTime() + 15 * 86_400_000)), 1);
    assert.equal(getPlan(db, p.id)!.runs[0].asset_id, null);
    assert.equal(setDropped(db, id, false, NOW).status, 'planned', 'with its clip gone it is to make again');
  });
});

test('an upload over the limit is stopped while streaming and leaves nothing behind', async () => {
  const { Readable } = await import('node:stream');
  const { receiveVideo } = await import('./content-video.ts');
  const dir = tmp();
  const big = Buffer.concat([mp4(), Buffer.alloc(4096)]);
  const req = Object.assign(Readable.from([big.subarray(0, 2000), big.subarray(2000)]), { headers: { 'content-type': 'video/mp4' } });
  await assert.rejects(receiveVideo(req as any, dir, 1024), /over 0 MB|over/);
  assert.deepEqual(fs.readdirSync(dir), []);
  const ok = Object.assign(Readable.from([mp4()]), { headers: { 'content-type': 'video/mp4' } });
  const got = await receiveVideo(ok as any, dir, 1024 * 1024);
  assert.equal(got.duration_s, 8);
  assert.ok(fs.existsSync(got.tmp));
});
