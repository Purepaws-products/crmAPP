// Content studio: plan, design and publish social posts for Instagram, Facebook and WhatsApp.
// Graphics are drawn in the browser from brand layouts (src/content/render.ts) with the real pack
// shots and food photos from the library; Claude plans the calendar and writes the copy.

export const CHANNELS = ['instagram', 'facebook', 'whatsapp'] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_LABELS: Record<Channel, string> = { instagram: 'Instagram', facebook: 'Facebook', whatsapp: 'WhatsApp' };

/** post: one 4:5 image. carousel: 2–6 swipeable 4:5 images. story: one 9:16 image (Instagram story, WhatsApp Status). */
export const FORMATS = ['post', 'carousel', 'story'] as const;
export type Format = (typeof FORMATS)[number];
export const FORMAT_LABELS: Record<Format, string> = { post: 'Post', carousel: 'Carousel', story: 'Story' };
/** Where each format can go. Facebook page stories aren't offered by Meta's API for photos we host. */
export const FORMAT_CHANNELS: Record<Format, Channel[]> = {
  post: ['instagram', 'facebook', 'whatsapp'],
  carousel: ['instagram', 'facebook', 'whatsapp'],
  story: ['instagram', 'whatsapp'],
};
export const SIZE: Record<Format, { w: number; h: number }> = {
  post: { w: 1080, h: 1350 },
  carousel: { w: 1080, h: 1350 },
  story: { w: 1080, h: 1920 },
};

export const PILLARS = ['product', 'heat', 'kitchen', 'people', 'pairing', 'offer', 'protein'] as const;
export type Pillar = (typeof PILLARS)[number];
export const PILLAR_LABELS: Record<Pillar, string> = {
  product: 'A product up close',
  heat: 'Heat and flavour',
  kitchen: 'Made in Kochi',
  people: 'Customers and fans',
  pairing: 'When to eat it',
  offer: 'Offer or launch',
  protein: 'Protein and facts',
};

/** Brand layouts. Each one is drawn in src/content/render.ts. */
export const LAYOUTS = ['ribbon', 'stack', 'photo', 'scene', 'heat', 'facts', 'quote', 'offer', 'seal'] as const;
export type Layout = (typeof LAYOUTS)[number];
export const LAYOUT_INFO: Record<Layout, { label: string; hint: string }> = {
  ribbon: { label: 'Pack on ribbon', hint: 'The pack big on the red ribbon, headline on top' },
  stack: { label: 'Big type', hint: 'Lines of type filling the width, pack in the corner' },
  photo: { label: 'Photo', hint: 'A food photo edge to edge, headline at the bottom' },
  scene: { label: 'Scene', hint: 'A made scene with the real pack placed in it, headline on top' },
  heat: { label: 'Heat meter', hint: 'Claw marks, the pack and a 1–5 heat meter' },
  facts: { label: 'Facts', hint: 'Up to four figures with labels, pack at the side' },
  quote: { label: 'Quote', hint: 'A real customer or fan quote with their name' },
  offer: { label: 'Offer code', hint: 'A discount code on a ticket stub' },
  seal: { label: 'Seal', hint: 'The round Kochin Jerky seal with a short line' },
};
export const TONES = ['black', 'red', 'white'] as const;
export type Tone = (typeof TONES)[number];

export interface Slide {
  layout: Layout;
  /** Big display line(s); a new line starts a new row. */
  headline: string;
  /** One short supporting line. */
  sub: string;
  /** facts: one "value | label" per line; quote: the quote itself. */
  body: string;
  tone: Tone;
  /** heat layout: 0–5. */
  heat: number | null;
  show_price: boolean;
  /** offer layout: the discount code. */
  code: string | null;
  /** Library assets: the pack cut-out and a background photo. */
  pack_id: number | null;
  photo_id: number | null;
}

export interface Captions {
  instagram: string;
  facebook: string;
  /** Sent to opted-in customers with the image, and used for WhatsApp Status. One paragraph. */
  whatsapp: string;
}

