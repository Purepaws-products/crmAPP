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
import { catalogReady, deliveryCharge, itemForRetailerId, sendCatalog, shippingRules, shopOn, IN_STATES } from './wa-shop.ts';
import { findPlace, findProducts, intentOf, justProducts, sellable, tidy, type Intent, type Mention, type Product } from './bot-brain.ts';
import { shippingInfo } from './tracking.ts';
import { TRACKING_QUESTION } from './tracking.ts';
import { PERSON_QUESTION } from './wa-assistant.ts';
import { botContent, botOn, hoursText, closeText, teamOpen } from './bot-settings.ts';
import type { BotButton, BotChannel, BotMessage, BotTryResult } from '../shared/bot.ts';
import { isUnshipped, validAwb, type Courier } from '../shared/orders.ts';
import { matchFaq } from './faq-match.ts';
import {
  addressText, cartText, chatOrderReady, lastAddress, MAX_QTY, orderableProducts, parseAddress, placeChatOrder, priceCart,
  type ChatAddress, type ChatLine,
} from './chat-order.ts';
import { pushToStoreSoon } from './wa-woo.ts';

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
  /** WhatsApp: products are shown with the catalog. */
  catalog: boolean;
  /** Payment inside WhatsApp is on, so a catalog cart is handled by the shop. Same as catalog when not said. */
  shop?: boolean;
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
  order: { id: 'order', title: 'Order here', description: 'Pick products and pay in this chat' },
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
const DELIVERY_COST = /\b(deliver(y|ies)?|shipping|ship|courier)\b.*\b(charge|charges|cost|fee|free|rate|price|how\s+(much|many|long)|days|time)\b|\b(charge|charges|cost|fee|free|how\s+much)\b.*\b(deliver(y)?|shipping)\b|\b(pin\s*code|pincode|deliver\s+to|ship\s+to|do\s+you\s+deliver)\b/i;
const REORDER = /\b(re-?order|same\s+(again|order|as\s+(last|before))|repeat\s+(my\s+)?order|order\s+again)\b/i;
const ORDER_WORDS = /\b(buy|order\s+(some|online|now|here)|want\s+to\s+(order|buy)|place\s+(an?\s+)?order|how\s+(to|can\s+i|do\s+i)\s+(order|buy)|i\s+want\s+\d+)\b/i;
const SHOP = /\b(price|prices|cost|rate|rates|menu|buy|purchase|catalog(ue)?|products?|flavou?rs?|varieties|available|stock|website|link|order\s+(some|online|now)|how\s+(to|can\s+i|do\s+i)\s+order|want\s+to\s+order|place\s+(an\s+)?order)\b/i;
const BULK = /\b(bulk|wholesale|corporate|gift(s|ing)?|hamper|distributor|dealer|reseller|resell|franchise|b2b|event|wedding)\b/i;
const DAMAGED = /\b(damag\w*|broken|torn|leak\w*|spoil\w*|smell\w*|fung\w*|mou?ld\w*|expired|bad|rotten|insects?)\b/i;
const WRONG = /\b(wrong|missing|incomplete|less|short|not\s+the\s+same|different\s+(item|product))\b/i;
const PAYMENT = /\b(refund\w*|deducted|debited|double\s+(charged|payment)|charged\s+twice|paid\s+but|payment\s+(failed|pending|issue|problem|not)|money\s+(gone|cut|taken|deducted))\b/i;
const CHANGE = /\b(cancel\w*|change|modify|edit|address)\b/i;
const COMPLAINT = /\b(complain\w*|rude|bad service|problem|issue|return|replace\w*|not\s+happy|disappointed)\b/i;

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
  // Without an AWB nothing tells the customer it has left.
  const stage = o.stage === 'shipped' && !o.exception && !validAwb(o.awb, o.phone) ? 'packing' : o.stage;
  const unsent = isUnshipped(stage);
  const status =
    stage === 'delivered'
      ? `Delivered on ${day(o.delivered_at)} ✅`
      : stage === 'cancelled'
        ? 'Cancelled'
        : unsent
          ? `Received on ${day(o.placed_at)}${stage === 'packing' ? ' and being packed' : ''}. You'll get the tracking details as soon as it ships.`
          : o.exception === 'ndr'
            ? "The courier couldn't deliver it. Reply here with a good time or the corrected address and we'll arrange it."
            : o.exception === 'rto'
              ? "It's on its way back to us. Our team will contact you."
              : `Shipped on ${day(o.shipped_at)} 🚚`;
  const text = [
    `Order ${o.number}: ${status}`,
    !unsent && info.courier ? `Courier: ${info.courier}` : null,
    !unsent && info.awb ? `Tracking number: ${info.awb}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  return { text, link: stage === 'shipped' ? info.link : null };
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

/** Ordering in the chat: WhatsApp only, when switched on and the website is ready for it. */
const canOrder = (t: Turn) => t.ctx.channel === 'whatsapp' && !(t.ctx.shop ?? t.ctx.catalog) && chatOrderReady(t.db);

function mainMenuButtons(t: Turn): BotButton[] {
  const c = botContent(t.db);
  return [...(canOrder(t) ? [B.order] : []), B.shop, B.track, B.delivery, ...(c.faqs.length ? [B.faq] : []), B.problem, B.bulk, B.more];
}

function mainMenu(t: Turn, text = 'How can we help? Pick an option below 👇') {
  t.s.state = null;
  t.s.data = t.s.data.last ? { last: t.s.data.last } : {};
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
    const how = (t.ctx.shop ?? true) ? 'Tap below to order right here on WhatsApp and pay by UPI.' : 'Tap below, add what you like to the cart and send it to us.';
    say(t, { text: `${head}\n\n${how}`, catalog: true });
    say(t, { text: 'Anything else?', buttons: [B.delivery, B.faq, B.menu].filter((b) => b !== B.faq || botContent(t.db).faqs.length) });
    return;
  }
  if (canOrder(t)) return say(t, { text: `${head}\n\nOrder right here in the chat and pay online, or tap below.`, buttons: [B.order, B.delivery, B.menu] });
  const url = shopUrl(t.db, t.ctx.channel);
  say(t, url ? { text: `${head}\n\nOrder on our website:`, link: { title: 'Shop now', url }, buttons: [B.delivery, B.menu] } : { text: head, buttons: [B.delivery, B.menu] });
}

function showOrders(t: Turn, orders: OrderRow[], lead?: string) {
  t.s.state = null;
  t.s.data = {};
  const parts = orders.map((o) => orderStatus(t.db, o));
  const link = parts.find((p) => p.link)?.link ?? null;
  const text = [lead, ...parts.map((p) => p.text)].filter(Boolean).join('\n\n');
  const anyOpen = orders.some((o) => o.stage === 'shipped' || isUnshipped(o.stage));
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

// ---------- ordering in the chat ----------

const cartOf = (t: Turn): ChatLine[] => (Array.isArray(t.s.data.cart) ? t.s.data.cart : []);
const CO_MENU = { id: 'menu', title: 'Main menu' };

function startOrder(t: Turn, page = 0, lead = '') {
  const products = orderableProducts(t.db);
  if (!products.length) return showShop(t);
  t.s.state = 'co';
  t.s.data = { ...t.s.data, cart: cartOf(t) };
  const cart = cartOf(t);
  const again = !cart.length && page === 0 && lastOrderLines(t).length > 0;
  const per = cart.length || again ? 7 : 8;
  const rows = products.slice(page * per, page * per + per).map((p) => ({
    id: `co:p:${p.sku}`,
    title: p.name,
    description: `${rupees(p.price)}${p.grams ? ` · ${p.grams} g` : ''}`,
  }));
  const more = products.length > (page + 1) * per ? [{ id: `co:pg:${page + 1}`, title: 'More products' }] : page ? [{ id: 'co:pg:0', title: 'First products' }] : [];
  const view = cart.length
    ? [{ id: 'co:cart', title: `View cart (${cart.reduce((n, l) => n + l.qty, 0)})` }]
    : again
      ? [{ id: 'co:again', title: 'Same as last time', description: 'Your last order again' }]
      : [];
  say(t, { text: `${lead}Which one would you like? Tap to pick.`.trim(), buttons: [...rows, ...more, ...view, CO_MENU] });
}

/** Their last order's products that can still be ordered here. */
function lastOrderLines(t: Turn): ChatLine[] {
  if (!t.ctx.phone) return [];
  const o = t.db
    .prepare("SELECT id FROM orders WHERE phone = ? AND stage != 'cancelled' AND history_only = 0 AND payment_status NOT IN ('refunded') ORDER BY placed_at DESC LIMIT 1")
    .get(t.ctx.phone) as { id: number } | undefined;
  if (!o) return [];
  const can = new Set(orderableProducts(t.db).map((p) => p.sku));
  const lines = t.db.prepare('SELECT sku, SUM(quantity) qty FROM order_items WHERE order_id = ? GROUP BY sku').all(o.id) as { sku: string; qty: number }[];
  return lines.filter((l) => can.has(l.sku)).map((l) => ({ sku: l.sku, qty: Math.min(MAX_QTY, Math.max(1, Math.round(l.qty))) }));
}

function orderAgain(t: Turn) {
  const lines = lastOrderLines(t);
  if (!lines.length) return startOrder(t, 0, "We couldn't find your last order here, so pick what you'd like. ");
  t.s.data = { ...t.s.data, cart: lines, addr: null };
  showCart(t, 'Here is your last order again 👇\n\n');
}

function showCart(t: Turn, lead = '') {
  const cart = cartOf(t);
  if (!cart.length) return startOrder(t, 0, 'Your cart is empty. ');
  t.s.state = 'co';
  say(t, {
    text: `${lead}Your cart:\n${cartText(t.db, cart)}`,
    buttons: [{ id: 'co:add', title: 'Add more' }, { id: 'co:checkout', title: 'Checkout' }, { id: 'co:clear', title: 'Clear cart' }],
  });
}

function addToCart(t: Turn, qty: number) {
  const sku = t.s.data.pick as string | undefined;
  const p = orderableProducts(t.db).find((x) => x.sku === sku);
  if (!p) return startOrder(t);
  const cart = cartOf(t);
  const have = cart.find((l) => l.sku === sku);
  if (have) have.qty = Math.min(MAX_QTY, have.qty + qty);
  else cart.push({ sku: p.sku, qty: Math.min(MAX_QTY, qty) });
  t.s.data = { ...t.s.data, cart, pick: null };
  showCart(t, `Added ${qty} × ${p.name} ✅\n\n`);
}

function typedQty(t: Turn, text: string) {
  const m = /^\s*(\d{1,3})\s*(packs?|nos?|pcs?|pieces?|numbers?)?\s*$/i.exec(text);
  const n = m ? Number(m[1]) : NaN;
  if (n >= 1 && n <= MAX_QTY) return addToCart(t, n);
  say(t, { text: `Please send how many packs, as a number from 1 to ${MAX_QTY}. For more, tap Bulk & gifting in the menu.`, buttons: [{ id: 'co:q:1', title: '1' }, { id: 'co:q:2', title: '2' }, { id: 'co:q:3', title: '3' }] });
}

function askAddress(t: Turn) {
  t.s.state = 'co_addr';
  t.s.data = { ...t.s.data, tries: 0 };
  say(t, {
    text: 'Please send your delivery address in one message:\n\nName\nHouse / flat, street, area\nCity, 6-digit PIN code\n\nWe use the PIN code to work out the delivery charge.',
    buttons: [CO_MENU],
  });
}

function typedAddress(t: Turn, text: string) {
  const a = parseAddress(text, t.ctx.name);
  if (a) return showTotal(t, a);
  const tries = (t.s.data.tries ?? 0) + 1;
  t.s.data = { ...t.s.data, tries };
  if (tries >= 3) {
    t.s.state = 'co';
    return say(t, { text: "Sorry, we couldn't read that address. Leave a message with it and our team will place the order for you.", buttons: [B.message, { id: 'co:cart', title: 'Back to cart' }, CO_MENU] });
  }
  say(t, { text: "We need the full address with the 6-digit PIN code (and your name on the first line). Please send it again.", buttons: [CO_MENU] });
}

function showTotal(t: Turn, a: ChatAddress) {
  const cart = cartOf(t);
  if (!cart.length) return startOrder(t, 0, 'Your cart is empty. ');
  const c = priceCart(t.db, cart, a.state);
  t.s.state = 'co';
  t.s.data = { ...t.s.data, addr: a, tries: 0 };
  if (c.shipping == null)
    return say(t, { text: "Sorry, we can't take an order to that address in the chat. Leave a message and our team will help.", buttons: [B.message, { id: 'co:addr:new', title: 'Other address' }, CO_MENU] });
  say(t, {
    text: `Please check your order:\n\n${cartText(t.db, cart, a.state)}\n\nDeliver to:\n${addressText(a)}\n\nPay online by UPI or card after you confirm.`,
    buttons: [{ id: 'co:confirm', title: 'Confirm order' }, { id: 'co:addr:new', title: 'Change address' }, { id: 'co:cart', title: 'Change items' }],
  });
}

function confirmOrder(t: Turn) {
  const cart = cartOf(t);
  const a = t.s.data.addr as ChatAddress | undefined;
  if (!cart.length) return startOrder(t, 0, 'Your cart is empty. ');
  if (!a) return askAddress(t);
  if (t.ctx.sessionChannel === 'try' || !t.ctx.phone) {
    t.s.state = null;
    t.s.data = {};
    return say(t, { text: 'Test only: in a real chat the order is made now and the customer gets the "Pay now" link in a few seconds.', buttons: [CO_MENU] });
  }
  try {
    const o = placeChatOrder(t.db, t.ctx.phone, cart, a, t.now);
    t.s.state = null;
    t.s.data = {};
    pushToStoreSoon();
    say(t, { text: `Thank you! 🎉 Order ${o.number} is placed: ${rupees(o.total)}.\n\nYour payment link comes here in a few seconds. We pack it as soon as the payment is in.`, buttons: [CO_MENU] });
  } catch (err) {
    console.error('WhatsApp chat order:', err instanceof Error ? err.message : err);
    say(t, { text: "Sorry, we couldn't place that order just now. Leave a message and our team will place it for you.", buttons: [B.message, CO_MENU] });
  }
}

function orderTap(t: Turn, id: string) {
  if (!canOrder(t)) return showShop(t);
  if (id === 'order' || id === 'co:add') return startOrder(t);
  if (id.startsWith('co:pg:')) return startOrder(t, Number(id.slice(6)) || 0);
  if (id.startsWith('co:p:')) {
    const p = orderableProducts(t.db).find((x) => x.sku === id.slice(5));
    if (!p) return startOrder(t);
    t.s.state = 'co_qty';
    t.s.data = { ...t.s.data, cart: cartOf(t), pick: p.sku };
    return say(t, {
      text: `${p.name}: ${rupees(p.price)} a pack.\n\nHow many packs? Tap below or type a number (up to ${MAX_QTY}).`,
      buttons: [{ id: 'co:q:1', title: '1' }, { id: 'co:q:2', title: '2' }, { id: 'co:q:3', title: '3' }],
    });
  }
  if (id.startsWith('co:q:')) return addToCart(t, Number(id.slice(5)) || 1);
  if (id === 'co:cart') return showCart(t);
  if (id === 'co:again') return orderAgain(t);
  if (id === 'co:clear') {
    t.s.data = { ...t.s.data, cart: [], addr: null };
    return startOrder(t, 0, 'Cart cleared. ');
  }
  if (id === 'co:checkout') {
    if (!cartOf(t).length) return startOrder(t, 0, 'Your cart is empty. ');
    const last = lastAddress(t.db, t.ctx.phone);
    if (!last) return askAddress(t);
    t.s.state = 'co';
    t.s.data = { ...t.s.data, last };
    return say(t, {
      text: `Deliver to your last address?\n\n${addressText(last)}`,
      buttons: [{ id: 'co:addr:last', title: 'Yes, deliver here' }, { id: 'co:addr:new', title: 'New address' }, { id: 'co:cart', title: 'Back to cart' }],
    });
  }
  if (id === 'co:addr:last') return t.s.data.last ? showTotal(t, t.s.data.last) : askAddress(t);
  if (id === 'co:addr:new') return askAddress(t);
  if (id === 'co:confirm') return confirmOrder(t);
  startOrder(t);
}

function tapped(t: Turn, id: string) {
  const c = botContent(t.db);
  if (id === 'menu') return mainMenu(t);
  if (id === 'shop') return showShop(t);
  if (id === 'track') return startTracking(t);
  if (id === 'delivery') return say(t, { text: `${deliveryText(t.db)}\n\n${c.delivery_note}`.trim(), buttons: [B.shop, B.track, B.menu] });
  if (id === 'faq' || id.startsWith('faqp:')) {
    t.s.state = null;
    const page = id === 'faq' ? 0 : Number(id.slice(5)) || 0;
    const per = 8;
    const shown = c.faqs.slice(page * per, page * per + per).map((f) => ({ id: `faq:${f.id}`, title: f.question }));
    const more = c.faqs.length > (page + 1) * per ? [{ id: `faqp:${page + 1}`, title: 'More questions' }] : page ? [{ id: 'faq', title: 'First questions' }] : [];
    return say(t, { text: 'What would you like to know? You can also just type your question.', buttons: [...shown, ...more, B.menu] });
  }
  if (id === 'order' || id.startsWith('co:')) return orderTap(t, id);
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

// ---------- answering what was asked ----------

const PRICE_WORDS = /\b(price|prices|cost|costs|rate|rates|how much|mrp|rupees)\b/;
const BUY_WORDS = /\b(i want|i need|id like|i would like|ill take|i will take|give me|send me|send|order|buy|book|add|want)\b/;
const CATALOG_WORDS = /\b(catalog|catalogue|brochure|price list|menu|items|products?|flavou?rs?|varieties|what (all )?(do )?you (sell|have))\b/;
const OTHER_MEAT = /\b(mutton|pork|fish|prawns?|shrimp|duck|turkey|lamb|goat|rabbit|quail|bacon|veg|vegetarian|vegan|paneer|soya chunks)\b/;
const RECOMMEND = /\b(recommend\w*|suggest\w*|best ?seller|which (one )?(is )?(the )?best|which (one )?should i)\b/;
const SPICE = /\b(spiciest|hottest|mild|how (spicy|hot)|(not|less) (too )?spicy|very spicy)\b/;
const HOURS = /\b(are you open|open (today|now|on)|timings?|working hours|opening hours)\b/;
const PRAISE = /\b(love[d]?|awesome|amazing|delicious|tasty|excellent|superb)\b/;
const WHO = /\b(are you (a )?(bot|robot|human|real)|who are you|who is this|your name)\b/;

const priceLine = (p: Product) => `• ${p.name}${p.grams ? ` (${p.grams} g)` : ''}: ${rupees(p.price)}`;

/** Offers to take the order for the products just talked about. */
function offer(t: Turn, products: Product[], text: string) {
  t.s.data = { ...t.s.data, last: products.map((p) => p.sku).slice(0, 10) };
  if (canOrder(t)) {
    const can = new Set(orderableProducts(t.db).map((p) => p.sku));
    const picks = products.filter((p) => can.has(p.sku));
    const buttons = picks.length && picks.length <= 8 ? picks.map((p) => ({ id: `co:p:${p.sku}`, title: picks.length === 1 ? 'Order this' : p.name, description: rupees(p.price) })) : [B.order];
    return say(t, { text: `${text}\n\nWant some? Tap to order right here.`, buttons: [...buttons, B.menu] });
  }
  if (t.ctx.catalog) {
    say(t, { text, catalog: true, products: products.map((p) => p.sku) });
    return;
  }
  const url = shopUrl(t.db, t.ctx.channel);
  say(t, url ? { text, link: { title: 'Shop now', url }, buttons: [B.delivery, B.menu] } : { text, buttons: [B.delivery, B.menu] });
}

function quote(t: Turn, mentions: Mention[]) {
  const found = [...new Map(mentions.flatMap((m) => m.options).map((p) => [p.sku, p])).values()];
  offer(t, found, found.map(priceLine).join('\n'));
}

/** "2 flaming hot chicken": straight into the cart when it's clear which packs they mean. */
function takeOrder(t: Turn, mentions: Mention[]) {
  const clear = mentions.every((m) => m.options.length === 1);
  const can = new Set(canOrder(t) ? orderableProducts(t.db).map((p) => p.sku) : []);
  if (!clear || !mentions.every((m) => can.has(m.options[0].sku))) return quote(t, mentions);
  const cart = cartOf(t);
  for (const m of mentions) {
    const sku = m.options[0].sku;
    const qty = Math.min(MAX_QTY, Math.max(1, m.qty ?? 1));
    const have = cart.find((l) => l.sku === sku);
    if (have) have.qty = Math.min(MAX_QTY, have.qty + qty);
    else cart.push({ sku, qty });
  }
  t.s.data = { ...t.s.data, cart, pick: null, last: mentions.map((m) => m.options[0].sku) };
  showCart(t, 'Added ✅\n\n');
}

/** The delivery charge for the state they named or the PIN code they sent. */
function deliveryTo(t: Turn, state: string, lead = '') {
  const zones = shippingRules(t.db).zones;
  const where = IN_STATES[state] ?? state;
  const zone = zones.find((z) => z.states.includes(state)) ?? zones.find((z) => z.states.length === 0);
  if (!zone?.rules.length) return say(t, { text: `${lead}${deliveryText(t.db)}`, buttons: [B.shop, B.menu] });
  const rules = [...zone.rules].sort((a, b) => a.min - b.min);
  const charge = rules.length === 1 && !rules[0].min ? (deliveryCharge(zones, state, 1) ? rupees(rules[0].cost) : 'free') : null;
  const table = rules.map((r) => `• ${r.cost ? rupees(r.cost) : 'Free'}${r.max != null ? ` on orders ${rupees(r.min)}–${rupees(r.max)}` : r.min > 0 ? ` on orders from ${rupees(r.min)}` : ''}`).join('\n');
  const text = `${lead}Yes, we deliver to ${where}. ${charge ? `Delivery is ${charge}.` : `Delivery charges:\n${table}`}`;
  say(t, { text: `${text}\n\n${botContent(t.db).delivery_note}`.trim(), buttons: [canOrder(t) ? B.order : B.shop, B.track, B.menu] });
}

/** A fact the app doesn't know: say so and get the team, rather than guess. */
function askTeam(t: Turn, about: string, asked: string) {
  // Kept so the team can make it a question the bot answers next time.
  if (t.ctx.sessionChannel !== 'try') t.db.prepare('INSERT INTO bot_unanswered (channel, user_key, text, created_at) VALUES (?, ?, ?, ?)').run(t.ctx.channel, t.ctx.user, asked.slice(0, 500), iso(t.now));
  t.handoff = `Asked about ${about}`;
  say(t, { text: `Good question! Let our team confirm that for you. ${whenTeamReplies(t)}`, buttons: [B.shop, B.menu] });
}

function meats(t: Turn) {
  const made = [...new Set(sellable(t.db).flatMap((p) => p.name.match(/\b(beef|chicken)\b/gi) ?? []).map((m) => m.toLowerCase()))].sort();
  if (!made.length) return showShop(t);
  say(t, { text: `Sorry, we don't have that. We make ${made.join(' and ')} jerky.`, buttons: [B.shop, B.menu] });
}

