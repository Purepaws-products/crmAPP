import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { analyse, bundleSize, toCsv } from '../shared/competitor-analysis.ts';
import type { CompetitorProduct, CompetitorReport } from '../shared/competitors.ts';

const product = (name: string, price: number, grams: number | null, in_stock = true): CompetitorProduct => ({
  id: price, name, url: 'https://rival.example/p', shop_id: 1, shop: 'rival.example', grams, price, currency: 'INR', in_stock,
  error: null, checked_at: '2026-12-10T00:00:00Z', per_100g: grams ? (price / grams) * 100 : null, history: [], stock: [],
});

describe('Competitor analysis', () => {
  const r: CompetitorReport = {
    products: [product('Buffalo Jerky Pepper', 200, 25), product('Buffalo Jerky Teriyaki', 200, 25, false), product('Buffalo Jerky Variety Pack (5 flavours)', 900, null), product('=Chicken Chips', 100, 30)],
    shops: [], changes: [],
    ours: [{ id: 1, name: 'Original Beef Jerky (pepper)', price: 300, grams: 50, per_100g: 600 }],
  };

  test('compares like with like and reads bundles and flavours', () => {
    const a = analyse(r);
    const beef = a.groups.find((g) => g.meat === 'Buffalo and beef')!;
    assert.deepEqual([beef.mine, beef.middle, beef.gap], [600, 800, -25]);
    assert.deepEqual(a.bundles.map((b) => [b.packs, b.each, b.off]), [[5, 180, 10]]);
    assert.deepEqual(a.flavours.filter((f) => !f.you).map((f) => f.flavour), ['Teriyaki']);
    assert.ok(a.takeaways.some((t) => t.includes('costs ₹200')));
    assert.equal(a.outNow.length, 1);
    assert.deepEqual(['Pack of 8', '14 packs', 'Murgh 5 flavours'].map(bundleSize), [8, 14, null]);
    assert.match(toCsv(r), /"'=Chicken Chips"/);
  });
});
