// Shiprocket and Nimbuspost: pull the AWB, courier and tracking link for orders shipped there, and
// keep checking each shipment until it is delivered. Courier webhooks (/hooks/logistics/...) bring
// the same updates sooner; this job catches anything a webhook missed and fills in orders shipped
// from those dashboards without the team typing the AWB into the app.
//
// Both APIs log in with an email and password (Shiprocket: a separate "API user" made under
// Settings → API). Responses are read loosely: fields are looked up under the names both services
// are known to use, and anything unexpected is skipped rather than failing the whole run.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import { applyCourierUpdate, findShipmentOrder } from './orders.ts';
import type { Courier } from '../shared/orders.ts';
import type { ShippingProviderStatus, ShippingStatus, ShippingSyncResult } from '../shared/shipping.ts';

const iso = (d = new Date()) => d.toISOString();
const HOUR = 3_600_000;

export interface Shipment {
  awb: string | null;
  /** The store's order number, as sent to the aggregator. */
  order_ref: string | null;
  phone: string | null;
  courier_name: string | null;
  status: string | null;
  status_at: string | null;
  tracking_url: string | null;
}

export interface ShippingProvider {
  key: Extract<Courier, 'shiprocket' | 'nimbuspost'>;
  /** Shipments created in the last few days; null when the service has no list to read. */
  recent: ((since: Date) => Promise<Shipment[]>) | null;
  track: (awb: string) => Promise<Shipment | null>;
}

export class ShippingError extends Error {
  readonly auth: boolean;
  constructor(message: string, auth = false) {
    super(message);
    this.auth = auth;
  }
}

