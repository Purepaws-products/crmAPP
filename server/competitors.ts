// Watches other sellers' public product pages once a day for price and stock, one page at a time or a
// whole shop found through its sitemap. Reads only what each page publishes for search engines (schema.org product data), obeys robots.txt, and never fetches an
// address inside our own network.
import dns from 'node:dns/promises';
import net from 'node:net';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { isMultiPack, meatOf, type CompetitorChange, type CompetitorInput, type CompetitorProduct, type CompetitorReport } from '../shared/competitors.ts';

const AGENT = 'KochinCrmPriceCheck/1.0';
const HOUR = 3_600_000;
const MAX_BYTES = 3_000_000;
const MAX_PRODUCTS = 300;
const PER_SHOP = 100;
/** Between two pages of the same run, to be a light visitor. */
const PAUSE = 4000;

export function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0));
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
  // Only ordinary global addresses (2000::/3).
  return !/^[23]/.test(v);
}

async function publicUrl(raw: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('That is not a web address');
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.port) throw new Error('Only ordinary web addresses can be watched');
  const found = await dns.lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true }).catch(() => []);
  if (!found.length) throw new Error('No such website');
  if (found.some((a) => privateAddress(a.address))) throw new Error('That address is not on the public internet');
  return u;
}

async function read(res: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    chunks.push(chunk);
    if ((size += chunk.length) > MAX_BYTES) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

export type PageFetcher = (url: string) => Promise<{ status: number; text: string }>;

/** The site asked us to slow down: try again later, without calling it a failure. */
class Busy extends Error {}

/** Follows redirects by hand so that each hop is checked. */
export const fetchPublic: PageFetcher = async (url) => {
  let target = url;
  for (let hop = 0; hop < 5; hop++) {
    const u = await publicUrl(target);
    const res = await fetch(u, { redirect: 'manual', headers: { 'user-agent': AGENT, accept: 'text/html,text/plain' }, signal: AbortSignal.timeout(20_000) });
    const next = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && next) {
      target = new URL(next, u).toString();
      continue;
    }
    return { status: res.status, text: await read(res) };
  }
  throw new Error('Too many redirects');
};

