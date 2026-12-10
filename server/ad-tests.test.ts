import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import { metaAdsConfigFromEnv, type MetaPost } from './meta-ads.ts';
import { addVariant, createInMeta, createTest, getTest, listActions, pauseVariant, runAutopilot, setAutopilot, startTest, stopTest, targeting, updateTest } from './ad-tests.ts';
import type { AdTest, AdTestInput, AdVariantInput } from '../shared/ad-tests.ts';

const cfg = metaAdsConfigFromEnv({ META_ADS_TOKEN: 't', META_AD_ACCOUNT_ID: 'act_1' }).cfg!;
// 5 Dec 2026, 11:30 in India.
const NOW = new Date('2026-12-05T06:00:00Z');

const settings = (over: Partial<AdTestInput> = {}): AdTestInput => ({
  name: 'Xmas creatives',
  daily_budget: 150,
  days: 7,
  start_date: '2026-12-05',
  age_min: 22,
  age_max: 55,
  locations: [{ key: '1736', type: 'region', name: 'Kerala' }, { key: '2295', type: 'city', name: 'Bengaluru, Karnataka' }],
  optimize_for: 'PURCHASE',
  page_id: 'page1',
  instagram_id: 'ig1',
  pixel_id: 'px1',
  link: 'https://shop.example/jerky',
  coupon_code: 'xmas20',
  ...over,
});
const creative = (label: string, over: Partial<AdVariantInput> = {}): AdVariantInput => ({
  label,
  source: 'image',
  image_hash: `hash-${label}`,
  image_url: null,
  post_id: null,
  primary_text: 'Real jerky',
  headline: '20% off',
  description: null,
  link: null,
  ...over,
});

/** A fake Meta that hands out ids and remembers every call; `fail` makes one path refuse once. */
function fakeMeta() {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let n = 0;
  let fail: string | null = null;
  const post: MetaPost = async (path, body) => {
    calls.push({ path, body });
    if (fail && path.endsWith(fail)) {
      fail = null;
      throw new Error('(#100) Invalid parameter');
    }
    if (/\/(campaigns|adsets|adcreatives|ads)$/.test(path)) return { id: `${path.split('/').pop()}-${++n}` };
    return { success: true };
  };
  return { calls, post, failNext: (p: string) => (fail = p) };
}

function draft(db: Db, variants = 2, over: Partial<AdTestInput> = {}) {
  const id = createTest(db, settings(over));
  for (let i = 1; i <= variants; i++) addVariant(db, id, creative(`C${i}`));
  return id;
}

const spend = (db: Db, adId: string, date: string, amount: number, atc = 0) =>
  db.prepare("INSERT INTO ad_daily (platform, ad_id, date, spend, add_to_cart) VALUES ('meta', ?, ?, ?, ?)").run(adId, date, amount, atc);

describe('creative tests: drafts', () => {
  test('keeps budgets within limits', () => {
    const db = openDb(':memory:');
    assert.throws(() => createTest(db, settings({ daily_budget: 50 })), /at least ₹100/);
    assert.throws(() => createTest(db, settings({ locations: [] })), /place/);
    assert.throws(() => createTest(db, settings({ age_min: 50, age_max: 30 })), /youngest/i);
    const id = createTest(db, settings({ daily_budget: 2000 }));
    addVariant(db, id, creative('A'));
    addVariant(db, id, creative('B'));
    assert.throws(() => addVariant(db, id, creative('C')), /₹6000 a day/, 'three at ₹2000 is over the ₹5000 cap');
    assert.throws(() => addVariant(db, createTest(db, settings()), creative('D', { image_hash: null })), /Upload the image/);
    assert.throws(() => updateTest(db, id, settings({ daily_budget: 3000 })), /₹6000/);
  });

  test('targets only the chosen ages and places', () => {
    const t = targeting(settings());
    assert.deepEqual(t.geo_locations.regions, [{ key: '1736' }]);
    assert.deepEqual(t.geo_locations.cities, [{ key: '2295', radius: 25, distance_unit: 'kilometer' }]);
    assert.equal(t.targeting_automation.advantage_audience, 0);
  });
});

