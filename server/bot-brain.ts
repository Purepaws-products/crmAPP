// What a typed message means, worked out on the server with no AI service: spelling slips and
// Malayalam/Hindi words in English letters are tidied, products, quantities and places are picked
// out, and anything the chat menu's rules miss goes to a small classifier (nlp.js, by AXA) that is
// trained on the example sentences below when the app starts.
import neural from '@nlpjs/neural';
import type { Db } from './db.ts';
import { near } from './faq-match.ts';
import { pinState } from './chat-order.ts';

// ---------- tidying ----------

const SWAP: Record<string, string> = {
  u: 'you', ur: 'your', r: 'are', pls: 'please', plz: 'please', abt: 'about', hw: 'how', wat: 'what', wht: 'what', wen: 'when', whr: 'where',
  pric: 'price', prise: 'price', prize: 'price', prce: 'price', delivry: 'delivery', dlvry: 'delivery', delivary: 'delivery', chkn: 'chicken', chiken: 'chicken',
  pricelist: 'price list', catelogue: 'catalogue', catlogue: 'catalogue', cataloge: 'catalogue', catalouge: 'catalogue', ordr: 'order', odr: 'order',
  // Malayalam and Hindi, typed in English letters
  vila: 'price', vela: 'price', ethra: 'price', kitna: 'price', kitne: 'price', daam: 'price',
  evide: 'where', evideya: 'where', kahan: 'where', eppo: 'when', eppol: 'when', kab: 'when',
  njan: 'i', ente: 'my', mera: 'my', meri: 'my',
  venam: 'want', venum: 'want', chahiye: 'want', undo: 'available', milega: 'available', kittumo: 'available',
};

/** Words worth correcting a typo towards. */
const KNOWN = (
  'catalog catalogue brochure price delivery shipping order track received chicken flaming ghost original barbecue combo payment cancel refund damaged ' +
  'courier address flavour flavor available discount ingredients protein recommend spicy parcel product products'
).split(' ');

export function tidy(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9\s,&+?\n]/g, ' ')
    .replace(/[a-z]+/g, (w) => SWAP[w] ?? (w.length >= 5 && !KNOWN.includes(w) ? (KNOWN.find((k) => near(w, k)) ?? w) : w))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

// ---------- products ----------

export interface Product {
  sku: string;
  name: string;
  price: number;
  grams: number | null;
  combo: boolean;
}

export function sellable(db: Db): Product[] {
  const rows = db
    .prepare("SELECT sku, name, sale_price AS price, pack_grams AS grams FROM items WHERE stage = 'finished' AND active = 1 AND sale_price > 0 AND sku != '' ORDER BY name")
    .all() as unknown as Omit<Product, 'combo'>[];
  return rows.map((p) => ({ ...p, combo: /^CMBO/i.test(p.sku) }));
}

/** Other ways of saying a word that is in a product's name. */
const PRODUCT_WORD: Record<string, string> = {
  flaming: 'hot', spicy: 'hot', chilli: 'hot', chili: 'hot', barbeque: 'barbecue', bbq: 'barbecue', smoked: 'original', smoky: 'original', classic: 'original', plain: 'original',
  combos: 'combo', hamper: 'combo', hampers: 'combo',
};
const NOT_PRODUCT_WORDS = new Set(['jerky', 'pack', 'the', 'of']);
const productWords = (s: string) => new Set((s.toLowerCase().match(/[a-z]+/g) ?? []).map((w) => PRODUCT_WORD[w] ?? w).filter((w) => !NOT_PRODUCT_WORDS.has(w)));

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, a: 1 };
const QTY = /\b(\d{1,2}|one|two|three|four|five|six)\b(?!\s*(g|gm|gms|grams?|rs|rupees|days?|months?)\b)|\b(a)\s+(?=pack\b|packet\b)/;

export interface Mention {
  /** Everything the words could mean, singles before combo packs. */
  options: Product[];
  qty: number | null;
}

/** The products named in a message: "2 flaming hot chicken and one original beef" is two mentions. */
export function findProducts(text: string, products: Product[]): Mention[] {
  const named = products.map((p) => ({ p, words: productWords(`${p.name}${p.combo ? ' combo' : ''}`) }));
  const vocab = new Set(named.flatMap((n) => [...n.words]));
  const out: Mention[] = [];
  for (const part of tidy(text).split(/,|&|\+|\n|\band\b/)) {
    const said = [...productWords(part)].filter((w) => vocab.has(w));
    if (!said.length) continue;
    const all = named.filter((n) => said.every((w) => n.words.has(w))).map((n) => n.p);
    // "chicken" means the packs; the combo only when they say combo, or nothing else fits.
    const singles = all.filter((p) => !p.combo);
    const options = said.includes('combo') || !singles.length ? all : singles;
    if (!options.length) continue;
    const q = QTY.exec(part);
    out.push({ options, qty: q ? (NUMBERS[q[1] ?? q[3]] ?? Number(q[1])) : null });
  }
  return out;
}