export const POST_STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'failed'] as const;
export type PostStatus = (typeof POST_STATUSES)[number];
export const POST_STATUS_LABELS: Record<PostStatus, string> = {
  draft: 'Draft',
  scheduled: 'Scheduled',
  publishing: 'Posting…',
  published: 'Posted',
  failed: 'Failed',
};

export interface ChannelResult {
  ok: boolean;
  /** The post's id and a link to it, when Meta returns one. */
  id?: string | null;
  url?: string | null;
  error?: string | null;
  at: string;
  /** WhatsApp: number of customers it was sent to; or posted to Status by hand. */
  sent?: number;
  manual?: boolean;
}

export interface PostInput {
  title: string;
  pillar: Pillar;
  format: Format;
  sku: string | null;
  channels: Channel[];
  slides: Slide[];
  captions: Captions;
  hashtags: string;
  link: string | null;
  notes: string;
  /** ISO time (UTC) it is planned for; it posts only once scheduled. */
  scheduled_at: string | null;
  /** Also send the image to customers who agreed to WhatsApp offers. */
  wa_broadcast: boolean;
}

export interface Post extends PostInput {
  id: number;
  plan_id: number | null;
  status: PostStatus;
  /** Rendered images (library asset ids) in slide order, and whether they match the current design. */
  renders: number[];
  renders_fresh: boolean;
  /** Public image links, for previews and sharing. */
  render_urls: string[];
  results: Partial<Record<Channel, ChannelResult>>;
  /** The last brand check, and whether it was made on the post as it is now. */
  review: Review | null;
  review_fresh: boolean;
  created_at: string;
  updated_at: string;
}

// ---------- brand check ----------

/** stop: must be fixed before it posts. fix: worth fixing. tip: optional. */
export const REVIEW_SEVERITIES = ['stop', 'fix', 'tip'] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];
export const REVIEW_AREAS = ['legibility', 'contrast', 'safe_area', 'type', 'colour', 'product', 'photo', 'composition', 'copy', 'claim', 'brand'] as const;
export type ReviewArea = (typeof REVIEW_AREAS)[number];
export const REVIEW_AREA_LABELS: Record<ReviewArea, string> = {
  legibility: 'Readability',
  contrast: 'Contrast',
  safe_area: "Under Instagram's buttons",
  type: 'Type',
  colour: 'Colour',
  product: 'The pack',
  photo: 'Photo',
  composition: 'Layout',
  copy: 'Words',
  claim: 'Claims',
  brand: 'On brand',
};
export interface ReviewIssue {
  severity: ReviewSeverity;
  area: ReviewArea;
  /** 1-based slide number, or null for the whole post. */
  slide: number | null;
  problem: string;
  fix: string;
}
export type ReviewVerdict = 'ready' | 'fix' | 'stop';
export interface Review {
  verdict: ReviewVerdict;
  summary: string;
  /** What works and should stay. */
  keep: string[];
  issues: ReviewIssue[];
  at: string;
  /** The owner chose to post despite a stop. */
  overridden: boolean;
}
export const verdictOf = (issues: Pick<ReviewIssue, 'severity'>[]): ReviewVerdict =>
  issues.some((i) => i.severity === 'stop') ? 'stop' : issues.some((i) => i.severity === 'fix') ? 'fix' : 'ready';

/** The brand's colours and what each is for (the slide layouts draw with these). */
export const BRAND_COLOURS = [
  { name: 'Black', hex: '#0A0A0A', role: 'The pouch. Default ground for most posts.' },
  { name: 'Kochin red', hex: '#B9121B', role: 'Ribbons, seal, heat bars, loud posts. One red thing per slide unless the ground is red.' },
  { name: 'Deep red', hex: '#6A000C', role: 'Shadows and depth on red grounds only.' },
  { name: 'Amber', hex: '#F8BF80', role: 'Small support lines on black. Never a ground.' },
  { name: 'White', hex: '#FFFFFF', role: 'Headlines on black or red; the ground of the Original pack look.' },
] as const;

