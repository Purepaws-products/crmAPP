// The WhatsApp shop: customers browse the catalog inside WhatsApp, send a cart, fill in WhatsApp's
// address form, and pay by UPI inside the chat (WhatsApp Payments with the store's Razorpay account).
//
//  1. Products: finished items with a SKU and a price are pushed to the Meta catalog (SKU = retailer
//     id), with the photo and link from the online store.
//  2. Cart: a customer sends a cart → it is priced from the app (not from the message) and the
//     customer gets WhatsApp's address form, filled in from their last order if there is one.
//  3. Address: delivery is charged by the store's own shipping rules (zones and cart value, read
//     from WooCommerce). A New order is created (channel WhatsApp, waiting for payment) and the
//     customer gets a "Review and pay" message.
//  4. Payment: WhatsApp reports the payment by webhook; the app also asks WhatsApp every few minutes
//     in case a webhook is missed. Paid → the order is confirmed and the customer gets a receipt.
//     Unpaid after 24 hours → the order is cancelled.
// Everything is off until someone switches the shop on in WhatsApp settings.
import crypto from 'node:crypto';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { getItemBySku } from './inventory.ts';
import { addActivity } from './repository.ts';
import { cancelOrder, confirmPayment, findLeadId, getOrderRow, insertOrder, logEvent, nextNumber } from './orders.ts';
import { enqueue, explainError, getContact, readCarts, rupees, sendDue, WaError, type WaConfig, type WaTransport } from './whatsapp.ts';
import { TRACKING_QUESTION } from './tracking.ts';
import { normalizeIndianPhone } from '../shared/orders.ts';
import type { WaCart, WaCartLine, WaShopStatus, WaShopSyncResult } from '../shared/whatsapp.ts';
import type { Fetcher } from './woocommerce.ts';
import { pushToStoreSoon, storePushStatus } from './wa-woo.ts';
import { assistantOn } from './wa-assistant.ts';
import { botOn } from './bot-settings.ts';

const iso = (d = new Date()) => d.toISOString();
const HOUR = 3_600_000;
/** How long a customer has to fill in the address, and then to pay. */
export const CART_HOURS = 24;
const BRAND = 'Kochin Jerky Company';

// ---------- settings ----------

export const shopOn = (db: Db) => getSetting(db, 'wa_shop_on') === '1';
const catalogId = (db: Db) => getSetting(db, 'wa_catalog_id') || null;
/** Customers can be shown the catalog, whether or not they can also pay inside WhatsApp. */
export const catalogReady = (db: Db) => shopOn(db) || !!catalogId(db);
const payConfig = (db: Db) => getSetting(db, 'wa_pay_config') || null;

function shopMissing(db: Db): string[] {
  return [!catalogId(db) && 'Catalog ID', !payConfig(db) && 'Payment configuration name', !shippingRules(db).zones.length && 'Delivery charges from the store'].filter(
    Boolean,
  ) as string[];
}

export function saveShopSettings(db: Db, s: { catalog_id?: string | null; pay_config?: string | null; on?: boolean }) {
  if (s.catalog_id !== undefined) setSetting(db, 'wa_catalog_id', (s.catalog_id ?? '').trim());
  if (s.pay_config !== undefined) setSetting(db, 'wa_pay_config', (s.pay_config ?? '').trim());
  if (s.on !== undefined) {
    if (s.on) {
      const missing = shopMissing(db);
      if (missing.length) throw new HttpError(400, `Before switching the shop on, add: ${missing.join(', ')}.`);
    }
    setSetting(db, 'wa_shop_on', s.on ? '1' : '0');
  }
}

/** What the shop sells: finished, active items with a SKU and a price. Combos included. */
export function shopProducts(db: Db) {
  return db
    .prepare("SELECT id, sku, name, sale_price AS price FROM items WHERE stage = 'finished' AND active = 1 AND sale_price > 0 AND sku != '' ORDER BY name")
    .all() as { id: number; sku: string; name: string; price: number }[];
}

export function shopStatus(db: Db): WaShopStatus {
  const sync = getSetting(db, 'wa_shop_sync');
  const rules = shippingRules(db);
  return {
    on: shopOn(db),
    catalog_id: catalogId(db),
    pay_config: payConfig(db),
    missing: shopMissing(db),
    last_sync: sync ? (JSON.parse(sync) as WaShopSyncResult) : null,
    products: shopProducts(db).map(({ sku, name, price }) => ({ sku, name, price })),
    shipping: { checked_at: rules.checked_at, zones: rules.zones.length, error: rules.error },
    carts: readCarts(db, '', [], 30),
    store_push: storePushStatus(db),
  };
}

// ---------- the Graph API calls the shop needs ----------

export interface ShopApi {
  /** Create or update products in the catalog. Returns problems per product. */
  catalogBatch(catalogId: string, requests: unknown[]): Promise<string[]>;
  /** Show the catalog on the business profile and turn the cart on. */
  showShop(): Promise<void>;
  /** WhatsApp's record of a payment request. */
  lookupPayment(config: string, referenceId: string): Promise<any>;
}