/** Words that say nothing about what is being asked. */
const PLAIN = new Set(
  ('a an the is are am do does can could will would you your i me my we our it this that these those of for with and or please some any there sir madam hi hello hey good morning evening ' +
    'have has got want need send give show tell about available what which how much many also just only one two three four five six pack packs packet packets jerky flavour flavor like get take order buy ' +
    'price cost rate ok okay yes bro dear team now today piece pieces more other options details').split(' '),
);

/** Whether a message that names a product is really about it, not about something else to do with it. */
export function justProducts(text: string, products: Product[]) {
  const vocab = new Set(products.flatMap((p) => [...productWords(`${p.name} combo`)]));
  const extra = (tidy(text).match(/[a-z]+/g) ?? []).filter((w) => !PLAIN.has(w) && !vocab.has(PRODUCT_WORD[w] ?? w));
  return extra.length <= 1;
}

// ---------- places ----------

const PLACES: Record<string, string> = {
  kerala: 'KL', kochi: 'KL', cochin: 'KL', ernakulam: 'KL', trivandrum: 'KL', thiruvananthapuram: 'KL', calicut: 'KL', kozhikode: 'KL', thrissur: 'KL', kollam: 'KL', kottayam: 'KL', kannur: 'KL', palakkad: 'KL',
  karnataka: 'KA', bangalore: 'KA', bengaluru: 'KA', mysore: 'KA', mangalore: 'KA', tamilnadu: 'TN', 'tamil nadu': 'TN', chennai: 'TN', coimbatore: 'TN', madurai: 'TN',
  maharashtra: 'MH', mumbai: 'MH', pune: 'MH', nagpur: 'MH', delhi: 'DL', hyderabad: 'TS', telangana: 'TS', 'andhra pradesh': 'AP', vizag: 'AP', vijayawada: 'AP',
  goa: 'GA', gujarat: 'GJ', ahmedabad: 'GJ', surat: 'GJ', 'west bengal': 'WB', kolkata: 'WB', rajasthan: 'RJ', jaipur: 'RJ', 'uttar pradesh': 'UP', lucknow: 'UP', noida: 'UP',
  haryana: 'HR', gurgaon: 'HR', gurugram: 'HR', punjab: 'PB', chandigarh: 'CH', 'madhya pradesh': 'MP', indore: 'MP', bhopal: 'MP', odisha: 'OD', bihar: 'BR', patna: 'BR',
  assam: 'AS', guwahati: 'AS', meghalaya: 'ML', shillong: 'ML', manipur: 'MN', mizoram: 'MZ', nagaland: 'NL', tripura: 'TR', sikkim: 'SK', 'arunachal pradesh': 'AR',
  jharkhand: 'JH', ranchi: 'JH', chhattisgarh: 'CT', uttarakhand: 'UK', dehradun: 'UK', 'himachal pradesh': 'HP', kashmir: 'JK', jammu: 'JK', ladakh: 'LA', pondicherry: 'PY', puducherry: 'PY',
};
const ABROAD = /\b(abroad|international(ly)?|outside india|overseas|dubai|uae|abu dhabi|sharjah|qatar|doha|saudi|kuwait|oman|muscat|bahrain|usa|america|united states|uk|london|england|canada|australia|singapore|malaysia|germany|europe|gulf)\b/;

export interface Place {
  state: string | null;
  pin: string | null;
  abroad: boolean;
}

export function findPlace(text: string): Place {
  const t = ` ${tidy(text)} `;
  const pin = /(?<!\d)([1-9]\d{2}) ?(\d{3})(?!\d)/.exec(t);
  const code = pin ? pin[1] + pin[2] : null;
  const named = Object.entries(PLACES).find(([n]) => new RegExp(`\\b${n}\\b`).test(t))?.[1] ?? null;
  return { state: named ?? (code ? pinState(code) : null), pin: code && pinState(code) ? code : null, abroad: !named && ABROAD.test(t) };
}

// ---------- the classifier ----------

export type Intent =
  | 'catalog' | 'price' | 'delivery' | 'track' | 'recommend' | 'spice' | 'about' | 'location' | 'offers' | 'samples'
  | 'minimum' | 'halal' | 'nutrition' | 'ingredients' | 'hello' | 'bye' | 'who' | 'none';

