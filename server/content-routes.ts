// /api/content: the content studio (see shared/content.ts).
import { adIdeas } from './ad-ideas.ts';
import { googleAdIdeas } from './google-ad-ideas.ts';
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import {
  addAsset,
  assetFile,
  contentDir,
  createPost,
  deleteAsset,
  deletePost,
  duplicatePost,
  getAsset,
  getBrand,
  getPost,
  importFromStore,
  listAssets,
  listPosts,
  saveBrand,
  setRenders,
  setResult,
  storeProducts,
  updateAsset,
  updatePost,
} from './content.ts';
import { claudeContentCaller, overrideReview, planContent, reviewPost, rewritePost, type ContentCaller } from './content-ai.ts';
import { contentStatus, getConnection, listPages, publishPost, readiness, schedulePost, setConnection, unschedulePost, type PublishDeps } from './content-publish.ts';
import {
  ASSET_KINDS,
  CHANNELS,
  FORMATS,
  IMAGE_PROVIDERS,
  LAYOUTS,
  MAX_CHARACTERS,
  MAX_CHARACTER_REFS,
  PILLARS,
  SHOT_MODES,
  TONES,
  UPLOAD_KINDS,
  blankSlide,
  type PostInput,
} from '../shared/content.ts';
import { directShot, imagesInfo, makeShot, saveImageSettings, type ImageService } from './content-images.ts';
import { videoRouter } from './content-video-routes.ts';

const text = (max: number) => z.string().max(max).default('');
const slideSchema = z.object({
  layout: z.enum(LAYOUTS),
  headline: text(120),
  sub: text(140),
  body: text(600),
  tone: z.enum(TONES),
  heat: z.number().int().min(0).max(5).nullable().default(null),
  show_price: z.boolean().default(false),
  code: z.string().trim().max(24).nullable().default(null),
  pack_id: z.number().int().positive().nullable().default(null),
  photo_id: z.number().int().positive().nullable().default(null),
});
const postSchema = z.object({
  title: z.string().trim().min(1, 'Give the post a name').max(120),
  pillar: z.enum(PILLARS),
  format: z.enum(FORMATS),
  sku: z.string().trim().max(40).nullable().default(null),
  channels: z.array(z.enum(CHANNELS)).max(3),
  slides: z.array(slideSchema).min(1).max(6),
  captions: z.object({ instagram: text(2200), facebook: text(5000), whatsapp: text(600) }),
  hashtags: text(600),
  link: z.string().trim().max(500).nullable().default(null),
  notes: text(1000),
  scheduled_at: z.iso.datetime().nullable().default(null),
  wa_broadcast: z.boolean().default(false),
}) satisfies z.ZodType<PostInput>;
const brandSchema = z.object({
  voice: text(3000),
  facts: text(5000),
  never_say: text(3000),
  quotes: text(3000),
  hashtags: text(300),
  link: z.string().trim().max(300),
  look: text(4000),
  type_rules: text(4000),
  examples: z.array(z.number().int().positive()).max(8).default([]),
  posts_per_week: z.number().int().min(1).max(14),
  post_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM'),
  characters: z
    .array(
      z.object({
        name: z.string().trim().min(1, 'Give every character a name').max(40),
        look: text(1500),
        personality: text(800),
        never_changes: text(800),
        refs: z.array(z.number().int().positive()).max(MAX_CHARACTER_REFS).default([]),
      }),
    )
    .max(MAX_CHARACTERS)
    .refine((cs) => new Set(cs.map((c) => c.name.toLowerCase())).size === cs.length, 'Two characters have the same name')
    .default([]),
  video_rules: text(4000),
});
const shotSchema = z.object({ brief: text(1500), mode: z.enum(SHOT_MODES), format: z.enum(FORMATS), sku: z.string().max(40).nullable().default(null) });
const makeSchema = shotSchema.omit({ brief: true }).extend({
  prompt: z.string().trim().min(20, 'Write the direction first').max(6000),
  refs: z.array(z.number().int().positive()).max(6).default([]),
  provider: z.enum(IMAGE_PROVIDERS).optional(),
  /** A character reference sheet for this character: stored as kind character, labelled with the name. */
  character: z.string().trim().min(1).max(40).optional(),
});
const imageSettingsSchema = z.object({
  order: z.array(z.enum(IMAGE_PROVIDERS)).min(1),
  caps: z.object({ gemini: z.number().int().min(0).max(100), openai: z.number().int().min(0).max(100) }),
});
const adIdeasSchema = z.object({
  test_id: z.number().int().positive(),
  count: z.number().int().min(1).max(5),
  sku: z.string().max(40).nullable().default(null),
  brief: text(1500),
});
const googleAdIdeasSchema = z.object({
  test_id: z.number().int().positive(),
  count: z.number().int().min(1).max(5),
  brief: text(1500),
});
const planSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  weeks: z.number().int().min(1).max(4),
  per_week: z.number().int().min(1).max(7),
  channels: z.array(z.enum(CHANNELS)).min(1, 'Pick at least one channel'),
  stories: z.boolean(),
  carousels: z.boolean(),
  brief: text(2000),
});

