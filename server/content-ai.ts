// Claude plans the content calendar and writes the words: slide text and a caption per channel.
// The graphics themselves are drawn from brand layouts in the browser, with real pack shots and
// photos, so nothing here invents images.
//
// Settings (environment):
//   ANTHROPIC_API_KEY   a Claude API key (console.anthropic.com), shared with the ads analysis
import { audienceProfile, audienceText } from './audience.ts';
import { googleInsights } from './google-insights.ts';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { listCoupons } from './store-coupons.ts';
import fs from 'node:fs';
import { assetFile, createPost, getBrand, getPost, neverSayList, packFor, photoFor, reviewHash, setReview, storeProducts, updatePost } from './content.ts';
import {
  CHANNELS,
  FORMAT_CHANNELS,
  FORMATS,
  LAYOUTS,
  LAYOUT_INFO,
  PILLARS,
  PILLAR_LABELS,
  REVIEW_AREAS,
  REVIEW_SEVERITIES,
  RISKY_CLAIMS,
  STOCK_PHRASES,
  checkCopy,
  postCopyFields,
  verdictOf,
  TONES,
  fromIst,
  istDate,
  type Layout,
  type PlanInput,
  type PlanResult,
  type Post,
  type PostInput,
  type Slide,
} from '../shared/content.ts';

/** Sends a prompt to Claude and returns the parsed JSON answer (swapped out in tests). */
/** Text, or text and images (base64) in order. Images are JPEG unless mime says otherwise. */
export type ContentPart = { type: 'text'; text: string } | { type: 'image'; data: string; mime?: string };
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
export type ContentCaller = <T>(system: string, user: string | ContentPart[], schema: z.ZodType<T>) => Promise<T>;

export function claudeContentCaller(apiKey: string): ContentCaller {
  const client = new Anthropic({ apiKey });
  return async (system, user, schema) => {
    // Streamed: a two-week plan is long, and streaming avoids request timeouts.
    const msg = await client.beta.messages
      .stream({
        model: 'claude-opus-5-5',
        max_tokens: 48000,
        output_config: { effort: 'high', format: betaZodOutputFormat(schema) },
        // If a safety check ever declines, the API retries on another model instead of failing.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system,
        messages: [
          {
            role: 'user',
            content:
              typeof user === 'string'
                ? user
                : user.map((p) => (p.type === 'text' ? { type: 'text' as const, text: p.text } : { type: 'image' as const, source: { type: 'base64' as const, media_type: (p.mime ?? 'image/jpeg') as ImageMime, data: p.data } })),
          },
        ],
      })
      .finalMessage();
    if (msg.stop_reason === 'refusal') throw new HttpError(502, 'Claude declined to write this. Change the brief and try again.');
    if (msg.stop_reason === 'max_tokens') throw new HttpError(502, 'The plan was too long to finish. Plan fewer weeks at a time.');
    if (!msg.parsed_output) throw new HttpError(502, 'Claude sent back something that was not a plan. Try again.');
    return msg.parsed_output as z.infer<typeof schema>;
  };
}

// ---------- what Claude returns ----------

export const SlideOut = z.object({
  layout: z.enum(LAYOUTS),
  headline: z.string(),
  sub: z.string(),
  body: z.string(),
  tone: z.enum(TONES),
  heat: z.number().int().nullable(),
  show_price: z.boolean(),
  code: z.string().nullable(),
  use_photo: z.boolean(),
});
const CopyOut = z.object({
  title: z.string(),
  pillar: z.enum(PILLARS),
  format: z.enum(FORMATS),
  sku: z.string().nullable(),
  channels: z.array(z.enum(CHANNELS)),
  why: z.string(),
  slides: z.array(SlideOut),
  caption_instagram: z.string(),
  caption_facebook: z.string(),
  caption_whatsapp: z.string(),
  hashtags: z.array(z.string()),
});
const PostOut = CopyOut.extend({ day: z.string(), time: z.string() });
const PlanOut = z.object({ summary: z.string(), posts: z.array(PostOut) });
type CopyOut = z.infer<typeof CopyOut>;

// ---------- the brief Claude works from ----------

const USES_PACK: Layout[] = ['ribbon', 'stack', 'heat', 'facts', 'quote', 'offer'];

