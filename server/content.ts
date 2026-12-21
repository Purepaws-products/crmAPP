// Content studio storage: the image library (pack shots, food photos, the seal, rendered posts),
// posts and the brand kit. See shared/content.ts.
//
// Rendered post images get a long random link (/m/<token>.jpg) because Instagram and WhatsApp fetch
// images from a public address; nothing else in the library is public.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import {
  FORMAT_CHANNELS,
  type Asset,
  type AssetKind,
  type BrandKit,
  type ChannelResult,
  type Channel,
  type Post,
  type Review,
  type PostInput,
  type PostStatus,
  type StoreProductInfo,
} from '../shared/content.ts';

export const SCHEMA_CONTENT = `
CREATE TABLE IF NOT EXISTS content_assets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,            -- pack | photo | logo | render
  file        TEXT NOT NULL,            -- file name in uploads/content
  mime        TEXT NOT NULL,
  width       INTEGER,
  height      INTEGER,
  sku         TEXT,
  label       TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT 'upload', -- upload | store | render
  source_url  TEXT,
  token       TEXT NOT NULL UNIQUE,
  post_id     INTEGER,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_assets_kind ON content_assets(kind, sku);

CREATE TABLE IF NOT EXISTS content_plans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  input       TEXT NOT NULL,            -- JSON PlanInput
  summary     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS content_posts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id      INTEGER,
  title        TEXT NOT NULL,
  pillar       TEXT NOT NULL,
  format       TEXT NOT NULL,
  sku          TEXT,
  channels     TEXT NOT NULL,           -- JSON Channel[]
  slides       TEXT NOT NULL,           -- JSON Slide[]
  captions     TEXT NOT NULL,           -- JSON Captions
  hashtags     TEXT NOT NULL DEFAULT '',
  link         TEXT,
  notes        TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'draft',
  scheduled_at TEXT,
  wa_broadcast INTEGER NOT NULL DEFAULT 0,
  renders      TEXT NOT NULL DEFAULT '[]',
  render_hash  TEXT,
  results      TEXT NOT NULL DEFAULT '{}',
  review       TEXT,
  review_hash  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_content_posts_time ON content_posts(status, scheduled_at);
-- Every call to an image service, to count each day's use against its limit.
CREATE TABLE IF NOT EXISTS content_image_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  ok          INTEGER NOT NULL,
  error       TEXT,
  asset_id    INTEGER,
  created_at  TEXT NOT NULL
);
`;

/** Columns added after the first release. */
export function migrateContent(db: Db) {
  const cols = new Set((db.prepare('PRAGMA table_info(content_posts)').all() as { name: string }[]).map((c) => c.name));
  if (!cols.has('review')) db.exec('ALTER TABLE content_posts ADD COLUMN review TEXT');
  if (!cols.has('review_hash')) db.exec('ALTER TABLE content_posts ADD COLUMN review_hash TEXT');
  const assetCols = new Set((db.prepare('PRAGMA table_info(content_assets)').all() as { name: string }[]).map((c) => c.name));
  if (!assetCols.has('duration_s')) db.exec('ALTER TABLE content_assets ADD COLUMN duration_s REAL');
}

const iso = () => new Date().toISOString();

// ---------- brand kit ----------

