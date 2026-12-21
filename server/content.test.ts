import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, setSetting, type Db } from './db.ts';
import { createApp } from './app.ts';
import { addAsset, createPost, getBrand, getPost, imageSize, saveBrand, setRenders, storeImageKind, updatePost } from './content.ts';
import { overrideReview, planContent, reviewPost, type ContentCaller, type ContentPart } from './content-ai.ts';
import { publishPost, readiness, runDue, schedulePost, setConnection, type Graph } from './content-publish.ts';
import { setOptIn } from './whatsapp.ts';
import { directShot, geminiImages, imagesInfo, makeShot, openaiImages, saveImageSettings, type ImageService } from './content-images.ts';
import { blankSlide, characterSheetPrompt, checkCopy, type PostInput } from '../shared/content.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0, 0, 0, 0, 0, 0, 0]);
const NOW = new Date('2026-12-08T06:00:00Z'); // 11:30 in India
const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kj-content-'));

const input = (over: Partial<PostInput> = {}): PostInput => ({
  title: 'Flaming Hot hero',
  pillar: 'heat',
  format: 'post',
  sku: 'FHB',
  channels: ['instagram', 'facebook'],
  slides: [blankSlide({ layout: 'heat', headline: 'Fair warning', heat: 4 })],
  captions: { instagram: 'Smoky beef, then the chilli creeps up.\nLink in bio.', facebook: 'Smoky beef with a serious chilli kick.\n\nhttps://shop.example/fhb', whatsapp: 'Flaming Hot is back.' },
  hashtags: '#kochinjerky #beefjerky',
  link: 'https://shop.example/fhb',
  notes: '',
  scheduled_at: null,
  wa_broadcast: false,
  ...over,
});

/** A post with its images rendered, as the editor leaves it. */
function readyPost(db: Db, dir: string, over: Partial<PostInput> = {}) {
  const p = createPost(db, input(over));
  const ids = p.slides.map(() => addAsset(db, dir, JPG, { kind: 'render', source: 'render', post_id: p.id }).id);
  return setRenders(db, dir, p.id, ids);
}

function fakeGraph() {
  const calls: { method: string; path: string; params: Record<string, unknown>; token?: string }[] = [];
  let n = 0;
  const graph: Graph = async (method, p, params = {}, token) => {
    calls.push({ method, path: p, params, token });
    if (p === 'page1' && params.fields === 'access_token') return { access_token: 'PAGE' };
    if (method === 'GET' && params.fields === 'status_code') return { status_code: 'FINISHED' };
    if (method === 'GET' && params.fields === 'permalink') return { permalink: `https://instagram.com/p/${p}` };
    if (p.endsWith('/media_publish')) return { id: 'IGPOST' };
    if (p === 'page1/photos' && params.published === true) return { id: 'photo1', post_id: 'page1_99' };
    if (p === 'page1/feed') return { id: 'page1_100' };
    return { id: `c${++n}` };
  };
  return { graph, calls };
}

describe('copy check', () => {
  test('flags stock phrasing, banned claims and emoji piles', () => {
    const issues = checkCopy({ instagram: 'Craving something? Elevate your snack game 🔥🔥🌶️🥩 with our healthy jerky!!!' }, ['cheapest']);
    const text = issues.map((i) => i.text).join(' | ');
    assert.match(text, /healthy/);
    assert.match(text, /elevate/);
    assert.match(text, /stock question/);
    assert.match(text, /4 emoji/);
    assert.equal(issues.find((i) => i.text.includes('healthy'))?.level, 'error');
    assert.deepEqual(checkCopy({ instagram: 'Smoke first. Then the chilli creeps up on you.\nLink in bio.' }), []);
  });
});

