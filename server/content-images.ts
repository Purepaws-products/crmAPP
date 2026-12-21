// Picture making for the content studio: Claude writes the photo direction, and an image service
// (Gemini's Nano Banana or OpenAI's image model) makes it. Services are tried in the owner's order;
// one that is out of credit, over its daily limit or not set up is skipped. Neither API has a free
// tier for images, so the same direction can be pasted into the free Gemini or ChatGPT app instead,
// and the picture uploaded back.
import { claudeProblem } from './claude-errors.ts';
import fs from 'node:fs';
import { z } from 'zod';
import type { Db } from './db.ts';
import { getSetting, setSetting } from './db.ts';
import { HttpError } from './http.ts';
import { addAsset, assetFile, getAsset, getBrand, packFor, storeProducts } from './content.ts';
import type { ContentCaller } from './content-ai.ts';
import {
  IMAGE_PROVIDERS,
  IMAGE_PROVIDER_LABELS,
  fromIst,
  istDate,
  type Format,
  type ImageProvider,
  type ImageSettings,
  type ImagesInfo,
  type ShotDirection,
  type ShotInput,
  type ShotMode,
  type ShotResult,
} from '../shared/content.ts';

export interface ImageRequest {
  prompt: string;
  refs: { data: Buffer; mime: string }[];
  format: Format;
}
export type ImageGen = (req: ImageRequest) => Promise<{ data: Buffer; mime: string }>;
export interface ImageService {
  id: ImageProvider;
  model: string;
  gen: ImageGen | null;
}

/** Out of credit, over quota or billing not set up: try the next service. */
export class QuotaError extends Error {}

const GEMINI_MODEL = 'gemini-nano-banana-3'; // half the price of gemini-3.1-flash-image; gemini-3-pro-image is Nano Banana Pro
const OPENAI_MODEL = 'gpt-image-2.6-sunburst';

const QUOTA = /quota|billing|RESOURCE_EXHAUSTED|rate.?limit|insufficient|credit|limit: 0|exceeded/i;
async function failure(res: Response, who: string): Promise<Error> {
  const body = await res.text().catch(() => '');
  let msg = body.slice(0, 300);
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string };
    msg = typeof j.error === 'string' ? j.error : j.error?.message || msg;
  } catch {
    // not JSON
  }
  const text = `${who}: ${msg || res.statusText} (${res.status})`;
  return res.status === 429 || res.status === 402 || QUOTA.test(msg) ? new QuotaError(text) : new Error(text);
}

/** Gemini generateContent with image output; reference images go in as inline data. */
export function geminiImages(key: string, model = GEMINI_MODEL, fetchImpl: typeof fetch = fetch): ImageGen {
  return async ({ prompt, refs, format }) => {
    const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [...refs.map((r) => ({ inline_data: { mime_type: r.mime, data: r.data.toString('base64') } })), { text: prompt }] }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: format === 'story' ? '9:16' : '4:5', imageSize: '2K' } },
      }),
    });
    if (!res.ok) throw await failure(res, 'Gemini');
    const j = (await res.json()) as {
      candidates?: { finishReason?: string; content?: { parts?: { text?: string; inlineData?: { data: string; mimeType: string }; inline_data?: { data: string; mime_type: string } }[] } }[];
    };
    const c = j.candidates?.[0];
    for (const p of c?.content?.parts ?? []) {
      const d = p.inlineData ?? (p.inline_data && { data: p.inline_data.data, mimeType: p.inline_data.mime_type });
      if (d?.data) return { data: Buffer.from(d.data, 'base64'), mime: d.mimeType || 'image/png' };
    }
    const said = c?.content?.parts?.map((p) => p.text).filter(Boolean).join(' ');
    throw new Error(`Gemini made no picture${c?.finishReason ? ` (${c.finishReason})` : ''}${said ? `: ${said.slice(0, 200)}` : ''}.`);
  };
}

