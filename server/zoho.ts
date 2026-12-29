// Zoho Books → orders. Offline (B2B) sales invoiced in Zoho Books join the order pipeline.
//
//  - Auth: OAuth 2.0 refresh token (a Zoho "Self Client"); access tokens are refreshed when they expire.
//  - Reads invoices only, newest changes first, and remembers how far it got, so each sync only looks at
//    invoices changed since the last one. Re-syncs update the same order (unique on source + invoice id).
//  - First sync: every invoice is imported as history (no stock, no messages); open invoices dated within
//    14 days of the first sync go into New. Later invoices go into New.
//  - History invoices are imported from the invoice list alone (one call per 200 invoices); invoices that
//    enter the pipeline are read in full (line items, shipping address, phone). Zoho limits API calls per
//    day, so each sync reads at most DETAIL_BUDGET invoices in full and the next sync carries on.
//  - Nothing is written back to Zoho.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { getItemBySku } from './inventory.ts';
import { addActivity } from './repository.ts';
import { cancelOrder, findLeadId, getOrderRow, insertOrder, logEvent, queueNotification } from './orders.ts';
import { normalizeIndianPhone, type PaymentStatus, type ZohoStatus, type ZohoSyncResult } from '../shared/orders.ts';

export const ZOHO_SOURCE = 'zoho_invoice';
/**
 * Zoho ids are 19-digit numbers: too big for a JavaScript number, and the orders.external_id column would
 * store them as integers. A prefix keeps them as text.
 */
export const zohoKey = (invoiceId: string) => `zb_${invoiceId}`;
const HISTORY_DAYS = 14;
const DETAIL_BUDGET = 40;
const MAX_LIST_PAGES = 60;
/** Never enter the pipeline. Void is still read, to cancel orders voided after import. */
const NEVER = new Set(['draft', 'pending_approval', 'rejected', 'void']);

export interface ZohoConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Zoho Books organisation; null = the account's default organisation. */
  orgId: string | null;
  /** Data centre domain suffix: in, com, eu, com.au, jp, ca, sa. */
  dc: string;
  /** Invoice statuses that enter the pipeline; null = all except draft / pending approval / rejected / void. */
  statuses: string[] | null;
}

const ENV = ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN'] as const;

export function zohoConfigFromEnv(env = process.env): { cfg: ZohoConfig | null; missing: string[] } {
  const missing = ENV.filter((k) => !env[k]?.trim());
  if (missing.length) return { cfg: null, missing };
  const statuses = env.ZOHO_INVOICE_STATUSES?.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return {
    cfg: {
      clientId: env.ZOHO_CLIENT_ID!.trim(),
      clientSecret: env.ZOHO_CLIENT_SECRET!.trim(),
      refreshToken: env.ZOHO_REFRESH_TOKEN!.trim(),
      orgId: env.ZOHO_ORG_ID?.trim() || null,
      dc: (env.ZOHO_DC || 'in').trim().replace(/^\.+/, ''),
      statuses: statuses?.length ? statuses : null,
    },
    missing: [],
  };
}

// ---------- HTTP ----------

export type ZohoFetch = (url: string, init?: RequestInit) => Promise<Response>;

class ZohoError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const tokens = new Map<string, { token: string; expires: number }>();

