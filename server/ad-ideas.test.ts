import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, setSetting, type Db } from './db.ts';
import { adIdeas } from './ad-ideas.ts';
import { addAsset, getPost } from './content.ts';
import { addVariant, createTest, getTest, updateVariant } from './ad-tests.ts';
import type { ContentCaller } from './content-ai.ts';

const NOW = new Date('2026-12-05T06:00:00Z');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function setup(pack = true) {
  const db = openDb(':memory:');
  setSetting(db, 'content_store_products', JSON.stringify([{ sku: 'FHB', name: 'Flaming Hot Beef Jerky', price: 300, link: 'https://shop.example/fhb', description: '' }]));
  if (pack) addAsset(db, fs.mkdtempSync(path.join(os.tmpdir(), 'ideas-')), PNG, { kind: 'pack', sku: 'FHB' });
  const id = createTest(db, {
    name: 'Xmas creatives', daily_budget: 150, days: 7, start_date: '2026-12-05', age_min: 22, age_max: 55,
    locations: [{ key: '1736', type: 'region', name: 'Kerala' }], optimize_for: 'PURCHASE',
    page_id: 'page1', instagram_id: 'ig1', pixel_id: 'px1', link: 'https://shop.example/jerky', coupon_code: 'xmas20',
  });
  return { db, id };
}
const ad = (label: string, over = {}) => ({
  label, why: `Tests ${label}.`, pillar: 'product', sku: 'FHB',
  slide: { layout: 'ribbon', headline: 'Tear into it', sub: 'Smoky beef, serious chilli', body: '', tone: 'black', heat: null, show_price: true, code: null, use_photo: false },
  primary_text: 'Slow smoked beef with proper chilli.', headline: 'Flaming hot beef jerky', description: 'Made in Kochi', photo_brief: 'On slate, dried chillies, side light.', ...over,
});
const fake = (ads: unknown[], seen: string[] = []) =>
  (async (_s: string, user: string) => (seen.push(user), { summary: 'Heat against gifting.', ads })) as unknown as ContentCaller;
const add = (db: Db, id: number, label: string) =>
  addVariant(db, id, { label, source: 'image', image_hash: label, image_url: null, post_id: null, primary_text: 'x', headline: 'y', description: null, link: null });

describe('ads from the content studio', () => {
  test('saves each ad as a studio draft and tells Claude who the test is for', async () => {
    const { db, id } = setup();
    const seen: string[] = [];
    const r = await adIdeas(db, fake([ad('Slow heat'), ad('Gift box'), ad('One too many')], seen), { test_id: id, count: 2, sku: null, brief: 'Christmas' }, NOW);
    assert.equal(r.ideas.length, 2);
    assert.match(seen[0], /22 to 55, in Kerala/);
    assert.match(seen[0], /XMAS20/);
    assert.match(seen[0], /Christmas/);
    const p = getPost(db, r.ideas[0].post.id)!;
    assert.equal(p.title, 'Ad: Slow heat');
    assert.equal(p.status, 'draft');
    assert.equal(p.slides.length, 1);
    assert.equal(r.ideas[0].shot?.sku, 'FHB');
    assert.ok(r.ideas[0].pack_id);
    assert.equal(getTest(db, id)!.variants.length, 0); // the page adds it once the picture is drawn
  });

  test('flags wording that needs a check, and offers no AI photo without a pack shot', async () => {
    const { db, id } = setup(false);
    const r = await adIdeas(db, fake([ad('Health', { primary_text: 'Jerky for weight loss.' })]), { test_id: id, count: 1, sku: 'FHB', brief: '' }, NOW);
    assert.equal(r.ideas[0].shot, null);
    assert.ok(r.ideas[0].issues.some((x) => x.startsWith('Main text')), JSON.stringify(r.ideas[0].issues));
  });

  test('refuses before asking Claude when there is no room or the product is unknown', async () => {
    const { db, id } = setup();
    const never = (async () => assert.fail('asked Claude')) as unknown as ContentCaller;
    await assert.rejects(adIdeas(db, never, { test_id: id, count: 1, sku: 'NOPE', brief: '' }, NOW), /not in the library/);
    for (const l of ['a', 'b', 'c', 'd']) add(db, id, l);
    await assert.rejects(adIdeas(db, never, { test_id: id, count: 2, sku: null, brief: '' }, NOW), /room for 1 more/);
    await assert.rejects(adIdeas(db, never, { test_id: 99, count: 1, sku: null, brief: '' }, NOW), /No such test/);
  });

  test('words can be changed while the test is a draft, and only then', () => {
    const { db, id } = setup();
    add(db, id, 'a');
    const v = getTest(db, id)!.variants[0];
    const words = { label: 'Better', primary_text: 'New text', headline: 'New head', description: null };
    updateVariant(db, id, v.id, words);
    const now = getTest(db, id)!.variants[0];
    assert.equal(now.primary_text, 'New text');
    assert.equal(now.label, 'Better');
    assert.equal(now.image_hash, 'a');
    assert.throws(() => updateVariant(db, id, 999, words), /No such creative/);
    db.prepare("UPDATE ad_tests SET status = 'running' WHERE id = ?").run(id);
    assert.throws(() => updateVariant(db, id, v.id, words));
  });
});