export const DEFAULT_BRAND: BrandKit = {
  voice:
    'Kochin Jerky is a small jerky maker from Kochi, Kerala. It talks like a friend who takes meat seriously: short, punchy lines, a bit cheeky, sure of its heat, never corporate. It writes about the real thing: smoke, chilli, the chew, the black pack. Kochi and Kerala come up when they are true, never as forced puns.',
  facts: [
    'Made in small batches in our own kitchen in Kakkanad, Kochi',
    '100% halal beef and chicken from certified local suppliers',
    'High protein: 24 g protein per serving on the pack',
    'Vacuum-sealed, 6 months shelf life unopened; once opened, refrigerate and finish within 3 days',
    'Shipped across India from Kochi',
    'Flavours: Original Smoked (no heat, smoky), Sweet Barbecue, Flaming Hot (high heat, smoky beef with a serious chilli kick), Ghost Jerky (limited edition, ghost pepper)',
    'Our chicken jerky is made for humans, not dogs',
    'Heat scale used in posts (1–5): Original Smoked 1, Sweet Barbecue 1, Flaming Hot 4, Ghost Jerky 5',
  ].join('\n'),
  never_say: ["India's first", 'cheapest', 'any price, offer or date not given in the brief'].join('\n'),
  quotes: [
    'Hits that smokey, homemade flavour — Arjun Ashokan, actor',
    'Clean, high protein and tastes amazing — Sajana Sajeevan, cricketer',
    "Tastes like real grilled meat, it's my go-to on the road — Misriya, 2024 MRF dirt bike champion",
  ].join('\n'),
  hashtags: '#kochinjerky #beefjerky #chickenjerky #kochi',
  link: 'https://kochinjerkycompany.com/store/',
  look: [
    'Grounds are the black of the pouch or Kochin red. White only for the Original pack look. No gradients from one colour to another, no glow, no neon.',
    'One bright thing per slide: the pack, the food or the headline. Everything else stays quiet.',
    'The pack is the real pack shot, big and whole. Never redrawn, warped, recoloured, or cropped through the bull or the name.',
    'Photos are low-key and moody: dark ground, one warm side light, real texture (rattan, dark wood, banana leaf, clay, steel), real ingredients (raw beef, garlic, dried red chillies, pepper), a little smoke.',
    'No bright white studio shots, stock-photo people, plastic-looking food, or Kerala clichés (houseboats, kathakali, coconut-tree clip art).',
    'One brand mark per slide: the red notched ribbon, the bull seal, or the red claw scratches (Ghost and heat posts). Not all of them at once.',
    'No emoji, stickers, sparkles, 3D blobs or clip art inside the images.',
    'Text sits on calm, dark space, never over the busy part of a photo.',
  ].join('\n'),
  type_rules: [
    'Headlines in Bebas Neue capitals, set big: 2 to 5 words a line, at most 3 lines, one headline per slide.',
    'Support lines in Barlow Condensed, sentence case, one line, under 9 words; white or amber on black.',
    'Hierarchy from size and colour: headline, then one support line, then the small marks. Never three things the same size.',
    'Balanced lines: no single word alone on the last line, and a number never breaks from its unit (24 G stays together).',
    'Real punctuation: curly quotes and apostrophes, ₹ right before the price, no "!!", no ALL-CAPS support lines.',
    'Spacing groups things: a headline and its support line sit close; marks keep clear of the edges.',
    "Nothing under Instagram's buttons: keep the top 250 px and bottom 340 px of a story clear, 80 px margins on posts.",
    'Every word must read on a phone: strong contrast against what is behind it.',
  ].join('\n'),
  examples: [],
  posts_per_week: 4,
  post_time: '19:30',
  // Suggestions to edit: the earlier ads used a clay stop-motion look with Bull and Cock as the main pair.
  // Toro and Chikurai come from the TORO game; their looks are the owner's to fill in.
  characters: [
    {
      name: 'Toro',
      look: '',
      personality: '',
      never_changes: '',
      refs: [],
    },
    {
      name: 'Chikurai',
      look: 'Always a pure black silhouette: no face, no colours, no visible features.',
      personality: 'Quiet and composed. She bows to her master.',
      never_changes: 'Pure black silhouette. Never shows a face or colour.',
      refs: [],
    },
    {
      name: 'Bull',
      look: 'A stocky clay bull with curved horns and a broad chest. (Replace with how Bull looks in the ads.)',
      personality: 'Calm, deadpan, slow to react, then very sure of himself. The straight man of the pair.',
      never_changes: '',
      refs: [],
    },
    {
      name: 'Cock',
      look: 'A lean clay rooster with a red comb and wattle. (Replace with how Cock looks in the ads.)',
      personality: 'Loud, cheeky and impatient. Hypes everything, gets the joke wrong first.',
      never_changes: '',
      refs: [],
    },
  ],
  video_rules: [
    'Clay stop-motion look: matte plasticine characters with fingerprint texture, slightly stepped motion, miniature sets built from real materials (dark wood, rattan, banana leaf, clay pots).',
    'Low-key brand light like the photos: dark ground, one warm side light. No neon, no glossy 3D render look.',
    'Vertical 9:16 by default, for Reels, Shorts and Stories.',
    'Each clip 4 to 8 seconds. A short is 3 to 5 clips, 15 to 30 seconds in all. A story is one clip.',
    'The characters look exactly like their reference sheets in every clip.',
    'No words, numbers, prices, logos or pack labels generated in the video. Captions, prices and the real pack are added afterwards.',
    "Keep the top 250 px and bottom 340 px free of anything important: that is where captions and Instagram's buttons go.",
    'Voices only from an approved script. No music with lyrics.',
  ].join('\n'),
};