function recommend(t: Turn) {
  const all = sellable(t.db);
  const sampler = all.filter((p) => p.combo).sort((a, b) => b.price - a.price)[0];
  const picks = [...all.filter((p) => /flaming hot|original/i.test(p.name) && !p.combo).slice(0, 2), ...(sampler ? [sampler] : [])];
  if (!picks.length) return showShop(t);
  offer(t, picks, `Like heat? Go for Flaming Hot. Prefer it mild? Try Original Smoked.${sampler ? ` Can't decide? The ${sampler.name} lets you try several.` : ''}\n\n${picks.map(priceLine).join('\n')}`);
}

function spice(t: Turn) {
  const all = sellable(t.db).filter((p) => !p.combo);
  const kinds: [RegExp, string][] = [[/ghost/i, 'Hottest: Ghost'], [/flaming hot/i, 'Hot: Flaming Hot'], [/barbecue/i, 'Mild and sweet: Sweet Barbecue'], [/original/i, 'Mild and smoky: Original Smoked']];
  const lines = kinds.filter(([re]) => all.some((p) => re.test(p.name))).map(([, s]) => `• ${s}`);
  if (!lines.length) return showShop(t);
  say(t, { text: `From hottest to mildest:\n${lines.join('\n')}`, buttons: [canOrder(t) ? B.order : B.shop, B.menu] });
}

const UNKNOWN: Partial<Record<Intent, string>> = {
  location: 'our location or a shop to visit', offers: 'discounts or offers', samples: 'samples', minimum: 'the minimum order',
  halal: 'halal', nutrition: 'nutrition', ingredients: 'ingredients',
};

/** What the classifier made of a message none of the rules caught. */
function guessed(t: Turn, intent: Intent, text: string): boolean {
  const about = UNKNOWN[intent];
  // With Claude switched on for unclear messages, it answers these from the team's notes.
  if (about && botContent(t.db).claude_fallback && t.ctx.claude) return false;
  if (about) askTeam(t, about, text);
  else if (intent === 'catalog') showShop(t);
  else if (intent === 'price') showShop(t);
  else if (intent === 'delivery') tapped(t, 'delivery');
  else if (intent === 'track') startTracking(t);
  else if (intent === 'recommend') recommend(t);
  else if (intent === 'spice') spice(t);
  else if (intent === 'about')
    say(t, { text: 'Jerky is meat that is seasoned and dried into a chewy, high-flavour snack. Ours is fully cooked and ready to eat straight from the pack.', buttons: [B.shop, B.faq, B.menu] });
  else if (intent === 'hello') mainMenu(t);
  else if (intent === 'bye') say(t, { text: 'Bye! 👋 Message us any time.', buttons: [B.menu] });
  else if (intent === 'who') say(t, { text: "I'm Kochin Jerky's automatic assistant. I can show products and prices, take you through an order and track parcels. Type \"talk to a person\" for our team.", buttons: [B.shop, B.track, B.menu] });
  else return false;
  return true;
}

/** Questions about products, prices, delivery and tracking, and the FAQs. False when it isn't one. */
function answer(t: Turn, text: string): boolean {
  const c = botContent(t.db);
  const q = tidy(text);
  const place = findPlace(text);
  const products = sellable(t.db);
  const mentions = findProducts(text, products);
  const asksPrice = PRICE_WORDS.test(q);
  const mine = /\b(my|the) (order|parcel|package)\b|\bnot (yet )?(received|reached|come|got)\b|\btrack/.test(q);
  const toPlace = (place.state || place.abroad) && /\b(deliver\w*|ship\w*|courier|send|charges?|available)\b/.test(q);

  if (WHO.test(q)) return guessed(t, 'who', text);
  if (!mine && place.abroad && toPlace) return (say(t, { text: 'Right now we deliver within India only. For an order to another country, leave a message and our team will see what can be done.', buttons: [B.message, B.menu] }), true);
  if (!mine && place.state && (toPlace || asksPrice || DELIVERY_COST.test(q) || (place.pin && q.length <= 20))) {
    const both = /\b(price|prices|rate|rates)\b.*(\band\b|&)/.test(q);
    const lead = mentions.length ? `${[...new Set(mentions.flatMap((m) => m.options))].map(priceLine).join('\n')}\n\n` : both && productList(t.db) ? `${productList(t.db)}\n\n` : '';
    return (deliveryTo(t, place.state, lead), true);
  }
  if (DELIVERY_COST.test(q) && !mine) return (tapped(t, 'delivery'), true);
  if (canOrder(t) && REORDER.test(q)) return (orderAgain(t), true);

  const faq = matchFaq(q, c.faqs);
  const counted = mentions.length > 0 && mentions.every((m) => m.qty != null);
  if (mentions.length && !asksPrice && (counted || BUY_WORDS.test(q)) && !TRACKING_QUESTION.test(q.replace(/\bsend\b/g, ''))) return (takeOrder(t, mentions), true);
  // "Is it ready to eat?" about a named product still gets the FAQ.
  if (mentions.length && (asksPrice || (!faq && justProducts(text, products)))) return (quote(t, mentions), true);

  // "how much?" and "2 of those" follow on from the last product talked about.
  const last = (t.s.data.last ?? []).map((sku: string) => products.find((p) => p.sku === sku)).filter(Boolean) as Product[];
  if (!mentions.length && last.length) {
    const n = /^(?:(?:i )?(?:want|need|send|give me|ill take) )?(\d{1,2})(?: (?:packs?|of (?:those|these|them|it)|please))*$/.exec(q);
    if (n && last.length === 1) return (takeOrder(t, [{ options: last, qty: Number(n[1]) }]), true);
    if (/^(and )?(how much|price|cost|rate)( is (it|that|this))?( please)?\??$/.test(q)) return (quote(t, [{ options: last, qty: null }]), true);
  }

  if (mine && (TRACKING_QUESTION.test(q) || /\b(where|when|status)\b/.test(q))) return (startTracking(t), true);
  if (canOrder(t) && ORDER_WORDS.test(q) && !matchFaq(q, c.faqs.filter((f) => !/order/i.test(f.question)))) return (startOrder(t), true);
  if (OTHER_MEAT.test(q)) return (meats(t), true);
  if (HOURS.test(q) && !faq) return (say(t, { text: `Our team is available ${hoursText(t.db)}. You can order from us any time.`, buttons: [B.shop, B.menu] }), true);
  if (PRAISE.test(q) && !faq) return (say(t, { text: 'Thank you so much! 😊 That made our day.', buttons: [B.shop, B.menu] }), true);
  if (/\bminimum\b/.test(q) && !faq?.keywords.includes('minimum')) return guessed(t, 'minimum', text);
  if (faq) {
    say(t, { text: faq.answer, buttons: [B.faq, B.menu] });
    return true;
  }
  if (TRACKING_QUESTION.test(q) && !/\b(do|can) you\b/.test(q)) return (startTracking(t), true);
  if (SPICE.test(q)) return (spice(t), true);
  if (RECOMMEND.test(q)) return (recommend(t), true);
  if (CATALOG_WORDS.test(q) || SHOP.test(q)) return (showShop(t), true);
  return false;
}

/** Works out what a typed message is about. Returns false when it couldn't tell. */
function typed(t: Turn, text: string): boolean {
  const q = tidy(text);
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
  const bare = /^\s*#?[A-Z]{0,4}-?\d{4,7}\s*$/i.test(text);
  // Six digits on their own are usually a PIN code, unless an order has that number.
  const isPin = bare && !!findPlace(text).pin && !findOrder(t.db, text.trim());
  if (number && !isPin && (TRACKING_QUESTION.test(q) || bare || /order/i.test(q)) && !DAMAGED.test(q) && !WRONG.test(q)) {
    gotOrderNumber(t, number);
    return true;
  }
  if (DAMAGED.test(q) || /\b(was|came|arrived|received)\b.*\bopen(ed)?\b/.test(q)) return (openCase(t, 'damaged'), true);
  if (WRONG.test(q) && /\b(item|product|pack|order|received|got|sent)\b/.test(q)) return (openCase(t, 'wrong'), true);
  if (PAYMENT.test(q)) return (openCase(t, 'payment'), true);
  if (/\b(cancel\w*)\b/.test(q) || (CHANGE.test(q) && /\border\b/.test(q))) return (openCase(t, 'change'), true);
  if (COMPLAINT.test(q)) return (tapped(t, 'problem'), true);
  if (BULK.test(q) && !/\bcombo|hamper/.test(q)) return (openCase(t, 'bulk'), true);
  if (answer(t, text)) return true;
  const intent = intentOf(text);
  return intent ? guessed(t, intent, text) : false;
}

/** A plain question asked while the bot is otherwise waiting: answered without losing its place. */
function sideQuestion(t: Turn, text: string) {
  if (!/\?|\b(price|how|what|which|do you|can you|is it|catalog\w*|menu|deliver\w*|where|when)\b/.test(tidy(text))) return false;
  const { state } = t.s;
  const answered = answer(t, text);
  t.s.state = state;
  return answered;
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
    // The team has the case: "menu" brings the bot back, and plain questions are still answered.
    if (MENU_WORDS.test(text) && /menu|option|start/i.test(text)) mainMenu(t);
    else if (!ctx.teamActive && !DAMAGED.test(text) && !PAYMENT.test(text) && !/\border\b/i.test(text)) sideQuestion(t, text);
    return result();
  }
  if ((s.state === 'co_qty' || s.state === 'co_addr') && text) {
    if (MENU_WORDS.test(text) && /menu|option|start/i.test(text)) mainMenu(t);
    else if (s.state === 'co_qty') typedQty(t, text);
    else typedAddress(t, text);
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
  if (text && ctx.sessionChannel !== 'try')
    db.prepare('INSERT INTO bot_unanswered (channel, user_key, text, created_at) VALUES (?, ?, ?, ?)').run(ctx.channel, ctx.user, text.slice(0, 500), iso(now));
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
        catalog: catalogReady(db),
        shop: shopOn(db),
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
      // With payment in WhatsApp off, a cart from the catalog is taken up by the bot.
      const cart = m.type === 'order' && !ctx.shop && !contact?.opted_out_at;
      // While the shop waits for an address or payment, only questions are answered.
      if (cartOpen && !m.payload && m.type === 'text' && !address && !contact?.opted_out_at) {
        const side = botSide(db, ctx, m.text ?? '', now, m.id);
        if (side.messages.length) {
          send(db, m, side.messages);
          answered++;
        } else skip();
        continue;
      }
      if (!cart && (WA_SKIP_TYPES.has(m.type) || address || contact?.opted_out_at || (cartOpen && !m.payload))) {
        skip();
        continue;
      }
      const r = cart ? catalogCart(db, ctx, m.text ?? '', now, m.id) : botReply(db, ctx, { text: m.text, payload: m.payload, media: WA_MEDIA.has(m.type) }, now, m.id);
      if (r.to_claude) continue; // the assistant answers it
      send(db, m, r.messages);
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

function send(db: Db, m: { id: number; phone: string }, messages: BotMessage[]) {
  messages.forEach((msg, i) => {
    if (msg.catalog) return sendCatalog(db, m.phone, clip(msg.text, 1024), msg.products);
    renderWhatsApp(m.phone, msg).forEach((payload, j) => enqueue(db, { event: 'menu_bot', phone: m.phone, idem: `bot:${m.id}:${i}:${j}`, automation: 'menu_bot', force: true, payload }));
  });
}

function botSide(db: Db, ctx: BotContext, text: string, now: Date, lastIn: number) {
  const s = loadSession(db, ctx, now);
  const t: Turn = { db, now, ctx, s, out: [], handoff: null };
  sideQuestion(t, text);
  saveSession(db, ctx, s, now, lastIn);
  return { messages: t.out };
}

/** A cart sent from the catalog: on to checkout in the chat, or to the team with the website link. */
function catalogCart(db: Db, ctx: BotContext, text: string, now: Date, lastIn: number): BotResult {
  const s = loadSession(db, ctx, now);
  const t: Turn = { db, now, ctx, s, out: [], handoff: null };
  const lines: ChatLine[] = [];
  for (const [, qty, id] of text.split(' · ')[0].matchAll(/(\d+)× ([^,\s]+)/g)) {
    const item = itemForRetailerId(db, id);
    if (item?.sku) lines.push({ sku: item.sku, qty: Math.min(MAX_QTY, Math.max(1, Number(qty))) });
  }
  const can = new Set(canOrder(t) ? orderableProducts(db).map((p) => p.sku) : []);
  if (lines.length && lines.every((l) => can.has(l.sku))) {
    s.data = { ...s.data, cart: lines, addr: null };
    showCart(t, 'Got your picks 👍\n\n');
  } else {
    const products = new Map(sellable(db).map((p) => [p.sku, p]));
    const list = lines.map((l) => `${l.qty} × ${products.get(l.sku)?.name ?? l.sku}`).join('\n');
    t.handoff = 'Sent a cart from the catalog';
    const url = shopUrl(db, 'whatsapp');
    const body = `Thank you, we've got your cart 🙏${list ? `\n${list}` : ''}\n\n${whenTeamReplies(t)}`;
    say(t, url ? { text: `${body}\nYou can also order on our website right away.`, link: { title: 'Shop now', url } } : { text: body, buttons: [B.menu] });
  }
  saveSession(db, ctx, s, now, lastIn);
  return { messages: t.out, handoff: t.handoff, to_claude: false, silent: false };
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
    catalog: channel === 'whatsapp' && catalogReady(db),
    shop: channel === 'whatsapp' && shopOn(db),
    claude: false,
    teamActive: false,
  }, input);
}