const SYSTEM = `You are the social media lead for Kochin Jerky Company, a small meat-jerky maker in Kochi, Kerala that sells across India from its own website. You plan posts for Instagram, Facebook and WhatsApp and write every word on them. The owner reviews each post in the CRM before anything goes out.

How the posts are made: each image is drawn by the CRM from a fixed brand layout, using the real pack shots and food photos in the library. You choose the layout and write its text; you never describe or invent pictures.

Layouts (one per slide):
${LAYOUTS.map((l) => `- ${l}: ${LAYOUT_INFO[l].hint}`).join('\n')}
Tones: black (the brand's black pouch, the default), red (brand red #B9121B, loud), white (like the Original pack's label).

The brand's art style: black pouches, chunky condensed capitals (Bebas Neue), red chevron ribbons, the round bull-head seal "Smoked · Sun dried · Savoury", red claw marks on the Ghost pack, moody dark food photos on rattan with raw beef, garlic and chillies. The site's own lines show the register: "Tear into instinct", "From sweet to fire hot", "Stock up, snack later", "From Kochi, for India", "Craft chicken jerky (made for humans)".

Writing rules. These matter more than anything else:
- Sound like a person who makes jerky in Kochi talking to a friend, not like a brand account or an ad. Plain words, short sentences, a little cheek.
- Be specific and physical: smoke, the chilli heat that creeps up, the chew, pepper, garlic, the vacuum-sealed pack, a bike ride, a long shift, cricket on TV. Every detail must be true to the brand facts given.
- Headlines: 2 to 5 words per line, at most 3 lines, something a person would actually say. No puns that need explaining. Subs: one line, under 9 words.
- Instagram caption: the first line must work on its own (it shows before "more"). 2 to 5 short lines in all. End with one clear next step (link in bio, order on WhatsApp, or DM us). 0 to 2 emoji, only where they carry meaning. No hashtags in the caption; put 3 to 5 specific ones in "hashtags".
- Facebook caption: 1 to 3 sentences, then the shop link on its own line.
- WhatsApp text: one paragraph under 280 characters, no line breaks. It goes to existing customers after "Hi <first name>," so don't greet them again.
- Never use these words or phrases: ${STOCK_PHRASES.join(', ')}.
- Never claim: ${RISKY_CLAIMS.join(', ')}; nor anything in the brand's "never say" list.
- Never invent quotes, reviews, customer names, numbers, prices, discounts, dates or awards. Quotes come only from the brand's real quote list, word for word. Offer posts only use discount codes listed as active or given in the brief. Facts slides only use the brand facts.
- Prices, when shown, come from the product list. Set show_price only for product posts.

Planning rules:
- Spread the pillars (${PILLARS.map((p) => `${p}: ${PILLAR_LABELS[p]}`).join('; ')}). At most one offer post a week unless the brief asks for more.
- Rotate products, putting weight on the best sellers, and rotate layouts and tones: no two posts in a row with the same layout.
- Never use the scene layout: the owner makes scenes by hand.
- photo and seal layouts, and use_photo, need food photos in the library; if there are none, don't use them.
- heat layout: set heat (1 to 5) from the brand's heat scale; null on every other layout.
- A carousel has 2 to 6 slides that tell one idea in order; posts and stories have exactly 1 slide.
- Stories are for quick, loud moments (heat, offer, a single fact). Use the channels asked for; WhatsApp suits offers, launches and restock news more than daily posts.
- Tie posts to real dates in the window (Christmas, New Year, Republic Day, Vishu, Onam...) only when you are sure of the date that year. Otherwise skip the occasion.
- "why" is one plain sentence for the owner on what the post is for.`;

function salesBySku(db: Db) {
  return db
    .prepare(
      `SELECT i.sku, MAX(i.name) AS name, SUM(i.quantity) AS units FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.placed_at >= datetime('now', '-60 days') AND o.stage != 'cancelled' GROUP BY i.sku ORDER BY units DESC LIMIT 10`,
    )
    .all() as { sku: string; name: string; units: number }[];
}