export function httpShopApi(cfg: WaConfig, fetchImpl: typeof fetch = fetch): ShopApi {
  const call = async (method: string, url: string, body?: unknown) => {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { ...cfg.headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new WaError(`Couldn't reach WhatsApp: ${err instanceof Error ? err.message : err}`, 0, null, true);
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || json.error) {
      const e = json.error ?? {};
      const code = typeof e.code === 'number' ? e.code : null;
      const raw = [e.message, e.error_user_msg, e.error_data?.details].filter(Boolean).join(': ') || `HTTP ${res.status}`;
      throw new WaError(code === 190 || res.status === 401 ? explainError(190, raw) : raw, res.status, code, res.status >= 500 || res.status === 429);
    }
    return json;
  };
  return {
    async catalogBatch(id, requests) {
      const json = await call('POST', `${cfg.base}/${encodeURIComponent(id)}/items_batch`, { item_type: 'PRODUCT_ITEM', requests });
      const problems: string[] = [];
      for (const v of Array.isArray(json.validation_status) ? json.validation_status : [])
        for (const e of Array.isArray(v.errors) ? v.errors : []) problems.push(`${v.retailer_id}: ${e.message ?? 'rejected'}`);
      return problems;
    },
    async showShop() {
      await call('POST', `${cfg.base}/${cfg.phoneId}/whatsapp_commerce_settings?is_cart_enabled=true&is_catalog_visible=true`);
    },
    async lookupPayment(config, ref) {
      return call('GET', `${cfg.base}/${cfg.phoneId}/payments/${encodeURIComponent(config)}/${encodeURIComponent(ref)}`);
    },
  };
}

// ---------- products → Meta catalog ----------

export interface StoreProduct {
  /** WooCommerce product id. */
  id?: number;
  sku: string;
  image: string | null;
  link: string | null;
  description: string;
}

