// The chat menu bot: answers WhatsApp, Instagram and Facebook messages with buttons, without Claude.
//
// Someone new gets the welcome with the shop link and the main menu. From there they tap (or type):
//   Products & prices · Track my order · Delivery charges · Product questions · Problem with order
//   · Bulk & gifting · Something else.
// Orders are tracked in the chat: on WhatsApp by their number; anywhere by order number plus the last
// 4 digits of the phone on the order. Problems are collected in the chat (order number, photo) and
// the chat is marked "Needs you" for the team, who reply there. The team's phone is the last option,
// under "Something else", and only offered in working hours.
//
// Typed messages are matched by keywords. What it can't match gets the menu again, or goes to the
// Claude assistant when that is switched on and "pass to Claude" is set.

import { getSetting, type Db } from './db.ts';
import { automationOn, enqueue, getContact, sendDue, type WaTransport } from './whatsapp.ts';
import { rupees, waSettings } from './whatsapp.ts';
import { sendCatalog, shippingRules, shopOn, IN_STATES } from './wa-shop.ts';
import { shippingInfo } from './tracking.ts';
import { TRACKING_QUESTION } from './tracking.ts';
import { PERSON_QUESTION } from './wa-assistant.ts';
import { botContent, botOn, hoursText, closeText, teamOpen } from './bot-settings.ts';
import type { BotButton, BotChannel, BotMessage, BotTryResult } from '../shared/bot.ts';
import type { Courier } from '../shared/orders.ts';

const iso = (d = new Date()) => d.toISOString();
const DAY = 86_400_000;

export interface BotInput {
  text: string | null;
  /** The id of the button or list row they tapped. */
  payload: string | null;
  /** They sent a photo, video, voice note or file. */
  media: boolean;
}

export interface BotContext {
  channel: BotChannel;
  /** Where the session is kept: the channel, or 'try' for the settings screen. */
  sessionChannel: string;
  user: string;
  /** WhatsApp: their phone, so their own orders can be shown straight away. */
  phone: string | null;
  name: string | null;
  /** WhatsApp shop on: products are shown with the catalog. */
  catalog: boolean;
  /** The Claude assistant is on for this channel. */
  claude: boolean;
  /** The team replied in the last 2 hours: typed messages are left to them. */
  teamActive: boolean;
}

export type BotResult = BotTryResult;

// ---------- sessions ----------

interface Session {
  state: string | null;
  data: Record<string, any>;
  misses: number;
  isNew: boolean;
}

function loadSession(db: Db, ctx: BotContext, now: Date): Session {
  const row = db.prepare('SELECT state, data, misses, updated_at FROM bot_sessions WHERE channel = ? AND user_key = ?').get(ctx.sessionChannel, ctx.user) as
    | { state: string | null; data: string | null; misses: number; updated_at: string }
    | undefined;
  if (!row) return { state: null, data: {}, misses: 0, isNew: true };
  const age = now.getTime() - new Date(row.updated_at).getTime();
  // A question left waiting expires after a day; someone back after 30 days is welcomed again.
  if (age > DAY) return { state: null, data: {}, misses: 0, isNew: age > 30 * DAY };
  return { state: row.state, data: row.data ? JSON.parse(row.data) : {}, misses: row.misses, isNew: false };
}

function saveSession(db: Db, ctx: BotContext, s: Session, now: Date, lastIn?: number) {
  db.prepare(
    `INSERT INTO bot_sessions (channel, user_key, state, data, misses, last_in, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel, user_key) DO UPDATE SET state = excluded.state, data = excluded.data, misses = excluded.misses,
       last_in = MAX(bot_sessions.last_in, excluded.last_in), updated_at = excluded.updated_at`,
  ).run(ctx.sessionChannel, ctx.user, s.state, JSON.stringify(s.data), s.misses, lastIn ?? 0, iso(now), iso(now));
}

export const lastHandled = (db: Db, channel: string, user: string) =>
  (db.prepare('SELECT last_in FROM bot_sessions WHERE channel = ? AND user_key = ?').get(channel, user) as { last_in: number } | undefined)?.last_in ?? 0;

// ---------- words ----------