export function context(db: Db, today: string) {
  const b = getBrand(db);
  const products = storeProducts(db);
  const packs = new Set((db.prepare("SELECT DISTINCT sku FROM content_assets WHERE kind = 'pack' AND sku IS NOT NULL").all() as { sku: string }[]).map((r) => r.sku));
  const photos = (db.prepare("SELECT sku, COUNT(*) n FROM content_assets WHERE kind = 'photo' GROUP BY sku").all() as { sku: string | null; n: number }[]) ?? [];
  const coupons = listCoupons(db, today).filter((c) => c.active);
  const recent = db.prepare('SELECT title, pillar, format, slides, scheduled_at FROM content_posts ORDER BY id DESC LIMIT 30').all() as {
    title: string;
    pillar: string;
    format: string;
    slides: string;
    scheduled_at: string | null;
  }[];
  const who = audienceText(audienceProfile(db));
  const searched = googleInsights(db).search_terms.filter((s) => s.clicks > 0).slice(0, 12);
  const lines = [
    `Today in India: ${today}.`,
    '',
    `Brand voice (owner's words): ${b.voice}`,
    '',
    'Brand facts (the only facts you may state):',
    ...b.facts.split('\n').filter(Boolean).map((f) => `- ${f}`),
    '',
    'Never say:',
    ...b.never_say.split('\n').filter(Boolean).map((f) => `- ${f}`),
    '',
    'How the images should look (art direction):',
    ...b.look.split('\n').filter(Boolean).map((f) => `- ${f}`),
    '',
    'Type rules (write headlines and sub lines that fit them):',
    ...b.type_rules.split('\n').filter(Boolean).map((f) => `- ${f}`),
    '',
    'Real quotes you may use word for word ("quote — who"):',
    ...(b.quotes.trim() ? b.quotes.split('\n').filter(Boolean).map((f) => `- ${f}`) : ['- (none)']),
    '',
    `Always-on hashtags (added automatically, don't repeat them): ${b.hashtags || '(none)'}`,
    `Shop link: ${b.link}`,
    '',
    'Products (sku | name | price | pack shot in library | description):',
    ...(products.length
      ? products.map((p) => `- ${p.sku} | ${p.name} | ${p.price != null ? `₹${p.price}` : 'price unknown'} | ${packs.has(p.sku) ? 'pack shot' : 'no pack shot'} | ${p.description.slice(0, 220)}`)
      : ['- (no products imported yet; plan brand posts with sku null)']),
    '',
    `Food photos in the library: ${photos.reduce((s, r) => s + r.n, 0)} (${photos.map((r) => `${r.sku ?? 'general'}: ${r.n}`).join(', ') || 'none'}).`,
    '',
    'Best sellers, last 60 days (units):',
    ...(salesBySku(db).map((s) => `- ${s.sku} ${s.name}: ${s.units}`) || []),
    '',
    'Who buys (write for these people; never mention ages, gender or these figures in a post):',
    ...(who.length ? who : ['- (not known yet)']),
    '',
    'What people searched on Google before clicking our ads (their words; use them, never quote figures):',
    ...(searched.length ? searched.map((s) => `- "${s.term}"${s.conversions > 0 ? ' (bought)' : ''}`) : ['- (no Google data yet)']),
    '',
    'Active discount codes:',
    ...(coupons.length ? coupons.map((c) => `- ${c.code.toUpperCase()}: ${c.label}${c.expires ? `, ends ${c.expires}` : ''}`) : ['- (none)']),
    '',
    'Recent posts, newest first (avoid repeating their angle):',
    ...(recent.length
      ? recent.map((r) => `- ${r.scheduled_at ? istDate(r.scheduled_at) : 'unscheduled'} ${r.format} "${r.title}" (${r.pillar}, ${(JSON.parse(r.slides) as Slide[]).map((s) => s.layout).join('/')})`)
      : ['- (none yet)']),
  ];
  return { brand: b, products, text: lines.join('\n') };
}

// ---------- turning Claude's answer into posts ----------

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n).trimEnd() : s);