const stripHtml = (s: string) =>
  s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#8217;|&rsquo;/g, '’')
    .replace(/&#?\w+;/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Photos, links and descriptions from the online store's public product list. */
export async function fetchStoreProducts(storeUrl: string, fetchImpl: typeof fetch = fetch): Promise<StoreProduct[]> {
  const res = await fetchImpl(`${storeUrl.replace(/\/+$/, '')}/wp-json/wc/store/v1/products?per_page=100`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Couldn't read the store's products (HTTP ${res.status})`);
  const list = (await res.json()) as any[];
  return list
    .filter((p) => p?.sku)
    .map((p) => ({
      id: Number(p.id) || undefined,
      sku: String(p.sku),
      image: p.images?.[0]?.src ? String(p.images[0].src) : null,
      link: p.permalink ? String(p.permalink) : null,
      description: stripHtml(String(p.short_description || p.description || '')),
    }));
}

/** WooCommerce product id → SKU, for catalogs filled by the Facebook for WooCommerce plugin. */
export function rememberStoreIds(db: Db, store: StoreProduct[]) {
  const map = Object.fromEntries(store.filter((p) => p.id && p.sku).map((p) => [String(p.id), p.sku]));
  if (Object.keys(map).length) setSetting(db, 'wa_woo_ids', JSON.stringify(map));
}

/**
 * The item behind a catalog product id. Catalogs filled by the app use the SKU ("FHB"); the
 * Facebook for WooCommerce plugin uses "SKU_<product id>" ("FHB_123"), or "wc_post_id_<id>" when
 * the product has no SKU. Catalogs built from the website pixel use the plain product id ("11929").
 */
export function itemForRetailerId(db: Db, retailerId: string) {
  const direct = getItemBySku(db, retailerId);
  if (direct) return direct;
  const ids = JSON.parse(getSetting(db, 'wa_woo_ids') || '{}') as Record<string, string>;
  if (/^\d+$/.test(retailerId)) return ids[retailerId] ? getItemBySku(db, ids[retailerId]) : null;
  const post = /^wc_post_id_(\d+)$/.exec(retailerId);
  if (post) return ids[post[1]] ? getItemBySku(db, ids[post[1]]) : null;
  const m = /^(.+)_(\d+)$/.exec(retailerId);
  if (!m) return null;
  return getItemBySku(db, m[1]) ?? (ids[m[2]] ? getItemBySku(db, ids[m[2]]) : null);
}

/** Push every product the shop sells to the catalog, priced from the app. Items no longer sold show as out of stock. */
export async function syncCatalog(db: Db, api: ShopApi, store: StoreProduct[], now = new Date()): Promise<WaShopSyncResult> {
  const id = catalogId(db);
  if (!id) throw new HttpError(400, 'Add the catalog ID first.');
  const bySku = new Map(store.map((p) => [p.sku, p]));
  const errors: string[] = [];
  const items = db
    .prepare("SELECT sku, name, sale_price AS price, active FROM items WHERE stage = 'finished' AND sale_price > 0 AND sku != ''")
    .all() as { sku: string; name: string; price: number; active: number }[];
  const requests = [];
  for (const it of items) {
    const p = bySku.get(it.sku);
    if (!p?.image) {
      if (it.active) errors.push(`${it.sku}: no photo on the website, so it can't be shown in WhatsApp`);
      continue;
    }
    requests.push({
      method: 'UPDATE',
      data: {
        id: it.sku,
        title: it.name.slice(0, 100),
        description: (p.description || it.name).slice(0, 5000),
        availability: it.active ? 'in stock' : 'out of stock',
        condition: 'new',
        price: `${it.price.toFixed(2)} INR`,
        link: p.link ?? `${process.env.SHOP_URL || 'https://kochinjerkycompany.com/store/'}`,
        image_link: p.image,
        brand: BRAND,
      },
    });
  }
  if (requests.length) {
    try {
      errors.push(...(await api.catalogBatch(id, requests)));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  const result: WaShopSyncResult = { at: iso(now), products: requests.length, errors };
  setSetting(db, 'wa_shop_sync', JSON.stringify(result));
  return result;
}

// ---------- delivery charges: the store's shipping zones ----------

export interface ShipRule {
  min: number;
  max: number | null;
  cost: number;
}
export interface ShipZone {
  name: string;
  /** State codes, e.g. KL. Empty = the store's catch-all zone. */
  states: string[];
  /** Cost by cart value; no rules = the store doesn't ship there. */
  rules: ShipRule[];
}
interface ShippingRules {
  checked_at: string | null;
  zones: ShipZone[];
  error: string | null;
}

export const shippingRules = (db: Db): ShippingRules => {
  const raw = getSetting(db, 'wa_shipping_rules');
  return raw ? (JSON.parse(raw) as ShippingRules) : { checked_at: null, zones: [], error: null };
};

const num = (v: unknown) => {
  const n = Number(String(v ?? '').trim());
  return String(v ?? '').trim() !== '' && Number.isFinite(n) ? n : null;
};

/** Rules of one WooCommerce shipping method, as cost by cart value. Unknown methods are left out. */
export function methodRules(m: any): ShipRule[] {
  if (m?.enabled === false) return [];
  const set = (k: string) => m?.settings?.[k]?.value;
  if (m?.method_id === 'flexible_shipping_single') {
    const out: ShipRule[] = [];
    for (const r of Array.isArray(set('method_rules')) ? set('method_rules') : []) {
      const conds = Array.isArray(r?.conditions) ? r.conditions : [];
      if (conds.some((c: any) => c?.condition_id !== 'value')) continue; // weight or item rules: not used by this store
      const c = conds[0] ?? {};
      out.push({ min: num(c.min) ?? 0, max: num(c.max), cost: num(r.cost_per_order) ?? 0 });
    }
    return out;
  }
  if (m?.method_id === 'flat_rate') return [{ min: 0, max: null, cost: num(set('cost')) ?? 0 }];
  if (m?.method_id === 'free_shipping') {
    const min = num(set('min_amount'));
    return [{ min: min ?? 0, max: null, cost: 0 }];
  }
  return [];
}

/** Read the store's zones and methods (read-only) and keep them. */
export async function refreshShipping(db: Db, fetcher: Fetcher, now = new Date()) {
  try {
    const zones = (await fetcher('shipping/zones', 1)).items as { id: number; name: string }[];
    const out: ShipZone[] = [];
    for (const z of zones) {
      const locs = (await fetcher(`shipping/zones/${z.id}/locations`, 1)).items as { code: string; type: string }[];
      const methods = (await fetcher(`shipping/zones/${z.id}/methods`, 1)).items as any[];
      out.push({
        name: z.name,
        states: locs.filter((l) => l.type === 'state' && l.code.startsWith('IN:')).map((l) => l.code.slice(3)),
        rules: methods.flatMap(methodRules),
      });
    }
    setSetting(db, 'wa_shipping_rules', JSON.stringify({ checked_at: iso(now), zones: out, error: null }));
  } catch (err) {
    const cur = shippingRules(db);
    setSetting(db, 'wa_shipping_rules', JSON.stringify({ ...cur, error: err instanceof Error ? err.message : String(err) }));
  }
  return shippingRules(db);
}

/** The delivery charge the website would ask for, or null if the store doesn't ship there. */
export function deliveryCharge(zones: ShipZone[], state: string, cartValue: number): number | null {
  const zone = zones.find((z) => z.states.includes(state)) ?? zones.find((z) => z.states.length === 0);
  if (!zone) return null;
  const costs = zone.rules.filter((r) => cartValue >= r.min && (r.max == null || cartValue <= r.max)).map((r) => r.cost);
  return costs.length ? Math.min(...costs) : null;
}

// ---------- Indian states ----------

export const IN_STATES: Record<string, string> = {
  AN: 'Andaman and Nicobar Islands', AP: 'Andhra Pradesh', AR: 'Arunachal Pradesh', AS: 'Assam', BR: 'Bihar', CH: 'Chandigarh',
  CT: 'Chhattisgarh', DH: 'Dadra and Nagar Haveli and Daman and Diu', DL: 'Delhi', GA: 'Goa', GJ: 'Gujarat', HR: 'Haryana',
  HP: 'Himachal Pradesh', JK: 'Jammu and Kashmir', JH: 'Jharkhand', KA: 'Karnataka', KL: 'Kerala', LA: 'Ladakh', LD: 'Lakshadweep',
  MP: 'Madhya Pradesh', MH: 'Maharashtra', MN: 'Manipur', ML: 'Meghalaya', MZ: 'Mizoram', NL: 'Nagaland', OD: 'Odisha',
  PY: 'Puducherry', PB: 'Punjab', RJ: 'Rajasthan', SK: 'Sikkim', TN: 'Tamil Nadu', TS: 'Telangana', TR: 'Tripura',
  UP: 'Uttar Pradesh', UK: 'Uttarakhand', WB: 'West Bengal',
};
const STATE_ALIASES: Record<string, string> = {
  orissa: 'OD', pondicherry: 'PY', uttaranchal: 'UK', newdelhi: 'DL', nctofdelhi: 'DL', delhincr: 'DL', jk: 'JK', jandk: 'JK',
  andaman: 'AN', andamanandnicobar: 'AN', dadraandnagarhaveli: 'DH', damananddiu: 'DH', telengana: 'TS', chattisgarh: 'CT',
  chhatisgarh: 'CT', tamilnadu: 'TN', tn: 'TN', kerela: 'KL',
};
const squash = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');

/** A state code (KL) from what the customer typed ("Kerala", "kerala ", "KL"). */
export function stateCode(text: string | null | undefined): string | null {
  const t = (text ?? '').trim();
  if (!t) return null;
  if (IN_STATES[t.toUpperCase()]) return t.toUpperCase();
  const s = squash(t);
  for (const [code, name] of Object.entries(IN_STATES)) if (squash(name) === s) return code;
  return STATE_ALIASES[s] ?? null;
}

// ---------- messages to the customer ----------

let kick: () => void = () => undefined;
const to = (phone: string) => phone.replace('+', '');
const interactive = (phone: string, body: unknown) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to: to(phone), type: 'interactive', interactive: body });
const say = (db: Db, phone: string, event: string, payload: unknown, orderId: number | null = null) =>
  enqueue(db, { event, phone, idem: `${event}:${crypto.randomUUID()}`, automation: null, force: true, payload, order_id: orderId });