/** robots.txt rules for everyone: the longest matching rule wins. */
export function robotsAllows(robots: string, path: string) {
  let mine = false;
  let agents = false;
  let best = { length: -1, allow: true };
  for (const line of robots.split('\n')) {
    const m = line.replace(/#.*/, '').match(/^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2]];
    if (key === 'user-agent') {
      mine = (agents && mine) || value === '*';
      agents = true;
      continue;
    }
    agents = false;
    if (!mine || !value || (key !== 'allow' && key !== 'disallow')) continue;
    const pattern = new RegExp('^' + value.split('*').map((s) => s.replace(/[.+?^{}()|[\]\\]/g, '\\$&')).join('.*'));
    if (pattern.test(path) && value.length > best.length) best = { length: value.length, allow: key === 'allow' };
  }
  return best.allow;
}

export interface Offer {
  price: number | null;
  currency: string | null;
  in_stock: boolean | null;
}

const num = (v: unknown) => {
  const n = Number(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};
const stockOf = (v: unknown) => (typeof v !== 'string' ? null : /outofstock|soldout|discontinued/i.test(v) ? false : /instock|limitedavailability|onlineonly|preorder/i.test(v) ? true : null);

function findProduct(node: any, depth = 0): any {
  if (!node || typeof node !== 'object' || depth > 6) return null;
  if ([node['@type']].flat().some((t) => t === 'Product' || t === 'ProductGroup') && (node.offers || node.hasVariant)) return node;
  for (const v of Object.values(node)) {
    const found = findProduct(v, depth + 1);
    if (found) return found;
  }
  return null;
}

export function readOffer(html: string): Offer | null {
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try {
      // Some shops leave raw line breaks inside the text, which strict JSON refuses.
      data = JSON.parse(m[1].replace(/[\u0000-\u001f]+/g, ' '));
    } catch {
      continue;
    }
    const p = findProduct(data);
    if (!p) continue;
    const offer: any = [p.offers ?? p.hasVariant?.[0]?.offers].flat()[0];
    if (!offer) continue;
    const spec: any = [offer.priceSpecification].flat()[0];
    const price = num(offer.price ?? offer.lowPrice ?? spec?.price);
    const in_stock = stockOf(offer.availability ?? offer.offers?.[0]?.availability);
    if (price != null || in_stock != null) return { price, currency: offer.priceCurrency ?? spec?.priceCurrency ?? null, in_stock };
  }
  const meta = (name: string) => {
    const tag = html.match(new RegExp(`<[^>]+(?:property|itemprop|name)=["']${name}["'][^>]*>`, 'i'))?.[0];
    return tag?.match(/(?:content|href)=["']([^"']*)["']/i)?.[1];
  };
  const price = num(meta('product:price:amount') ?? meta('og:price:amount') ?? meta('price'));
  if (price == null) return null;
  return { price, currency: meta('product:price:currency') ?? meta('priceCurrency') ?? null, in_stock: stockOf(meta('availability') ?? meta('product:availability')?.replace(/\s/g, '')) };
}

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&ndash;|&#8211;/g, '-').trim();

/** The product's own name, and its pack size when the name states one. */
export function readName(html: string) {
  let name = '';
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      name = String(findProduct(JSON.parse(m[1].replace(/[\u0000-\u001f]+/g, ' ')))?.name ?? '');
    } catch {
      continue;
    }
    if (name) break;
  }
  name = decode(name || (html.match(/property=["']og:title["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? '')).slice(0, 100);
  // "16 g protein" is not a pack size.
  const size = isMultiPack(name) ? null : name.match(/(\d{2,4})\s?(?:g|gm|gms|grams?)\b(?!\s*(?:of\s+)?protein)/i);
  return { name, grams: size ? Number(size[1]) : null };
}

async function robotsFor(origin: string, fetcher: PageFetcher) {
  const r = await fetcher(`${origin}/robots.txt`);
  if (r.status === 429) throw new Busy();
  return r.status === 200 ? r.text : '';
}

export async function checkProduct(db: Db, id: number, fetcher: PageFetcher = fetchPublic, now = new Date(), robots = new Map<string, string>()) {
  const p = db.prepare('SELECT url FROM competitor_products WHERE id = ?').get(id) as { url: string } | undefined;
  if (!p) return 'ok' as const;
  let offer: Offer | null = null;
  let error: string | null = null;
  try {
    const u = new URL(p.url);
    if (!robots.has(u.origin)) robots.set(u.origin, await robotsFor(u.origin, fetcher));
    if (!robotsAllows(robots.get(u.origin)!, u.pathname + u.search)) throw new Error('The site asks programs not to read this page');
    const page = await fetcher(p.url);
    if (page.status === 429) throw new Busy();
    if (page.status !== 200) throw new Error(page.status === 404 ? 'The page is gone' : `The site answered ${page.status}: it may block automatic checks`);
    offer = readOffer(page.text);
    if (!offer) throw new Error('No price data found on the page');
    const { name, grams } = readName(page.text);
    db.prepare("UPDATE competitor_products SET name = CASE WHEN name = '' THEN ? ELSE name END, grams = COALESCE(grams, ?) WHERE id = ?").run(name, grams, id);
  } catch (err) {
    if (err instanceof Busy) return 'busy' as const;
    error = err instanceof Error ? err.message.slice(0, 200) : 'Could not read the page';
  }
  db.prepare('INSERT INTO competitor_observations (product_id, price, currency, in_stock, error, seen_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    offer?.price ?? null,
    offer?.currency ?? null,
    offer?.in_stock == null ? null : offer.in_stock ? 1 : 0,
    error,
    now.toISOString(),
  );
  return 'ok' as const;
}

const bare = (host: string) => host.replace(/^www\./, '');

/** Product page addresses listed in a shop's sitemap. */
export async function discoverProducts(origin: string, fetcher: PageFetcher) {
  const host = bare(new URL(origin).hostname);
  const robots = await robotsFor(origin, fetcher);
  const locs = async (url: string) => {
    const u = new URL(url);
    if (bare(u.hostname) !== host || !robotsAllows(robots, u.pathname + u.search)) return { index: false, urls: [] as string[] };
    const r = await fetcher(url);
    if (r.status === 429) throw new Busy();
    return { index: r.text.includes('<sitemapindex'), urls: r.status === 200 ? [...r.text.matchAll(/<loc>\s*(?:<!\[CDATA\[)?([^<\]]+)/g)].map((m) => decode(m[1])) : [] };
  };
  for (const path of ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml']) {
    const top = await locs(origin + path);
    if (!top.urls.length) continue;
    let pages = top.urls;
    if (top.index) {
      pages = [];
      for (const child of top.urls.filter((u) => /product/i.test(u) && !/product[_-](cat|tag)|taxonom/i.test(u)).slice(0, 5)) pages.push(...(await locs(child)).urls);
    }
    const products = pages.filter((u) => {
      try {
        const x = new URL(u);
        return bare(x.hostname) === host && /\/(products?|shop)\/[^/]+\/?$/i.test(x.pathname);
      } catch {
        return false;
      }
    });
    if (products.length) return [...new Set(products)].slice(0, PER_SHOP);
  }
  return [];
}

/** Adds any pages of a shop that aren't watched yet. */
async function findNew(db: Db, shop: { id: number; url: string }, fetcher: PageFetcher, now: Date) {
  const urls = await discoverProducts(shop.url, fetcher);
  const known = db.prepare('SELECT 1 FROM competitor_products WHERE url = ?');
  const add = db.prepare("INSERT INTO competitor_products (name, url, shop_id, created_at) VALUES ('', ?, ?, ?)");
  let room = MAX_PRODUCTS - (db.prepare('SELECT COUNT(*) n FROM competitor_products').get() as { n: number }).n;
  for (const url of urls) if (room > 0 && !known.get(url)) (add.run(url, shop.id, now.toISOString()), room--);
  if (urls.length) db.prepare('UPDATE competitor_shops SET found_at = ? WHERE id = ?').run(now.toISOString(), shop.id);
  return urls.length;
}

export async function addShop(db: Db, input: { name: string; url: string }, fetcher: PageFetcher = fetchPublic, now = new Date()) {
  let origin: string;
  try {
    const u = new URL(/^https?:\/\//i.test(input.url) ? input.url : `https://${input.url}`);
    origin = u.origin;
  } catch {
    throw new HttpError(400, 'That is not a web address');
  }
  if (db.prepare('SELECT 1 FROM competitor_shops WHERE url = ?').get(origin)) throw new HttpError(409, 'That shop is already watched');
  const name = input.name.trim() || bare(new URL(origin).hostname);
  const id = Number(db.prepare('INSERT INTO competitor_shops (name, url, created_at) VALUES (?, ?, ?)').run(name, origin, now.toISOString()).lastInsertRowid);
  let found = 0;
  let why = 'No products found in that shop’s sitemap. Add its product pages one at a time instead.';
  try {
    found = await findNew(db, { id, url: origin }, fetcher, now);
  } catch (err) {
    why = err instanceof Busy ? 'The shop asked us to slow down. Try again in an hour.' : err instanceof Error ? err.message : why;
  }
  if (!found) {
    db.prepare('DELETE FROM competitor_shops WHERE id = ?').run(id);
    throw new HttpError(400, why);
  }
  return found;
}

export const removeShop = (db: Db, id: number) => void db.prepare('DELETE FROM competitor_shops WHERE id = ?').run(id);

/** Pack sizes are often missing from the page: one figure for every single pack of a shop that lacks one. */
export function setShopGrams(db: Db, shopId: number, grams: number) {
  const set = db.prepare('UPDATE competitor_products SET grams = ? WHERE id = ?');
  for (const p of db.prepare('SELECT id, name FROM competitor_products WHERE shop_id = ? AND grams IS NULL').all(shopId) as { id: number; name: string }[])
    if (p.name && !isMultiPack(p.name)) set.run(grams, p.id);
}

export const setGrams = (db: Db, id: number, grams: number | null) => void db.prepare('UPDATE competitor_products SET grams = ? WHERE id = ?').run(grams, id);

export async function addProduct(db: Db, input: CompetitorInput, fetcher: PageFetcher = fetchPublic, now = new Date()) {
  if ((db.prepare('SELECT COUNT(*) n FROM competitor_products').get() as { n: number }).n >= MAX_PRODUCTS) throw new HttpError(400, `Watch up to ${MAX_PRODUCTS} pages`);
  if (!/^https?:\/\//i.test(input.url)) throw new HttpError(400, 'Paste the full address, starting with https://');
  const id = Number(
    db.prepare('INSERT INTO competitor_products (name, url, grams, created_at) VALUES (?, ?, ?, ?)').run(input.name.trim(), input.url.trim(), input.grams, now.toISOString()).lastInsertRowid,
  );
  await checkProduct(db, id, fetcher, now);
}

/** A page from a shop is only hidden, or the next look at its sitemap would bring it back. */
export function removeProduct(db: Db, id: number) {
  db.prepare('UPDATE competitor_products SET ignored = 1 WHERE id = ? AND shop_id IS NOT NULL').run(id);
  db.prepare('DELETE FROM competitor_products WHERE id = ? AND shop_id IS NULL').run(id);
}

const nameOf = (name: string, url: string) => name || (url.replace(/\/+$/, '').split('/').pop() ?? url).replace(/-/g, ' ');
const per100 = (price: number | null, grams: number | null) => (price && grams ? Math.round((price / grams) * 10_000) / 100 : null);

export function competitorReport(db: Db, now = new Date()): CompetitorReport {
  const products = db
    .prepare(
      `SELECT p.id, p.name, p.url, p.grams, p.shop_id, p.created_at, s.name shop, s.created_at shop_added
       FROM competitor_products p LEFT JOIN competitor_shops s ON s.id = p.shop_id WHERE p.ignored = 0`,
    )
    .all() as { id: number; name: string; url: string; grams: number | null; shop_id: number | null; created_at: string; shop: string | null; shop_added: string | null }[];
  const history = db.prepare('SELECT price, currency, in_stock, error, seen_at FROM competitor_observations WHERE product_id = ? ORDER BY id DESC LIMIT 400');
  const since = new Date(now.getTime() - 14 * 24 * HOUR).toISOString();
  const changes: CompetitorChange[] = [];
  const list: CompetitorProduct[] = products.map((p) => {
    const seen = history.all(p.id) as { price: number | null; currency: string | null; in_stock: number | null; error: string | null; seen_at: string }[];
    // The last good reading stays on screen while a later check fails.
    const good = seen.filter((s) => !s.error);
    const name = nameOf(p.name, p.url);
    const shop = p.shop ?? new URL(p.url).hostname.replace(/^www\./, '');
    for (let i = 0; i < good.length - 1 && good[i].seen_at >= since; i++) {
      const [a, b] = [good[i], good[i + 1]];
      if (a.price != null && b.price != null && a.price !== b.price) changes.push({ at: a.seen_at, shop, name, kind: a.price < b.price ? 'cheaper' : 'dearer', from: b.price, to: a.price });
      if (a.in_stock != null && b.in_stock != null && a.in_stock !== b.in_stock) changes.push({ at: a.seen_at, shop, name, kind: a.in_stock ? 'back' : 'out', from: null, to: null });
    }
    // New in a shop we were already watching.
    if (p.shop_added && p.created_at >= since && Date.parse(p.created_at) - Date.parse(p.shop_added) > HOUR) changes.push({ at: p.created_at, shop, name, kind: 'new', from: null, to: good[0]?.price ?? null });
    const price = good[0]?.price ?? null;
    const points = good.filter((s) => s.price != null).reverse().map((s) => ({ at: s.seen_at, price: s.price! }));
    return {
      id: p.id,
      name,
      url: p.url,
      shop_id: p.shop_id,
      shop,
      grams: p.grams,
      price,
      currency: good[0]?.currency ?? null,
      in_stock: good[0]?.in_stock == null ? null : !!good[0].in_stock,
      error: seen[0]?.error ?? null,
      checked_at: seen[0]?.seen_at ?? null,
      per_100g: per100(price, p.grams),
      // Only the readings where the price moved, and the latest.
      stock: [...new Map(good.filter((s) => s.in_stock != null).reverse().map((s) => [s.seen_at.slice(0, 10), !!s.in_stock]))].slice(-30).map(([day, inStock]) => ({ day, in: inStock })),
      history: points.filter((x, i) => i === 0 || i === points.length - 1 || x.price !== points[i - 1].price),
    };
  });
  return {
    products: list.sort((a, b) => a.name.localeCompare(b.name)),
    shops: db.prepare('SELECT id, name, url FROM competitor_shops ORDER BY name').all() as CompetitorReport['shops'],
    ours: (db.prepare('SELECT id, name, sale_price, pack_grams FROM items WHERE sale_price > 0 AND pack_grams > 0 AND active = 1 AND is_bundle = 0 ORDER BY name').all() as { id: number; name: string; sale_price: number; pack_grams: number }[])
      .filter((i) => meatOf(i.name) !== 'Other' || /jerky/i.test(i.name))
      .map((i) => ({ id: i.id, name: i.name, price: i.sale_price, grams: i.pack_grams, per_100g: per100(i.sale_price, i.pack_grams)! })),
    changes: changes.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 40),
  };
}

/** Price and stock changes seen in the last day, for the morning summary. */
export function competitorChanges(db: Db, now = new Date()) {
  const since = new Date(now.getTime() - 24 * HOUR).toISOString();
  const two = db.prepare('SELECT price, in_stock, seen_at FROM competitor_observations WHERE product_id = ? AND error IS NULL ORDER BY id DESC LIMIT 2');
  const lines: string[] = [];
  for (const p of db.prepare('SELECT id, name, url FROM competitor_products WHERE ignored = 0 ORDER BY name').all() as { id: number; name: string; url: string }[]) {
    const [a, b] = two.all(p.id) as { price: number | null; in_stock: number | null; seen_at: string }[];
    if (!b || a.seen_at < since) continue;
    if (a.price != null && b.price != null && a.price !== b.price) lines.push(`${nameOf(p.name, p.url)}: price ${b.price} → ${a.price}`);
    if (a.in_stock != null && b.in_stock != null && a.in_stock !== b.in_stock) lines.push(`${nameOf(p.name, p.url)}: ${a.in_stock ? 'back in stock' : 'out of stock'}`);
  }
  return lines;
}

const running = new WeakSet<Db>();

/** Checks each page about once a day, and looks through each shop for new products. */
export async function checkDue(db: Db, fetcher: PageFetcher = fetchPublic, now = new Date(), pause = 0) {
  if (running.has(db)) return 0;
  running.add(db);
  try {
    const old = new Date(now.getTime() - 23 * HOUR).toISOString();
    for (const shop of db.prepare('SELECT id, url FROM competitor_shops WHERE found_at IS NULL OR found_at <= ?').all(old) as { id: number; url: string }[])
      await findNew(db, shop, fetcher, now).catch((err) => console.error('Competitor shop not read:', err instanceof Error ? err.message || 'asked to slow down' : err));
    const due = db.prepare(
      `SELECT p.id, p.url FROM competitor_products p WHERE p.ignored = 0
       AND NOT EXISTS (SELECT 1 FROM competitor_observations o WHERE o.product_id = p.id AND o.seen_at > ?)`,
    );
    const robots = new Map<string, string>();
    const done = new Set<number>();
    const busy = new Set<string>();
    // Asked again after each round: a shop may be added while this runs.
    for (;;) {
      const next = (due.all(old) as { id: number; url: string }[]).filter((p) => !done.has(p.id) && !busy.has(new URL(p.url).host));
      if (!next.length) return done.size;
      for (const p of next) {
        if (busy.has(new URL(p.url).host)) continue;
        if (done.size && pause) await new Promise((r) => setTimeout(r, pause).unref());
        if ((await checkProduct(db, p.id, fetcher, now, robots)) === 'busy') busy.add(new URL(p.url).host);
        else done.add(p.id);
      }
    }
  } finally {
    running.delete(db);
  }
}

/** For the Watch button: read the new pages now, without making the screen wait. */
export const readSoon = (db: Db) => void checkDue(db, fetchPublic, new Date(), PAUSE).catch((err) => console.error('Competitor watch failed:', err instanceof Error ? err.message : err));

export function scheduleCompetitors(db: Db) {
  jobScheduled(db, 'Competitor watch', 60);
  const run = async () => {
    try {
      await checkDue(db, fetchPublic, new Date(), PAUSE);
      jobOk(db, 'Competitor watch');
    } catch (err) {
      jobFailed(db, 'Competitor watch', err);
      console.error('Competitor watch failed:', err instanceof Error ? err.message : err);
    }
  };
  setTimeout(() => void run(), 5 * 60_000).unref();
  setInterval(() => void run(), HOUR).unref();
}