const B = {
  menu: { id: 'menu', title: 'Main menu' },
  shop: { id: 'shop', title: 'Products & prices', description: 'What we make, prices and where to buy' },
  track: { id: 'track', title: 'Track my order', description: 'Where your order is now' },
  delivery: { id: 'delivery', title: 'Delivery charges', description: 'Charges by state and how we ship' },
  faq: { id: 'faq', title: 'Product questions', description: 'Shelf life, storage, payment and more' },
  problem: { id: 'problem', title: 'Problem with order', description: 'Damaged, wrong, late, payment or changes' },
  bulk: { id: 'bulk', title: 'Bulk & gifting', description: 'Corporate, wholesale and gift orders' },
  more: { id: 'more', title: 'Something else', description: 'Leave a message for our team' },
  message: { id: 'message', title: 'Leave a message' },
  call: { id: 'call', title: 'Call our team' },
} satisfies Record<string, BotButton>;

const PROBLEMS: Record<string, { button: BotButton; ask: string; reason: string }> = {
  damaged: {
    button: { id: 'p:damaged', title: 'Damaged or leaking' },
    ask: "So sorry about that! Please send us here:\n1. Your order number\n2. A photo of the pack (and the box if you still have it)\n\nOur team will sort it out right here in this chat.",
    reason: 'Damaged pack',
  },
  wrong: {
    button: { id: 'p:wrong', title: 'Wrong/missing item' },
    ask: 'Sorry about the mix-up! Please send your order number and tell us what was wrong or missing. A photo of what you received helps.',
    reason: 'Wrong or missing item',
  },
  payment: {
    button: { id: 'p:payment', title: 'Payment issue' },
    ask: 'Please send your order number. If no order was made, send the amount, the date and time you paid, and the UPI or bank reference.\n\nNever share your card number, UPI PIN or OTP with anyone.',
    reason: 'Payment problem',
  },
  change: {
    button: { id: 'p:change', title: 'Cancel or change' },
    ask: "Send your order number and what you'd like to change (address, items) or cancel. Our team will check whether it has shipped and reply here.",
    reason: 'Change or cancel an order',
  },
  late: {
    button: { id: 'p:late_case', title: 'Still not received' },
    ask: "Sorry it's taking long! Please send your order number and your delivery PIN code, and our team will chase it with the courier.",
    reason: 'Order not received',
  },
  bulk: { button: B.bulk, ask: '', reason: 'Bulk / gifting enquiry' },
  message: { button: B.message, ask: 'Type your message here and our team will reply in this chat.', reason: 'Left a message' },
};