async function accessToken(cfg: ZohoConfig, f: ZohoFetch, force = false) {
  const cached = tokens.get(cfg.refreshToken);
  if (cached && !force && cached.expires > Date.now() + 60_000) return cached.token;
  const body = new URLSearchParams({
    refresh_token: cfg.refreshToken,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'refresh_token',
  });
  const res = await f(`https://accounts.zoho.${cfg.dc}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !json.access_token)
    throw new ZohoError(
      json.error === 'invalid_code' || json.error === 'invalid_client'
        ? 'Zoho refused the sign-in. Check ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN, and ZOHO_DC (in for zoho.in).'
        : `Zoho sign-in failed (${json.error ?? res.status})`,
      401,
    );
  tokens.set(cfg.refreshToken, { token: json.access_token, expires: Date.now() + (json.expires_in ?? 3600) * 1000 });
  return json.access_token;
}

async function zohoGet<T>(cfg: ZohoConfig, f: ZohoFetch, path: string, params: Record<string, string | number> = {}): Promise<T> {
  const q = new URLSearchParams({
    ...(cfg.orgId ? { organization_id: cfg.orgId } : {}),
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
  });
  const url = `https://www.zohoapis.${cfg.dc}/books/v3/${path}?${q}`;
  for (let attempt = 0; ; attempt++) {
    const token = await accessToken(cfg, f, attempt > 0);
    const res = await f(url, { headers: { Authorization: `Zoho-oauthtoken ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (res.status === 401 && attempt === 0) continue; // token expired early: refresh once
    const json = (await res.json().catch(() => ({}))) as { code?: number; message?: string } & T;
    if (res.status === 429) throw new ZohoError('Zoho’s API limit was reached. The next sync carries on.', 429);
    if (!res.ok || (json.code !== undefined && json.code !== 0))
      throw new ZohoError(`Zoho Books: ${json.message ?? `HTTP ${res.status}`}`, res.status === 401 ? 401 : res.status || 500);
    return json;
  }
}

// ---------- Zoho shapes (only the fields used) ----------

export interface ZohoInvoiceSummary {
  invoice_id: string;
  invoice_number: string;
  reference_number?: string;
  status: string;
  date: string;
  created_time?: string;
  last_modified_time: string;
  customer_id?: string;
  customer_name: string;
  email?: string;
  phone?: string;
  total: number;
  currency_code?: string;
}

interface ZohoAddress {
  attention?: string;
  address?: string;
  street2?: string;
  city?: string;
  state?: string;
  zip?: string;
  phone?: string;
}

export interface ZohoInvoice extends ZohoInvoiceSummary {
  line_items?: { sku?: string; name?: string; description?: string; quantity: number; rate: number; item_total: number }[];
  shipping_address?: ZohoAddress;
  billing_address?: ZohoAddress;
  contact_persons_details?: { email?: string; phone?: string; mobile?: string }[];
  notes?: string;
}

interface ZohoContact {
  email?: string;
  mobile?: string;
  phone?: string;
  contact_persons?: { email?: string; mobile?: string; phone?: string; is_primary_contact?: boolean }[];
}

// ---------- mapping ----------

const clean = (s?: string | null) => (s ?? '').trim() || null;

/** Zoho times look like 2026-12-03T10:20:30+0530. */
export function zohoTime(s: string | null | undefined): string | null {
  if (!s) return null;
  const d = new Date(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** When the sale happened: the invoice date (Indian time), or when it was created on that day. */
function placedAt(inv: ZohoInvoiceSummary) {
  const created = zohoTime(inv.created_time);
  if (created && created.slice(0, 10) === inv.date) return created;
  return zohoTime(`${inv.date}T12:00:00+0530`) ?? new Date().toISOString();
}

const payment = (inv: ZohoInvoiceSummary): PaymentStatus => (inv.status === 'paid' ? 'paid' : 'credit');

function matchItem(db: Db, sku: string | null, name: string | null) {
  if (sku) {
    const it = getItemBySku(db, sku);
    if (it) return it;
  }
  if (name) {
    const r = db.prepare("SELECT sku FROM items WHERE lower(name) = lower(?) AND stage = 'finished'").get(name) as { sku: string } | undefined;
    if (r) return getItemBySku(db, r.sku);
  }
  return null;
}

function linesOf(db: Db, inv: ZohoInvoice) {
  return (inv.line_items ?? []).map((l) => {
    const name = clean(l.name) ?? clean(l.description) ?? 'Item';
    const item = matchItem(db, clean(l.sku), name);
    return {
      item_id: item?.id ?? null,
      sku: item?.sku ?? clean(l.sku) ?? '',
      name,
      quantity: Number(l.quantity) || 0,
      unit_price: Number(l.rate) || 0,
      line_total: Number(l.item_total) || 0,
    };
  });
}

function contactDetails(inv: ZohoInvoice, contact: ZohoContact | null) {
  const addr = clean(inv.shipping_address?.address) ? inv.shipping_address! : (inv.billing_address ?? {});
  const person = inv.contact_persons_details?.[0];
  const primary = contact?.contact_persons?.find((p) => p.is_primary_contact) ?? contact?.contact_persons?.[0];
  const phones = [addr.phone, inv.shipping_address?.phone, inv.billing_address?.phone, person?.mobile, person?.phone, contact?.mobile, primary?.mobile, contact?.phone, primary?.phone, inv.phone]
    .map(clean)
    .filter(Boolean) as string[];
  // Prefer a number that is a valid Indian mobile (WhatsApp-ready).
  const phone = phones.find((p) => normalizeIndianPhone(p)) ?? phones[0] ?? null;
  return {
    phone_raw: phone,
    email: (clean(inv.email) ?? clean(person?.email) ?? clean(contact?.email) ?? clean(primary?.email))?.toLowerCase() ?? null,
    address_1: clean(addr.address),
    address_2: clean(addr.street2),
    city: clean(addr.city),
    state: clean(addr.state),
    postcode: clean(addr.zip),
  };
}

// ---------- sync ----------

export interface ZohoSource {
  /** Invoices changed at or after `since` (all when null), newest first is fine. */
  listChanged(since: string | null): Promise<ZohoInvoiceSummary[]>;
  invoice(id: string): Promise<ZohoInvoice>;
  contact(id: string): Promise<ZohoContact | null>;
}

export function httpZohoSource(cfg: ZohoConfig, f: ZohoFetch = fetch): ZohoSource {
  return {
    async listChanged(since) {
      const out: ZohoInvoiceSummary[] = [];
      const sinceMs = since ? new Date(since).getTime() : -Infinity;
      for (let page = 1; page <= MAX_LIST_PAGES; page++) {
        const r = await zohoGet<{ invoices: ZohoInvoiceSummary[]; page_context?: { has_more_page?: boolean } }>(cfg, f, 'invoices', {
          sort_column: 'last_modified_time',
          sort_order: 'D',
          page,
          per_page: 200,
        });
        let older = false;
        for (const inv of r.invoices ?? []) {
          const t = new Date(zohoTime(inv.last_modified_time) ?? 0).getTime();
          if (t < sinceMs) {
            older = true;
            break;
          }
          out.push(inv);
        }
        if (older || !r.page_context?.has_more_page) break;
      }
      return out;
    },
    async invoice(id) {
      return (await zohoGet<{ invoice: ZohoInvoice }>(cfg, f, `invoices/${encodeURIComponent(id)}`)).invoice;
    },
    async contact(id) {
      return (await zohoGet<{ contact: ZohoContact }>(cfg, f, `contacts/${encodeURIComponent(id)}`)).contact ?? null;
    },
  };
}

interface ExistingRow {
  id: number;
  stage: string;
  history_only: number;
  payment_status: PaymentStatus;
  external_modified: string | null;
  total: number;
}

function zohoGoLive(db: Db, now: Date) {
  let v = getSetting(db, 'zoho_go_live');
  if (!v) {
    v = now.toISOString();
    setSetting(db, 'zoho_go_live', v);
  }
  return new Date(v).getTime();
}

let running: Promise<ZohoSyncResult> | null = null;

/** One sync run. Concurrent calls share the run in progress. */
export function runZohoSync(db: Db, source: ZohoSource, cfg: Pick<ZohoConfig, 'statuses'>, now = new Date()): Promise<ZohoSyncResult> {
  running ??= syncOnce(db, source, cfg, now).finally(() => {
    running = null;
  });
  return running;
}

async function syncOnce(db: Db, source: ZohoSource, cfg: Pick<ZohoConfig, 'statuses'>, now: Date): Promise<ZohoSyncResult> {
  const result: ZohoSyncResult = { at: now.toISOString(), created: 0, updated: 0, more: false, error: null };
  try {
    const live = zohoGoLive(db, now);
    const since = getSetting(db, 'zoho_since') ?? null;
    const changed = (await source.listChanged(since))
      .filter((i) => i.status !== 'draft')
      .map((i) => ({ inv: i, modified: zohoTime(i.last_modified_time) ?? now.toISOString() }))
      .sort((a, b) => a.modified.localeCompare(b.modified));

    const find = db.prepare('SELECT id, stage, history_only, payment_status, external_modified, total FROM orders WHERE external_source = ? AND external_id = ?');
    const allowed = (status: string) => !NEVER.has(status) && (!cfg.statuses || cfg.statuses.includes(status));
    const contacts = new Map<string, ZohoContact | null>();
    let budget = DETAIL_BUDGET;
    let cursor = since;

    const full = async (summary: ZohoInvoiceSummary) => {
      budget--;
      const inv = { ...summary, ...(await source.invoice(summary.invoice_id)) };
      let contact: ZohoContact | null = null;
      const draft = contactDetails(inv, null);
      if (!normalizeIndianPhone(draft.phone_raw) && inv.customer_id) {
        if (!contacts.has(inv.customer_id)) {
          budget--;
          contacts.set(inv.customer_id, await source.contact(inv.customer_id).catch(() => null));
        }
        contact = contacts.get(inv.customer_id) ?? null;
      }
      return { inv, details: contactDetails(inv, contact) };
    };

    const websiteOrder = db.prepare("SELECT 1 FROM orders WHERE external_source = 'woocommerce' AND number = ?");
    for (const { inv: summary, modified } of changed) {
      const existing = find.get(ZOHO_SOURCE, zohoKey(summary.invoice_id)) as ExistingRow | undefined;
      // Website orders copied into Zoho (reference = the store's order number) are already on the board.
      const ref = clean(summary.reference_number);
      if (!existing && ref && /^\d+$/.test(ref) && websiteOrder.get(ref)) {
        cursor = modified;
        continue;
      }
      if (existing?.external_modified === summary.last_modified_time) {
        cursor = modified;
        continue;
      }
      const placed = placedAt(summary);
      const placedMs = new Date(placed).getTime();
      const recentEnough = placedMs >= live - HISTORY_DAYS * 86_400_000;
      const intoPipeline = !existing && allowed(summary.status) && (placedMs >= live || recentEnough);
      const refreshNew = !!existing && existing.stage === 'new' && !existing.history_only && summary.status !== 'void';
      if ((intoPipeline || refreshNew) && budget < 2) {
        result.more = true;
        break;
      }

      if (!existing) {
        if (!intoPipeline && placedMs >= live) {
          // After go-live, but a status that stays out of the pipeline (void, pending approval, filtered out).
          cursor = modified;
          continue;
        }
        if (intoPipeline) {
          const { inv, details } = await full(summary);
          transaction(db, () => {
            const leadId = findLeadId(db, details.email, details.phone_raw);
            const id = insertOrder(db, {
              channel: 'offline_retail',
              external_source: ZOHO_SOURCE,
              external_id: zohoKey(inv.invoice_id),
              external_ref: clean(inv.reference_number),
              external_modified: inv.last_modified_time,
              number: inv.invoice_number,
              lead_id: leadId,
              customer_name: clean(inv.customer_name) ?? 'Customer',
              ...details,
              stage: 'new',
              payment_status: payment(inv),
              payment_method: 'Zoho Books invoice',
              total: Number(inv.total) || 0,
              currency: inv.currency_code || 'INR',
              history_only: false,
              notes: clean(inv.notes),
              placed_at: placed,
              items: linesOf(db, inv),
            });
            logEvent(db, id, 'placed', `Zoho Books invoice ${inv.invoice_number} (${inv.status})`, 'zoho', placed);
            queueNotification(db, id, 'order_confirmed');
            if (leadId) addActivity(db, leadId, 'order', `Order #${inv.invoice_number}: ₹${(Number(inv.total) || 0).toFixed(0)} (Zoho Books)`);
          });
        } else {
          // History: from the list alone.
          transaction(db, () => {
            const cancelled = summary.status === 'void';
            const id = insertOrder(db, {
              channel: 'offline_retail',
              external_source: ZOHO_SOURCE,
              external_id: zohoKey(summary.invoice_id),
              external_ref: clean(summary.reference_number),
              external_modified: summary.last_modified_time,
              number: summary.invoice_number,
              lead_id: findLeadId(db, clean(summary.email)?.toLowerCase() ?? null, clean(summary.phone)),
              customer_name: clean(summary.customer_name) ?? 'Customer',
              phone_raw: clean(summary.phone),
              email: clean(summary.email)?.toLowerCase() ?? null,
              address_1: null,
              address_2: null,
              city: null,
              state: null,
              postcode: null,
              stage: cancelled ? 'cancelled' : 'delivered',
              payment_status: payment(summary),
              payment_method: 'Zoho Books invoice',
              total: Number(summary.total) || 0,
              currency: summary.currency_code || 'INR',
              history_only: true,
              notes: null,
              placed_at: placed,
              shipped_at: cancelled ? null : placed,
              delivered_at: cancelled ? null : placed,
              delivered_by: cancelled ? null : 'zoho',
              cancelled_at: cancelled ? placed : null,
              items: [],
            });
            logEvent(db, id, 'imported', `Imported from Zoho Books as history (${summary.status})`, 'zoho');
          });
        }
        result.created++;
        cursor = modified;
        continue;
      }

      // Known invoice that changed in Zoho.
      let changedSomething = false;
      if (summary.status === 'void') {
        if (existing.stage !== 'cancelled') {
          if (existing.history_only)
            db.prepare("UPDATE orders SET stage = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?").run(now.toISOString(), now.toISOString(), existing.id);
          else cancelOrder(db, existing.id, 'Invoice voided in Zoho Books.', 'zoho');
          changedSomething = true;
        }
      } else {
        const pay = payment(summary);
        if (pay !== existing.payment_status && existing.payment_status !== 'refunded') {
          db.prepare('UPDATE orders SET payment_status = ?, updated_at = ? WHERE id = ?').run(pay, now.toISOString(), existing.id);
          if (!existing.history_only) logEvent(db, existing.id, pay === 'paid' ? 'payment_received' : 'payment_reopened', 'From Zoho Books', 'zoho');
          changedSomething = true;
        }
        if (refreshNew) {
          const { inv, details } = await full(summary);
          const before = JSON.stringify(db.prepare('SELECT sku, name, quantity, unit_price FROM order_items WHERE order_id = ? ORDER BY id').all(existing.id));
          const lines = linesOf(db, inv);
          const after = JSON.stringify(lines.map((l) => ({ sku: l.sku, name: l.name, quantity: l.quantity, unit_price: l.unit_price })));
          const row = getOrderRow(db, existing.id)!;
          const total = Number(inv.total) || 0;
          if (before !== after || total !== existing.total || details.address_1 !== row.address_1 || details.phone_raw !== row.phone_raw) {
            transaction(db, () => {
              db.prepare(
                `UPDATE orders SET customer_name = ?, phone = ?, phone_raw = ?, email = ?, address_1 = ?, address_2 = ?, city = ?, state = ?,
                   postcode = ?, total = ?, external_ref = ?, updated_at = ? WHERE id = ?`,
              ).run(
                clean(inv.customer_name) ?? row.customer_name,
                normalizeIndianPhone(details.phone_raw),
                details.phone_raw,
                details.email,
                details.address_1,
                details.address_2,
                details.city,
                details.state,
                details.postcode,
                total,
                clean(inv.reference_number),
                now.toISOString(),
                existing.id,
              );
              db.prepare('DELETE FROM order_items WHERE order_id = ?').run(existing.id);
              const ins = db.prepare('INSERT INTO order_items (order_id, item_id, sku, name, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)');
              for (const l of lines) ins.run(existing.id, l.item_id, l.sku, l.name, l.quantity, l.unit_price, l.line_total);
              logEvent(db, existing.id, 'source_updated', 'Invoice changed in Zoho Books; items and address refreshed', 'zoho');
            });
            changedSomething = true;
          }
        }
      }
      db.prepare('UPDATE orders SET external_modified = ? WHERE id = ?').run(summary.last_modified_time, existing.id);
      if (changedSomething) result.updated++;
      cursor = modified;
    }
    if (cursor) setSetting(db, 'zoho_since', cursor);
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  setSetting(db, 'zoho_last_sync', JSON.stringify(result));
  return result;
}