const textMsg = (phone: string, body: string) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to: to(phone), type: 'text', text: { body } });

const lineText = (lines: WaCartLine[]) => lines.map((l) => `${l.quantity}× ${l.name} · ${rupees(l.unit_price * l.quantity)}`).join('\n');

/**
 * The jerky in the catalog, as a product list the customer can add to the cart from. Only what the
 * app sells is listed, so anything else in the Meta catalog (merchandise, old duplicates) stays out.
 * Without a catalog ID or matching ids, WhatsApp's own "View catalog" button is sent instead.
 * If Meta refuses either, the customer gets the prices and the website link as text.
 */
export function sendCatalog(db: Db, phone: string, text = 'Here’s our menu. Tap below, add what you like to the cart and send it to us.', skus?: string[]) {
  const siteIds = Object.entries(JSON.parse(getSetting(db, 'wa_woo_ids') || '{}') as Record<string, string>);
  const retailerId = new Map(siteIds.map(([id, sku]) => [sku, id]));
  const all = shopProducts(db);
  const picked = skus?.length ? all.filter((p) => skus.includes(p.sku)) : all;
  const listed = (picked.length ? picked : all).filter((p) => retailerId.has(p.sku)).slice(0, 30);
  const sections = [
    { title: 'Jerky', rows: listed.filter((p) => !/^CMBO/i.test(p.sku)) },
    { title: 'Combo packs', rows: listed.filter((p) => /^CMBO/i.test(p.sku)) },
  ]
    .filter((x) => x.rows.length)
    .map((x) => ({ title: x.title, product_items: x.rows.map((p) => ({ product_retailer_id: retailerId.get(p.sku) })) }));
  const catalog = catalogId(db);
  const message =
    catalog && sections.length
      ? { type: 'product_list', header: { type: 'text', text: BRAND }, body: { text }, action: { catalog_id: catalog, sections } }
      : { type: 'catalog_message', body: { text }, action: { name: 'catalog_message' }, footer: { text: BRAND } };
  const store = (getSetting(db, 'social_shop_url') ?? process.env.WOO_URL ?? '').trim();
  const fallback = [`Here's our menu:`, ...all.map((p) => `• ${p.name}: ${rupees(p.price)}`), ...(store ? ['', `Order here: ${store}`] : [])].join('\n');
  say(db, phone, 'shop_catalog', { ...interactive(phone, message), _fallback: fallback.slice(0, 4000) });
  kick();
}

interface AddressValues {
  name?: string;
  phone_number?: string;
  in_pin_code?: string;
  house_number?: string;
  floor_number?: string;
  tower_number?: string;
  building_name?: string;
  address?: string;
  landmark_area?: string;
  city?: string;
  state?: string;
}

function askAddress(db: Db, phone: string, body: string, values: AddressValues, errors: Record<string, string> | null = null) {
  const clean = Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === 'string' && v.trim()));
  say(
    db,
    phone,
    'shop_address',
    interactive(phone, {
      type: 'address_message',
      body: { text: body },
      action: { name: 'address_message', parameters: { country: 'IN', ...(Object.keys(clean).length ? { values: clean } : {}), ...(errors ? { validation_errors: errors } : {}) } },
    }),
  );
  kick();
}

/** Their last order's address, to fill in the form for them. */
function lastAddress(db: Db, phone: string): AddressValues {
  const o = db
    .prepare('SELECT customer_name, address_1, address_2, city, state, postcode FROM orders WHERE phone = ? AND address_1 IS NOT NULL ORDER BY placed_at DESC LIMIT 1')
    .get(phone) as { customer_name: string; address_1: string; address_2: string | null; city: string | null; state: string | null; postcode: string | null } | undefined;
  const name = o?.customer_name || getContact(db, phone)?.name || '';
  if (!o) return { name, phone_number: phone };
  const code = stateCode(o.state);
  return {
    name,
    phone_number: phone,
    address: o.address_1,
    landmark_area: o.address_2 ?? '',
    city: o.city ?? '',
    state: code ? IN_STATES[code] : (o.state ?? ''),
    in_pin_code: /^\d{6}$/.test(o.postcode ?? '') ? o.postcode! : '',
  };
}

// ---------- carts ----------