describe('creative tests: in Meta', () => {
  test('creates everything paused, one ad set per creative, and can resume after an error', async () => {
    const db = openDb(':memory:');
    const id = draft(db);
    const meta = fakeMeta();
    await assert.rejects(createInMeta(db, cfg, meta.post, draft(db, 1)), /at least two/);
    await assert.rejects(createInMeta(db, cfg, meta.post, draft(db, 2, { pixel_id: '' })), /no pixel/);

    meta.failNext('/adcreatives');
    await assert.rejects(createInMeta(db, cfg, meta.post, id, NOW), /Meta refused the creative "C1"/);
    let t = getTest(db, id)!;
    assert.equal(t.status, 'draft');
    assert.match(t.error!, /Invalid parameter/);
    assert.ok(t.campaign_id, 'the campaign made before the error is kept');

    t = await createInMeta(db, cfg, meta.post, id, NOW);
    assert.equal(t.status, 'created');
    assert.equal(t.error, null);
    assert.equal(t.end_date, '2026-12-11');
    const made = (p: string) => meta.calls.filter((c) => c.path === `act_1/${p}`);
    assert.equal(made('campaigns').length, 1, 'the campaign is not made twice');
    assert.equal(made('adsets').length, 2, 'one ad set per creative, not made twice');
    assert.equal(made('ads').length, 2);
    assert.equal(made('campaigns')[0].body.status, 'PAUSED', 'nothing spends until Start');
    const adset = made('adsets')[0].body;
    assert.equal(adset.daily_budget, 15000, 'paise');
    assert.deepEqual(adset.promoted_object, { pixel_id: 'px1', custom_event_type: 'PURCHASE' });
    assert.equal(adset.end_time, '2026-12-11T23:59:00+0530');
    const cr = made('adcreatives').at(-1)!.body as { url_tags: string; object_story_spec: { instagram_user_id: string; link_data: { link: string; image_hash: string } } };
    assert.match(cr.url_tags, /utm_content=\{\{ad\.id\}\}/);
    assert.equal(cr.object_story_spec.instagram_user_id, 'ig1');
    assert.equal(cr.object_story_spec.link_data.image_hash, 'hash-C2');
    assert.ok(t.variants.every((v) => v.adset_id && v.creative_id && v.ad_id));
    assert.equal((db.prepare('SELECT code FROM ad_coupons WHERE campaign_id = ?').get(t.campaign_id) as { code: string }).code, 'xmas20');
    await assert.rejects(createInMeta(db, cfg, meta.post, id, NOW), /Already created/);
    assert.throws(() => addVariant(db, id, creative('Late')), /already in Meta/);
  });

  test('uses a page post as it is', async () => {
    const db = openDb(':memory:');
    const id = createTest(db, settings({ coupon_code: null }));
    addVariant(db, id, creative('Post', { source: 'page_post', image_hash: null, post_id: '111_222' }));
    addVariant(db, id, creative('Photo'));
    const meta = fakeMeta();
    await createInMeta(db, cfg, meta.post, id, NOW);
    const first = meta.calls.find((c) => c.path === 'act_1/adcreatives')!.body;
    assert.equal(first.object_story_id, '111_222');
    assert.equal(first.object_story_spec, undefined);
  });

  test('starts, pauses one creative and stops, logging each change', async () => {
    const db = openDb(':memory:');
    const id = draft(db);
    const meta = fakeMeta();
    await assert.rejects(startTest(db, meta.post, id), /Create the test in Meta first/);
    await createInMeta(db, cfg, meta.post, id, NOW);
    await assert.rejects(startTest(db, meta.post, id, new Date('2026-12-12T06:00:00Z')), /end date has passed/);
    let t = await startTest(db, meta.post, id, NOW);
    assert.equal(t.status, 'running');
    assert.ok(t.started_at);
    assert.deepEqual(meta.calls.at(-1), { path: t.campaign_id, body: { status: 'ACTIVE' } });

    t = await pauseVariant(db, meta.post, id, t.variants[0].id, true);
    assert.equal(t.variants[0].paused_reason, 'Paused by you');
    assert.deepEqual(meta.calls.at(-1), { path: t.variants[0].adset_id, body: { status: 'PAUSED' } });
    t = await pauseVariant(db, meta.post, id, t.variants[0].id, false);
    assert.equal(t.variants[0].paused_reason, null);

    t = await stopTest(db, meta.post, id);
    assert.equal(t.status, 'stopped');
    const log = listActions(db, id).map((a) => a.action);
    assert.deepEqual(log.slice(0, 4), ['stop', 'resume', 'pause', 'start']);
  });
});