export function zohoStatus(db: Db, cfg: ZohoConfig | null, missing: string[], blocked: string | null): ZohoStatus {
  const raw = getSetting(db, 'zoho_last_sync');
  return { connected: !!cfg, missing, blocked, last: raw ? (JSON.parse(raw) as ZohoSyncResult) : null };
}

/** Throws a friendly 400/403 when a sync can't run. */
export function requireZoho(cfg: ZohoConfig | null, missing: string[], blocked: string | null): ZohoConfig {
  if (!cfg) throw new HttpError(400, `Zoho Books isn't connected. Missing on the server: ${missing.join(', ')}.`);
  if (blocked) throw new HttpError(403, blocked);
  return cfg;
}

export function scheduleZohoSync(db: Db, cfg: ZohoConfig, minutes: number) {
  jobScheduled(db, 'Zoho invoices', minutes);
  const run = () =>
    void runZohoSync(db, httpZohoSource(cfg), cfg).then((r) => {
      if (r.error) jobFailed(db, 'Zoho invoices', r.error);
      else jobOk(db, 'Zoho invoices');
      if (r.error) console.error('Zoho Books sync failed:', r.error);
      else if (r.more) setTimeout(run, 5 * 60_000).unref(); // backlog: carry on sooner
    });
  setTimeout(run, 90_000).unref();
  setInterval(run, minutes * 60_000).unref();
}