describe('library and posts', () => {
  test('store images become pack shots or photos; backs and labels are skipped', () => {
    assert.equal(storeImageKind('https://s/x-fhb-hero.png'), 'pack');
    assert.equal(storeImageKind('https://s/flaming-hot-beef-jerky-04-scaled.jpg'), 'photo');
    assert.equal(storeImageKind('https://s/flaming-hot-beef-jerky-back-01.jpg'), null);
    assert.equal(storeImageKind('https://s/nutri-beef.png'), null);
    assert.deepEqual(imageSize(PNG), { width: 1, height: 1 });
  });

  test('images match the design until it changes; only post images are public', async () => {
    const db = openDb(':memory:');
    const uploads = tmp();
    const server = createApp(db, { requirePasswordForSync: false, uploadsDir: uploads, contentGraph: null, contentCaller: null, publicUrl: 'https://crm.example' }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const api = `${root}/api/content`;
    const json = { 'content-type': 'application/json' };

    const pack = (await (await fetch(`${api}/assets?kind=pack&sku=FHB&label=Flaming%20Hot`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).json()) as any;
    assert.equal(pack.kind, 'pack');
    assert.equal(pack.width, 1);

    const post = (await (await fetch(`${api}/posts`, { method: 'POST', headers: json, body: JSON.stringify(input()) })).json()) as any;
    assert.equal(post.status, 'draft');
    assert.equal(post.renders_fresh, false);

    const img = (await (await fetch(`${api}/posts/${post.id}/images`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: JPG })).json()) as any;
    const saved = (await (await fetch(`${api}/posts/${post.id}/images`, { method: 'PUT', headers: json, body: JSON.stringify({ ids: [img.id] }) })).json()) as any;
    assert.equal(saved.renders_fresh, true);
    assert.match(saved.render_urls[0], /^\/m\/[\w-]+\.jpg$/);

    const pub = await fetch(`${root}${saved.render_urls[0]}`);
    assert.equal(pub.status, 200);
    assert.equal(pub.headers.get('content-type'), 'image/jpeg');
    const packToken = (db.prepare('SELECT token FROM content_assets WHERE id = ?').get(pack.id) as { token: string }).token;
    assert.equal((await fetch(`${root}/m/${packToken}.jpg`)).status, 404, 'library images stay private');

    const edited = (await (await fetch(`${api}/posts/${post.id}`, { method: 'PUT', headers: json, body: JSON.stringify(input({ slides: [blankSlide({ headline: 'Changed' })] })) })).json()) as any;
    assert.equal(edited.renders_fresh, false);

    const blocked = await fetch(`${api}/posts/${post.id}/schedule`, { method: 'POST', headers: json, body: JSON.stringify({ at: '2030-01-01T14:00:00Z' }) });
    assert.equal(blocked.status, 400);
    assert.match(((await blocked.json()) as { error: string }).error, /Save the post/);
  });
});

describe('planning', () => {
  test("turns Claude's plan into drafts with pack shots, within the window", async () => {
    const db = openDb(':memory:');
    const dir = tmp();
    setSetting(db, 'content_store_products', JSON.stringify([{ sku: 'FHB', name: 'Flaming Hot Beef Jerky', price: 300, link: 'https://shop.example/fhb', description: '' }]));
    const pack = addAsset(db, dir, PNG, { kind: 'pack', sku: 'FHB' });
    let prompt = '';
    const slide = { layout: 'ribbon', headline: 'Tear into it', sub: 'Smoky beef, serious chilli', body: '', tone: 'black', heat: 9, show_price: true, code: null, use_photo: false };
    const caller = (async (_system: string, user: string) => {
      prompt = user;
      return {
        summary: 'Two posts.',
        posts: [
          { day: '2026-12-10', time: '19:30', title: 'Hero', pillar: 'product', format: 'carousel', sku: 'FHB', channels: ['instagram', 'facebook', 'whatsapp'], why: 'Sell the bestseller.', slides: [slide], caption_instagram: 'Smoke, then fire.', caption_facebook: 'Smoke, then fire.', caption_whatsapp: 'Line one.\nLine two.', hashtags: ['#beefjerky', 'not a tag'] },
          { day: '2027-03-01', time: '7pm', title: 'Brand', pillar: 'kitchen', format: 'story', sku: 'NOPE', channels: ['facebook'], why: '', slides: [{ ...slide, layout: 'heat' }], caption_instagram: '', caption_facebook: '', caption_whatsapp: '', hashtags: [] },
        ],
      };
    }) as unknown as ContentCaller;
    const res = await planContent(db, caller, { from: '2026-12-09', weeks: 1, per_week: 2, channels: ['instagram', 'facebook'], stories: false, carousels: true, brief: 'Christmas' }, NOW);

    assert.match(prompt, /Flaming Hot Beef Jerky/);
    assert.match(prompt, /Christmas/);
    const [a, b] = res.posts;
    assert.equal(a.format, 'carousel');
    assert.equal(a.slides.length, 2, 'a carousel gets at least two slides');
    assert.equal(a.slides[0].pack_id, pack.id);
    assert.equal(a.slides[0].heat, null, 'heat only on the heat layout');
    assert.deepEqual(a.channels, ['instagram', 'facebook'], 'only the channels asked for');
    assert.equal(a.scheduled_at, '2026-12-10T14:00:00.000Z');
    assert.equal(a.captions.whatsapp, 'Line one. Line two.');
    assert.match(a.captions.facebook, /https:\/\/shop\.example\/fhb$/);
    assert.equal(a.hashtags, '#beefjerky #kochinjerky #chickenjerky #kochi');
    assert.equal(a.status, 'draft', 'nothing is scheduled without the owner');
    assert.equal(b.format, 'post', 'stories were not allowed');
    assert.equal(b.sku, null, 'unknown products are dropped');
    assert.equal(b.scheduled_at, null, 'a day outside the window is left for the owner');
    assert.equal(b.slides[0].heat, 5, 'heat is capped at 5');
  });
});

describe('publishing', () => {
  test('posts to Instagram and the Facebook page, and retries only what failed', async () => {
    const db = openDb(':memory:');
    const dir = tmp();
    setConnection(db, { page_id: 'page1', page_name: 'KJ', instagram_id: 'ig1', instagram_name: 'kochinjerky' });
    const p = readyPost(db, dir);
    const { graph, calls } = fakeGraph();
    const done = await publishPost(db, { graph, publicUrl: 'https://crm.example', sleep: async () => {} }, p.id);
    assert.equal(done.status, 'published');
    assert.equal(done.results.instagram?.url, 'https://instagram.com/p/IGPOST');
    assert.equal(done.results.facebook?.url, 'https://www.facebook.com/page1_99');
    const media = calls.find((c) => c.path === 'ig1/media')!;
    assert.match(String(media.params.image_url), /^https:\/\/crm\.example\/m\/[\w-]+\.jpg$/);
    assert.match(String(media.params.caption), /Link in bio\.\n\n#kochinjerky #beefjerky$/);
    assert.equal(calls.find((c) => c.path === 'page1/photos')?.token, 'PAGE', 'the page posts with its own token');

    // A carousel whose Facebook post fails: Instagram is not posted twice on retry.
    const c = readyPost(db, dir, { format: 'carousel', slides: [blankSlide(), blankSlide({ layout: 'facts' })] });
    let fbDown = true;
    const flaky: Graph = async (m, path, params, token) => {
      if (path === 'page1/feed' && fbDown) throw new Error('Facebook is down');
      return graph(m, path, params, token);
    };
    const first = await publishPost(db, { graph: flaky, publicUrl: 'https://crm.example', sleep: async () => {} }, c.id);
    assert.equal(first.status, 'failed');
    assert.equal(first.results.instagram?.ok, true);
    assert.match(first.results.facebook?.error ?? '', /down/);
    assert.ok(calls.some((x) => x.params.media_type === 'CAROUSEL' && String(x.params.children).split(',').length === 2));
    const igPublishes = () => calls.filter((x) => x.path === 'ig1/media_publish').length;
    const before = igPublishes();
    fbDown = false;
    const second = await publishPost(db, { graph: flaky, publicUrl: 'https://crm.example', sleep: async () => {} }, c.id);
    assert.equal(second.status, 'published');
    assert.equal(igPublishes(), before, 'Instagram is not posted again');
  });

  test('scheduled posts go out on time; ones missed while asleep wait for a new time', async () => {
    const db = openDb(':memory:');
    const dir = tmp();
    setConnection(db, { page_id: 'page1', page_name: 'KJ', instagram_id: 'ig1', instagram_name: 'kochinjerky' });
    const { graph } = fakeGraph();
    const deps = { graph, publicUrl: 'https://crm.example', sleep: async () => {} };
    const due = readyPost(db, dir);
    const late = readyPost(db, dir);
    schedulePost(db, deps, due.id, '2026-12-08T05:30:00Z', new Date('2026-12-08T05:00:00Z'));
    schedulePost(db, deps, late.id, '2026-12-07T12:00:00Z', new Date('2026-12-07T11:00:00Z'));
    assert.equal(getPost(db, due.id)!.status, 'scheduled');
    await runDue(db, deps, NOW);
    assert.equal(getPost(db, due.id)!.status, 'published');
    const missed = getPost(db, late.id)!;
    assert.equal(missed.status, 'failed');
    assert.match(missed.results.instagram?.error ?? '', /asleep/);
  });

  test('WhatsApp sends the image to customers who agreed to offers', async () => {
    const env = { ...process.env };
    Object.assign(process.env, { WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_BUSINESS_ACCOUNT_ID: '2' });
    try {
      const db = openDb(':memory:');
      const dir = tmp();
      setSetting(db, 'wa_templates', JSON.stringify([{ name: 'kj_post_image', language: 'en', category: 'marketing', status: 'approved', body: '', variables: 2 }]));
      setOptIn(db, '+919876543210', true, 'Asha Menon');
      const p = readyPost(db, dir, { channels: ['whatsapp'], wa_broadcast: true, captions: { instagram: '', facebook: '', whatsapp: 'Flaming Hot is back in stock.' } });
      const done = await publishPost(db, { graph: null, publicUrl: 'https://crm.example' }, p.id);
      assert.equal(done.results.whatsapp?.sent, 1);
      const row = db.prepare("SELECT payload, status FROM notifications WHERE event = 'broadcast'").get() as { payload: string; status: string };
      const payload = JSON.parse(row.payload);
      assert.equal(row.status, 'queued');
      assert.match(payload.template.components[0].parameters[0].image.link, /^https:\/\/crm\.example\/m\//);
      assert.deepEqual(payload.template.components[1].parameters.map((x: { text: string }) => x.text), ['Asha', 'Flaming Hot is back in stock.']);
    } finally {
      process.env = env;
    }
  });

  test('the brand check sees every slide and the examples, and a stop holds the post back', async () => {
    const db = openDb(':memory:');
    const dir = tmp();
    const example = addAsset(db, dir, JPG, { kind: 'photo', label: 'Rattan and smoke' });
    saveBrand(db, { ...getBrand(db), examples: [example.id] });
    assert.match(getBrand(db).type_rules, /Bebas Neue/, 'the guide starts with type rules');
    const p = readyPost(db, dir, { format: 'carousel', slides: [blankSlide({ headline: 'One' }), blankSlide({ layout: 'facts', headline: 'Two' })] });
    assert.equal(p.review, null);

    let parts: ContentPart[] = [];
    let verdict: 'stop' | 'tip' = 'stop';
    const caller = (async (_system: string, user: string | ContentPart[]) => {
      parts = user as ContentPart[];
      return {
        summary: 'The headline on slide 2 sits on the busy part of the photo.',
        keep: ['The pack is big and whole'],
        issues: [
          { severity: verdict, area: 'legibility', slide: 2, problem: 'Headline unreadable', fix: 'Switch the tone to black' },
          { severity: 'tip', area: 'type', slide: 9, problem: 'x', fix: 'y' },
        ],
      };
    }) as ContentCaller;

    const deps = { graph: null, publicUrl: 'https://crm.example', reviewRequired: true };
    assert.ok(readiness(db, p, deps).some((b) => /Run the brand check/.test(b)), 'no check yet');

    addAsset(db, dir, PNG, { kind: 'pack', sku: 'FHB' });
    const checked = await reviewPost(db, caller, dir, p.id, NOW);
    const imgs = parts.filter((x) => x.type === 'image');
    assert.equal(imgs.length, 4, 'two slides, the real pack and one example');
    assert.equal((imgs[2] as { mime?: string }).mime, 'image/png', 'the pack shot goes as PNG');
    assert.match((parts[0] as { text: string }).text, /Type rules:/);
    assert.equal(checked.review!.verdict, 'stop');
    assert.equal(checked.review!.issues[1].slide, null, 'a slide that does not exist becomes the whole post');
    assert.ok(checked.review_fresh);
    assert.ok(readiness(db, checked, deps).some((b) => /stop this post/.test(b)));

    const overridden = overrideReview(db, p.id);
    assert.deepEqual(readiness(db, overridden, deps).filter((b) => /brand check/.test(b)), [], 'the owner can post anyway');

    // Changing a caption makes the check out of date.
    const edited = updatePost(db, p.id, { ...input(), format: overridden.format, slides: overridden.slides, captions: { ...overridden.captions, instagram: 'New first line.' } });
    const again = getPost(db, edited.id)!;
    assert.equal(again.review_fresh, false);

    // Without Claude on the server, an unchecked post can still go out.
    assert.deepEqual(readiness(db, again, { graph: null, publicUrl: 'https://crm.example' }).filter((b) => /brand check/.test(b)), []);

    verdict = 'tip';
    const p2 = readyPost(db, dir);
    const ok = await reviewPost(db, caller, dir, p2.id, NOW);
    assert.equal(ok.review!.verdict, 'ready');
  });

  test('pictures: Gemini and OpenAI requests, the next service when one is out of credit, daily limits', async () => {
    const db = openDb(':memory:');
    const dir = tmp();
    const pack = addAsset(db, dir, PNG, { kind: 'pack', sku: 'FHB' });
    const photo = addAsset(db, dir, JPG, { kind: 'photo', sku: 'FHB' });

    // The direction: the pack shot goes first when the AI places the pack.
    const d = await directShot(db, null, { brief: 'Strips on a banana leaf', mode: 'with_pack', format: 'post', sku: 'FHB' });
    assert.deepEqual(d.refs, [pack.id, photo.id]);
    assert.match(d.prompt, /exact pack/);
    const scene = await directShot(db, null, { brief: 'x', mode: 'scene', format: 'story', sku: 'FHB' });
    assert.deepEqual(scene.refs, [photo.id], 'a scene only takes style photos');

    // Gemini request and response.
    const sent: { url: string; body: any; headers: any }[] = [];
    const gFetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string), headers: init.headers });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'here' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const g = await geminiImages('KEY', 'gemini-3.1-flash-image', gFetch)({ prompt: 'p', refs: [{ data: JPG, mime: 'image/jpeg' }], format: 'story' });
    assert.equal(g.mime, 'image/png');
    assert.ok(sent[0].url.endsWith('/models/gemini-3.1-flash-image:generateContent'));
    assert.equal(sent[0].headers['x-goog-api-key'], 'KEY');
    assert.equal(sent[0].body.generationConfig.imageConfig.aspectRatio, '9:16');
    assert.equal(sent[0].body.contents[0].parts[0].inline_data.mime_type, 'image/jpeg');

    // OpenAI: edits with reference images, sizes in multiples of 16.
    const oFetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string), headers: init.headers });
      return new Response(JSON.stringify({ data: [{ b64_json: JPG.toString('base64') }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await openaiImages('SK', 'gpt-image-2.6-sunburst', oFetch)({ prompt: 'p', refs: [{ data: PNG, mime: 'image/png' }], format: 'post' });
    const o = sent.at(-1)!;
    assert.ok(o.url.endsWith('/v1/images/edits'));
    assert.equal(o.body.size, '1088x1360');
    assert.match(o.body.images[0].image_url, /^data:image[/]png;base64,/);

    // Gemini out of credit: OpenAI makes it; the scene is stored as a scene.
    const broke: ImageService = { id: 'gemini', model: 'g', gen: async () => { const { QuotaError } = await import('./content-images.ts'); throw new QuotaError('Gemini: RESOURCE_EXHAUSTED (429)'); } };
    const okGen: ImageService = { id: 'openai', model: 'o', gen: async () => ({ data: JPG, mime: 'image/jpeg' }) };
    const made = await makeShot(db, [broke, okGen], dir, { prompt: 'a long enough direction for the test', mode: 'scene', format: 'post', sku: 'FHB', refs: [photo.id] }, NOW);
    assert.equal(made.provider, 'openai');
    assert.equal(made.asset.kind, 'scene');
    assert.equal(made.asset.source, 'ai');

    // Daily limit reached: nothing left, and the message points at the free app.
    saveImageSettings(db, { order: ['gemini', 'openai'], caps: { gemini: 0, openai: 1 } });
    assert.equal(imagesInfo(db, [broke, okGen], NOW).providers.find((p) => p.id === 'openai')!.used_today, 1);
    await assert.rejects(makeShot(db, [broke, okGen], dir, { prompt: 'a long enough direction for the test', mode: 'with_pack', format: 'post', sku: 'FHB', refs: [] }, NOW), /free Gemini or ChatGPT app/);
  });
});

describe('video cast (characters and video rules)', () => {
  test('a brand saved before characters existed still loads, with the suggested cast', () => {
    const db = openDb(':memory:');
    const old = { ...getBrand(db) } as Record<string, unknown>;
    delete old.characters;
    delete old.video_rules;
    setSetting(db, 'content_brand', JSON.stringify({ ...old, voice: 'Old voice' }));
    const b = getBrand(db);
    assert.equal(b.voice, 'Old voice');
    assert.deepEqual(b.characters.map((c) => c.name), ['Toro', 'Chikurai', 'Bull', 'Cock']);
    assert.match(b.video_rules, /9:16/);
  });

  test('characters save through the API, sheets are character pictures, and deleted sheets drop out', async () => {
    const db = openDb(':memory:');
    const uploads = tmp();
    const server = createApp(db, { requirePasswordForSync: false, uploadsDir: uploads, contentGraph: null, contentCaller: null }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/content`;
    const json = { 'content-type': 'application/json' };

    const sheet = (await (await fetch(`${api}/assets?kind=character&label=Bull`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).json()) as any;
    assert.equal(sheet.kind, 'character');
    assert.equal(sheet.label, 'Bull');

    const brand = (await (await fetch(`${api}/brand`)).json()) as any;
    const bull = { name: 'Bull', look: 'Black clay bull', personality: 'Deadpan', never_changes: 'Red bandana', refs: [sheet.id] };
    const saved = await fetch(`${api}/brand`, { method: 'PUT', headers: json, body: JSON.stringify({ ...brand, characters: [bull], video_rules: 'Clay look' }) });
    assert.equal(saved.status, 200);
    assert.deepEqual(((await saved.json()) as any).characters[0].refs, [sheet.id]);

    // Names are required and unique.
    const unnamed = await fetch(`${api}/brand`, { method: 'PUT', headers: json, body: JSON.stringify({ ...brand, characters: [{ ...bull, name: ' ' }] }) });
    assert.equal(unnamed.status, 400);
    const twins = await fetch(`${api}/brand`, { method: 'PUT', headers: json, body: JSON.stringify({ ...brand, characters: [bull, { ...bull, name: 'bull' }] }) });
    assert.equal(twins.status, 400);
    // A client that does not know about characters yet still saves.
    const { characters: _c, video_rules: _v, ...older } = brand;
    assert.equal((await fetch(`${api}/brand`, { method: 'PUT', headers: json, body: JSON.stringify(older) })).status, 200);
    await fetch(`${api}/brand`, { method: 'PUT', headers: json, body: JSON.stringify({ ...brand, characters: [bull] }) });

    // Character sheets show in the library under their own kind, and deleting one unlinks it.
    assert.deepEqual(((await (await fetch(`${api}/assets?kind=character`)).json()) as any[]).map((a) => a.id), [sheet.id]);
    assert.equal((await fetch(`${api}/assets/${sheet.id}`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(getBrand(db).characters[0].refs, []);
  });

  test('the sheet prompt asks for an isolated graphic on plain white, and AI sheets are stored as the character', async () => {
    const p = characterSheetPrompt({ name: 'Cock', look: 'A lean clay rooster', never_changes: 'Red comb' }, 'expressions');
    assert.match(p, /high-quality, high-definition isolated graphic on a plain pure white background/);
    assert.match(p, /Cock/);
    assert.match(p, /Red comb/);
    assert.match(p, /six head-and-shoulders/);
    assert.match(p, /No text/);

    const db = openDb(':memory:');
    const dir = tmp();
    const svc: ImageService = { id: 'gemini', model: 'g', gen: async () => ({ data: PNG, mime: 'image/png' }) };
    const made = await makeShot(db, [svc], dir, { prompt: p, mode: 'scene', format: 'post', sku: 'FHB', refs: [], character: 'Cock' }, NOW);
    assert.equal(made.asset.kind, 'character');
    assert.equal(made.asset.label, 'Cock');
    assert.equal(made.asset.sku, null);
  });
});