describe('creative tests: test mode', () => {
  async function running(db: Db, variants = 3) {
    const id = draft(db, variants);
    const meta = fakeMeta();
    await createInMeta(db, cfg, meta.post, id, NOW);
    await startTest(db, meta.post, id, NOW);
    db.prepare('UPDATE ad_tests SET started_at = ? WHERE id = ?').run(NOW.toISOString(), id);
    return { id, meta, t: getTest(db, id)! };
  }
  const day = (d: number) => new Date(NOW.getTime() + d * 86_400_000);

  test('pauses losers only after 3 days, only with test mode on, and never the last one', async () => {
    const db = openDb(':memory:');
    const { id, meta, t } = await running(db);
    // Every creative spent ₹500 with no add to carts and no orders: all judged Drop.
    for (const v of t.variants) spend(db, v.ad_id!, '2026-12-06', 500);
    assert.ok(getTest(db, id)!.variants.every((v) => v.verdict?.verdict === 'drop'));
    const before = meta.calls.length;

    assert.deepEqual(await runAutopilot(db, meta.post, day(4)), [], 'test mode is off');
    setAutopilot(db, id, true);
    assert.deepEqual(await runAutopilot(db, meta.post, day(2)), [], 'too soon after the start');
    assert.equal(meta.calls.length, before);

    const paused = await runAutopilot(db, meta.post, day(4));
    assert.deepEqual(paused, ['C1', 'C2'], 'C3 keeps running');
    const after = getTest(db, id)!;
    assert.match(after.variants[0].paused_reason!, /^Paused by test mode/);
    assert.equal(after.variants[2].paused_reason, null);
    assert.ok(meta.calls.slice(before).every((c) => (c.body as { status: string }).status === 'PAUSED'), 'only ever pauses');
    assert.equal(listActions(db, id).filter((a) => a.by === 'autopilot').length, 2);

    assert.deepEqual(await runAutopilot(db, meta.post, day(5)), [], 'nothing more to pause');
  });

  test('leaves creatives that are still learning, and finishes tests past their end', async () => {
    const db = openDb(':memory:');
    const { id, meta, t } = await running(db, 2);
    setAutopilot(db, id, true);
    spend(db, t.variants[0].ad_id!, '2026-12-06', 60, 3);
    spend(db, t.variants[1].ad_id!, '2026-12-06', 60, 2);
    assert.deepEqual(await runAutopilot(db, meta.post, day(4)), []);
    assert.equal(getTest(db, id)!.status, 'running');

    await runAutopilot(db, meta.post, day(7));
    assert.equal(getTest(db, id)!.status, 'finished', 'the end date was 11 Dec');
    assert.equal(listActions(db, id)[0].action, 'finish');
  });

  test('a refused pause is logged and tried again later', async () => {
    const db = openDb(':memory:');
    const { id, meta, t } = await running(db, 2);
    setAutopilot(db, id, true);
    spend(db, t.variants[0].ad_id!, '2026-12-06', 500);
    meta.failNext(t.variants[0].adset_id!);
    assert.deepEqual(await runAutopilot(db, meta.post, day(4)), []);
    assert.equal(listActions(db, id)[0].ok, false);
    assert.deepEqual(await runAutopilot(db, meta.post, day(4)), ['C1']);
  });
});

