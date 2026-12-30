// Finds the FAQ a typed question is about: words and keyword phrases from the question and its
// keywords, forgiving one-letter typos and common other words for the same thing.
import type { BotFaq } from '../shared/bot.ts';

const STOP = new Set(
  'a an the is are was were be do does did can could will would you your yours i me my we our us it its this that these those of to in on for with at by from and or what how when where which who why any some there here please pls plz tell know want need about get have has should shall may might much many'.split(' '),
);

/** Other words people use for the same thing: each maps to the first word of its group. */
const SAME = [
  'price cost rate rates mrp amount charges charge rs rupees',
  'deliver delivery shipping ship courier dispatch send',
  'spicy spice hot chilli chili pepper',
  'ingredient ingredients contents content made contain contains',
  'expiry expire expires shelf best before last lasts',
  'store storage fridge refrigerate refrigerator',
  'protein proteins nutrition nutritional calories macros',
  'pay payment upi gpay phonepe paytm card',
  'gift gifting gifts hamper',
  'beef cow buffalo',
  'chicken poultry',
  'order buy purchase',
  'days long time',
];
const canon = new Map<string, string>();
for (const g of SAME) {
  const [head, ...rest] = g.split(' ');
  for (const w of [head, ...rest]) canon.set(w, head);
}

const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, '') || w;
export const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => canon.get(w) ?? canon.get(stem(w)) ?? stem(w));

/** One letter added, missing, changed or two swapped. */
export function near(a: string, b: string) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.slice(i + 1) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1)) return true;
  return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
}

/** How well a message matches one FAQ: a whole keyword phrase counts most, then shared words. */
export function faqScore(text: string, f: Pick<BotFaq, 'question' | 'keywords'>) {
  const lower = ` ${text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ')} `;
  let score = 0;
  for (const k of f.keywords.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (lower.includes(` ${k} `)) score += k.includes(' ') ? 4 : 3;
  }
  const said = words(text);
  const known = new Set([...words(f.question), ...words(f.keywords.replace(/,/g, ' '))]);
  const hits = new Set(said.filter((w) => [...known].some((k) => near(w, k))));
  score += hits.size * 1.5;
  return score;
}

/** The FAQ the message is about, when one is clearly ahead; else null. */
export function matchFaq(text: string, faqs: BotFaq[]): BotFaq | null {
  const n = words(text).length;
  if (n === 0) return null;
  const ranked = faqs.map((f) => ({ f, s: faqScore(text, f) })).sort((a, b) => b.s - a.s);
  const [best, next] = ranked;
  // A short message ("expirey date?") needs one word in common; a longer one two, or a keyword.
  if (!best || best.s < (n <= 2 ? 1.5 : 3)) return null;
  if (next && best.s - next.s < 1) return null;
  return best.f;
}