export function getBrand(db: Db): BrandKit {
  const raw = getSetting(db, 'content_brand');
  const b = raw ? { ...DEFAULT_BRAND, ...(JSON.parse(raw) as Partial<BrandKit>) } : DEFAULT_BRAND;
  // A character sheet deleted from the library drops out of its character.
  const sheets = new Set((db.prepare("SELECT id FROM content_assets WHERE kind = 'character'").all() as { id: number }[]).map((r) => r.id));
  return { ...b, characters: b.characters.map((c) => ({ ...c, refs: c.refs.filter((id) => sheets.has(id)) })) };
}
export function saveBrand(db: Db, b: BrandKit) {
  setSetting(db, 'content_brand', JSON.stringify(b));
  return getBrand(db);
}
export const neverSayList = (b: BrandKit) =>
  b.never_say
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !/^any /i.test(s));

export function storeProducts(db: Db): StoreProductInfo[] {
  const raw = getSetting(db, 'content_store_products');
  return raw ? (JSON.parse(raw) as StoreProductInfo[]) : [];
}

// ---------- files ----------

export const contentDir = (uploadsDir: string) => path.join(uploadsDir, 'content');

export function sniffImage(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return { mime: 'image/png', ext: 'png' };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

/** Width and height from a PNG, JPEG or WebP header. */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  try {
    const t = sniffImage(buf)?.ext;
    if (t === 'png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (t === 'jpg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        i += 2 + len;
      }
      return null;
    }
    if (t === 'webp') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
      }
    }
  } catch {
    return null;
  }
  return null;
}

interface AssetRow {
  id: number;
  kind: AssetKind;
  file: string;
  mime: string;
  width: number | null;
  height: number | null;
  duration_s?: number | null;
  sku: string | null;
  label: string;
  source: Asset['source'];
  source_url: string | null;
  token: string;
  post_id: number | null;
  created_at: string;
}

const toAsset = (r: AssetRow): Asset => ({
  id: r.id,
  kind: r.kind,
  sku: r.sku,
  label: r.label,
  width: r.width,
  height: r.height,
  duration_s: r.duration_s ?? null,
  source: r.source,
  post_id: r.post_id,
  created_at: r.created_at,
  url: `/api/content/assets/${r.id}/file`,
});

export const mediaPath = (token: string) => `/m/${token}.jpg`;