export const ASSET_KINDS = ['pack', 'photo', 'scene', 'logo', 'character', 'video', 'render'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const ASSET_KIND_LABELS: Record<AssetKind, string> = { pack: 'Pack shots', photo: 'Photos', scene: 'Scenes', logo: 'Logo', character: 'Characters', video: 'Videos', render: 'Made here' };
/** Kinds the owner can add to the library. A scene is an empty backdrop: the scene layout puts the real pack in it.
 * A character picture is a reference sheet (front, side, expressions); its label is the character's name. */
export const UPLOAD_KINDS = ['pack', 'photo', 'scene', 'logo', 'character'] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

export interface Asset {
  id: number;
  kind: AssetKind;
  sku: string | null;
  label: string;
  width: number | null;
  height: number | null;
  /** Videos: length in seconds. */
  duration_s: number | null;
  source: 'upload' | 'store' | 'render' | 'ai';
  post_id: number | null;
  created_at: string;
  /** For the CRM (signed in). */
  url: string;
}

export interface StoreProductInfo {
  sku: string;
  name: string;
  price: number | null;
  link: string | null;
  description: string;
}

export interface BrandKit {
  /** How the brand sounds, in the owner's words. */
  voice: string;
  /** True things the copy may say. One per line. */
  facts: string;
  /** Claims the copy must never make. One per line. */
  never_say: string;
  /** Real quotes the brand may reuse word for word: "quote — name". One per line. */
  quotes: string;
  /** Always-on hashtags. */
  hashtags: string;
  /** Where posts send people. */
  link: string;
  /** Art direction: how photos and slides should look. One rule per line. */
  look: string;
  /** Typography rules. One per line. */
  type_rules: string;
  /** Library images (photos or post images) that look right: the brand check compares against them. */
  examples: number[];
  /** Planner defaults. */
  posts_per_week: number;
  post_time: string; // HH:MM, India
  /** The cast of the cartoon videos. Every video shot restates these, because video models forget between shots. */
  characters: Character[];
  /** House rules for video: motion style, frame, clip lengths, what never appears. One per line. */
  video_rules: string;
}

export interface Character {
  name: string;
  /** What they look like, concretely: body, colours, materials, size next to the others. */
  look: string;
  /** How they move and act. */
  personality: string;
  /** What must stay the same in every picture and clip. */
  never_changes: string;
  /** Reference sheets in the library (kind character), the best first. */
  refs: number[];
}
export const MAX_CHARACTERS = 8;
export const MAX_CHARACTER_REFS = 6;

export const SHEET_VIEWS = ['turnaround', 'front', 'side', 'back', 'expressions'] as const;
export type SheetView = (typeof SHEET_VIEWS)[number];
export const SHEET_VIEW_LABELS: Record<SheetView, string> = {
  turnaround: 'Turnaround',
  front: 'Front',
  side: 'Side',
  back: 'Back',
  expressions: 'Expressions',
};
const SHEET_VIEW_TEXT: Record<SheetView, string> = {
  turnaround: 'three full-body views side by side at the same scale and spacing: front, side profile facing left, and back',
  front: 'one full-body view from the front, standing in a neutral pose, centred',
  side: 'one full-body view in strict side profile, facing left, standing in a neutral pose, centred',
  back: 'one full-body view from behind, standing in a neutral pose, centred',
  expressions: 'a neat grid of six head-and-shoulders close-ups with different expressions: happy, laughing, angry, surprised, smug and worried',
};

/** A character reference sheet: an isolated graphic on plain white, so video tools can lift the character cleanly. */
export function characterSheetPrompt(c: Pick<Character, 'name' | 'look' | 'never_changes'>, view: SheetView): string {
  return [
    `A high-quality, high-definition isolated graphic on a plain pure white background: a character reference sheet of ${c.name.trim() || 'the character'}, a mascot for Kochin Jerky, a jerky brand from Kochi, Kerala.`,
    `Show ${SHEET_VIEW_TEXT[view]}.`,
    c.look.trim() && `The character: ${c.look.trim()}`,
    c.never_changes.trim() && `Must stay exactly as described: ${c.never_changes.trim()}`,
    'If reference pictures are attached, they show this same character: keep the shape, proportions, colours and materials identical to them.',
    'Even, soft studio light with no cast shadow on the background, crisp edges, the whole character in frame with clear space around it. No text, letters, numbers, logos, props, scenery or watermark.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface ContentStatus {
  ai_ready: boolean;
  meta: {
    ready: boolean;
    missing: string[];
    page_id: string | null;
    page_name: string | null;
    instagram_id: string | null;
    instagram_name: string | null;
  };
  public_url: string | null;
  whatsapp: { ready: boolean; template: string; template_status: string; opted_in: number };
  /** Last time the posting check ran (the app sleeps when nobody uses it). */
  checked_at: string | null;
  store_products: number;
  assets: number;
}

export interface MetaPage {
  id: string;
  name: string;
  instagram_id: string | null;
  instagram_name: string | null;
}

export interface PlanInput {
  /** YYYY-MM-DD, India. */
  from: string;
  weeks: number;
  per_week: number;
  channels: Channel[];
  stories: boolean;
  carousels: boolean;
  brief: string;
}

export interface PlanResult {
  plan_id: number;
  summary: string;
  posts: Post[];
}

export const WA_POST_TEMPLATE = 'kj_post_image';

// ---------- the copy check ----------
// Catches what makes social copy read as machine-written or risky, before anything is posted.

export interface CopyIssue {
  level: 'error' | 'warn';
  field: string;
  text: string;
}

export const STOCK_PHRASES = [
  'elevate', 'unleash', 'indulge', 'delve', 'game-changer', 'game changer', 'next level', 'crave-worthy', 'craveable',
  'mouthwatering', 'mouth-watering', 'irresistible', 'tantaliz', 'tantalis', 'taste buds', 'burst of flavo', 'explosion of flavo',
  'symphony', 'embark', 'journey', 'look no further', 'whether you', 'perfect for any occasion', 'treat yourself', 'snack attack',
  'savor every', 'savour every', 'flavor-packed', 'flavour-packed', 'unforgettable', 'experience the', 'like never before',
  'say goodbye to', 'say hello to', 'we\'ve got you covered', 'level up', 'foodie', 'must-try', 'drool',
];
export const RISKY_CLAIMS = [
  'no preservative', 'preservative-free', 'preservative free', 'all natural', 'all-natural', '100% natural', 'chemical-free',
  'guilt-free', 'guilt free', 'healthy', 'keto', 'sugar-free', 'sugar free', 'zero sugar', 'no sugar', 'no msg', 'msg-free',
  'organic', 'cures', 'weight loss', 'lose weight', 'best in india', 'number 1', 'no.1', '#1 jerky',
];
const CLICHE_OPENERS = /^\s*(craving|looking for|ready to|are you|who else|calling all|attention|hey foodies|imagine)\b/i;
const EMOJI = /\p{Extended_Pictographic}/gu;

export function checkCopy(fields: Record<string, string>, extraNever: string[] = []): CopyIssue[] {
  const out: CopyIssue[] = [];
  const never = [...RISKY_CLAIMS, ...extraNever.map((s) => s.trim().toLowerCase()).filter((s) => s.length > 2)];
  for (const [field, raw] of Object.entries(fields)) {
    const text = raw ?? '';
    const low = text.toLowerCase();
    if (!text.trim()) continue;
    for (const c of never) if (low.includes(c)) out.push({ level: 'error', field, text: `Says "${c}", which the brand can't claim` });
    const stock = STOCK_PHRASES.filter((p) => low.includes(p));
    if (stock.length) out.push({ level: 'warn', field, text: `Stock phrasing: ${stock.map((s) => `"${s}"`).join(', ')}` });
    if (CLICHE_OPENERS.test(text)) out.push({ level: 'warn', field, text: 'Opens with a stock question; start with the jerky instead' });
    if (/not just .{1,40}(it'?s|it is|—)/i.test(text)) out.push({ level: 'warn', field, text: '"Not just X, it\'s Y" is a stock pattern' });
    const emoji = text.match(EMOJI)?.length ?? 0;
    if (emoji > 3) out.push({ level: 'warn', field, text: `${emoji} emoji; one or two is plenty` });
    const bangs = text.match(/!/g)?.length ?? 0;
    if (bangs > 2) out.push({ level: 'warn', field, text: `${bangs} exclamation marks` });
    const dashes = text.match(/—/g)?.length ?? 0;
    if (dashes > 1) out.push({ level: 'warn', field, text: 'Several long dashes; use full stops' });
    const tags = text.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0;
    if (field === 'instagram' && tags > 30) out.push({ level: 'error', field, text: `${tags} hashtags; Instagram allows 30` });
    else if (tags > 8) out.push({ level: 'warn', field, text: `${tags} hashtags; 3 to 6 reads better` });
    if (field === 'instagram' && text.length > 2200) out.push({ level: 'error', field, text: 'Longer than Instagram\'s 2,200 characters' });
    if (field === 'whatsapp' && text.length > 600) out.push({ level: 'error', field, text: 'Keep the WhatsApp text under 600 characters' });
  }
  return out;
}

/** All the words in a post, keyed by where they appear. */
export function postCopyFields(p: Pick<PostInput, 'slides' | 'captions' | 'hashtags'>): Record<string, string> {
  const f: Record<string, string> = {
    instagram: [p.captions.instagram, p.hashtags].filter(Boolean).join('\n\n'),
    facebook: p.captions.facebook,
    whatsapp: p.captions.whatsapp,
  };
  p.slides.forEach((s, i) => (f[`slide ${i + 1}`] = [s.headline, s.sub, s.body].filter(Boolean).join('\n')));
  return f;
}

export const blankSlide = (over: Partial<Slide> = {}): Slide => ({
  layout: 'ribbon',
  headline: '',
  sub: '',
  body: '',
  tone: 'black',
  heat: null,
  show_price: false,
  code: null,
  pack_id: null,
  photo_id: null,
  ...over,
});

/** India time helpers (the shop and its customers are in IST). */
export const IST_MIN = 330;
export const istDate = (iso: string) => new Date(Date.parse(iso) + IST_MIN * 60_000).toISOString().slice(0, 10);
export const istTime = (iso: string) => new Date(Date.parse(iso) + IST_MIN * 60_000).toISOString().slice(11, 16);
export const fromIst = (date: string, time: string) => new Date(Date.parse(`${date}T${time}:00Z`) - IST_MIN * 60_000).toISOString();

// ---------- picture making (image AI) ----------

export const IMAGE_PROVIDERS = ['gemini', 'openai'] as const;
export type ImageProvider = (typeof IMAGE_PROVIDERS)[number];
export const IMAGE_PROVIDER_LABELS: Record<ImageProvider, string> = { gemini: 'Gemini (Nano Banana)', openai: 'ChatGPT images (OpenAI)' };
/** scene: an empty backdrop the real pack is placed into. with_pack: the AI puts the pack in the picture from the pack shot. */
export const SHOT_MODES = ['scene', 'with_pack'] as const;
export type ShotMode = (typeof SHOT_MODES)[number];
export interface ImageSettings {
  /** Tried in this order; the next is used when one is out of credit or not set up. */
  order: ImageProvider[];
  /** Most pictures a day per service, to keep spend in check. */
  caps: Record<ImageProvider, number>;
}
export interface ImageProviderStatus {
  id: ImageProvider;
  label: string;
  ready: boolean;
  model: string;
  used_today: number;
  cap: number;
}
export interface ImagesInfo {
  settings: ImageSettings;
  providers: ImageProviderStatus[];
}
export interface ShotInput {
  brief: string;
  mode: ShotMode;
  format: Format;
  sku: string | null;
}
export interface ShotDirection {
  /** The full instruction for the image AI, ready to paste into the Gemini or ChatGPT app too. */
  prompt: string;
  /** One line for the owner on what to expect. */
  notes: string;
  /** Library images to attach, in order (the pack shot first when the AI places the pack). */
  refs: number[];
}
export interface ShotResult {
  asset: Asset;
  provider: ImageProvider;
  model: string;
}