const MENU_WORDS = /^\s*(menu|main\s*menu|options?|start|help|hi+|hello+|hey+|hai+|helo|namaskaram|namaste|good\s*(morning|afternoon|evening))\b[\s!.👋]*$/i;
const THANKS = /^\s*(thanks?( you)?|thank u|thx|tq|ok(ay)?|k|great|cool|nice|super|done|got it|👍|🙏|❤️|😊)[\s!.]*$/i;
const STOP_WORDS = /^\s*(stop|start|unsubscribe|stop promotions)\s*$/i;
const ORDER_NO = /(?:order\s*(?:no\.?|number|#|id)?\s*[:#-]?\s*|#\s*)([A-Z]{0,4}-?\d{3,})|^\s*#?([A-Z]{0,4}-?\d{4,7})\s*$/i;
const DELIVERY_COST = /\b(deliver(y|ies)?|shipping|ship|courier)\b.*\b(charge|charges|cost|fee|free|rate|price|how\s+(much|many|long)|days|time)\b|\b(charge|charges|cost|fee|free|how\s+much)\b.*\b(deliver(y)?|shipping)\b|\b(pin\s*code|pincode|cod|cash\s+on\s+delivery|deliver\s+to|ship\s+to|do\s+you\s+deliver)\b/i;
const SHOP = /\b(price|prices|cost|rate|rates|menu|buy|purchase|catalog(ue)?|products?|flavou?rs?|varieties|available|stock|website|link|order\s+(some|online|now)|how\s+(to|can\s+i|do\s+i)\s+order|want\s+to\s+order|place\s+(an\s+)?order)\b/i;
const BULK = /\b(bulk|wholesale|corporate|gift(s|ing)?|hamper|distributor|dealer|reseller|resell|franchise|b2b|event|wedding)\b/i;
const DAMAGED = /\b(damag\w*|broken|torn|leak\w*|spoil\w*|smell\w*|fung\w*|mou?ld\w*|expired|bad|rotten|insects?)\b/i;
const WRONG = /\b(wrong|missing|incomplete|less|short|not\s+the\s+same|different\s+(item|product))\b/i;
const PAYMENT = /\b(refund\w*|deducted|debited|double\s+(charged|payment)|charged\s+twice|paid\s+but|payment\s+(failed|pending|issue|problem|not)|money\s+(gone|cut|taken|deducted))\b/i;
const CHANGE = /\b(cancel\w*|change|modify|edit|address)\b/i;
const COMPLAINT = /\b(complain\w*|problem|issue|return|replace\w*|not\s+happy|disappointed)\b/i;

// ---------- facts from the app ----------

function shopUrl(db: Db, channel: BotChannel) {
  const base = getSetting(db, 'social_shop_url') ?? process.env.WOO_URL?.trim().replace(/\/+$/, '') ?? '';
  if (!base) return '';
  try {
    const u = new URL(base);
    u.searchParams.set('utm_source', channel);
    u.searchParams.set('utm_medium', channel === 'whatsapp' ? 'chat' : 'dm');
    u.searchParams.set('utm_campaign', 'chat_menu');
    return u.toString();
  } catch {
    return base;
  }
}

function productList(db: Db) {
  const rows = db
    .prepare("SELECT name, sale_price, pack_grams FROM items WHERE stage = 'finished' AND active = 1 AND sale_price > 0 ORDER BY name LIMIT 20")
    .all() as { name: string; sale_price: number; pack_grams: number | null }[];
  return rows.map((p) => `• ${p.name}${p.pack_grams ? ` (${p.pack_grams} g)` : ''}: ${rupees(p.sale_price)}`).join('\n');
}

function deliveryText(db: Db) {
  const zones = shippingRules(db).zones;
  const lines = zones.map((z) => {
    const where = z.states.length ? z.states.map((s) => IN_STATES[s] ?? s).join(', ') : 'Rest of India';
    const rules = [...z.rules].sort((a, b) => a.min - b.min);
    const what = rules.length
      ? rules.map((r) => `${r.cost ? rupees(r.cost) : 'Free'}${r.max != null ? ` on orders ${rupees(r.min)}–${rupees(r.max)}` : r.min > 0 ? ` on orders from ${rupees(r.min)}` : ''}`).join(', ')
      : 'not available';
    return `• ${where}: ${what}`;
  });
  return lines.length ? `Delivery charges:\n${lines.join('\n')}` : 'The delivery charge for your address is shown at checkout, before you pay.';
}

interface OrderRow {
  id: number;
  number: string;
  phone: string | null;
  customer_name: string;
  stage: string;
  exception: string | null;
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  placed_at: string;
  shipped_at: string | null;
  delivered_at: string | null;
}
const ORDER_COLS = 'id, number, phone, customer_name, stage, exception, courier, courier_name, awb, tracking_url, placed_at, shipped_at, delivered_at';

const day = (s: string | null) => (s ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(s)) : '');

function orderStatus(db: Db, o: OrderRow): { text: string; link: string | null } {
  const info = shippingInfo(db, o);
  const status =
    o.stage === 'delivered'
      ? `Delivered on ${day(o.delivered_at)} ✅`
      : o.stage === 'cancelled'
        ? 'Cancelled'
        : o.stage === 'new'
          ? `Received on ${day(o.placed_at)} and being packed. You'll get the tracking details as soon as it ships.`
          : o.exception === 'ndr'
            ? "The courier couldn't deliver it. Reply here with a good time or the corrected address and we'll arrange it."
            : o.exception === 'rto'
              ? "It's on its way back to us. Our team will contact you."
              : `Shipped on ${day(o.shipped_at)} 🚚`;
  const text = [
    `Order ${o.number}: ${status}`,
    o.stage !== 'new' && info.courier ? `Courier: ${info.courier}` : null,
    o.stage !== 'new' && info.awb ? `Tracking number: ${info.awb}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  return { text, link: o.stage === 'shipped' ? info.link : null };
}

function ordersForPhone(db: Db, phone: string, now: Date) {
  return db
    .prepare(`SELECT ${ORDER_COLS} FROM orders WHERE phone = ? AND history_only = 0 AND placed_at >= ? ORDER BY placed_at DESC LIMIT 3`)
    .all(phone, iso(new Date(now.getTime() - 90 * DAY))) as unknown as OrderRow[];
}

function findOrder(db: Db, raw: string): OrderRow | null {
  const n = raw.replace(/^#/, '').trim().toLowerCase();
  return (
    (db
      .prepare(
        `SELECT ${ORDER_COLS} FROM orders WHERE history_only = 0 AND (lower(replace(number, '#', '')) = ?
           OR id IN (SELECT order_id FROM wa_woo_push WHERE lower(woo_number) = ?)) ORDER BY placed_at DESC LIMIT 1`,
      )
      .get(n, n) as unknown as OrderRow | undefined) ?? null
  );
}

const orderNumberIn = (text: string) => {
  const m = text.match(ORDER_NO);
  return m ? (m[1] ?? m[2]) : null;
};

// ---------- the conversation ----------

interface Turn {
  db: Db;
  now: Date;
  ctx: BotContext;
  s: Session;
  out: BotMessage[];
  handoff: string | null;
}

const say = (t: Turn, m: BotMessage) => t.out.push(m);

function mainMenuButtons(t: Turn): BotButton[] {
  const c = botContent(t.db);
  return [B.shop, B.track, B.delivery, ...(c.faqs.length ? [B.faq] : []), B.problem, B.bulk, B.more];
}

function mainMenu(t: Turn, text = 'How can we help? Pick an option below 👇') {
  t.s.state = null;
  t.s.data = {};
  say(t, { text, buttons: mainMenuButtons(t) });
}

function welcomeText(t: Turn) {
  const first = t.ctx.name?.trim().split(/\s+/)[0];
  return botContent(t.db)
    .welcome.replaceAll('{name}', first ? ` ${first}` : '')
    .replaceAll('{link}', shopUrl(t.db, t.ctx.channel));
}

function showShop(t: Turn) {
  const list = productList(t.db);
  const head = list ? `Here's what we make:\n${list}` : 'Here are our products.';
  if (t.ctx.catalog) {
    say(t, { text: `${head}\n\nTap View catalog to order right here on WhatsApp and pay by UPI.`, catalog: true });
    say(t, { text: 'Anything else?', buttons: [B.delivery, B.faq, B.menu].filter((b) => b !== B.faq || botContent(t.db).faqs.length) });
    return;
  }
  const url = shopUrl(t.db, t.ctx.channel);
  say(t, url ? { text: `${head}\n\nOrder on our website:`, link: { title: 'Shop now', url }, buttons: [B.delivery, B.menu] } : { text: head, buttons: [B.delivery, B.menu] });
}

function showOrders(t: Turn, orders: OrderRow[], lead?: string) {
  t.s.state = null;
  t.s.data = {};
  const parts = orders.map((o) => orderStatus(t.db, o));
  const link = parts.find((p) => p.link)?.link ?? null;
  const text = [lead, ...parts.map((p) => p.text)].filter(Boolean).join('\n\n');
  const anyOpen = orders.some((o) => o.stage === 'shipped' || o.stage === 'new');
  const buttons = [...(anyOpen ? [{ ...PROBLEMS.late.button }] : []), B.problem, B.menu];
  say(t, link ? { text, link: { title: 'Track parcel', url: link }, buttons } : { text, buttons });
}

function startTracking(t: Turn, lead = '') {
  if (t.ctx.phone) {
    const mine = ordersForPhone(t.db, t.ctx.phone, t.now);
    if (mine.length) return showOrders(t, mine, `${lead}Here's the latest on your order${mine.length > 1 ? 's' : ''}:`.trim());
    t.s.state = 'order_no';
    t.s.data = { tries: 0 };
    return say(t, { text: `${lead}We couldn't find a recent order on this number. Please send your order number (it's in your order email or SMS).`.trim(), buttons: [B.menu] });
  }
  t.s.state = 'order_no';
  t.s.data = { tries: 0 };
  say(t, { text: `${lead}Please send your order number and we'll check it for you. You'll find it in your order confirmation email or SMS.`.trim(), buttons: [B.menu] });
}

function gotOrderNumber(t: Turn, number: string) {
  const o = findOrder(t.db, number);
  if (!o) {
    const tries = (t.s.data.tries ?? 0) + 1;
    t.s.state = 'order_no';
    t.s.data = { tries };
    if (tries >= 2) return say(t, { text: `We still couldn't find order ${number}. Leave a message and our team will look it up for you.`, buttons: [B.message, B.menu] });
    return say(t, { text: `We couldn't find order ${number}. Please check the number and send it again.`, buttons: [B.menu] });
  }
  if (t.ctx.phone && o.phone === t.ctx.phone) return showOrders(t, [o]);
  t.s.state = 'verify';
  t.s.data = { order_id: o.id, tries: 0 };
  say(t, { text: 'Found it! To keep your order private, please send the last 4 digits of the phone number used for this order.', buttons: [B.menu] });
}

function verify(t: Turn, text: string) {
  const digits = text.replace(/\D/g, '');
  const o = t.db.prepare(`SELECT ${ORDER_COLS} FROM orders WHERE id = ?`).get(t.s.data.order_id) as unknown as OrderRow | undefined;
  if (!o) return startTracking(t);
  const want = (o.phone ?? '').replace(/\D/g, '').slice(-4);
  if (digits.length >= 4 && want && digits.slice(-4) === want) return showOrders(t, [o]);
  const tries = (t.s.data.tries ?? 0) + 1;
  t.s.data = { ...t.s.data, tries };
  if (tries >= 2) {
    t.s.state = null;
    return say(t, { text: "Sorry, that doesn't match the phone number on this order. Leave a message and our team will help.", buttons: [B.message, B.menu] });
  }
  say(t, { text: "That doesn't match. Please send the last 4 digits of the phone number you used when ordering.", buttons: [B.menu] });
}

function whenTeamReplies(t: Turn) {
  return teamOpen(t.db, t.now)
    ? 'Our team will reply here shortly.'
    : `Our team is available ${hoursText(t.db)} and will reply here then.`;
}

function openCase(t: Turn, kind: string) {
  const p = PROBLEMS[kind];
  t.s.state = 'case';
  t.s.data = { kind };
  const ask = kind === 'bulk' ? botContent(t.db).bulk_text : p.ask;
  say(t, { text: ask, buttons: [B.menu] });
}

/** The customer sent the details for a case: the team takes it from here. */
function caseDetails(t: Turn) {
  const p = PROBLEMS[t.s.data.kind as string] ?? PROBLEMS.message;
  t.handoff = p.reason;
  t.s.state = 'case_open';
  say(t, { text: `Thank you, we've got it 🙏 ${whenTeamReplies(t)}\n\nYou can send more photos or details here.`, buttons: [B.menu] });
}

function somethingElse(t: Turn) {
  const c = waSettings(t.db);
  if (teamOpen(t.db, t.now))
    return say(t, { text: 'What do you need? Leave a message and our team will reply here, or call us if it’s urgent.', buttons: [B.message, B.call, B.menu] });
  say(t, {
    text: `Our team takes calls ${hoursText(t.db)}. Leave a message here and they'll reply when they're back, or email ${c.contact_email}.`,
    buttons: [B.message, B.menu],
  });
}

function call(t: Turn) {
  const c = waSettings(t.db);
  if (!teamOpen(t.db, t.now)) return somethingElse(t);
  say(t, { text: `You can call or WhatsApp our team on ${c.contact_phone}. We're available until ${closeText(t.db)} today.`, buttons: [B.menu] });
}

function tapped(t: Turn, id: string) {
  const c = botContent(t.db);
  if (id === 'menu') return mainMenu(t);
  if (id === 'shop') return showShop(t);
  if (id === 'track') return startTracking(t);
  if (id === 'delivery') return say(t, { text: `${deliveryText(t.db)}\n\n${c.delivery_note}`.trim(), buttons: [B.shop, B.track, B.menu] });
  if (id === 'faq') {
    t.s.state = null;
    return say(t, { text: 'What would you like to know?', buttons: [...c.faqs.map((f) => ({ id: `faq:${f.id}`, title: f.question })), B.menu] });
  }
  if (id.startsWith('faq:')) {
    const f = c.faqs.find((x) => `faq:${x.id}` === id);
    return f ? say(t, { text: f.answer, buttons: [B.faq, B.menu] }) : mainMenu(t);
  }
  if (id === 'problem') {
    t.s.state = null;
    return say(t, {
      text: "Sorry to hear that. What's wrong?",
      buttons: [PROBLEMS.damaged.button, PROBLEMS.wrong.button, { id: 'p:late', title: 'Not received yet' }, PROBLEMS.payment.button, PROBLEMS.change.button, B.menu],
    });
  }
  if (id === 'p:late') return startTracking(t, "Let's check where it is. ");
  if (id === 'p:late_case') return openCase(t, 'late');
  if (id.startsWith('p:') && PROBLEMS[id.slice(2)]) return openCase(t, id.slice(2));
  if (id === 'bulk') return openCase(t, 'bulk');
  if (id === 'more') return somethingElse(t);
  if (id === 'message') return openCase(t, 'message');
  if (id === 'call') return call(t);
  mainMenu(t);
}

/** Works out what a typed message is about. Returns false when it couldn't tell. */
function typed(t: Turn, text: string): boolean {
  const c = botContent(t.db);
  if (MENU_WORDS.test(text)) {
    mainMenu(t, t.s.isNew ? 'How can we help? Pick an option below 👇' : 'Hi again! How can we help? 👇');
    return true;
  }
  if (THANKS.test(text)) {
    t.s.state = null;
    say(t, { text: "You're welcome! 😊 Anything else?", buttons: [B.menu] });
    return true;
  }
  if (PERSON_QUESTION.test(text)) {
    somethingElse(t);
    return true;
  }
  const number = orderNumberIn(text);
  if (number && (TRACKING_QUESTION.test(text) || /^\s*#?[A-Z]{0,4}-?\d{4,7}\s*$/i.test(text) || /order/i.test(text)) && !DAMAGED.test(text) && !WRONG.test(text)) {
    gotOrderNumber(t, number);
    return true;
  }
  if (DAMAGED.test(text)) return (openCase(t, 'damaged'), true);
  if (WRONG.test(text) && /\b(item|product|pack|order|received|got|sent)\b/i.test(text)) return (openCase(t, 'wrong'), true);
  if (PAYMENT.test(text)) return (openCase(t, 'payment'), true);
  if (/\b(cancel\w*)\b/i.test(text) || (CHANGE.test(text) && /\border\b/i.test(text))) return (openCase(t, 'change'), true);
  if (COMPLAINT.test(text)) return (tapped(t, 'problem'), true);
  if (BULK.test(text)) return (openCase(t, 'bulk'), true);
  if (DELIVERY_COST.test(text)) return (tapped(t, 'delivery'), true);
  if (TRACKING_QUESTION.test(text)) return (startTracking(t), true);
  const lower = text.toLowerCase();
  const faq = c.faqs.find((f) =>
    f.keywords
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .some((k) => k && new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)),
  );
  if (faq) {
    say(t, { text: faq.answer, buttons: [B.faq, B.menu] });
    return true;
  }
  if (SHOP.test(text)) return (showShop(t), true);
  return false;
}

/**
 * The bot's answer to one customer message. Saves where the conversation is, so the next message
 * (an order number, the last 4 digits, the details of a problem) is understood.
 */
export function botReply(db: Db, ctx: BotContext, input: BotInput, now = new Date(), lastIn?: number): BotResult {
  const s = loadSession(db, ctx, now);
  const t: Turn = { db, now, ctx, s, out: [], handoff: null };
  const text = (input.text ?? '').trim();
  const result = (extra: Partial<BotResult> = {}): BotResult => {
    saveSession(db, ctx, s, now, lastIn);
    return { messages: t.out, handoff: t.handoff, to_claude: false, silent: t.out.length === 0, ...extra };
  };

  if (!input.payload && STOP_WORDS.test(text)) return result({ silent: true }); // the opt-out handling answers these

  // Someone new: the welcome with the shop link first.
  if (s.isNew) {
    s.isNew = false;
    const welcome = welcomeText(t);
    if (input.payload) say(t, { text: welcome });
    else if (!text || MENU_WORDS.test(text) || THANKS.test(text)) {
      mainMenu(t, welcome);
      return result();
    } else say(t, { text: welcome });
  }

  // Nothing to answer (a story mention, a shared post with no words).
  if (!input.payload && !text && !input.media) return result();

  // A tap always gets an answer, even while the team is in the chat.
  if (input.payload) {
    s.misses = 0;
    tapped(t, input.payload);
    return result();
  }

  // Waiting for something specific.
  if (s.state === 'order_no') {
    const number = orderNumberIn(text) ?? (/^\s*[A-Z]{0,4}-?\d{3,}\s*$/i.test(text) ? text.trim() : null);
    if (number) {
      gotOrderNumber(t, number);
      return result();
    }
  }
  if (s.state === 'verify' && /\d/.test(text)) {
    verify(t, text);
    return result();
  }
  if (s.state === 'case' && /^\s*(main\s*)?menu\s*$/i.test(text)) {
    mainMenu(t);
    return result();
  }
  if (s.state === 'case' && (text || input.media)) {
    caseDetails(t);
    return result();
  }
  if (s.state === 'case_open') {
    // The team has the case: only "menu" brings the bot back.
    if (MENU_WORDS.test(text) && /menu|option|start/i.test(text)) mainMenu(t);
    return result();
  }
  if (ctx.teamActive) return result(); // typed messages are left to the team

  if (input.media && !text) {
    say(t, { text: 'Thanks! If this is about a problem with your order, tap below and we’ll help.', buttons: [B.problem, B.menu] });
    return result();
  }
  if (text && typed(t, text)) {
    s.misses = 0;
    return result();
  }

  // Couldn't tell what they want.
  const c = botContent(db);
  if (c.claude_fallback && ctx.claude) {
    saveSession(db, ctx, s, now, lastIn);
    return { messages: t.out, handoff: null, to_claude: true, silent: t.out.length === 0 };
  }
  s.misses++;
  if (s.misses >= 2) {
    s.state = null;
    say(t, { text: "I'm still not sure I understood, sorry. You can leave a message for our team, or pick an option:", buttons: [B.message, ...mainMenuButtons(t).filter((b) => b !== B.more)] });
  } else if (t.out.length === 0) mainMenu(t, "Sorry, I didn't quite get that. Please pick an option below 👇");
  else say(t, { text: 'Pick an option below 👇', buttons: mainMenuButtons(t) });
  return result();
}

// ---------- shaping messages for each app ----------

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** WhatsApp messages (the bodies for the send queue). */
export function renderWhatsApp(phone: string, m: BotMessage): Record<string, unknown>[] {
  const to = phone.replace('+', '');
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
  const text = (body: string) => ({ ...base, type: 'text', text: { body, preview_url: true } });
  const interactive = (i: unknown) => ({ ...base, type: 'interactive', interactive: i });
  const out: Record<string, unknown>[] = [];
  let body = m.text;
  if (body.length > 1024 && (m.buttons?.length || m.link)) {
    out.push(text(body));
    body = m.link ? 'Tap below:' : 'Choose an option:';
  }
  const choices = (b: BotButton[], prompt: string) =>
    b.length <= 3
      ? interactive({ type: 'button', body: { text: prompt }, action: { buttons: b.map((x) => ({ type: 'reply', reply: { id: x.id, title: clip(x.title, 20) } })) } })
      : interactive({
          type: 'list',
          body: { text: prompt },
          action: {
            button: 'See options',
            sections: [{ title: 'Options', rows: b.slice(0, 10).map((x) => ({ id: x.id, title: clip(x.title, 24), ...(x.description ? { description: clip(x.description, 72) } : {}) })) }],
          },
        });
  if (m.link) {
    out.push(interactive({ type: 'cta_url', body: { text: body }, action: { name: 'cta_url', parameters: { display_text: clip(m.link.title, 20), url: m.link.url } } }));
    if (m.buttons?.length) out.push(choices(m.buttons, 'Anything else?'));
  } else if (m.buttons?.length) out.push(choices(m.buttons, body));
  else out.push(text(body));
  return out;
}

/** Instagram and Messenger messages: quick replies for the choices; a web button on Messenger. */
export function renderMeta(channel: 'instagram' | 'facebook', m: BotMessage): { text: string; body: Record<string, unknown> }[] {
  const max = channel === 'instagram' ? 1000 : 2000;
  const quick = m.buttons?.length ? { quick_replies: m.buttons.slice(0, 13).map((b) => ({ content_type: 'text', title: clip(b.title, 20), payload: b.id })) } : {};
  if (m.link && channel === 'facebook') {
    const out: { text: string; body: Record<string, unknown> }[] = [];
    let text = m.text;
    if (text.length > 640) {
      out.push({ text, body: { text: clip(text, max) } });
      text = 'Tap below:';
    }
    out.push({
      text: `${text}\n${m.link.url}`,
      body: { attachment: { type: 'template', payload: { template_type: 'button', text, buttons: [{ type: 'web_url', url: m.link.url, title: clip(m.link.title, 20) }] } }, ...quick },
    });
    return out;
  }
  const text = clip(m.link ? `${m.text}\n${m.link.url}` : m.text, max);
  return [{ text, body: { text, ...quick } }];
}

// ---------- WhatsApp ----------

const WA_SKIP_TYPES = new Set(['reaction', 'order', 'location', 'contacts', 'system', 'unsupported']);
const WA_MEDIA = new Set(['image', 'video', 'audio', 'document', 'sticker']);
let waRunning = false;

/** Answers new WhatsApp messages with the menu. Returns how many it answered. */
export function runWhatsAppBot(db: Db, now = new Date()) {
  if (!botOn(db, 'whatsapp') || waRunning) return 0;
  waRunning = true;
  let answered = 0;
  try {
    const rows = db
      .prepare(
        `SELECT i.id, i.phone, i.type, i.text, i.payload, i.created_at FROM wa_inbound i
         WHERE i.created_at >= ? AND i.id > COALESCE((SELECT last_in FROM bot_sessions b WHERE b.channel = 'whatsapp' AND b.user_key = i.phone), 0)
         ORDER BY i.id LIMIT 50`,
      )
      .all(iso(new Date(now.getTime() - 30 * 60_000))) as { id: number; phone: string; type: string; text: string | null; payload: string | null; created_at: string }[];
    for (const m of rows) {
      const ctx: BotContext = {
        channel: 'whatsapp',
        sessionChannel: 'whatsapp',
        user: m.phone,
        phone: m.phone,
        name: getContact(db, m.phone)?.name ?? null,
        catalog: shopOn(db),
        claude: automationOn(db, 'ai_reply'),
        teamActive: !!db.prepare("SELECT 1 FROM notifications WHERE phone = ? AND event = 'reply' AND created_at >= ?").get(m.phone, iso(new Date(now.getTime() - 2 * 3_600_000))),
      };
      const skip = (outcome = 'bot_skip') => {
        db.prepare('INSERT INTO bot_sessions (channel, user_key, last_in, started_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(channel, user_key) DO UPDATE SET last_in = MAX(last_in, excluded.last_in)').run(
          'whatsapp',
          m.phone,
          m.id,
          iso(now),
          iso(now),
        );
        // Tells the Claude assistant this message needs no answer from it.
        db.prepare('INSERT OR IGNORE INTO wa_ai_runs (phone, inbound_id, outcome, reply, reason, created_at) VALUES (?, ?, ?, NULL, NULL, ?)').run(m.phone, m.id, outcome, iso(now));
      };
      const contact = getContact(db, m.phone);
      const address = m.type === 'interactive' && (m.text ?? '').startsWith('Delivery address:');
      // The shop's own steps (cart, address, payment) and opted-out customers are left alone.
      const cartOpen = db
        .prepare("SELECT 1 FROM wa_carts WHERE phone = ? AND status IN ('awaiting_address', 'awaiting_payment') AND updated_at >= ?")
        .get(m.phone, iso(new Date(now.getTime() - 2 * 3_600_000)));
      if (WA_SKIP_TYPES.has(m.type) || address || contact?.opted_out_at || (cartOpen && !m.payload)) {
        skip();
        continue;
      }
      const r = botReply(db, ctx, { text: m.text, payload: m.payload, media: WA_MEDIA.has(m.type) }, now, m.id);
      if (r.to_claude) continue; // the assistant answers it
      r.messages.forEach((msg, i) => {
        if (msg.catalog) return sendCatalog(db, m.phone, clip(msg.text, 1024));
        renderWhatsApp(m.phone, msg).forEach((payload, j) =>
          enqueue(db, { event: 'menu_bot', phone: m.phone, idem: `bot:${m.id}:${i}:${j}`, automation: 'menu_bot', force: true, payload }),
        );
      });
      if (r.handoff)
        db.prepare("INSERT OR IGNORE INTO wa_ai_runs (phone, inbound_id, outcome, reply, reason, created_at) VALUES (?, ?, 'handoff', ?, ?, ?)").run(
          m.phone,
          m.id,
          r.messages.map((x) => x.text).join('\n\n'),
          r.handoff,
          iso(now),
        );
      else if (r.silent) skip();
      if (!r.silent) answered++;
    }
  } finally {
    waRunning = false;
  }
  return answered;
}

let nudgeWa: (() => void) | null = null;
/** Called by the WhatsApp webhook: answers within a second or two instead of waiting for the timer. */
export const nudgeWhatsAppBot = () => nudgeWa?.();

export function scheduleWhatsAppBot(db: Db, transport: WaTransport) {
  const tick = async () => {
    try {
      if (runWhatsAppBot(db)) await sendDue(db, transport);
    } catch (err) {
      console.error('WhatsApp menu bot:', err instanceof Error ? err.message : err);
    }
  };
  setInterval(() => void tick(), 5_000).unref();
  nudgeWa = () => void tick();
}

// ---------- trying it from the settings screen ----------

/** What the bot would answer, without sending anything. The test conversation is kept per screen. */
export function tryBot(db: Db, channel: BotChannel, key: string, input: BotInput, opts: { phone?: string | null; reset?: boolean } = {}): BotResult {
  if (opts.reset) db.prepare("DELETE FROM bot_sessions WHERE channel = 'try' AND user_key = ?").run(key);
  return botReply(db, {
    channel,
    sessionChannel: 'try',
    user: key,
    phone: channel === 'whatsapp' ? (opts.phone ?? null) : null,
    name: null,
    catalog: channel === 'whatsapp' && shopOn(db),
    claude: false,
    teamActive: false,
  }, input);
}