export interface ContentRouterOptions {
  uploadsDir: string | null;
  deps: PublishDeps;
  /** Online store address, for importing pack shots. */
  storeUrl: string | null;
  caller?: ContentCaller | null;
  fetchImpl?: typeof fetch;
  /** Image services (Gemini, OpenAI), in no particular order. */
  images?: ImageService[];
}

export function contentRouter(db: Db, opts: ContentRouterOptions) {
  const r = express.Router();
  const dir = () => {
    if (!opts.uploadsDir) throw new HttpError(500, 'No folder for uploads on this server.');
    return contentDir(opts.uploadsDir);
  };
  const ai = () => {
    const key = process.env.ANTHROPIC_API_KEY?.trim();
    const call = opts.caller !== undefined ? opts.caller : key ? claudeContentCaller(key) : null;
    if (!call) throw new HttpError(400, 'Set ANTHROPIC_API_KEY on the server to plan and write with Claude.');
    return call;
  };
  const aiOrNull = () => {
    const key = process.env.ANTHROPIC_API_KEY?.trim();
    return opts.caller !== undefined ? opts.caller : key ? claudeContentCaller(key) : null;
  };
  const images = () => opts.images ?? [];
  const aiReady = () => (opts.caller !== undefined ? !!opts.caller : !!process.env.ANTHROPIC_API_KEY?.trim());
  const found = <T>(x: T | null) => {
    if (!x) throw new HttpError(404, 'Not found');
    return x;
  };

  r.get('/status', (_req, res) => res.json(contentStatus(db, opts.deps, aiReady())));

  // ---------- brand kit and Meta connection ----------
  r.get('/brand', (_req, res) => res.json(getBrand(db)));
  r.get('/products', (_req, res) => res.json(storeProducts(db)));
  r.put('/brand', (req, res) => res.json(saveBrand(db, parse(brandSchema, req.body))));

  r.get('/meta/pages', async (_req, res) => {
    if (!opts.deps.graph) throw new HttpError(400, 'Set META_SOCIAL_TOKEN on the server first.');
    res.json(await listPages(opts.deps.graph));
  });
  r.put('/meta/connection', (req, res) => {
    const c = parse(
      z.object({ page_id: z.string().nullable(), page_name: z.string().nullable(), instagram_id: z.string().nullable(), instagram_name: z.string().nullable() }),
      req.body,
    );
    setConnection(db, c);
    res.json(getConnection(db));
  });

  // ---------- library ----------
  r.get('/assets', (req, res) => {
    const kind = z.enum(ASSET_KINDS).optional().parse(req.query.kind || undefined);
    res.json(listAssets(db, kind));
  });
  r.post('/assets', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '15mb' }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Send a JPG, PNG or WebP image.');
    const q = parse(
      z.object({ kind: z.enum(UPLOAD_KINDS), sku: z.string().max(40).optional(), label: z.string().max(120).optional(), source: z.enum(['upload', 'ai']).optional() }),
      req.query,
    );
    res.status(201).json(addAsset(db, dir(), req.body, { kind: q.kind, sku: q.sku || null, label: q.label ?? '', source: q.source ?? 'upload' }));
  });
  r.post('/assets/import', async (_req, res) => {
    if (!opts.storeUrl) throw new HttpError(400, 'Set WOO_URL (the online store address) on the server first.');
    res.json(await importFromStore(db, dir(), opts.storeUrl, opts.fetchImpl));
  });
  r.patch('/assets/:id', (req, res) => {
    const patch = parse(z.object({ kind: z.enum(UPLOAD_KINDS).optional(), sku: z.string().max(40).nullable().optional(), label: z.string().max(120).optional() }), req.body);
    res.json(updateAsset(db, parseId(req), patch));
  });
  r.delete('/assets/:id', (req, res) => {
    const a = found(getAsset(db, parseId(req)));
    if (a.kind === 'render') throw new HttpError(400, "Post images go when their post does.");
    deleteAsset(db, dir(), a.id);
    res.status(204).end();
  });
  r.get('/assets/:id/file', (req, res) => {
    const f = found(assetFile(db, dir(), parseId(req)));
    res.set('cache-control', 'private, max-age=86400').type(f.mime).sendFile(f.file);
  });

  // ---------- posts ----------
  r.get('/posts', (req, res) => {
    const q = parse(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.query);
    res.json(listPosts(db, q.from, q.to));
  });
  r.post('/posts', (req, res) => {
    const input = req.body && Object.keys(req.body).length ? parse(postSchema, req.body) : null;
    const b = getBrand(db);
    res.status(201).json(
      createPost(
        db,
        input ?? {
          title: 'New post',
          pillar: 'product',
          format: 'post',
          sku: null,
          channels: ['instagram', 'facebook'],
          slides: [blankSlide({ headline: 'Tear into it' })],
          captions: { instagram: '', facebook: '', whatsapp: '' },
          hashtags: b.hashtags,
          link: b.link,
          notes: '',
          scheduled_at: null,
          wa_broadcast: false,
        },
      ),
    );
  });
  r.get('/posts/:id', (req, res) => {
    const p = found(getPost(db, parseId(req)));
    res.json({ ...p, blockers: readiness(db, p, opts.deps) });
  });
  r.put('/posts/:id', (req, res) => res.json(updatePost(db, parseId(req), parse(postSchema, req.body))));
  r.delete('/posts/:id', (req, res) => {
    if (!deletePost(db, dir(), parseId(req))) throw new HttpError(404, 'No such post');
    res.status(204).end();
  });
  r.post('/posts/:id/duplicate', (req, res) => res.status(201).json(duplicatePost(db, parseId(req))));

  // The browser draws the slides and sends each as a JPG, then the list in order.
  r.post('/posts/:id/images', express.raw({ type: 'image/jpeg', limit: '12mb' }), (req, res) => {
    const p = found(getPost(db, parseId(req)));
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Send the slide as a JPG.');
    res.status(201).json(addAsset(db, dir(), req.body, { kind: 'render', source: 'render', post_id: p.id, label: p.title }));
  });
  r.put('/posts/:id/images', (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(6) }), req.body);
    res.json(setRenders(db, dir(), parseId(req), ids));
  });

  r.post('/posts/:id/schedule', (req, res) => {
    const { at } = parse(z.object({ at: z.iso.datetime() }), req.body);
    res.json(schedulePost(db, opts.deps, parseId(req), at));
  });
  r.post('/posts/:id/unschedule', (req, res) => res.json(unschedulePost(db, parseId(req))));
  r.post('/posts/:id/publish', async (req, res) => res.json(await publishPost(db, opts.deps, parseId(req))));
  /** WhatsApp Status has no API: the owner marks it once they've shared it from their phone. */
  r.post('/posts/:id/status-shared', (req, res) => {
    const p = found(getPost(db, parseId(req)));
    setResult(db, p.id, 'whatsapp', { ok: true, manual: true, at: new Date().toISOString(), sent: p.results.whatsapp?.sent });
    res.json(getPost(db, p.id));
  });

  // ---------- pictures (image AI) ----------
  r.get('/images', (_req, res) => res.json(imagesInfo(db, images())));
  r.put('/images/settings', (req, res) => {
    saveImageSettings(db, parse(imageSettingsSchema, req.body));
    res.json(imagesInfo(db, images()));
  });
  r.post('/images/direction', async (req, res) => res.json(await directShot(db, aiOrNull(), parse(shotSchema, req.body))));
  r.post('/images/make', async (req, res) => res.json(await makeShot(db, images(), dir(), parse(makeSchema, req.body))));

  // ---------- video ----------
  r.use('/videos', videoRouter(db, { dir, caller: aiOrNull }));

  // ---------- Claude ----------
  r.post('/plan', async (req, res) => res.json(await planContent(db, ai(), parse(planSchema, req.body))));
  /** Ads for a creative test: several designs and their words, saved as studio drafts. */
  r.post('/ad-ideas', async (req, res) => res.json(await adIdeas(db, ai(), parse(adIdeasSchema, req.body))));
  r.post('/google-ad-ideas', async (req, res) => res.json(await googleAdIdeas(db, ai(), parse(googleAdIdeasSchema, req.body))));
  r.post('/posts/:id/review', async (req, res) => res.json(await reviewPost(db, ai(), dir(), parseId(req))));
  r.post('/posts/:id/review/override', (req, res) => res.json(overrideReview(db, parseId(req))));
  r.post('/posts/:id/rewrite', async (req, res) => {
    const { instruction } = parse(z.object({ instruction: text(1000) }), req.body);
    res.json(await rewritePost(db, ai(), parseId(req), instruction));
  });

  return r;
}
