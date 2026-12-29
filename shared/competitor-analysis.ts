// What the watched prices say, worked out from the latest readings. Pure, so it can be tested.
import { isMultiPack, meatOf, type CompetitorProduct, type CompetitorReport } from './competitors.ts';

export const median = (n: number[]) => {
  const s = [...n].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const FLAVOURS: [string, RegExp][] = [
  ['Original or smoked', /original|smok(ed|ey|y)/i],
  ['Pepper', /pepper(?!oni)/i],
  ['Peri-peri', /peri[- ]?peri/i],
  ['Hot and chilli', /\bhot\b|chill?i|ghost|spicy|schezwan/i],
  ['Barbecue', /barbe?cue|\bbbq\b/i],
  ['Masala', /masala|achari|mughlai/i],
  ['Teriyaki', /teriyaki/i],
  ['Korean', /korean|gochujang/i],
  ['Regional Indian', /kerala|nati|chettinad|goan/i],
  ['Cheese or sea salt', /cheese|sea salt/i],
];

/** How many packs a bundle holds, when its name says. "5 flavours" is taken as one pack of each. */
export function bundleSize(name: string) {
  const m = name.match(/pack of (\d+)/i) ?? name.match(/(\d+)\s*packs\b/i) ?? (isMultiPack(name) ? name.match(/(\d+)\s*flavou?rs/i) : null);
  const n = m ? Number(m[1]) : 0;
  return n > 1 && n <= 100 ? n : null;
}

const single = (p: { name: string }) => !isMultiPack(p.name);
/** One pack of jerky: not a bundle, and not chips, which are a cheaper thing. */
const jerky = (name: string) => single({ name }) && meatOf(name) !== 'Chips';

export interface Seller {
  name: string;
  you: boolean;
  /** Cheapest single pack of jerky: what it costs to try them. */
  entry: { price: number; name: string; grams: number | null } | null;
}

export function analyse(r: CompetitorReport) {
  const priced = r.products.filter((p): p is CompetitorProduct & { price: number } => p.price != null);
  const shops = [...new Set(r.products.map((p) => p.shop))].sort();

  // Price per 100 g by kind of meat, one row per seller.
  const groups = [...new Set(priced.filter((p) => p.per_100g != null && single(p)).map((p) => meatOf(p.name)))].sort().map((meat) => {
    const theirs = priced.filter((p) => p.per_100g != null && single(p) && meatOf(p.name) === meat);
    const ours = r.ours.filter((o) => meatOf(o.name) === meat);
    const mine = ours.length ? median(ours.map((o) => o.per_100g)) : null;
    const middle = median(theirs.map((p) => p.per_100g!));
    const rows = [
      ...(ours.length ? [{ seller: 'You', you: true, points: ours.map((o) => ({ value: o.per_100g, name: o.name })) }] : []),
      ...shops.map((s) => ({ seller: s, you: false, points: theirs.filter((p) => p.shop === s).map((p) => ({ value: p.per_100g!, name: p.name })) })),
    ].filter((row) => row.points.length);
    return { meat, rows, mine, middle, gap: mine ? Math.round(((mine - middle) / middle) * 100) : null };
  });

  const cheapest = <T extends { price: number; name: string; grams: number | null }>(list: T[]) => {
    const [p] = [...list].sort((a, b) => a.price - b.price);
    return p ? { price: p.price, name: p.name, grams: p.grams } : null;
  };
  const sellers: Seller[] = [
    ...(r.ours.length ? [{ name: 'You', you: true, entry: cheapest(r.ours.filter((o) => jerky(o.name))) }] : []),
    ...shops.map((s) => ({ name: s, you: false, entry: cheapest(priced.filter((p) => p.shop === s && jerky(p.name))) })),
  ].filter((s) => s.entry);

  // How much cheaper each pack is when bought in a bundle.
  const bundles = priced.flatMap((p) => {
    const packs = isMultiPack(p.name) ? bundleSize(p.name) : null;
    const meat = meatOf(p.name);
    if (!packs || (meat === 'Other' && !/jerky/i.test(p.name))) return [];
    const like = priced.filter((x) => x.shop === p.shop && single(x) && (meat === 'Other' ? meatOf(x.name) !== 'Chips' : meatOf(x.name) === meat));
    if (!like.length) return [];
    const usual = median(like.map((x) => x.price));
    const each = p.price / packs;
    const off = Math.round((1 - each / usual) * 100);
    return off > -20 && off < 70 ? [{ shop: p.shop, name: p.name, packs, each: Math.round(each), off }] : [];
  });

  // Which flavours of jerky each seller has.
  const flavours = FLAVOURS.map(([flavour, re]) => ({
    flavour,
    you: r.ours.filter((o) => jerky(o.name) && re.test(o.name)).length,
    shops: shops.map((s) => r.products.filter((p) => p.shop === s && jerky(p.name) && re.test(p.name)).length),
  })).filter((f) => f.you || f.shops.some(Boolean));

  const outNow = r.products.filter((p) => p.in_stock === false);

  const takeaways: string[] = [];
  for (const g of groups)
    if (g.gap != null) takeaways.push(g.gap === 0 ? `${g.meat}: you are at their middle price.` : `${g.meat}: you are ${Math.abs(g.gap)}% ${g.gap > 0 ? 'dearer' : 'cheaper'} per 100 g than their middle price.`);
  const you = sellers.find((s) => s.you)?.entry;
  const rival = sellers.filter((s) => !s.you).sort((a, b) => a.entry!.price - b.entry!.price)[0];
  if (you && rival && rival.entry!.price < you.price) takeaways.push(`Trying ${rival.name} costs ₹${Math.round(rival.entry!.price)}; trying you costs ₹${Math.round(you.price)}. A small taster pack would close that.`);
  const best = [...bundles].sort((a, b) => b.off - a.off)[0];
  if (best && best.off > 0) takeaways.push(`Their deepest bundle discount is ${best.off}% a pack (${best.name}).`);
  const missing = r.ours.length ? flavours.filter((f) => !f.you && f.shops.some(Boolean)).map((f) => f.flavour) : [];
  if (missing.length) takeaways.push(`They sell flavours you don't: ${missing.join(', ')}.`);
  if (outNow.length) takeaways.push(`${outNow.length} of their product${outNow.length === 1 ? ' is' : 's are'} out of stock now: a good time to advertise yours.`);

  return { shops, groups, sellers, bundles: bundles.sort((a, b) => b.off - a.off), flavours, outNow, takeaways };
}

const cell = (v: unknown) => {
  let s = String(v ?? '');
  // A spreadsheet would run a cell that starts like a formula.
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

export const toCsv = (r: CompetitorReport) =>
  [['Shop', 'Product', 'Price', 'Grams', 'Per 100 g', 'In stock', 'Last checked', 'Address'], ...r.products.map((p) => [p.shop, p.name, p.price, p.grams, p.per_100g, p.in_stock == null ? '' : p.in_stock ? 'yes' : 'no', p.checked_at?.slice(0, 10), p.url])]
    .map((row) => row.map(cell).join(','))
    .join('\r\n');