/** OpenAI's image API: edits when there are reference images, otherwise a plain generation. */
export function openaiImages(key: string, model = OPENAI_MODEL, fetchImpl: typeof fetch = fetch): ImageGen {
  return async ({ prompt, refs, format }) => {
    // Sides must be multiples of 16: the nearest to 1080×1350 and 1080×1920.
    const size = format === 'story' ? '1088x1936' : '1088x1360';
    const common = { model, prompt, size, quality: 'high', output_format: 'jpeg', output_compression: 92, n: 1 };
    const res = await fetchImpl(`https://api.openai.com/v1/images/${refs.length ? 'edits' : 'generations'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(refs.length ? { ...common, images: refs.map((r) => ({ image_url: `data:${r.mime};base64,${r.data.toString('base64')}` })) } : common),
    });
    if (!res.ok) throw await failure(res, 'OpenAI');
    const j = (await res.json()) as { data?: { b64_json?: string }[] };
    const b64 = j.data?.[0]?.b64_json;
    if (!b64) throw new Error('OpenAI made no picture.');
    return { data: Buffer.from(b64, 'base64'), mime: 'image/jpeg' };
  };
}

export function imageServicesFromEnv(env: Record<string, string | undefined> = process.env, fetchImpl?: typeof fetch): ImageService[] {
  const gKey = env.GEMINI_API_KEY?.trim();
  const oKey = env.OPENAI_API_KEY?.trim();
  const gModel = env.GEMINI_IMAGE_MODEL?.trim() || GEMINI_MODEL;
  const oModel = env.OPENAI_IMAGE_MODEL?.trim() || OPENAI_MODEL;
  return [
    { id: 'gemini', model: gModel, gen: gKey ? geminiImages(gKey, gModel, fetchImpl) : null },
    { id: 'openai', model: oModel, gen: oKey ? openaiImages(oKey, oModel, fetchImpl) : null },
  ];
}

// ---------- settings and daily use ----------

const DEFAULT_SETTINGS: ImageSettings = { order: ['gemini', 'openai'], caps: { gemini: 5, openai: 5 } };

export function getImageSettings(db: Db): ImageSettings {
  const raw = getSetting(db, 'content_images');
  const s = raw ? ({ ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<ImageSettings>) } as ImageSettings) : DEFAULT_SETTINGS;
  // Keep every service in the order exactly once.
  const order = [...s.order.filter((p) => IMAGE_PROVIDERS.includes(p)), ...IMAGE_PROVIDERS].filter((p, i, a) => a.indexOf(p) === i);
  return { order, caps: { ...DEFAULT_SETTINGS.caps, ...s.caps } };
}
export function saveImageSettings(db: Db, s: ImageSettings) {
  setSetting(db, 'content_images', JSON.stringify(s));
  return getImageSettings(db);
}

export function usedToday(db: Db, provider: ImageProvider, now = new Date()) {
  const start = fromIst(istDate(now.toISOString()), '00:00');
  return (db.prepare('SELECT COUNT(*) n FROM content_image_runs WHERE provider = ? AND ok = 1 AND created_at >= ?').get(provider, start) as { n: number }).n;
}
function logRun(db: Db, provider: ImageProvider, model: string, ok: boolean, error: string | null, assetId: number | null, now: Date) {
  db.prepare('INSERT INTO content_image_runs (provider, model, ok, error, asset_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    provider,
    model,
    ok ? 1 : 0,
    error,
    assetId,
    now.toISOString(),
  );
}

export function imagesInfo(db: Db, services: ImageService[], now = new Date()): ImagesInfo {
  const settings = getImageSettings(db);
  return {
    settings,
    providers: settings.order.map((id) => {
      const s = services.find((x) => x.id === id);
      return { id, label: IMAGE_PROVIDER_LABELS[id], ready: !!s?.gen, model: s?.model ?? '', used_today: usedToday(db, id, now), cap: settings.caps[id] };
    }),
  };
}

// ---------- the direction ----------

const DIRECTION_SYSTEM = `You are the photographer and art director for Kochin Jerky Company, a small jerky maker in Kochi, Kerala, writing the brief for one still photograph that an image AI (Google's Nano Banana or OpenAI's image model) will make. The picture goes on Instagram and Facebook for a brand that must look like a high-end food brand, never like stock or AI art.

Write the prompt the way a top food photographer briefs a shoot: subject, surface and props, light (direction, quality, colour), camera (lens, angle, depth of field), composition (where things sit, where empty space is left and why), mood, and finish (real texture, natural imperfections, film-like grain). Be concrete and visual; one flowing paragraph of 120 to 220 words, then a short line of what must never appear.

Always:
- Follow the brand's look rules exactly. They describe the brand's real photography.
- Real, physical, believable: real jerky strips (dark, fibrous, glossy edges, pepper and chilli flakes), real ingredients, real Kerala materials. No fantasy, no surreal elements, no plastic-looking food, no oversaturated colour.
- No text, letters, numbers, logos, watermarks or labels anywhere in the picture, unless they are on the real pack you are told to reproduce.
- No people's faces. Hands are fine when the brief needs them.

Mode "scene": an empty backdrop. The real pack is placed on it afterwards by the CRM, standing upright in the lower middle of the frame, about half the frame tall, with the headline set in the top third. So: leave the lower-middle surface clear and in focus for the pack to stand on, keep the top third dark and calm for type, and put props and jerky to the sides and front. No packaging or bags at all.

Mode "with_pack": the first attached image is the real pack. Put that exact pack in the photograph: same shape, colours, artwork and printed words, upright and sharp, the hero of the frame, lit to match the scene. Say plainly in the prompt that the pack's artwork and text must be reproduced exactly and never redrawn or invented. Keep the top third calm for a headline.

The other attached images (if any) are the brand's own photos: say to match their light, colour and mood, not to copy them.

"notes" is one plain sentence for the owner about what the picture will show.`;

const DirectionOut = z.object({ prompt: z.string(), notes: z.string() });

/** Picks the images to attach: the pack shot first when the AI places the pack, then up to three of the brand's own photos for style. */
function refsFor(db: Db, mode: ShotMode, sku: string | null): number[] {
  const b = getBrand(db);
  const out: number[] = [];
  if (mode === 'with_pack') {
    const pack = packFor(db, sku);
    if (!pack) throw new HttpError(400, 'Add a pack shot for this product to the library first.');
    out.push(pack);
  }
  const style = [
    ...b.examples.filter((id) => ['photo', 'scene'].includes(getAsset(db, id)?.kind ?? '')),
    ...(db.prepare("SELECT id FROM content_assets WHERE kind = 'photo' AND source != 'ai' ORDER BY (sku = ?) DESC, id").all(sku ?? '') as { id: number }[]).map((r) => r.id),
  ];
  for (const id of style) if (!out.includes(id) && out.length < 3) out.push(id);
  return out;
}

export async function directShot(db: Db, call: ContentCaller | null, input: ShotInput): Promise<ShotDirection> {
  const b = getBrand(db);
  const product = storeProducts(db).find((p) => p.sku === input.sku);
  const refs = refsFor(db, input.mode, input.sku);
  const frame = input.format === 'story' ? 'tall 9:16 Instagram story' : 'portrait 4:5 Instagram post';
  // Without Claude: a plain brief from the look rules, so a picture can still be made.
  const plain = (why: string): ShotDirection => {
    const look = b.look.split('\n').filter(Boolean).join(' ');
    const prompt = [
      `A ${frame} food photograph for Kochin Jerky, a jerky brand from Kochi, Kerala. ${input.brief.trim()}.`,
      input.mode === 'scene'
        ? 'Leave the lower middle of the frame clear for a product pack to stand on, and keep the top third dark and calm. No packaging, bags or text anywhere.'
        : 'The first attached image is the real pack: put that exact pack in the photo, upright and sharp, artwork and printed words reproduced exactly, never redrawn. Keep the top third calm.',
      `Look: ${look}`,
      'Real, believable, high-end food photography: low-key light, real texture, shallow depth of field, natural imperfections. No text, logos, watermarks or faces.',
    ].join('\n\n');
    return { prompt, notes: `Written from the brand guide. ${why}`, refs };
  };
  if (!call) return plain('Claude is not set up on the server.');
  const user = [
    `Frame: ${frame}. Mode: ${input.mode}.`,
    `What the owner wants: ${input.brief.trim() || 'a hero shot of the product in the brand look'}`,
    product ? `Product: ${product.name}. ${product.description.slice(0, 300)}` : 'No specific product.',
    '',
    'Brand look rules:',
    ...b.look.split('\n').filter(Boolean).map((l) => `- ${l}`),
    '',
    `Attached images: ${refs.length ? (input.mode === 'with_pack' ? `the real pack first, then ${refs.length - 1} of the brand's own photos` : `${refs.length} of the brand's own photos`) : 'none'}.`,
  ].join('\n');
  try {
    const out = await call(DIRECTION_SYSTEM, user, DirectionOut);
    return { prompt: out.prompt.trim(), notes: out.notes.trim(), refs };
  } catch (err) {
    const why = claudeProblem(err);
    if (!why) throw err;
    console.error('Picture direction without Claude:', why);
    return plain(why);
  }
}

// ---------- making it ----------

export interface ShotRequest {
  prompt: string;
  mode: ShotMode;
  format: Format;
  sku: string | null;
  refs: number[];
  /** Use only this service instead of the owner's order. */
  provider?: ImageProvider;
  /** A reference sheet for this character (kind character, labelled with the name). */
  character?: string;
}

export async function makeShot(db: Db, services: ImageService[], dir: string, req: ShotRequest, now = new Date()): Promise<ShotResult> {
  const settings = getImageSettings(db);
  const refs = req.refs.slice(0, 6).map((id) => {
    const a = assetFile(db, dir, id);
    if (!a || !fs.existsSync(a.file)) throw new HttpError(400, 'An attached picture is missing from the library.');
    return { data: fs.readFileSync(a.file), mime: a.mime };
  });
  const order = req.provider ? [req.provider] : settings.order;
  const skipped: string[] = [];
  for (const id of order) {
    const svc = services.find((s) => s.id === id);
    const label = IMAGE_PROVIDER_LABELS[id];
    if (!svc?.gen) {
      skipped.push(`${label} is not connected`);
      continue;
    }
    if (usedToday(db, id, now) >= settings.caps[id]) {
      skipped.push(`${label} reached today's limit of ${settings.caps[id]}`);
      continue;
    }
    try {
      const img = await svc.gen({ prompt: req.prompt, refs, format: req.format });
      const asset = addAsset(db, dir, img.data, {
        kind: req.character ? 'character' : req.mode === 'scene' ? 'scene' : 'photo',
        sku: req.character ? null : req.sku,
        label: req.character ?? `Made with ${label}`,
        source: 'ai',
      });
      logRun(db, id, svc.model, true, null, asset.id, now);
      return { asset, provider: id, model: svc.model };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logRun(db, id, svc.model, false, msg.slice(0, 500), null, now);
      skipped.push(e instanceof QuotaError ? `${label} is out of credit (${msg})` : msg);
    }
  }
  throw new HttpError(
    400,
    `${skipped.join('. ')}. You can still make it in the free Gemini or ChatGPT app: copy the direction, attach the pictures, then upload the result here.`,
  );
}
