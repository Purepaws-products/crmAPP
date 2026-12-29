// Imports customers and orders from a WooCommerce store via its REST API (read-only key).
//
// Mapping:
//  - Every customer (registered, or a guest who checked out) becomes a lead, matched by email.
//  - Every order is recorded on that lead's timeline.
//  - Paid orders (processing / completed) set the lead's value (lifetime spend) and move an open
//    lead to Won. Syncs never move a lead backwards and never overwrite owner, stage or notes
//    that someone changed in the CRM.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { erasedSince } from './privacy.ts';
import { addressHash } from './suppression.ts';
import { addActivity } from './repository.ts';
import { CLOSED_STAGES, type Stage, type StoreSyncStatus } from '../shared/domain.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { syncCoupons } from './store-coupons.ts';

const SOURCE = 'woocommerce';
const PAID_STATUSES = new Set(['processing', 'completed']);

export interface WooConfig {
  url: string; // store base URL, e.g. https://example.com
  key: string;
  secret: string;
  defaultOwner: string;
}

export function wooConfigFromEnv(): WooConfig | null {
  const url = process.env.WOO_URL?.replace(/\/+$/, '');
  const key = process.env.WOO_CONSUMER_KEY;
  const secret = process.env.WOO_CONSUMER_SECRET;
  if (!url || !key || !secret) return null;
  return { url, key, secret, defaultOwner: process.env.WOO_DEFAULT_OWNER || 'Unassigned' };
}

interface WooAddress {
  first_name?: string;
  last_name?: string;
  company?: string;
  email?: string;
  phone?: string;
}

export interface WooCustomer {
  id: number;
  email: string;
  first_name: string;
  last_name: string;
  date_created_gmt: string;
  billing?: WooAddress;
}

export interface WooOrder {
  id: number;
  number: string;
  status: string;
  currency: string;
  total: string;
  customer_id: number;
  date_created_gmt: string;
  billing?: WooAddress;
}

export type Fetcher = (path: string, page: number) => Promise<{ items: unknown[]; totalPages: number }>;

