// Google search ads written by Claude for a creative test (the Google side of ad-ideas.ts). Claude
// gets the brand guide, products, sales, buyers, the test's keywords and what people actually
// searched, and writes responsive search ads that each lead on a different reason to buy. They are
// added to the draft for the owner to read and edit; nothing goes to Google here.
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { context, type ContentCaller } from './content-ai.ts';
import { neverSayList } from './content.ts';
import { addGoogleAd, checkGoogleAd, cleanAd, getGoogleTest } from './google-tests.ts';
import { googleInsights } from './google-insights.ts';
import { RISKY_CLAIMS, STOCK_PHRASES, checkCopy, istDate } from '../shared/content.ts';
import { GOOGLE_LIMITS as L, type GoogleAdInput, type GoogleTest } from '../shared/google-tests.ts';

const AdOut = z.object({
  label: z.string(),
  why: z.string(),
  headlines: z.array(z.string()),
  descriptions: z.array(z.string()),
  path1: z.string(),
  path2: z.string(),
});
const AdsOut = z.object({ summary: z.string(), ads: z.array(AdOut) });

export interface GoogleAdIdeasInput {
  test_id: number;
  count: number;
  brief: string;
}
export interface GoogleAdIdeasResult {
  summary: string;
  test: GoogleTest;
  /** Ads Claude wrote that couldn't be added, and wording to check. */
  notes: string[];
}

const SYSTEM = `You write Google search ads (responsive search ads) for Kochin Jerky Company, a small jerky maker in Kochi, Kerala that sells across India from its own website. Your ads run in a creative test: the same searches and budget, a few different ads taking turns, judged on real store orders. The owner reviews every ad before it goes out.

What makes the test useful:
- Each ad leads on a DIFFERENT reason to buy (the taste, the heat, a gift, protein, how it is made, the offer). Changing a few words is not a different ad.
- If there is a discount code, every ad mentions the same offer once.
- "label" names the reason in 2 to 4 words. "why" says in one plain sentence what this ad tests.

How Google uses the text: it mixes the headlines and descriptions, showing 2 to 3 headlines and 1 to 2 descriptions at a time, in any order. So every line must make sense alone and next to any other.
- 8 to 12 headlines, each at most ${L.headline} characters including spaces, all different. Include the brand name once, a keyword from the test in at least three, the product, a reason to buy, and a call to action.
- 3 or 4 descriptions, each at most ${L.description} characters, full sentences.
- path1 and path2: one or two words each (at most ${L.path} characters, no spaces: use hyphens), shown after the domain. path2 may be empty.
- Title Case is fine. Never write a whole word in capitals (except brand initials), never more than one "!" in an ad, no emoji, no phone numbers, no repeated punctuation.
- Use only the brand facts, real prices and active codes given. Never invent numbers, reviews, ratings, delivery times or scarcity.
- Never point at the reader's age, gender, religion, health, weight or income.
- Never use these words or phrases: ${STOCK_PHRASES.join(', ')}.
- Never claim: ${RISKY_CLAIMS.join(', ')}; nor anything in the brand's "never say" list. No weight-loss or medical claims.`;

export async function googleAdIdeas(db: Db, call: ContentCaller, input: GoogleAdIdeasInput, now = new Date()): Promise<GoogleAdIdeasResult> {
  const t = getGoogleTest(db, input.test_id);
  if (!t) throw new HttpError(404, 'No such test');
  if (t.status !== 'draft') throw new HttpError(409, 'This test is already in Google; make a new test for new ads.');
  const room = L.maxAds - t.ads.length;
  if (input.count > room) throw new HttpError(400, room > 0 ? `There is room for ${room} more ad${room === 1 ? '' : 's'} in this test.` : `This test already has ${L.maxAds} ads.`);

  const { brand, text } = context(db, istDate(now.toISOString()));
  const searched = googleInsights(db).search_terms.filter((s) => s.action === 'add' || s.action === 'keep').slice(0, 12);
  const user = [
    text,
    '',
    `Write ${input.count} Google search ads for the test "${t.name}".`,
    `Keywords the ads show on: ${t.keywords.join(', ')}.`,
    searched.length ? `Searches that already brought sales (use their words): ${searched.map((s) => `"${s.term}"`).join(', ')}.` : '',
    `Shown in: ${t.locations.map((l) => l.name).join(', ')}. The ads open ${t.link}.`,
    `Discount code for every ad: ${t.coupon_code ? `${t.coupon_code.toUpperCase()} (only describe the discount if this code is in the active list above; otherwise just name the code)` : 'none; do not mention any offer'}.`,
    t.ads.length ? `Already in this test, so find other reasons: ${t.ads.map((a) => `"${a.label}" (${a.headlines.slice(0, 3).join(' | ')})`).join(', ')}.` : '',
    `Owner's brief: ${input.brief.trim() || '(none: use your judgement)'}`,
    '',
    'Return "summary" (two plain sentences for the owner: what is being compared and what they will learn) and the ads.',
  ]
    .filter((l) => l !== '')
    .join('\n');
  const out = await call(SYSTEM, user, AdsOut);
  if (!out.ads.length) throw new HttpError(502, 'Claude sent back no ads. Try again.');

  const never = neverSayList(brand);
  const notes: string[] = [];
  const fit = (list: string[], max: number) => list.map((s) => s.replace(/\s+/g, ' ').trim()).filter((s) => s && s.length <= max);
  for (const a of out.ads.slice(0, input.count)) {
    const ad: GoogleAdInput = cleanAd({
      label: a.label.slice(0, 60) || 'Ad',
      headlines: fit(a.headlines, L.headline).slice(0, L.maxHeadlines),
      descriptions: fit(a.descriptions, L.description).slice(0, L.maxDescriptions),
      path1: a.path1.replace(/\s+/g, '-').slice(0, L.path) || null,
      path2: a.path2.replace(/\s+/g, '-').slice(0, L.path) || null,
      link: null,
    });
    try {
      checkGoogleAd(ad);
      addGoogleAd(db, t.id, ad);
      for (const i of checkCopy({ Headlines: ad.headlines.join('\n'), Descriptions: ad.descriptions.join('\n') }, never)) notes.push(`"${ad.label}" ${i.field}: ${i.text}`);
    } catch (err) {
      notes.push(`"${ad.label}" was left out: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { summary: out.summary.replace(/\s+/g, ' ').trim(), test: getGoogleTest(db, t.id)!, notes };
}