interface CartRow {
  id: number;
  phone: string;
  status: WaCart['status'];
  lines: string;
  note: string | null;
  subtotal: number;
  shipping: number | null;
  total: number | null;
  order_id: number | null;
  reference_id: string | null;
  pay_sends: number;
  address: string | null;
  created_at: string;
  updated_at: string;
}
const cartById = (db: Db, id: number) => db.prepare('SELECT * FROM wa_carts WHERE id = ?').get(id) as CartRow | undefined;

function setCart(db: Db, id: number, patch: Partial<Omit<CartRow, 'id'>> & { paid_at?: string; problem?: string | null; checked_at?: string }) {
  const keys = Object.keys(patch);
  db.prepare(`UPDATE wa_carts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(
    ...keys.map((k) => (patch as Record<string, any>)[k] ?? null),
    iso(),
    id,
  );
}

/** A cart sent from the WhatsApp catalog. */
export function receiveCart(db: Db, phone: string, msg: any, now = new Date()) {
  if (msg.id && db.prepare('SELECT 1 FROM wa_carts WHERE wa_message_id = ?').get(String(msg.id))) return null;
  const unknown: string[] = [];
  const lines: WaCartLine[] = [];
  for (const p of Array.isArray(msg.order?.product_items) ? msg.order.product_items : []) {
    const sku = String(p?.product_retailer_id ?? '');
    const it = itemForRetailerId(db, sku);
    const qty = Math.min(99, Math.max(1, Math.round(Number(p?.quantity) || 1)));
    if (!it || it.stage !== 'finished' || !it.active || !(Number(it.sale_price) > 0)) {
      unknown.push(sku || '?');
      continue;
    }
    const same = lines.find((l) => l.item_id === it.id);
    if (same) same.quantity = Math.min(99, same.quantity + qty);
    else lines.push({ item_id: it.id, sku: it.sku, retailer_id: sku, name: it.name, quantity: qty, unit_price: Number(it.sale_price) });
  }
  const subtotal = lines.reduce((s, l) => s + l.unit_price * l.quantity, 0);
  const note = msg.order?.text ? String(msg.order.text).slice(0, 500) : null;
  return transaction(db, () => {
    // A new cart replaces any open one: its unpaid order is cancelled.
    for (const old of db
      .prepare("SELECT id, order_id FROM wa_carts WHERE phone = ? AND status IN ('awaiting_address', 'awaiting_payment')")
      .all(phone) as { id: number; order_id: number | null }[]) {
      setCart(db, old.id, { status: 'replaced' });
      const o = old.order_id ? getOrderRow(db, old.order_id) : null;
      if (o && o.stage === 'new' && o.payment_status === 'pending') cancelOrder(db, o.id, 'Customer sent a new cart in WhatsApp', 'auto');
    }
    const problem = unknown.length ? `Products not in the app: ${unknown.join(', ')}` : null;
    const status = lines.length ? 'awaiting_address' : 'needs_help';
    const r = db
      .prepare(
        `INSERT INTO wa_carts (phone, wa_message_id, lines, note, status, problem, subtotal, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(phone, msg.id ? String(msg.id) : null, JSON.stringify(lines), note, status, problem, subtotal, iso(now), iso(now));
    if (!lines.length) {
      say(db, phone, 'shop_text', textMsg(phone, 'Thanks for your cart! Our team will check it and reply here shortly.'));
    } else {
      const skipped = unknown.length ? `\n\n(Some items aren't available right now and were left out.)` : '';
      askAddress(
        db,
        phone,
        `Thanks for your order!\n\n${lineText(lines)}\n\nSubtotal ${rupees(subtotal)}${skipped}\n\nWhere should we deliver it? The delivery charge is added on the next step.`,
        lastAddress(db, phone),
      );
    }
    kick();
    return Number(r.lastInsertRowid);
  });
}

function readAddress(msg: any): AddressValues | null {
  try {
    const j = JSON.parse(String(msg.interactive?.nfm_reply?.response_json ?? ''));
    const v = j?.values;
    if (!v || typeof v !== 'object') return null;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x ?? '').trim().slice(0, 200)])) as AddressValues;
  } catch {
    return null;
  }
}