// ---------- reading loose JSON ----------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (o: unknown, ...keys: string[]): string | null => {
  if (!isObj(o)) return null;
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : isObj(v) ? Object.values(v) : []);
const url = (v: string | null) => (v && /^https?:\/\//i.test(v) ? v : null);

/** Dates like "2026-12-03 14:20:05" (India time) or ISO, as ISO; null if unreadable. */
export function readDate(v: string | null): string | null {
  if (!v) return null;
  // Shiprocket's order list: "3 Dec 2026, 05:02 PM" (India time).
  const sr = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4}),? (\d{1,2}):(\d{2})(?::(\d{2}))? ?(AM|PM)$/i.exec(v.trim());
  if (sr) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(sr[2].toLowerCase());
    if (month < 0) return null;
    const hour = (Number(sr[4]) % 12) + (sr[7].toUpperCase() === 'PM' ? 12 : 0);
    const pad = (n: number | string) => String(n).padStart(2, '0');
    return new Date(`${sr[3]}-${pad(month + 1)}-${pad(sr[1])}T${pad(hour)}:${sr[5]}:${sr[6] ?? '00'}+05:30`).toISOString();
  }
  const local =/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(:\d{2})?)$/.exec(v.trim());
  const d = new Date(local ? `${local[1]}T${local[2]}${local[3] ? '' : ':00'}+05:30` : v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function call(base: string, path: string, init: RequestInit & { token?: string } = {}) {
  const res = await fetch(base + path, {
    ...init,
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    // A page instead of JSON usually means a firewall in front of the API, not wrong details.
    const page = body ? null : text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    const msg = str(body, 'message', 'error') ?? `HTTP ${res.status}${page ? ` (${page})` : ''}`;
    throw new ShippingError(msg, res.status === 401 || res.status === 403);
  }
  return body;
}

/** Logs in once and reuses the token until it is close to expiring or is refused. */
function session(login: () => Promise<string>, lifetimeMs: number) {
  let token: string | null = null;
  let until = 0;
  return async <T>(fn: (token: string) => Promise<T>): Promise<T> => {
    if (!token || Date.now() > until) {
      token = await login();
      until = Date.now() + lifetimeMs;
    }
    try {
      return await fn(token);
    } catch (err) {
      if (!(err instanceof ShippingError && err.auth)) throw err;
      token = await login();
      until = Date.now() + lifetimeMs;
      return fn(token);
    }
  };
}

// ---------- Shiprocket ----------

const SR = 'https://apiv2.shiprocket.in/v1/external';

export function shiprocketProvider(email: string, password: string): ShippingProvider {
  const withToken = session(async () => {
    const body = await call(SR, '/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }).catch((err) => {
      throw new ShippingError(`Shiprocket login failed: ${err instanceof Error ? err.message : err}`, true);
    });
    const token = str(body, 'token');
    if (!token) throw new ShippingError('Shiprocket login failed: no token returned', true);
    return token;
  }, 8 * 24 * HOUR); // tokens last 10 days

  const fromTracking = (awb: string, body: unknown): Shipment | null => {
    // { tracking_data: { track_status, shipment_track: [{ current_status, awb_code, courier_name, updated_time }], shipment_track_activities: [...], track_url } }
    const root = isObj(body) && isObj(body[awb]) ? (body[awb] as Obj) : body; // the bulk form is keyed by AWB
    const td = isObj(root) ? (root.tracking_data as Obj | undefined) : undefined;
    if (!isObj(td)) return null;
    const track = arr(td.shipment_track).find(isObj) as Obj | undefined;
    const latest = arr(td.shipment_track_activities).find(isObj) as Obj | undefined;
    return {
      awb: str(track, 'awb_code') ?? awb,
      order_ref: null,
      phone: null,
      courier_name: str(track, 'courier_name'),
      status: str(track, 'current_status') ?? str(latest, 'activity', 'sr-status-label'),
      status_at: readDate(str(latest, 'date') ?? str(track, 'updated_time', 'delivered_date')),
      tracking_url: url(str(td, 'track_url')),
    };
  };

  return {
    key: 'shiprocket',
    recent: (since) =>
      withToken(async (token) => {
        const out: Shipment[] = [];
        const from = since.toISOString().slice(0, 10);
        for (let page = 1; page <= 5; page++) {
          const body = await call(SR, `/orders?per_page=100&page=${page}&from=${from}&sort=DESC`, { token });
          const rows = arr(isObj(body) ? body.data : null).filter(isObj);
          for (const o of rows) {
            for (const sh of arr(o.shipments).filter(isObj)) {
              const awb = str(sh, 'awb', 'awb_code');
              if (!awb) continue;
              out.push({
                awb,
                order_ref: str(o, 'channel_order_id'),
                phone: str(o, 'customer_phone'),
                courier_name: str(sh, 'courier', 'sr_courier_name', 'courier_name') ?? str(o, 'last_mile_courier_name'),
                status: str(o, 'status') ?? str(sh, 'status'),
                status_at: readDate(str(o, 'updated_at')),
                tracking_url: url(str(o, 'last_mile_awb_track_url')),
              });
            }
          }
          const meta = isObj(body) && isObj(body.meta) && isObj(body.meta.pagination) ? body.meta.pagination : null;
          const last = meta ? Number(meta.total_pages ?? meta.last_page ?? page) : page;
          if (!rows.length || page >= last) break;
        }
        return out;
      }),
    track: (awb) => withToken(async (token) => fromTracking(awb, await call(SR, `/courier/track/awb/${encodeURIComponent(awb)}`, { token }))),
  };
}

// ---------- Nimbuspost ----------

const NP = 'https://api.nimbuspost.com/v1';

export function nimbuspostProvider(email: string, password: string): ShippingProvider {
  const withToken = session(async () => {
    const body = await call(NP, '/users/login', { method: 'POST', body: JSON.stringify({ email, password }) }).catch((err) => {
      throw new ShippingError(`Nimbuspost login failed: ${err instanceof Error ? err.message : err}`, true);
    });
    const token = isObj(body) && typeof body.data === 'string' ? body.data : str(isObj(body) ? body.data : null, 'token');
    if (!token || (isObj(body) && body.status === false)) throw new ShippingError(`Nimbuspost login failed: ${str(body, 'message') ?? 'no token returned'}`, true);
    return token;
  }, 12 * HOUR);

  return {
    key: 'nimbuspost',
    // Nimbuspost sends new shipments to the courier webhook; there is no list to read here.
    recent: null,
    track: (awb) =>
      withToken(async (token) => {
        const body = await call(NP, `/shipments/track/${encodeURIComponent(awb)}`, { token });
        const d = isObj(body) ? body.data : null;
        if (!isObj(d)) return null;
        const history = arr(d.history).filter(isObj);
        const latest = history[0];
        return {
          awb: str(d, 'awb_number') ?? awb,
          order_ref: str(d, 'order_number'),
          phone: null,
          courier_name: str(d, 'courier_name'),
          status: str(d, 'status') ?? str(latest, 'message', 'status_code'),
          status_at: readDate(str(latest, 'event_time') ?? str(d, 'updated_at')),
          tracking_url: url(str(d, 'tracking_url', 'track_url')),
        };
      }),
  };
}

// ---------- configuration ----------

const PROVIDERS = [
  { key: 'shiprocket', name: 'Shiprocket', env: ['SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD'], make: shiprocketProvider },
  { key: 'nimbuspost', name: 'Nimbuspost', env: ['NIMBUSPOST_EMAIL', 'NIMBUSPOST_PASSWORD'], make: nimbuspostProvider },
] as const;

/** A setting's value; "base64:..." is decoded, for passwords with characters a .env file would mangle (#, $, quotes). */
export function envValue(key: string): string | null {
  const v = process.env[key]?.trim();
  if (!v) return null;
  return v.startsWith('base64:') ? Buffer.from(v.slice(7), 'base64').toString('utf8') : v;
}

export function shippingProvidersFromEnv(): ShippingProvider[] {
  return PROVIDERS.filter((p) => p.env.every((k) => envValue(k))).map((p) => p.make(envValue(p.env[0])!, envValue(p.env[1])!));
}

// ---------- the job ----------

const lastKey = 'shipping_sync_last';

/** How often an undelivered shipment is checked with the aggregator. */
const CHECK_EVERY_HOURS = 3;

let running = false;

/**
 * One run: new shipments from the last 14 days are matched to orders (by AWB, then order number,
 * then a unique mobile-number match) and applied; then shipped orders are checked for news.
 */
export async function runShippingSync(db: Db, providers: ShippingProvider[], now = new Date()): Promise<ShippingSyncResult> {
  const result: ShippingSyncResult = { at: iso(now), checked: 0, updated: 0, unmatched: 0, errors: [] };
  if (running || !providers.length) return result;
  running = true;
  const fail = (p: ShippingProvider, err: unknown) =>
    result.errors.push(`${p.key === 'shiprocket' ? 'Shiprocket' : 'Nimbuspost'}: ${err instanceof Error ? err.message : String(err)}`);
  const apply = (orderId: number, p: ShippingProvider, s: Shipment) => {
    const r = applyCourierUpdate(
      db,
      orderId,
      { awb: s.awb, courier: p.key, courier_name: s.courier_name, tracking_url: s.tracking_url, status: s.status, at: s.status_at },
      now,
    );
    if (!/^(no change|order already|not shipped yet|old order)/.test(r)) result.updated++;
  };
  try {
    for (const p of providers) {
      if (!p.recent) continue;
      try {
        for (const s of await p.recent(new Date(now.getTime() - 14 * 24 * HOUR))) {
          const id = findShipmentOrder(db, { awb: s.awb, ref: s.order_ref, phone: s.phone }, now);
          if (!id) {
            result.unmatched++;
            continue;
          }
          result.checked++;
          apply(id, p, s);
        }
      } catch (err) {
        fail(p, err);
      }
    }
    // Shipped orders with an AWB from these services, least recently checked first.
    const byKey = new Map(providers.map((p) => [p.key, p]));
    const due = db
      .prepare(
        `SELECT id, awb, courier FROM orders WHERE stage IN ('packing', 'shipped') AND awb IS NOT NULL AND history_only = 0
           AND courier IN (${providers.map(() => '?').join(', ')}) AND (carrier_checked_at IS NULL OR carrier_checked_at < ?)
         ORDER BY carrier_checked_at IS NOT NULL, carrier_checked_at LIMIT 40`,
      )
      .all(...providers.map((p) => p.key), iso(new Date(now.getTime() - CHECK_EVERY_HOURS * HOUR))) as { id: number; awb: string; courier: Courier }[];
    const broken = new Set<string>();
    for (const o of due) {
      const p = byKey.get(o.courier as ShippingProvider['key']);
      if (!p || broken.has(p.key)) continue;
      try {
        const s = await p.track(o.awb);
        db.prepare('UPDATE orders SET carrier_checked_at = ? WHERE id = ?').run(iso(now), o.id);
        result.checked++;
        if (s) apply(o.id, p, { ...s, awb: o.awb });
      } catch (err) {
        if (err instanceof ShippingError && err.auth) broken.add(p.key);
        else db.prepare('UPDATE orders SET carrier_checked_at = ? WHERE id = ?').run(iso(now), o.id);
        if (!result.errors.some((e) => e.startsWith(p.key === 'shiprocket' ? 'Shiprocket' : 'Nimbuspost'))) fail(p, err);
      }
    }
  } finally {
    running = false;
  }
  setSetting(db, lastKey, JSON.stringify(result));
  return result;
}

export function shippingStatus(db: Db, providers: ShippingProvider[]): Pick<ShippingStatus, 'providers' | 'last_sync'> {
  let last: ShippingSyncResult | null = null;
  try {
    last = JSON.parse(getSetting(db, lastKey) ?? 'null');
  } catch {
    last = null;
  }
  const on = new Set(providers.map((p) => p.key));
  const list: ShippingProviderStatus[] = PROVIDERS.map((p) => ({
    key: p.key,
    name: p.name,
    connected: on.has(p.key),
    missing: on.has(p.key) ? [] : p.env.filter((k) => !process.env[k]?.trim()),
    error: last?.errors.find((e) => e.startsWith(p.name)) ?? null,
  }));
  return { providers: list, last_sync: last };
}

export function scheduleShippingSync(db: Db, providers: ShippingProvider[], minutes = 15) {
  if (!providers.length) return;
  const tick = () => {
  jobScheduled(db, 'Courier sync', minutes);
    runShippingSync(db, providers)
      .then(() => jobOk(db, 'Courier sync'))
      .catch((err) => (jobFailed(db, 'Courier sync', err), console.error('Shipping sync failed:', err instanceof Error ? err.message : err)));
  };
  setTimeout(tick, 20_000).unref();
  setInterval(tick, minutes * 60_000).unref();
}
