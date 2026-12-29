// Watches other sellers' public product pages once a day for price and stock. Reads only what the page
// publishes for search engines (schema.org product data), obeys robots.txt, and never fetches an
// address inside our own network.
import dns from 'node:dns/promises';
import net from 'node:net';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import type { CompetitorInput, CompetitorProduct, CompetitorReport } from '../shared/competitors.ts';

const AGENT = 'KochinCrmPriceCheck/1.0';
const HOUR = 3_600_000;
const MAX_BYTES = 3_000_000;
const MAX_PRODUCTS = 50;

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
      data = JSON.parse(m[1].trim());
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

export async function checkProduct(db: Db, id: number, fetcher: PageFetcher = fetchPublic, now = new Date()) {
  const p = db.prepare('SELECT url FROM competitor_products WHERE id = ?').get(id) as { url: string } | undefined;
  if (!p) return;
  let offer: Offer | null = null;
  let error: string | null = null;
  try {
    const u = new URL(p.url);
    const robots = await fetcher(`${u.origin}/robots.txt`);
    if (robots.status === 200 && !robotsAllows(robots.text, u.pathname + u.search)) throw new Error('The site asks programs not to read this page');
    const page = await fetcher(p.url);
    if (page.status !== 200) throw new Error(page.status === 404 ? 'The page is gone' : `The site answered ${page.status}: it may block automatic checks`);
    offer = readOffer(page.text);
    if (!offer) throw new Error('No price data found on the page');
  } catch (err) {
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
}

export async function addProduct(db: Db, input: CompetitorInput, fetcher: PageFetcher = fetchPublic, now = new Date()) {
  if ((db.prepare('SELECT COUNT(*) n FROM competitor_products').get() as { n: number }).n >= MAX_PRODUCTS) throw new HttpError(400, `Watch up to ${MAX_PRODUCTS} pages`);
  if (!/^https?:\/\//i.test(input.url)) throw new HttpError(400, 'Paste the full address, starting with https://');
  const id = Number(
    db
      .prepare('INSERT INTO competitor_products (name, url, our_item_id, grams, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.name.trim(), input.url.trim(), input.our_item_id, input.grams, now.toISOString()).lastInsertRowid,
  );
  await checkProduct(db, id, fetcher, now);
}

export const removeProduct = (db: Db, id: number) => void db.prepare('DELETE FROM competitor_products WHERE id = ?').run(id);

export function competitorReport(db: Db): CompetitorReport {
  const products = db
    .prepare(
      `SELECT p.id, p.name, p.url, p.our_item_id, p.grams, i.name our_name, i.sale_price, i.pack_grams
       FROM competitor_products p LEFT JOIN items i ON i.id = p.our_item_id ORDER BY p.name`,
    )
    .all() as (Pick<CompetitorProduct, 'id' | 'name' | 'url' | 'our_item_id' | 'grams' | 'our_name'> & { sale_price: number | null; pack_grams: number | null })[];
  const history = db.prepare('SELECT price, currency, in_stock, error, seen_at FROM competitor_observations WHERE product_id = ? ORDER BY id DESC LIMIT 400');
  const per100 = (price: number | null, grams: number | null) => (price && grams ? Math.round((price / grams) * 10_000) / 100 : null);
  return {
    products: products.map(({ sale_price, pack_grams, ...p }) => {
      const seen = history.all(p.id) as { price: number | null; currency: string | null; in_stock: number | null; error: string | null; seen_at: string }[];
      // The last good reading stays on screen while a later check fails.
      const good = seen.filter((s) => !s.error);
      const price = good[0]?.price ?? null;
      const before = good.findIndex((s) => s.price != null && s.price !== price);
      return {
        ...p,
        price,
        currency: good[0]?.currency ?? null,
        in_stock: good[0]?.in_stock == null ? null : !!good[0].in_stock,
        error: seen[0]?.error ?? null,
        checked_at: seen[0]?.seen_at ?? null,
        per_100g: per100(price, p.grams),
        our_per_100g: per100(sale_price, pack_grams),
        was: before > 0 ? good[before].price : null,
        changed_at: before > 0 ? good[before - 1].seen_at : null,
      };
    }),
    ours: db.prepare('SELECT id, name FROM items WHERE sale_price > 0 AND pack_grams > 0 AND active = 1 ORDER BY name').all() as { id: number; name: string }[],
  };
}

/** Price and stock changes seen in the last day, for the morning summary. */
export function competitorChanges(db: Db, now = new Date()) {
  const since = new Date(now.getTime() - 24 * HOUR).toISOString();
  const two = db.prepare('SELECT price, in_stock, seen_at FROM competitor_observations WHERE product_id = ? AND error IS NULL ORDER BY id DESC LIMIT 2');
  const lines: string[] = [];
  for (const p of db.prepare('SELECT id, name FROM competitor_products ORDER BY name').all() as { id: number; name: string }[]) {
    const [a, b] = two.all(p.id) as { price: number | null; in_stock: number | null; seen_at: string }[];
    if (!b || a.seen_at < since) continue;
    if (a.price != null && b.price != null && a.price !== b.price) lines.push(`${p.name}: price ${b.price} → ${a.price}`);
    if (a.in_stock != null && b.in_stock != null && a.in_stock !== b.in_stock) lines.push(`${p.name}: ${a.in_stock ? 'back in stock' : 'out of stock'}`);
  }
  return lines;
}

/** Checks each page about once a day. */
export async function checkDue(db: Db, fetcher: PageFetcher = fetchPublic, now = new Date()) {
  const due = db
    .prepare('SELECT p.id FROM competitor_products p WHERE NOT EXISTS (SELECT 1 FROM competitor_observations o WHERE o.product_id = p.id AND o.seen_at > ?)')
    .all(new Date(now.getTime() - 23 * HOUR).toISOString()) as { id: number }[];
  for (const p of due) await checkProduct(db, p.id, fetcher, now);
  return due.length;
}

export function scheduleCompetitors(db: Db) {
  jobScheduled(db, 'Competitor watch', 60);
  const run = async () => {
    try {
      await checkDue(db);
      jobOk(db, 'Competitor watch');
    } catch (err) {
      jobFailed(db, 'Competitor watch', err);
      console.error('Competitor watch failed:', err instanceof Error ? err.message : err);
    }
  };
  setTimeout(() => void run(), 5 * 60_000).unref();
  setInterval(() => void run(), HOUR).unref();
}