/** The customer filled in WhatsApp's address form: price delivery, create the order and ask for payment. */
export function receiveAddress(db: Db, phone: string, msg: any, now = new Date()) {
  const cart = db
    .prepare("SELECT * FROM wa_carts WHERE phone = ? AND status IN ('awaiting_address', 'awaiting_payment') ORDER BY id DESC LIMIT 1")
    .get(phone) as CartRow | undefined;
  if (!cart) return null;
  if (cart.status === 'awaiting_payment' && cart.order_id) {
    const o = getOrderRow(db, cart.order_id);
    if (!o || o.payment_status !== 'pending' || o.stage !== 'new') return null;
  }
  const v = readAddress(msg);
  if (!v) return null;
  const errors: Record<string, string> = {};
  if (!/^\d{6}$/.test(v.in_pin_code ?? '')) errors.in_pin_code = 'Enter a 6-digit PIN code';
  if (!v.name) errors.name = 'Enter the name for delivery';
  if (!(v.address || v.building_name || v.house_number)) errors.address = 'Enter the street address';
  if (!v.city) errors.city = 'Enter the city';
  const state = stateCode(v.state);
  if (!state) errors.state = 'Enter the state, for example Kerala';
  const lines = JSON.parse(cart.lines) as WaCartLine[];
  if (Object.keys(errors).length) {
    askAddress(db, phone, 'Some details are missing. Please check the address and send it again.', v, errors);
    return cart.id;
  }
  const charge = deliveryCharge(shippingRules(db).zones, state!, cart.subtotal);
  const address_1 = [v.house_number, v.floor_number && `Floor ${v.floor_number}`, v.tower_number, v.building_name, v.address].filter(Boolean).join(', ').slice(0, 300);
  if (charge == null) {
    setCart(db, cart.id, { status: 'needs_help', address: JSON.stringify(v), problem: `No delivery charge on the website for ${IN_STATES[state!]}` });
    say(db, phone, 'shop_text', textMsg(phone, `Thanks! We need to check delivery to ${IN_STATES[state!]}. Our team will reply here shortly.`));
    kick();
    return cart.id;
  }
  const total = cart.subtotal + charge;
  const altPhone = normalizeIndianPhone(v.phone_number);
  const notes = [
    `Ordered in WhatsApp. Delivery ${rupees(charge)}.`,
    altPhone && altPhone !== phone ? `Delivery phone ${altPhone}.` : null,
    cart.note ? `Customer note: ${cart.note}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  const orderId = transaction(db, () => {
    let id = cart.order_id;
    if (id) {
      db.prepare('UPDATE orders SET customer_name = ?, address_1 = ?, address_2 = ?, city = ?, state = ?, postcode = ?, total = ?, notes = ?, updated_at = ? WHERE id = ?').run(
        v.name!, address_1, v.landmark_area || null, v.city!, state, v.in_pin_code!, total, notes, iso(now), id,
      );
      logEvent(db, id, 'address_changed', `New delivery address from WhatsApp; delivery ${rupees(charge)}`, 'auto');
    } else {
      const leadId = findLeadId(db, null, phone);
      id = insertOrder(db, {
        channel: 'whatsapp',
        number: nextNumber(db, 'whatsapp'),
        lead_id: leadId,
        customer_name: v.name!,
        phone_raw: phone,
        email: null,
        address_1,
        address_2: v.landmark_area || null,
        city: v.city!,
        state,
        postcode: v.in_pin_code!,
        stage: 'new',
        payment_status: 'pending',
        payment_method: 'WhatsApp Pay',
        total,
        currency: 'INR',
        history_only: false,
        notes,
        placed_at: iso(now),
        items: lines.map((l) => ({ item_id: l.item_id, sku: l.sku, name: l.name, quantity: l.quantity, unit_price: l.unit_price, line_total: l.unit_price * l.quantity })),
      });
      logEvent(db, id, 'placed', 'Ordered from the WhatsApp shop; waiting for payment in WhatsApp', 'auto');
      if (leadId) addActivity(db, leadId, 'order', `Order #${getOrderRow(db, id)!.number}: ${rupees(total)} (WhatsApp shop)`);
    }
    setCart(db, cart.id, { status: 'awaiting_payment', order_id: id, shipping: charge, total, address: JSON.stringify(v), problem: null });
    return id;
  });
  requestPayment(db, cart.id, now);
  return orderId;
}

/** The "Review and pay" message for a cart's order. Each send has its own reference: ORDER.n */
export function requestPayment(db: Db, cartId: number, now = new Date()) {
  const cart = cartById(db, cartId);
  const config = payConfig(db);
  const catalog = catalogId(db);
  if (!cart?.order_id || cart.total == null || !config) throw new HttpError(400, 'This cart has no order to pay for yet.');
  const o = getOrderRow(db, cart.order_id)!;
  if (o.payment_status !== 'pending' || o.stage !== 'new') throw new HttpError(409, 'This order is no longer waiting for payment.');
  const lines = JSON.parse(cart.lines) as WaCartLine[];
  const v = JSON.parse(cart.address ?? '{}') as AddressValues;
  const sends = cart.pay_sends + 1;
  const ref = sends === 1 ? o.number : `${o.number}.${sends}`;
  const paise = (n: number) => Math.round(n * 100);
  const params = {
    reference_id: ref,
    type: 'physical-goods',
    payment_settings: [
      {
        type: 'payment_gateway',
        payment_gateway: { type: 'razorpay', configuration_name: config, razorpay: { receipt: o.number, notes: { order: o.number, phone: o.phone ?? '' } } },
      },
    ],
    currency: 'INR',
    total_amount: { value: paise(cart.total), offset: 100 },
    beneficiaries: [
      {
        name: o.customer_name.slice(0, 200),
        address_line1: (o.address_1 ?? '').slice(0, 100),
        ...(o.address_2 ? { address_line2: o.address_2.slice(0, 100) } : {}),
        city: o.city ?? '',
        state: IN_STATES[o.state ?? ''] ?? o.state ?? '',
        country: 'India',
        postal_code: o.postcode ?? '',
      },
    ],
    order: {
      status: 'pending',
      ...(catalog ? { catalog_id: catalog } : {}),
      expiration: { timestamp: String(Math.floor(now.getTime() / 1000) + CART_HOURS * 3600), description: 'Pay within 24 hours to confirm your order' },
      items: lines.map((l) => ({ retailer_id: l.retailer_id ?? l.sku, name: l.name.slice(0, 60), amount: { value: paise(l.unit_price), offset: 100 }, quantity: l.quantity })),
      subtotal: { value: paise(cart.subtotal), offset: 100 },
      tax: { value: 0, offset: 100 },
      shipping: { value: paise(cart.shipping ?? 0), offset: 100, description: cart.shipping ? 'Delivery' : 'Free delivery' },
    },
  };
  const delivery = cart.shipping ? rupees(cart.shipping) : 'Free';
  say(
    db,
    o.phone!,
    'shop_pay',
    interactive(o.phone!, {
      type: 'order_details',
      body: {
        text: `Order ${o.number}\n\n${lineText(lines)}\nDelivery: ${delivery}\nTotal: ${rupees(cart.total)}\n\nDeliver to ${v.name ?? o.customer_name}, ${[o.address_1, o.city, o.postcode].filter(Boolean).join(', ')}\n\nTap Review and pay to pay by UPI.`.slice(0, 1024),
      },
      footer: { text: BRAND },
      action: { name: 'review_and_pay', parameters: params },
    }),
    o.id,
  );
  setCart(db, cartId, { reference_id: ref, pay_sends: sends });
  kick();
  return ref;
}