export function addAsset(
  db: Db,
  dir: string,
  bytes: Buffer,
  meta: { kind: AssetKind; sku?: string | null; label?: string; source?: Asset['source']; source_url?: string | null; post_id?: number | null },
): Asset {
  if (meta.kind === 'video') throw new HttpError(400, 'Videos go in through the video upload.');
  const type = sniffImage(bytes);
  if (!type) throw new HttpError(400, 'Send a JPG, PNG or WebP image.');
  if (meta.kind === 'render' && type.ext !== 'jpg') throw new HttpError(400, 'Post images must be JPG (Instagram only takes JPG).');
  const token = crypto.randomBytes(18).toString('base64url');
  const file = `${token}.${type.ext}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), bytes);
  const size = imageSize(bytes);
  const r = db
    .prepare(
      `INSERT INTO content_assets (kind, file, mime, width, height, sku, label, source, source_url, token, post_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(meta.kind, file, type.mime, size?.width ?? null, size?.height ?? null, meta.sku || null, (meta.label ?? '').slice(0, 120), meta.source ?? 'upload', meta.source_url ?? null, token, meta.post_id ?? null, iso());
  return getAsset(db, Number(r.lastInsertRowid))!;
}

/** A video already written to a temporary file in the content folder: renamed to its random name and recorded. */
export function addVideoFile(
  db: Db,
  dir: string,
  tmpFile: string,
  meta: { mime: string; ext: string; width: number | null; height: number | null; duration_s: number | null; sku?: string | null; label?: string; source?: Asset['source'] },
): Asset {
  const token = crypto.randomBytes(18).toString('base64url');
  const file = `${token}.${meta.ext}`;
  fs.renameSync(tmpFile, path.join(dir, file));
  const r = db
    .prepare(
      `INSERT INTO content_assets (kind, file, mime, width, height, duration_s, sku, label, source, token, created_at)
       VALUES ('video', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(file, meta.mime, meta.width, meta.height, meta.duration_s, meta.sku || null, (meta.label ?? '').slice(0, 120), meta.source ?? 'upload', token, iso());
  return getAsset(db, Number(r.lastInsertRowid))!;
}

export function getAsset(db: Db, id: number): Asset | null {
  const r = db.prepare('SELECT * FROM content_assets WHERE id = ?').get(id) as AssetRow | undefined;
  return r ? toAsset(r) : null;
}
const assetRow = (db: Db, id: number) => db.prepare('SELECT * FROM content_assets WHERE id = ?').get(id) as AssetRow | undefined;

export function listAssets(db: Db, kind?: AssetKind): Asset[] {
  const rows = (
    kind ? db.prepare('SELECT * FROM content_assets WHERE kind = ? ORDER BY id DESC').all(kind) : db.prepare("SELECT * FROM content_assets WHERE kind != 'render' ORDER BY id DESC").all()
  ) as unknown as AssetRow[];
  return rows.map(toAsset);
}

export function updateAsset(db: Db, id: number, patch: { kind?: AssetKind; sku?: string | null; label?: string }) {
  const a = assetRow(db, id);
  if (!a || a.kind === 'render') throw new HttpError(404, 'No such image');
  if (patch.kind && (a.kind === 'video') !== (patch.kind === 'video')) throw new HttpError(400, 'A video stays a video, and a picture a picture.');
  db.prepare('UPDATE content_assets SET kind = ?, sku = ?, label = ? WHERE id = ?').run(patch.kind ?? a.kind, patch.sku === undefined ? a.sku : patch.sku || null, patch.label ?? a.label, id);
  return getAsset(db, id)!;
}

export function deleteAsset(db: Db, dir: string, id: number) {
  const a = assetRow(db, id);
  if (!a) return false;
  db.prepare('DELETE FROM content_assets WHERE id = ?').run(id);
  fs.rmSync(path.join(dir, a.file), { force: true });
  return true;
}

export function assetFile(db: Db, dir: string, id: number) {
  const a = assetRow(db, id);
  return a ? { file: path.join(dir, a.file), mime: a.mime } : null;
}

/** GET /m/<token>.jpg: rendered post images only, for Instagram, Facebook and WhatsApp to fetch. */
export function mediaHandler(db: Db, dir: string) {
  return (req: Request, res: Response) => {
    const token = String(req.params.file ?? '').replace(/\.jpg$/, '');
    const a = /^[\w-]{20,40}$/.test(token) ? (db.prepare("SELECT * FROM content_assets WHERE token = ? AND kind = 'render'").get(token) as AssetRow | undefined) : undefined;
    const file = a && path.join(dir, a.file);
    if (!a || !fs.existsSync(file!)) {
      res.status(404).type('text').send('Not found');
      return;
    }
    res.set('cache-control', 'public, max-age=86400').type(a.mime).sendFile(file!);
  };
}

// ---------- import from the online store ----------

const stripHtml = (s: string) =>
  s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#8217;|&rsquo;/g, '’')
    .replace(/&#?\w+;/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Which store photos to bring in, and as what. Backs of packs and nutrition labels are skipped. */
export function storeImageKind(url: string): AssetKind | null {
  const name = url.split('/').pop()!.toLowerCase();
  if (/back|nutri|size-chart/.test(name)) return null;
  if (/\.png(\?|$)/.test(name)) return 'pack';
  if (/\.(jpe?g|webp)(\?|$)/.test(name)) return 'photo';
  return null;
}

/** Pack shots and food photos of every product with a SKU (the tees have none), plus the seal. */
export async function importFromStore(db: Db, dir: string, storeUrl: string, fetchImpl: typeof fetch = fetch) {
  const base = storeUrl.replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/wp-json/wc/store/v1/products?per_page=100`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new HttpError(502, `Couldn't read the store's products (HTTP ${res.status})`);
  const list = (await res.json()) as any[];
  const products: StoreProductInfo[] = [];
  const wanted: { url: string; kind: AssetKind; sku: string | null; label: string }[] = [];
  for (const p of list) {
    const sku = String(p?.sku ?? '').trim();
    if (!sku) continue;
    const name = stripHtml(String(p.name ?? sku));
    const minor = Number(p.prices?.currency_minor_unit ?? 2);
    const price = p.prices?.price != null ? Number(p.prices.price) / 10 ** minor : null;
    products.push({ sku, name, price, link: p.permalink ? String(p.permalink) : null, description: stripHtml(String(p.short_description || p.description || '')).slice(0, 600) });
    const seen = new Set<string>();
    for (const img of p.images ?? []) {
      const url = String(img?.src ?? '');
      const kind = url && storeImageKind(url);
      if (!kind || seen.has(url)) continue;
      seen.add(url);
      wanted.push({ url, kind, sku, label: name });
    }
  }
  wanted.push({ url: `${base}/wp-content/uploads/2025/12/kochinjerkycompany.com-logo-transparent-logo-transparent.png`, kind: 'logo', sku: null, label: 'Kochin Jerky seal' });
  setSetting(db, 'content_store_products', JSON.stringify(products));

  let added = 0;
  let failed = 0;
  const have = db.prepare('SELECT 1 FROM content_assets WHERE source_url = ?');
  for (const w of wanted) {
    if (have.get(w.url)) continue;
    try {
      const r = await fetchImpl(w.url, { signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const bytes = Buffer.from(await r.arrayBuffer());
      if (bytes.length > 15 * 1024 * 1024) throw new Error('too large');
      addAsset(db, dir, bytes, { kind: w.kind, sku: w.sku, label: w.label, source: 'store', source_url: w.url });
      added++;
    } catch {
      failed++;
    }
  }
  return { products: products.length, added, failed };
}

// ---------- posts ----------

interface PostRow {
  id: number;
  plan_id: number | null;
  title: string;
  pillar: string;
  format: string;
  sku: string | null;
  channels: string;
  slides: string;
  captions: string;
  hashtags: string;
  link: string | null;
  notes: string;
  status: PostStatus;
  scheduled_at: string | null;
  wa_broadcast: number;
  renders: string;
  render_hash: string | null;
  results: string;
  review: string | null;
  review_hash: string | null;
  created_at: string;
  updated_at: string;
}

export const designHash = (p: Pick<PostInput, 'format' | 'slides'>) => crypto.createHash('sha1').update(JSON.stringify({ f: p.format, s: p.slides })).digest('hex');
/** A brand check holds while the design and every word on the post stay the same. */
export const reviewHash = (p: Pick<PostInput, 'format' | 'slides' | 'captions' | 'hashtags'>) =>
  crypto.createHash('sha1').update(JSON.stringify({ f: p.format, s: p.slides, c: p.captions, h: p.hashtags })).digest('hex');

export function setReview(db: Db, id: number, review: Review, hash: string) {
  db.prepare('UPDATE content_posts SET review = ?, review_hash = ? WHERE id = ?').run(JSON.stringify(review), hash, id);
}

function toPost(db: Db, r: PostRow): Post {
  const p = {
    id: r.id,
    plan_id: r.plan_id,
    title: r.title,
    pillar: r.pillar,
    format: r.format,
    sku: r.sku,
    channels: JSON.parse(r.channels),
    slides: JSON.parse(r.slides),
    captions: JSON.parse(r.captions),
    hashtags: r.hashtags,
    link: r.link,
    notes: r.notes,
    status: r.status,
    scheduled_at: r.scheduled_at,
    wa_broadcast: !!r.wa_broadcast,
    renders: JSON.parse(r.renders) as number[],
    results: JSON.parse(r.results),
    created_at: r.created_at,
    updated_at: r.updated_at,
  } as Omit<Post, 'renders_fresh' | 'render_urls' | 'review' | 'review_fresh'>;
  const tokens = p.renders.map((id) => (db.prepare('SELECT token FROM content_assets WHERE id = ?').get(id) as { token: string } | undefined)?.token);
  const renders_fresh = p.renders.length === p.slides.length && tokens.every(Boolean) && r.render_hash === designHash(p);
  const review = r.review ? (JSON.parse(r.review) as Review) : null;
  return {
    ...p,
    renders_fresh,
    render_urls: tokens.map((t) => (t ? mediaPath(t) : '')),
    review,
    review_fresh: !!review && renders_fresh && r.review_hash === reviewHash(p),
  };
}

export function getPost(db: Db, id: number): Post | null {
  const r = db.prepare('SELECT * FROM content_posts WHERE id = ?').get(id) as PostRow | undefined;
  return r ? toPost(db, r) : null;
}

/** Posts planned between two India dates (inclusive), plus unplanned drafts. */
export function listPosts(db: Db, from?: string, to?: string): Post[] {
  const rows = (
    from && to
      ? db
          .prepare(
            `SELECT * FROM content_posts WHERE scheduled_at IS NULL
               OR date(scheduled_at, '+330 minutes') BETWEEN ? AND ? ORDER BY scheduled_at IS NULL, scheduled_at, id`,
          )
          .all(from, to)
      : db.prepare('SELECT * FROM content_posts ORDER BY scheduled_at IS NULL, scheduled_at DESC, id DESC LIMIT 300').all()
  ) as unknown as PostRow[];
  return rows.map((r) => toPost(db, r));
}

const cleanChannels = (format: PostInput['format'], channels: Channel[]) => [...new Set(channels)].filter((c) => FORMAT_CHANNELS[format].includes(c));

export function createPost(db: Db, input: PostInput, planId: number | null = null): Post {
  const now = iso();
  const r = db
    .prepare(
      `INSERT INTO content_posts (plan_id, title, pillar, format, sku, channels, slides, captions, hashtags, link, notes, status, scheduled_at, wa_broadcast, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
    )
    .run(
      planId,
      input.title,
      input.pillar,
      input.format,
      input.sku,
      JSON.stringify(cleanChannels(input.format, input.channels)),
      JSON.stringify(input.slides),
      JSON.stringify(input.captions),
      input.hashtags,
      input.link,
      input.notes,
      input.scheduled_at,
      input.wa_broadcast ? 1 : 0,
      now,
      now,
    );
  return getPost(db, Number(r.lastInsertRowid))!;
}

const editable = (p: Post | null) => {
  if (!p) throw new HttpError(404, 'No such post');
  if (p.status === 'publishing' || p.status === 'published') throw new HttpError(409, 'This post is already out. Duplicate it to make a new one.');
  return p;
};

export function updatePost(db: Db, id: number, input: PostInput): Post {
  const p = editable(getPost(db, id));
  if (input.format === 'carousel' && input.slides.length < 2) throw new HttpError(400, 'A carousel needs at least 2 slides.');
  if (input.format !== 'carousel' && input.slides.length !== 1) input = { ...input, slides: input.slides.slice(0, 1) };
  db.prepare(
    `UPDATE content_posts SET title = ?, pillar = ?, format = ?, sku = ?, channels = ?, slides = ?, captions = ?, hashtags = ?, link = ?, notes = ?,
       scheduled_at = ?, wa_broadcast = ?, status = ?, updated_at = ? WHERE id = ?`,
  ).run(
    input.title,
    input.pillar,
    input.format,
    input.sku,
    JSON.stringify(cleanChannels(input.format, input.channels)),
    JSON.stringify(input.slides),
    JSON.stringify(input.captions),
    input.hashtags,
    input.link,
    input.notes,
    input.scheduled_at,
    input.wa_broadcast ? 1 : 0,
    // Any edit takes a scheduled post back to draft, so nothing changed goes out unseen.
    p.status === 'scheduled' ? 'draft' : p.status === 'failed' ? 'draft' : p.status,
    iso(),
    id,
  );
  return getPost(db, id)!;
}

export function duplicatePost(db: Db, id: number): Post {
  const p = getPost(db, id);
  if (!p) throw new HttpError(404, 'No such post');
  return createPost(db, { ...p, title: `${p.title} (copy)`, scheduled_at: null }, p.plan_id);
}

export function deletePost(db: Db, dir: string, id: number) {
  const p = getPost(db, id);
  if (!p) return false;
  if (p.status === 'publishing') throw new HttpError(409, 'This post is being posted right now.');
  transaction(db, () => {
    for (const a of db.prepare("SELECT id FROM content_assets WHERE post_id = ? AND kind = 'render'").all(id) as { id: number }[]) deleteAsset(db, dir, a.id);
    db.prepare('DELETE FROM content_posts WHERE id = ?').run(id);
  });
  return true;
}

/** Saves the images rendered from the post's current design, in slide order; old renders are removed. */
export function setRenders(db: Db, dir: string, id: number, ids: number[]): Post {
  const p = editable(getPost(db, id));
  if (ids.length !== p.slides.length) throw new HttpError(400, `This post has ${p.slides.length} slide${p.slides.length === 1 ? '' : 's'}; send one image for each.`);
  for (const a of ids) {
    const r = assetRow(db, a);
    if (!r || r.kind !== 'render' || r.post_id !== id) throw new HttpError(400, 'Those images are not this post\'s.');
  }
  transaction(db, () => {
    db.prepare('UPDATE content_posts SET renders = ?, render_hash = ? WHERE id = ?').run(JSON.stringify(ids), designHash(p), id);
    for (const old of db.prepare("SELECT id FROM content_assets WHERE post_id = ? AND kind = 'render'").all(id) as { id: number }[])
      if (!ids.includes(old.id)) deleteAsset(db, dir, old.id);
  });
  return getPost(db, id)!;
}

export function setStatus(db: Db, id: number, status: PostStatus, scheduledAt?: string | null) {
  if (scheduledAt !== undefined) db.prepare('UPDATE content_posts SET status = ?, scheduled_at = ?, updated_at = ? WHERE id = ?').run(status, scheduledAt, iso(), id);
  else db.prepare('UPDATE content_posts SET status = ?, updated_at = ? WHERE id = ?').run(status, iso(), id);
}

export function setResult(db: Db, id: number, channel: Channel, r: ChannelResult) {
  const p = getPost(db, id)!;
  db.prepare('UPDATE content_posts SET results = ? WHERE id = ?').run(JSON.stringify({ ...p.results, [channel]: r }), id);
}

/** The pack shot to use for a product: the first one in the library, newest uploads first. */
export function packFor(db: Db, sku: string | null): number | null {
  if (!sku) return null;
  const r = db.prepare("SELECT id FROM content_assets WHERE kind = 'pack' AND sku = ? ORDER BY source = 'upload' DESC, id LIMIT 1").get(sku) as { id: number } | undefined;
  return r?.id ?? null;
}

/** A food photo for a product (any product if it has none), the least used one first. */
export function photoFor(db: Db, sku: string | null, used: Map<number, number>): number | null {
  const rows = db.prepare("SELECT id, sku FROM content_assets WHERE kind = 'photo' ORDER BY id").all() as { id: number; sku: string | null }[];
  const own = rows.filter((r) => sku && r.sku === sku);
  const pool = own.length ? own : rows;
  if (!pool.length) return null;
  const pick = [...pool].sort((a, b) => (used.get(a.id) ?? 0) - (used.get(b.id) ?? 0))[0];
  used.set(pick.id, (used.get(pick.id) ?? 0) + 1);
  return pick.id;
}

export const logoId = (db: Db) => (db.prepare("SELECT id FROM content_assets WHERE kind = 'logo' ORDER BY source = 'upload' DESC, id LIMIT 1").get() as { id: number } | undefined)?.id ?? null;