/** Real HTTP fetcher for the WooCommerce REST API (v3). */
export function httpFetcher(cfg: WooConfig): Fetcher {
  const auth = 'Basic ' + Buffer.from(`${cfg.key}:${cfg.secret}`).toString('base64');
  return async (path, page) => {
    const sep = path.includes('?') ? '&' : '?';
    const res = await fetch(`${cfg.url}/wp-json/wc/v3/${path}${sep}per_page=100&page=${page}`, {
      headers: { authorization: auth, accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? 'the store rejected the API key. Check WOO_CONSUMER_KEY / WOO_CONSUMER_SECRET and that the key has Read access.'
          : `the store answered HTTP ${res.status}.`;
      throw new Error(`Couldn't read ${path.split('?')[0]}: ${hint}`);
    }
    const items = (await res.json()) as unknown[];
    return { items, totalPages: Number(res.headers.get('x-wp-totalpages') ?? 1) || 1 };
  };
}

export async function fetchAll<T>(fetcher: Fetcher, path: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const { items, totalPages } = await fetcher(path, page);
    all.push(...(items as T[]));
    if (page >= totalPages || items.length === 0) return all;
  }
}

const gmt = (s: string | undefined) => (s ? new Date(s.endsWith('Z') ? s : `${s}Z`).toISOString() : new Date().toISOString());
const clean = (s: string | undefined | null) => (s ?? '').trim();

interface LeadRow {
  id: number;
  stage: Stage;
  first_name: string;
  last_name: string;
  phone: string | null;
  company: string;
}

export interface SyncResult {
  customers: number;
  orders: number;
  created: number;
  updated: number;
  currency: string | null;
}

/** Pulls customers and orders and upserts them. Safe to run repeatedly. */
export async function syncWooCommerce(db: Db, fetcher: Fetcher, defaultOwner: string): Promise<SyncResult> {
  const customers = await fetchAll<WooCustomer>(fetcher, 'customers?role=all&orderby=id&order=asc');
  const orders = await fetchAll<WooOrder>(fetcher, 'orders?status=any&orderby=id&order=asc');

  const emailByCustomerId = new Map<number, string>();
  for (const c of customers) if (c.email) emailByCustomerId.set(c.id, c.email.toLowerCase());

  const now = new Date().toISOString();
  let created = 0;
  let updated = 0;
  const touched = new Set<number>();

  const findLead = db.prepare('SELECT id, stage, first_name, last_name, phone, company FROM leads WHERE external_source = ? AND external_id = ?');
  const insertLead = db.prepare(
    `INSERT INTO leads (first_name, last_name, email, phone, company, title, source, stage, value, owner, notes,
                        expected_close_date, created_at, updated_at, stage_changed_at, closed_at,
                        external_source, external_id, orders_count, last_order_at)
     VALUES (?, ?, ?, ?, ?, NULL, 'online_store', 'new', 0, ?, NULL, NULL, ?, ?, ?, NULL, ?, ?, 0, NULL)`,
  );
  // Fill gaps only: never overwrite contact details someone edited in the CRM.
  const fillContact = db.prepare(
    `UPDATE leads SET
       first_name = CASE WHEN first_name = '' OR first_name = '(unknown)' THEN ? ELSE first_name END,
       last_name  = CASE WHEN last_name = '' THEN ? ELSE last_name END,
       phone      = COALESCE(NULLIF(phone, ''), ?),
       company    = CASE WHEN company = 'Individual' AND ? <> '' THEN ? ELSE company END
     WHERE id = ?`,
  );

  const upsertLead = (email: string, a: WooAddress, first: string, last: string, createdAt: string): number => {
    // Someone erased here: their older store records stay anonymous.
    if (erasedSince(db, email, createdAt)) {
      const blank = findLead.get(SOURCE, `erased:${addressHash(email)}`) as LeadRow | undefined;
      if (blank) return blank.id;
      return Number(insertLead.run('Erased', '', `${addressHash(email).slice(0, 16)}@erased.invalid`, null, 'Individual', defaultOwner, createdAt, now, createdAt, SOURCE, `erased:${addressHash(email)}`).lastInsertRowid);
    }
    const existing = findLead.get(SOURCE, email) as LeadRow | undefined;
    const company = clean(a.company);
    const phone = clean(a.phone) || null;
    if (existing) {
      fillContact.run(first, last, phone, company, company, existing.id);
      return existing.id;
    }
    const result = insertLead.run(
      first || email.split('@')[0] || '(unknown)',
      last,
      email,
      phone,
      company || 'Individual',
      defaultOwner,
      createdAt,
      now,
      createdAt,
      SOURCE,
      email,
    );
    const id = Number(result.lastInsertRowid);
    addActivity(db, id, 'created', 'Imported from the online store (WooCommerce)', createdAt);
    created++;
    return id;
  };

  const getOrder = db.prepare('SELECT status, total FROM store_orders WHERE source = ? AND order_id = ?');
  const insertOrder = db.prepare(
    `INSERT INTO store_orders (source, order_id, lead_id, number, status, total, currency, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateOrder = db.prepare('UPDATE store_orders SET status = ?, total = ?, lead_id = ? WHERE source = ? AND order_id = ?');
  const money = (n: number, currency: string) => {
    try {
      return new Intl.NumberFormat('en', { style: 'currency', currency }).format(n);
    } catch {
      return `${n.toFixed(2)} ${currency}`;
    }
  };

  let currency: string | null = null;

  transaction(db, () => {
    for (const c of customers) {
      if (!c.email) continue;
      const b = c.billing ?? {};
      const id = upsertLead(
        c.email.toLowerCase(),
        b,
        clean(c.first_name) || clean(b.first_name),
        clean(c.last_name) || clean(b.last_name),
        gmt(c.date_created_gmt),
      );
      touched.add(id);
    }

    for (const o of orders) {
      const b = o.billing ?? {};
      const email = (clean(b.email) || emailByCustomerId.get(o.customer_id) || '').toLowerCase();
      if (!email) continue; // nothing to match the order to
      currency ??= o.currency || null;
      const at = gmt(o.date_created_gmt);
      const leadId = upsertLead(email, b, clean(b.first_name), clean(b.last_name), at);
      touched.add(leadId);

      const total = Number(o.total) || 0;
      const prev = getOrder.get(SOURCE, o.id) as { status: string; total: number } | undefined;
      if (!prev) {
        insertOrder.run(SOURCE, o.id, leadId, String(o.number ?? o.id), o.status, total, o.currency || 'USD', at);
        addActivity(db, leadId, 'order', `Order #${o.number ?? o.id}: ${money(total, o.currency || 'USD')} (${o.status})`, at);
      } else if (prev.status !== o.status || prev.total !== total) {
        updateOrder.run(o.status, total, leadId, SOURCE, o.id);
        addActivity(db, leadId, 'order', `Order #${o.number ?? o.id} is now ${o.status}`, now);
      }
    }

    // Recompute lifetime value and stage for every lead this sync touched.
    const stats = db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS spent, MIN(created_at) AS first_at, MAX(created_at) AS last_at
       FROM store_orders WHERE lead_id = ? AND status IN (${[...PAID_STATUSES].map(() => '?').join(', ')})`,
    );
    const getStage = db.prepare('SELECT stage FROM leads WHERE id = ?');
    const setStats = db.prepare('UPDATE leads SET orders_count = ?, value = ?, last_order_at = ?, updated_at = ? WHERE id = ?');
    const markWon = db.prepare("UPDATE leads SET stage = 'won', stage_changed_at = ?, closed_at = ? WHERE id = ?");

    for (const id of touched) {
      const s = stats.get(id, ...PAID_STATUSES) as { n: number; spent: number; first_at: string | null; last_at: string | null };
      setStats.run(s.n, Math.round(s.spent * 100) / 100, s.last_at, now, id);
      const { stage } = getStage.get(id) as { stage: Stage };
      if (s.n > 0 && !CLOSED_STAGES.includes(stage)) {
        markWon.run(s.first_at, s.first_at, id);
        addActivity(db, id, 'stage_change', 'Became a customer: first paid online-store order', s.first_at ?? now);
      }
    }
    updated = touched.size - created;

    if (currency) setSetting(db, 'currency', currency);
  });

  // The order pipeline (items, address, tracking) follows the store.
  importWooOrders(db, orders as unknown as WooOrderFull[]);
  setSetting(db, 'woo_orders_since', now);

  return { customers: customers.length, orders: orders.length, created, updated: Math.max(0, updated), currency };
}

// ---------- scheduling & status ----------

let running = false;

export function syncStatus(db: Db, cfg: WooConfig | null, blockedReason: string | null): StoreSyncStatus {
  const raw = getSetting(db, 'woo_last_sync');
  return {
    configured: !!cfg,
    blockedReason,
    running,
    last: raw ? JSON.parse(raw) : null,
  };
}

/** Runs one sync and records the outcome. Never throws. */
export async function runSync(db: Db, cfg: WooConfig, fetcher: Fetcher = httpFetcher(cfg)) {
  if (running) return;
  running = true;
  const at = new Date().toISOString();
  try {
    const r = await syncWooCommerce(db, fetcher, cfg.defaultOwner);
    const message = `Synced ${r.customers} customers and ${r.orders} orders.`;
    setSetting(db, 'woo_last_sync', JSON.stringify({ at, ok: true, message, ...r }));
    jobOk(db, 'Store sync');
    // Discount codes for the Ads page. A key without coupon access shouldn't fail the store sync.
    await syncCoupons(db, fetcher).catch((err) => console.error('Store coupons sync failed:', err instanceof Error ? err.message : err));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('WooCommerce sync failed:', message);
    jobFailed(db, 'Store sync', message);
    setSetting(
      db,
      'woo_last_sync',
      JSON.stringify({ at, ok: false, message, customers: 0, orders: 0, created: 0, updated: 0 }),
    );
  } finally {
    running = false;
  }
}

/**
 * Whether a full sync is due, going by the last attempt saved in the database. The host stops an idle
 * app and starts it again many times a day; a restart alone must not re-read the whole store.
 */
export function syncDue(db: Db, minutes: number, now = new Date()) {
  const raw = getSetting(db, 'woo_last_sync');
  const last = raw ? Date.parse(JSON.parse(raw).at) : NaN;
  return !(now.getTime() - last < minutes * 60_000);
}

export function scheduleSync(db: Db, cfg: WooConfig, minutes: number) {
  jobScheduled(db, 'Store sync', minutes);
  const tick = () => {
    if (syncDue(db, minutes)) void runSync(db, cfg);
  };
  setTimeout(tick, 10_000).unref();
  setInterval(tick, 60_000).unref();
}