// ---------- payments ----------

/** A payment update from WhatsApp (webhook or lookup). Safe to repeat. */
export function applyPayment(db: Db, payment: any, status: string, now = new Date()) {
  const ref = String(payment?.reference_id ?? '');
  if (!ref) return null;
  const number = ref.split('.')[0];
  const cart = db
    .prepare('SELECT c.* FROM wa_carts c JOIN orders o ON o.id = c.order_id WHERE c.reference_id = ? OR o.number = ? ORDER BY c.id DESC LIMIT 1')
    .get(ref, number) as CartRow | undefined;
  if (!cart?.order_id) return null;
  const tx = payment?.transaction ?? (Array.isArray(payment?.transactions) ? payment.transactions.find((t: any) => t?.status === 'success') : null) ?? {};
  const captured = status === 'captured' || tx?.status === 'success';
  const o = getOrderRow(db, cart.order_id)!;
  if (!captured) {
    if (tx?.status === 'failed') {
      const key = `WhatsApp payment failed (${tx.id ?? ''})`;
      if (!db.prepare("SELECT 1 FROM order_events WHERE order_id = ? AND kind = 'payment_failed' AND note LIKE ?").get(o.id, `${key}%`))
        logEvent(db, o.id, 'payment_failed', `${key}: ${tx.error?.reason ?? 'no reason given'}`, 'auto');
    }
    return null;
  }
  if (o.payment_status === 'paid') return o.id;
  const paid = Number(payment?.amount?.value ?? 0) / Number(payment?.amount?.offset || 100);
  const txId = String(tx?.pg_transaction_id || tx?.id || '').slice(0, 80);
  const method = String(tx?.method?.type ?? 'upi').toUpperCase();
  const paymentRef = `WhatsApp Pay · Razorpay${txId ? ` ${txId}` : ''} · ${method}`;
  transaction(db, () => {
    if (o.stage === 'cancelled') {
      db.prepare("UPDATE orders SET payment_status = 'paid', updated_at = ? WHERE id = ?").run(iso(now), o.id);
      logEvent(db, o.id, 'payment_confirmed', 'Paid in WhatsApp after the order was cancelled', 'auto');
      setCart(db, cart.id, { status: 'needs_help', paid_at: iso(now), problem: 'Paid after the order was cancelled: ship it, or refund in Razorpay' });
    } else {
      confirmPayment(db, o.id, 'auto');
      // The chat's own "Payment received" message confirms it: no second confirmation template.
      db.prepare("UPDATE notifications SET status = 'skipped', error = 'Confirmed in the WhatsApp chat' WHERE idem_key = ? AND status IN ('queued', 'logged')").run(
        `${o.id}:order_confirmed`,
      );
      setCart(db, cart.id, { status: 'paid', paid_at: iso(now) });
    }
    db.prepare('UPDATE orders SET payment_ref = ?, payment_method = ? WHERE id = ?').run(paymentRef, 'WhatsApp Pay', o.id);
    if (paid && cart.total != null && Math.abs(paid - cart.total) > 0.5)
      logEvent(db, o.id, 'payment_mismatch', `WhatsApp reported ${rupees(paid)}, the order total is ${rupees(cart.total)}`, 'auto');
  });
  if (o.stage !== 'cancelled') {
    say(
      db,
      o.phone!,
      'shop_paid',
      interactive(o.phone!, {
        type: 'order_status',
        body: { text: `Payment received for order ${o.number}. Thank you! We'll pack it and send the tracking details here once it ships.` },
        action: { name: 'review_order', parameters: { reference_id: ref, order: { status: 'processing', description: 'Paid. Packing your order' } } },
      }),
      o.id,
    );
    pushToStoreSoon();
  }
  kick();
  return o.id;
}

/** Ask WhatsApp about payments still open, in case a webhook went missing. */
export async function pollPayments(db: Db, api: ShopApi, now = new Date()) {
  const config = payConfig(db);
  if (!config) return 0;
  const due = db
    .prepare(
      `SELECT id, reference_id FROM wa_carts WHERE status = 'awaiting_payment' AND reference_id IS NOT NULL
         AND updated_at >= ? AND (checked_at IS NULL OR checked_at <= ?) ORDER BY id LIMIT 20`,
    )
    .all(iso(new Date(now.getTime() - (CART_HOURS + 2) * HOUR)), iso(new Date(now.getTime() - 3 * 60_000))) as { id: number; reference_id: string }[];
  let paid = 0;
  for (const c of due) {
    db.prepare('UPDATE wa_carts SET checked_at = ? WHERE id = ?').run(iso(now), c.id);
    try {
      const json = await api.lookupPayment(config, c.reference_id);
      const p = (Array.isArray(json?.payments) ? json.payments : [])[0];
      if (p?.status === 'captured' && applyPayment(db, p, 'captured', now)) paid++;
    } catch (err) {
      // 404 until the customer opens the payment; anything else is logged once per round.
      if (!(err instanceof WaError && (err.status === 404 || err.status === 400))) console.error('WhatsApp payment check:', err instanceof Error ? err.message : err);
    }
  }
  return paid;
}

