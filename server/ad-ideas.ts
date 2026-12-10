// Ads written by the content studio for a creative test (see shared/ad-ideas.ts). Claude gets the
// brand guide, products, sales, buyers and the test's audience and code, and writes ads that each
// lead on a different reason to buy, so the test answers a real question. Nothing here talks to
// Meta: the owner reviews the creatives on the test page before anything is created there.
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { SlideOut, context, toInput, type ContentCaller } from './content-ai.ts';
import { createPost, neverSayList, packFor } from './content.ts';
import { checkTest, getTest } from './ad-tests.ts';
import { PILLARS, RISKY_CLAIMS, STOCK_PHRASES, checkCopy, istDate } from '../shared/content.ts';
import type { AdIdeasInput, AdIdeasResult } from '../shared/ad-ideas.ts';

const AdOut = z.object({
  label: z.string(),
  why: z.string(),
  pillar: z.enum(PILLARS),
  sku: z.string().nullable(),
  slide: SlideOut,
  primary_text: z.string(),
  headline: z.string(),
  description: z.string(),
  photo_brief: z.string(),
});
const AdsOut = z.object({ summary: z.string(), ads: z.array(AdOut) });

const SYSTEM = `You write Facebook and Instagram ads for Kochin Jerky Company, a small jerky maker in Kochi, Kerala that sells across India from its own website. Your ads run in a creative test: the same people and budget, a few different ads, judged on real store orders. The owner reviews every ad before it goes out.

What makes the test useful:
- Each ad leads on a DIFFERENT reason to buy (for example the taste, the heat, a gift, protein on the go, how it is made, the offer). Changing a few words is not a different ad.
- Keep everything else equal: if there is a discount code, every ad mentions the same offer once.
- "label" names the reason in 2 to 4 words ("Gift box", "Slow heat"). "why" says in one plain sentence what this ad tests.

Writing:
- Sound like the brand voice: a friend who takes meat seriously. Short, physical, specific. No hype.
- primary_text: 1 to 3 short sentences, the point in the first 100 characters (the rest is hidden behind "more"). No hashtags, no links, at most 1 emoji.
- headline (under the picture): at most 40 characters, concrete. description: at most 30 characters, or empty.
- Use only the brand facts, real prices, real quotes and active codes given. Never invent numbers, reviews, dates, delivery times or scarcity.
- Meta rejects ads that point at the reader's age, gender, religion, health, weight or income. Never write "men like you", "are you over 30?" or similar. The audience is for your judgement only.
- Never use these words or phrases: ${STOCK_PHRASES.join(', ')}.
- Never claim: ${RISKY_CLAIMS.join(', ')}; nor anything in the brand's "never say" list. No weight-loss or medical claims.

Design ("slide", one picture, 4:5):
- Headline on the picture: 2 to 5 words a line, at most 3 lines. Sub: one line under 9 words. It must add to the primary text, not repeat it.
- Give the ads different layouts. Products with no pack shot can't use ribbon, stack, heat, facts or offer. Never use "scene". Use "photo", "seal" or use_photo only when the library has food photos.
- heat layout needs heat 1 to 5 from the brand's scale; null otherwise. offer layout needs the code. facts: one "value | label" per line in body. quote: the quote in body, word for word from the real list.

photo_brief: one or two sentences on a photograph that would carry this ad's idea, to stand behind the real pack: surface, props, light. No people's faces, no text in the picture.`;

export async function adIdeas(db: Db, call: ContentCaller, input: AdIdeasInput, now = new Date()): Promise<AdIdeasResult> {
  const t = getTest(db, input.test_id);
  if (!t) throw new HttpError(404, 'No such test');
  if (t.status !== 'draft') throw new HttpError(409, 'This test is already in Meta; make a new test for new creatives.');
  const room = 5 - t.variants.length;
  if (input.count > room) throw new HttpError(400, room > 0 ? `There is room for ${room} more creative${room === 1 ? '' : 's'} in this test.` : 'This test already has 5 creatives.');
  checkTest(t, t.variants.length + input.count);

  const { brand, products, text } = context(db, istDate(now.toISOString()));
  if (input.sku && !products.some((p) => p.sku === input.sku)) throw new HttpError(400, 'That product is not in the library. Import from the store again.');
  const user = [
    text,
    '',
    `Write ${input.count} ads for the test "${t.name}".`,
    `It is shown to: ${t.gender === 'men' ? 'men' : t.gender === 'women' ? 'women' : 'everyone'}, ${t.age_min} to ${t.age_max}, in ${t.locations.map((l) => l.name).join(', ')}.`,
    `Discount code for every ad: ${t.coupon_code ? `${t.coupon_code.toUpperCase()} (only describe the discount if this code is in the active list above; otherwise just name the code)` : 'none; do not mention any offer'}.`,
    input.sku ? `Product to advertise in every ad: ${input.sku}.` : 'Choose the product: usually the best seller, the same one in every ad so only the idea differs.',
    t.variants.length ? `Already in this test, so find other reasons: ${t.variants.map((v) => `"${v.label}" (${v.headline})`).join(', ')}.` : '',
    `Owner's brief: ${input.brief.trim() || '(none: use your judgement)'}`,
    '',
    'Return "summary" (two plain sentences for the owner: what is being compared and what they will learn) and the ads.',
  ].join('\n');
  const out = await call(SYSTEM, user, AdsOut);
  if (!out.ads.length) throw new HttpError(502, 'Claude sent back no ads. Try again.');

  const skus = new Map(products.map((p) => [p.sku, p.link] as [string, string | null]));
  const used = new Map<number, number>();
  const never = neverSayList(brand);
  const line = (s: string) => s.replace(/\s+/g, ' ').trim();
  const cut = (s: string, n: number) => {
    const x = line(s);
    return x.length <= n ? x : x.slice(0, n + 1).replace(/\s+\S*$/, '').slice(0, n);
  };
  const ideas = out.ads.slice(0, input.count).map((a) => {
    const label = cut(a.label, 60) || 'Ad';
    const primary = a.primary_text.trim().slice(0, 2000);
    const headline = cut(a.headline, 60);
    const design = toInput(
      db,
      {
        title: `Ad: ${label}`,
        pillar: a.pillar,
        format: 'post',
        sku: input.sku ?? a.sku,
        channels: ['facebook', 'instagram'],
        why: a.why,
        slides: [a.slide],
        caption_instagram: primary,
        caption_facebook: primary,
        caption_whatsapp: primary,
        hashtags: [],
      },
      brand.hashtags,
      brand.link,
      skus,
      used,
    );
    // Wording the brand can't use is flagged for the owner instead of being dropped silently.
    const issues = checkCopy({ 'Main text': primary, Headline: headline, 'Words on the picture': [a.slide.headline, a.slide.sub, a.slide.body].join('\n') }, never).map((i) => `${i.field}: ${i.text}`);
    const notes = `Made for the ad test "${t.name}". ${line(a.why)}`.slice(0, 1000);
    const pack = packFor(db, design.sku);
    return {
      post: createPost(db, { ...design, notes }),
      label,
      primary_text: primary,
      headline,
      description: cut(a.description, 40) || null,
      issues,
      pack_id: pack,
      shot: !pack ? null : { brief: line(a.photo_brief).slice(0, 1500), mode: 'scene' as const, format: 'post' as const, sku: design.sku },
    };
  });
  return { summary: line(out.summary), ideas };
}