describe('creative tests API', () => {
  const servers: Server[] = [];
  after(() => servers.forEach((s) => s.close()));

  test('builds a test, creates it in Meta and starts it', async () => {
    const db = openDb(':memory:');
    const meta = fakeMeta();
    const server = createApp(db, {
      requirePasswordForSync: false,
      metaGet: async (path) => {
        if (path.startsWith('act_1/promote_pages')) return { data: [{ id: 'page1', name: 'Kochin Jerky', instagram_business_account: { id: 'ig1', username: 'kochinjerky' } }] };
        if (path.startsWith('act_1/adspixels')) return { data: [{ id: 'px1', name: 'Store pixel' }] };
        if (path.startsWith('search?')) return { data: [{ key: '1736', name: 'Kerala', type: 'region' }, { key: '9', name: 'Kochi', type: 'city', region: 'Kerala' }, { key: 'x', name: 'Zip', type: 'zip' }] };
        throw new Error(`unexpected ${path}`);
      },
      metaPost: async (path, body) => (path === 'act_1/adimages' ? { images: { 'a.jpg': { hash: 'h1', url: 'https://img/1' } } } : meta.post(path, body)),
      metaEnv: { META_ADS_TOKEN: 't', META_AD_ACCOUNT_ID: '1' },
    }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/marketing`;
    const json = { 'content-type': 'application/json' };
    const send = async <T>(method: string, path: string, body?: unknown) => {
      const r = await fetch(`${base}${path}`, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as T };
    };

    const assets = await send<{ pages: { instagram_name: string }[] }>('GET', '/meta/assets');
    assert.equal(assets.body.pages[0].instagram_name, 'kochinjerky');
    const places = await send<{ name: string }[]>('GET', '/meta/locations?q=ker');
    assert.deepEqual(places.body.map((p) => p.name), ['Kerala', 'Kochi, Kerala']);
    const img = await (await fetch(`${base}/meta/images`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: Buffer.from([0xff, 0xd8, 0xff]) })).json();
    assert.deepEqual(img, { hash: 'h1', url: 'https://img/1' });

    assert.equal((await send('POST', '/tests', settings({ link: 'not a link' }))).status, 400);
    const made = await send<AdTest>('POST', '/tests', { ...settings(), coupon_code: ' XMAS20 ' });
    assert.equal(made.status, 201);
    assert.equal(made.body.coupon_code, 'xmas20');
    const id = made.body.id;
    await send('POST', `/tests/${id}/variants`, creative('A', { image_hash: 'h1' }));
    const two = await send<AdTest>('POST', `/tests/${id}/variants`, creative('Post', { source: 'page_post', image_hash: null, post_id: 'https://www.facebook.com/123_456' }));
    assert.equal(two.body.variants[1].post_id, '123_456');

    const created = await send<AdTest>('POST', `/tests/${id}/create`);
    assert.equal(created.body.status, 'created');
    assert.equal((await send('DELETE', `/tests/${id}`)).status, 409, 'only drafts can be deleted');
    const started = await send<AdTest>('POST', `/tests/${id}/start`);
    assert.equal(started.body.status, 'running');
    const auto = await send<AdTest>('PUT', `/tests/${id}/autopilot`, { on: true });
    assert.equal(auto.body.autopilot, true);
    const detail = await send<AdTest & { actions: unknown[] }>('GET', `/tests/${id}`);
    assert.ok(detail.body.actions.length >= 6);
    assert.equal((await send('GET', '/tests/999')).status, 404);
  });
});