/** Carts left without an address, or orders not paid, for 24 hours. The unpaid order is cancelled. */
export function expireCarts(db: Db, now = new Date()) {
  const cutoff = iso(new Date(now.getTime() - (CART_HOURS * HOUR + 10 * 60_000)));
  const rows = db
    .prepare("SELECT id, status, order_id FROM wa_carts WHERE status IN ('awaiting_address', 'awaiting_payment') AND updated_at < ?")
    .all(cutoff) as { id: number; status: string; order_id: number | null }[];
  for (const c of rows) {
    transaction(db, () => {
      setCart(db, c.id, { status: 'expired' });
      const o = c.order_id ? getOrderRow(db, c.order_id) : null;
      if (o && o.stage === 'new' && o.payment_status === 'pending') cancelOrder(db, o.id, 'Not paid in WhatsApp within 24 hours', 'auto');
    });
  }
  return rows.length;
}

// ---------- webhook ----------

const SHOP_WORDS = /\b(menu|catalog(ue)?|price\s*list|prices|shop|buy|place\s+(an\s+)?order|want\s+to\s+order|order\s+(some|jerky|now|online)|products?)\b/i;

function phoneOf(db: Db, msg: any): string | null {
  const p = msg?.from ? normalizeIndianPhone(String(msg.from)) : null;
  if (p) return p;
  if (!msg?.from_user_id) return null;
  return (db.prepare('SELECT phone FROM wa_user_ids WHERE user_id = ?').get(String(msg.from_user_id)) as { phone: string } | undefined)?.phone ?? null;
}

/** The shop's part of each WhatsApp webhook. Runs after the inbox has stored the messages. */
export function handleShopWebhook(db: Db, body: any, now = new Date(), fresh?: Set<string>) {
  const out = { carts: 0, addresses: 0, payments: 0 };
  for (const entry of Array.isArray(body?.entry) ? body.entry : [])
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field && change.field !== 'messages') continue;
      const v = change?.value ?? {};
      for (const st of Array.isArray(v.statuses) ? v.statuses : [])
        if (st?.type === 'payment' && st.payment && applyPayment(db, st.payment, String(st.status ?? ''), now)) out.payments++;
      if (!shopOn(db)) continue;
      for (const msg of Array.isArray(v.messages) ? v.messages : []) {
        const phone = phoneOf(db, msg);
        if (!phone) continue;
        // Meta re-sends a webhook it thinks failed: act on each message once.
        if (fresh && msg.id && !fresh.has(String(msg.id))) continue;
        try {
          if (msg.type === 'order') {
            if (receiveCart(db, phone, msg, now)) out.carts++;
          } else if (msg.type === 'interactive' && msg.interactive?.type === 'nfm_reply' && msg.interactive.nfm_reply?.name === 'address_message') {
            if (receiveAddress(db, phone, msg, now)) out.addresses++;
          } else if (msg.type === 'text' && !assistantOn(db) && !botOn(db, 'whatsapp')) {
            // With the reply assistant on, it decides when to send the catalog.
            const text = String(msg.text?.body ?? '');
            const recent = db.prepare("SELECT 1 FROM notifications WHERE phone = ? AND event = 'shop_catalog' AND created_at >= ?").get(phone, iso(new Date(now.getTime() - 6 * HOUR)));
            if (SHOP_WORDS.test(text) && !TRACKING_QUESTION.test(text) && !recent) sendCatalog(db, phone);
          }
        } catch (err) {
          console.error('WhatsApp shop:', err instanceof Error ? err.message : err);
        }
      }
    }
  return out;
}

// ---------- schedule ----------

const DAILY_KEY = 'wa_shop_daily_at';

/** Whether the twice-a-day store read is due. Saved, so a restart alone doesn't repeat it. */
export const shopDailyDue = (db: Db, now = new Date()) => !(now.getTime() - Date.parse(getSetting(db, DAILY_KEY) ?? '') < 12 * HOUR);

export function scheduleShop(db: Db, api: ShopApi, transport: WaTransport, opts: { storeUrl: string | null; fetcher: Fetcher | null }) {
  kick = () => void setImmediate(() => void sendDue(db, transport).catch(() => undefined));
  const minute = async () => {
    try {
      expireCarts(db);
      await pollPayments(db, api);
    } catch (err) {
      console.error('WhatsApp shop run failed:', err instanceof Error ? err.message : err);
    }
  };
  const daily = async () => {
    if (!shopDailyDue(db)) return;
    try {
      const shipping = opts.fetcher ? await refreshShipping(db, opts.fetcher) : null;
      if (opts.storeUrl) rememberStoreIds(db, await fetchStoreProducts(opts.storeUrl));
      // Only a complete read counts; after a failure the hourly check tries again.
      if (!shipping?.error) setSetting(db, DAILY_KEY, iso());
    } catch (err) {
      console.error('WhatsApp shop daily run failed:', err instanceof Error ? err.message : err);
    }
  };
  setInterval(() => void minute(), 60_000).unref();
  setTimeout(() => void daily(), 30_000).unref();
  setInterval(() => void daily(), HOUR).unref();
}
