import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { addProduct, checkDue, competitorChanges, competitorReport, fetchPublic, privateAddress, readOffer, robotsAllows, type PageFetcher } from './competitors.ts';

const NOW = new Date('2026-12-10T08:00:00Z');
const page = (price: number, stock = 'InStock') =>
  `<script type="application/ld+json">{"@graph":[{"@type":"Product","offers":[{"@type":"Offer","priceSpecification":[{"price":"${price}","priceCurrency":"INR"}],"availability":"https://schema.org/${stock}"}]}]}</script>`;
const site = (html: string, robots = ''): PageFetcher => async (url) => ({ status: 200, text: url.endsWith('/robots.txt') ? robots : html });

describe('Competitor watch', () => {
  test('reads product data, and meta tags when there is none', () => {
    assert.deepEqual(readOffer(page(349)), { price: 349, currency: 'INR', in_stock: true });
    assert.equal(readOffer('<meta property="product:price:amount" content="1,299">')?.price, 1299);
    assert.equal(readOffer('<p>₹99</p>'), null);
  });

  test('obeys robots.txt and stays off private networks', async () => {
    const robots = 'User-agent: *\nDisallow: /cart\nDisallow: /shop/\nAllow: /shop/jerky';
    assert.deepEqual(['/cart', '/shop/x', '/shop/jerky'].map((p) => robotsAllows(robots, p)), [false, false, true]);
    assert.deepEqual(['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1'].map(privateAddress), Array(7).fill(true));
    assert.equal(privateAddress('93.184.216.34'), false);
    await assert.rejects(fetchPublic('http://127.0.0.1/'), /public internet/);
    await assert.rejects(fetchPublic('file:///etc/passwd'), /ordinary web/);
  });

  test('a price change is shown and reported once', async () => {
    const db = openDb(':memory:');
    await addProduct(db, { name: 'Other jerky', url: 'https://other.example/shop/jerky', our_item_id: null, grams: 100 }, site(page(300)), NOW);
    assert.equal(await checkDue(db, site(page(300)), NOW), 0);
    const later = new Date(NOW.getTime() + 24 * 3_600_000);
    assert.equal(await checkDue(db, site(page(270, 'OutOfStock')), later), 1);
    const [p] = competitorReport(db).products;
    assert.deepEqual([p.price, p.was, p.per_100g, p.in_stock], [270, 300, 270, false]);
    assert.deepEqual(competitorChanges(db, later), ['Other jerky: price 300 → 270', 'Other jerky: out of stock']);

    await checkDue(db, site('', 'User-agent: *\nDisallow: /'), new Date(later.getTime() + 24 * 3_600_000));
    const [q] = competitorReport(db).products;
    assert.equal(q.price, 270);
    assert.match(q.error!, /asks programs not/);
  });
});