const EXAMPLES: Record<Intent, string> = {
  catalog: 'show me your catalog|send the menu|what do you sell|what all do you have|list of items|show items|which flavours are there|price list|send brochure|can i see your products|what varieties|send details of your jerky|i want to see what you have|share the list',
  price: 'how much is it|what is the cost|price please|how much for one pack|what are the rates|how many rupees|cost of a packet|is it expensive',
  delivery: 'do you deliver|do you ship here|can you courier it|shipping available|is delivery free|how long will delivery take|can you send to my place|courier charges',
  track: 'where is my order|when will it arrive|my parcel has not come|has it been shipped|order status|still waiting for my package|any update on my order|not received yet|send tracking details',
  recommend: 'what do you recommend|which one is best|suggest something|which should i try|best seller|most popular flavour|first time buying which one|what is good|help me choose',
  spice: 'which is the spiciest|is it very spicy|how hot is it|anything mild|not too spicy|less spicy option|i cannot eat spicy food|extra hot one|which is not spicy',
  about: 'what is jerky|what is this|tell me about your company|how do you eat it|is it dried meat|is it cooked|what is it made of meat|what kind of snack is this',
  location: 'where are you located|what is your address|do you have a shop|is there a store|where is your outlet|can i visit|can i pick it up|which shops sell it|are you in kochi',
  offers: 'any discount|any offers|is there a coupon code|can you reduce the price|best price please|any sale now|give some discount|first order offer',
  samples: 'can i get a sample|free sample|can i taste first|trial pack available|small pack to try',
  minimum: 'minimum order|is there a minimum quantity|can i order just one|how many minimum|least i can buy',
  halal: 'is it halal|halal certified|is the meat halal|halal meat',
  nutrition: 'how much protein|calories per pack|nutrition information|is it good for gym|good for diet|keto friendly|how much fat|is it healthy',
  ingredients: 'what are the ingredients|does it contain preservatives|any msg|is there sugar|any allergens|does it have soy|gluten free|artificial colour',
  hello: 'hello there|hi team|hey good morning|good evening sir|hello anyone there|how are you',
  bye: 'bye|goodbye|good night|see you|talk later|that is all for now|nothing else',
  who: 'who are you|are you a bot|are you human|is this a real person|what is your name|am i talking to a robot',
  none: 'ok i will let you know|my friend told me yesterday|it is raining today|please check|the thing from before|i will be at home|call my brother|send it to him|what about that one|sorry wrong number',
};

const FILLER = new Set('a an the is are am was were be do does did can could will would you your i me my we our us it its this that of to in on for with at and or please some any there here sir madam'.split(' '));
/** Question words: on their own they don't say what the question is about. */
const WEAK = new Set(['what', 'how', 'which', 'who', 'where', 'when', 'much', 'many', 'your', 'about', 'tell', 'get', 'have', 'send', 'want', 'need', 'give']);

const features = (s: string) => {
  const out: Record<string, number> = {};
  for (const w of tidy(s).match(/[a-z]+/g) ?? []) if (!FILLER.has(w)) out[w.replace(/(ing|ed|s)$/, '') || w] = 1;
  return out;
};

let model: { run(input: Record<string, number>): Record<string, number> | undefined; vocab: Set<string>; topics: Set<string> } | null = null;

function trained() {
  if (model) return model;
  const net = new neural.NeuralNetwork({ log: false });
  const corpus = Object.entries(EXAMPLES).flatMap(([intent, list]) => list.split('|').map((u) => ({ input: features(u), output: { [intent]: 1 } })));
  net.train(corpus);
  model = {
    run: (i) => net.run(i),
    vocab: new Set(corpus.flatMap((c) => Object.keys(c.input))),
    topics: new Set(corpus.filter((c) => !c.output.none).flatMap((c) => Object.keys(c.input))),
  };
  return model;
}

/** The classifier's best guess, only when it is sure and knows most of the words used. */
export function intentOf(text: string): Intent | null {
  const m = trained();
  const input = features(text);
  const words = Object.keys(input);
  const known = words.filter((w) => m.vocab.has(w));
  // A greeting, goodbye or "who are you" is all small words; anything else needs one telling word in common.
  const telling = words.filter((w) => !WEAK.has(w));
  if (!known.length || (telling.length && !telling.some((w) => m.topics.has(w))) || known.length / words.length < 0.5) return null;
  const [best, next] = Object.entries(m.run(Object.fromEntries(known.map((w) => [w, 1]))) ?? {}).sort((a, b) => b[1] - a[1]);
  if (!best || best[0] === 'none' || best[1] < 0.6 || best[1] - (next?.[1] ?? 0) < 0.2) return null;
  return best[0] as Intent;
}