export function toInput(db: Db, out: CopyOut, brandTags: string, shopLink: string, skus: Map<string, string | null>, used: Map<number, number>, keep?: Post): PostInput {
  const sku = out.sku && skus.has(out.sku) ? out.sku : null;
  const count = out.format === 'carousel' ? Math.min(6, Math.max(2, out.slides.length)) : 1;
  const raw = out.slides.slice(0, count);
  while (raw.length < count) raw.push({ ...raw[raw.length - 1] });
  const slides: Slide[] = raw.map((s, i) => {
    const pack = USES_PACK.includes(s.layout) ? (keep?.slides[i]?.pack_id ?? packFor(db, sku)) : null;
    const wantsPhoto = s.layout === 'photo' || s.use_photo || (s.layout === 'seal' && i === 0);
    return {
      // Scenes are made by hand in the studio; a planned post uses a photo instead.
      layout: s.layout === 'scene' ? 'photo' : s.layout,
      headline: clip(s.headline.trim(), 80),
      sub: clip(oneLine(s.sub), 90),
      body: clip(s.body.trim(), 400),
      tone: s.tone,
      heat: s.layout === 'heat' ? Math.min(5, Math.max(1, s.heat ?? 3)) : null,
      show_price: !!s.show_price && !!sku,
      code: s.layout === 'offer' && s.code ? s.code.trim().toUpperCase().slice(0, 24) : null,
      pack_id: pack,
      photo_id: wantsPhoto ? (keep?.slides[i]?.photo_id ?? photoFor(db, sku, used)) : null,
    };
  });
  const tags = [...new Set([...out.hashtags, ...brandTags.split(/\s+/)].map((t) => t.trim()).filter((t) => /^#[\p{L}\p{N}_]+$/u.test(t)))].slice(0, 8);
  const link = (sku && skus.get(sku)) || shopLink;
  return {
    title: clip(oneLine(out.title), 120) || 'Untitled post',
    pillar: out.pillar,
    format: out.format,
    sku,
    channels: [...new Set(out.channels)].filter((c) => FORMAT_CHANNELS[out.format].includes(c)),
    slides,
    captions: {
      instagram: out.caption_instagram.trim(),
      facebook: out.caption_facebook.includes(link) ? out.caption_facebook.trim() : `${out.caption_facebook.trim()}\n\n${link}`,
      whatsapp: clip(oneLine(out.caption_whatsapp), 600),
    },
    hashtags: tags.join(' '),
    link,
    notes: oneLine(out.why),
    scheduled_at: keep?.scheduled_at ?? null,
    wa_broadcast: keep?.wa_broadcast ?? false,
  };
}

export async function planContent(db: Db, call: ContentCaller, input: PlanInput, now = new Date()): Promise<PlanResult> {
  const today = istDate(now.toISOString());
  const { brand, products, text } = context(db, today);
  const days = input.weeks * 7;
  const to = istDate(new Date(Date.parse(`${input.from}T00:00:00Z`) + (days - 1) * 86_400_000).toISOString());
  const total = Math.round(input.weeks * input.per_week);
  const formats = ['post', ...(input.carousels ? ['carousel'] : []), ...(input.stories ? ['story'] : [])].join(', ');
  const user = [
    text,
    '',
    `Plan ${total} posts from ${input.from} to ${to} (about ${input.per_week} a week), spread over different days, never two on one day.`,
    `Formats allowed: ${formats}. Channels: ${input.channels.join(', ')}. Default posting time ${brand.post_time} India time; vary it a little when a post suits another time of day (HH:MM, 24-hour).`,
    `Owner's brief for this period: ${input.brief.trim() || '(none: use your judgement)'}`,
    '',
    'Return a one-paragraph "summary" of the plan for the owner, then the posts in date order. "day" is YYYY-MM-DD.',
  ].join('\n');
  const out = await call(SYSTEM, user, PlanOut);

  const skus = new Map(products.map((p) => [p.sku, p.link] as [string, string | null]));
  const used = new Map<number, number>();
  const planId = Number(
    db.prepare('INSERT INTO content_plans (input, summary, created_at) VALUES (?, ?, ?)').run(JSON.stringify(input), oneLine(out.summary).slice(0, 1500), now.toISOString()).lastInsertRowid,
  );
  const posts: Post[] = [];
  for (const o of out.posts.slice(0, 40)) {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(o.day) && o.day >= input.from && o.day <= to ? o.day : null;
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(o.time) ? o.time : brand.post_time;
    const formatOk = o.format === 'post' || (o.format === 'carousel' && input.carousels) || (o.format === 'story' && input.stories);
    const inputPost = toInput(db, { ...o, format: formatOk ? o.format : 'post', channels: o.channels.filter((c) => input.channels.includes(c)) }, brand.hashtags, brand.link, skus, used);
    if (!inputPost.channels.length) inputPost.channels = input.channels.filter((c) => FORMAT_CHANNELS[inputPost.format].includes(c));
    posts.push(createPost(db, { ...inputPost, scheduled_at: day ? fromIst(day, time) : null }, planId));
  }
  return { plan_id: planId, summary: out.summary.trim(), posts };
}

/** Rewrites one post's words (and, if asked, its layouts) following the owner's note. Pictures stay. */
export async function rewritePost(db: Db, call: ContentCaller, id: number, instruction: string, now = new Date()): Promise<Post> {
  const p = getPost(db, id);
  if (!p) throw new HttpError(404, 'No such post');
  const { brand, products, text } = context(db, istDate(now.toISOString()));
  const current = {
    title: p.title,
    pillar: p.pillar,
    format: p.format,
    sku: p.sku,
    channels: p.channels,
    slides: p.slides.map(({ pack_id: _p, photo_id, ...s }) => ({ ...s, use_photo: photo_id != null })),
    caption_instagram: p.captions.instagram,
    caption_facebook: p.captions.facebook,
    caption_whatsapp: p.captions.whatsapp,
    hashtags: p.hashtags.split(/\s+/).filter(Boolean),
  };
  const user = [
    text,
    '',
    'Here is one post as it stands (JSON):',
    JSON.stringify(current, null, 1),
    '',
    `The owner wants this changed: ${instruction.trim() || 'make it sharper and more specific'}`,
    'Return the whole post with the change made. Keep the format, product and number of slides unless the owner asks otherwise. Keep anything the owner did not ask to change.',
  ].join('\n');
  const out = await call(SYSTEM, user, CopyOut);
  const skus = new Map(products.map((x) => [x.sku, x.link] as [string, string | null]));
  const next = toInput(db, out, brand.hashtags, brand.link, skus, new Map(), p);
  return updatePost(db, id, { ...next, link: p.link ?? next.link, notes: next.notes || p.notes });
}

// ---------- brand check ----------

const REVIEW_SYSTEM = `You are the art director of Kochin Jerky Company, a small jerky maker in Kochi, Kerala. Before a post goes out you check it against the brand guide, the way a careful designer checks a proof. You see each slide exactly as it will be posted, the words that go with it, and sometimes examples the owner says look right.

How to judge:
- Look at each slide as it will appear on a phone. Squint first: what is seen first, and is it the one thing that should be? Then read it closely.
- Judge against the brand guide and the examples, never personal taste. Every problem points at something visible on a slide or in the words. Every fix is concrete: what to change, and to what. No vague words like "cleaner", "more modern" or "more premium".
- Name two or three specific things that work and should stay ("keep").
- The slides are drawn from fixed brand layouts with the real pack shot. The owner can change the layout, tone, headline, sub line, body, pack, photo, price and code, and the captions; not the drawing itself. Phrase fixes in those terms ("cut the headline to 3 words", "switch the tone to black", "pick a photo with a darker left side").

Severity:
- stop: must not go out like this. Text that cannot be read on a phone; text under Instagram's buttons; a claim that is false, risky or not in the brand facts; an invented quote, review, price, discount or date; a warped, wrong or recoloured pack; a product that doesn't match the words; something that would embarrass the brand (a bright stock-looking photo, clip art, emoji in the image).
- fix: clearly weaker than it should be. Weak hierarchy (three things the same size), a word alone on the last line, cramped or uneven spacing, two bright things fighting, a pack that looks pasted on, copy that reads like an ad template or could be about any snack, an Instagram caption whose first line doesn't stand on its own.
- tip: optional polish.

Don't invent problems: a post that follows the guide gets no issues, or tips only. Name a problem once (slide null if it is on every slide). Problems already caught by the automatic word check are listed for you; don't repeat them.

Areas: legibility (can it be read at phone size), contrast, safe_area (Instagram's buttons), type (typography rules), colour (brand colours), product (the pack shot), photo, composition (layout, spacing, what is seen first), copy (the words), claim (facts and claims), brand (overall fit with the guide and examples).

Write for the owner: plain words, short sentences, no design jargon.`;

const ReviewOut = z.object({
  summary: z.string(),
  keep: z.array(z.string()),
  issues: z.array(
    z.object({
      severity: z.enum(REVIEW_SEVERITIES),
      area: z.enum(REVIEW_AREAS),
      slide: z.number().int().nullable(),
      problem: z.string(),
      fix: z.string(),
    }),
  ),
});

const jpeg = (file: string) => fs.readFileSync(file).toString('base64');

/** Claude looks at every slide and the words, against the brand guide and the owner's examples. */
export async function reviewPost(db: Db, call: ContentCaller, dir: string, id: number, now = new Date()): Promise<Post> {
  const p = getPost(db, id);
  if (!p) throw new HttpError(404, 'No such post');
  if (!p.renders_fresh) throw new HttpError(400, 'Save the post first, so its images are drawn.');
  const b = getBrand(db);
  const list = (t: string) => t.split('\n').filter(Boolean).map((x) => `- ${x}`);
  const auto = checkCopy(postCopyFields(p), neverSayList(b));
  const parts: ContentPart[] = [
    {
      type: 'text',
      text: [
        'BRAND GUIDE',
        'Colours: black #0A0A0A (the pouch, default ground), Kochin red #B9121B (ribbons, seal, heat, loud posts), deep red #6A000C (depth on red only), amber #F8BF80 (small support lines on black), white.',
        'Type: Bebas Neue capitals for headlines; Barlow Condensed for support lines.',
        '',
        'How it should look:',
        ...list(b.look),
        '',
        'Type rules:',
        ...list(b.type_rules),
        '',
        `Voice: ${b.voice}`,
        '',
        'Brand facts (the only facts posts may state):',
        ...list(b.facts),
        '',
        'Never say:',
        ...list(b.never_say),
        ...RISKY_CLAIMS.map((c) => `- ${c}`),
        '',
        'Real quotes (the only ones allowed, word for word):',
        ...(b.quotes.trim() ? list(b.quotes) : ['- (none)']),
        '',
        'THE POST',
        `Format: ${p.format} (${p.format === 'story' ? '1080×1920 story' : '1080×1350 feed post'}), ${p.slides.length} slide${p.slides.length > 1 ? 's' : ''}. Product: ${p.sku ?? 'none'}. Goes to: ${p.channels.join(', ') || 'nowhere yet'}.`,
        `What it is for: ${p.notes || '(not given)'}`,
        '',
        `Instagram caption:\n${p.captions.instagram || '(none)'}`,
        '',
        `Hashtags: ${p.hashtags || '(none)'}`,
        '',
        `Facebook caption:\n${p.captions.facebook || '(none)'}`,
        '',
        `WhatsApp text: ${p.captions.whatsapp || '(none)'}`,
        '',
        `Already caught by the automatic word check: ${auto.length ? auto.map((i) => `${i.field}: ${i.text}`).join('; ') : 'nothing'}.`,
      ].join('\n'),
    },
  ];
  p.renders.forEach((rid, i) => {
    const a = assetFile(db, dir, rid);
    if (!a || !fs.existsSync(a.file)) throw new HttpError(400, 'A slide image is missing. Save the post again.');
    parts.push({ type: 'text', text: `Slide ${i + 1} of ${p.renders.length}:` }, { type: 'image', data: jpeg(a.file) });
  });
  // The real pack, so a pack drawn by an image AI can be checked word for word.
  const packId = packFor(db, p.sku);
  const pack = packId ? assetFile(db, dir, packId) : null;
  if (pack && fs.existsSync(pack.file)) {
    parts.push(
      {
        type: 'text',
        text: 'The real pack for this product (not part of the post). Compare every pack in the slides with it: a pack whose shape, colours, artwork, words or numbers differ (for example a different protein figure or weight) is a stop under "product".',
      },
      { type: 'image', data: jpeg(pack.file), mime: pack.mime },
    );
  }
  const examples = b.examples
    .map((eid) => assetFile(db, dir, eid))
    .filter((a): a is { file: string; mime: string } => !!a && IMAGE_MIMES.includes(a.mime) && fs.existsSync(a.file))
    .slice(0, 4);
  if (examples.length) {
    parts.push({ type: 'text', text: `${examples.length} example${examples.length > 1 ? 's' : ''} the owner says look right (not part of this post):` });
    for (const a of examples) parts.push({ type: 'image', data: jpeg(a.file), mime: a.mime });
  }
  parts.push({ type: 'text', text: 'Check the post now.' });

  const out = await call(REVIEW_SYSTEM, parts, ReviewOut);
  const n = p.slides.length;
  const issues = out.issues.slice(0, 12).map((i) => ({
    severity: i.severity,
    area: i.area,
    slide: i.slide != null && i.slide >= 1 && i.slide <= n ? i.slide : null,
    problem: i.problem.trim(),
    fix: i.fix.trim(),
  }));
  setReview(
    db,
    id,
    { verdict: verdictOf(issues), summary: out.summary.trim(), keep: out.keep.map((k) => k.trim()).filter(Boolean).slice(0, 4), issues, at: now.toISOString(), overridden: false },
    reviewHash(p),
  );
  return getPost(db, id)!;
}

/** The owner posts despite a stop from the brand check. */
export function overrideReview(db: Db, id: number): Post {
  const p = getPost(db, id);
  if (!p) throw new HttpError(404, 'No such post');
  if (!p.review || !p.review_fresh) throw new HttpError(400, 'Run the brand check first.');
  setReview(db, id, { ...p.review, overridden: true }, reviewHash(p));
  return getPost(db, id)!;
}
