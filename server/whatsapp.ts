// WhatsApp Business messaging through the Cloud API, either via 360dialog (works with a number that
// stays on the WhatsApp Business app: "coexistence") or directly with Meta. Both take the same
// message payloads; only the address and the key differ.
//
// Messages are written to the notifications table first (one per idem_key) and a sender picks up the
// queued ones. Each automation has its own switch, off until someone turns it on. Customers who reply
// STOP get no more automated messages; offers only go to customers who agreed to receive them.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import { getSetting, setSetting, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { isUnshipped, normalizeIndianPhone, validAwb } from '../shared/orders.ts';
import { TRACKING_QUESTION, trackingReplyText } from './tracking.ts';
import { botOn } from './bot-settings.ts';
import { CLOSED_STAGES, type Stage } from '../shared/domain.ts';
import {
  WA_AUTOMATIONS,
  WA_TEMPLATES,
  type WaAudience,
  type WaAutomation,
  type WaBroadcast,
  type WaBroadcastInput,
  type WaCategory,
  type WaContact,
  type WaMessage,
  type WaMessageStatus,
  type WaSettings,
  type WaStatus,
  type WaTemplateInfo,
  type WaTemplateState,
  type WaTemplateSpec,
  type WaChat,
  type WaChatMessage,
  type WaThread,
  type WaCart,
  REPLY_WINDOW_HOURS,
  WA_EVENT_LABELS,
} from '../shared/whatsapp.ts';

const iso = (d = new Date()) => d.toISOString();
const HOUR = 3_600_000;
/** Queued messages older than this are dropped rather than sent late. */
const MAX_AGE_HOURS = 48;
const MAX_ATTEMPTS = 5;

// ---------- configuration ----------

export interface WaConfig {
  provider: '360dialog' | 'meta';
  base: string;
  headers: Record<string, string>;
  phoneId: string | null;
  wabaId: string | null;
  /** Meta app id and secret: register the webhook and check its signatures. */
  appId?: string | null;
  appSecret?: string | null;
}

export function waConfigFromEnv(env: NodeJS.ProcessEnv = process.env): { provider: WaConfig['provider']; cfg: WaConfig | null; missing: string[] } {
  const provider = env.WHATSAPP_PROVIDER?.trim().toLowerCase() === '360dialog' ? '360dialog' : 'meta';
  if (provider === '360dialog') {
    const key = env.WHATSAPP_API_KEY?.trim();
    if (!key) return { provider, cfg: null, missing: ['WHATSAPP_API_KEY'] };
    return {
      provider,
      missing: [],
      cfg: { provider, base: (env.WHATSAPP_API_URL?.trim() || 'https://waba-v2.360dialog.io').replace(/\/+$/, ''), headers: { 'D360-API-KEY': key }, phoneId: null, wabaId: null },
    };
  }
  const token = env.WHATSAPP_TOKEN?.trim();
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const wabaId = env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim();
  const missing = [!token && 'WHATSAPP_TOKEN', !phoneId && 'WHATSAPP_PHONE_NUMBER_ID', !wabaId && 'WHATSAPP_BUSINESS_ACCOUNT_ID'].filter(Boolean) as string[];
  if (missing.length) return { provider, cfg: null, missing };
  return {
    provider,
    missing: [],
    cfg: {
      provider,
      base: `https://graph.facebook.com/${env.WHATSAPP_GRAPH_VERSION?.trim() || 'v23.0'}`,
      headers: { authorization: `Bearer ${token}` },
      phoneId: phoneId!,
      wabaId: wabaId!,
      appId: env.WHATSAPP_APP_ID?.trim() || null,
      appSecret: env.WHATSAPP_APP_SECRET?.trim() || null,
    },
  };
}

const configured = () => !!waConfigFromEnv().cfg;

// ---------- transport ----------

export class WaError extends Error {
  status: number;
  code: number | null;
  retryable: boolean;
  constructor(message: string, status: number, code: number | null, retryable: boolean) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export interface WaTransport {
  send(payload: unknown): Promise<{ id: string }>;
  templates(): Promise<WaTemplateInfo[]>;
  setWebhook(url: string, verifyToken: string): Promise<void>;
  /** Submit a template for Meta's approval (Meta directly only). */
  createTemplate(spec: WaTemplateSpec): Promise<void>;
  /** A photo, voice note or document a customer sent. */
  media(id: string): Promise<{ mime: string; data: ArrayBuffer }>;
}

const RETRYABLE_CODES = new Set([1, 2, 4, 80007, 130429, 131000, 131048, 131056, 133004]);

/** A plain-words reason for a WhatsApp error code. */
export function explainError(code: number | null, fallback: string): string {
  switch (code) {
    case 132001:
      return "The template isn't approved yet, or its name or language doesn't match";
    case 132000:
    case 132012:
      return "The message doesn't fit the approved template (wrong number of variables)";
    case 132015:
    case 132016:
      return 'The template is paused or disabled by Meta';
    case 131026:
      return "This number can't receive WhatsApp messages";
    case 131047:
      return "More than 24 hours since the customer's last message, so only templates can be sent";
    case 131050:
      return 'The customer has stopped marketing messages from you';
    case 131049:
      return 'Meta held this marketing message back so the customer isn’t sent too many';
    case 131048:
      return 'Sending was limited because too many people blocked or reported messages';
    case 130429:
    case 131056:
      return 'Sending too fast; will try again shortly';
    case 190:
    case 0:
      return 'The WhatsApp key is wrong or has expired';
    case 368:
      return 'The WhatsApp account is temporarily restricted by Meta';
    default:
      return fallback || 'WhatsApp refused the message';
  }
}

const templateState = (s: unknown): WaTemplateState => {
  const v = String(s ?? '').toLowerCase();
  if (v === 'approved') return 'approved';
  if (v === 'rejected') return 'rejected';
  if (v === 'paused' || v === 'disabled' || v === 'deleted') return 'paused';
  return 'pending';
};

const countVariables = (body: string) => new Set([...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => m[1])).size;

export function toTemplateInfo(t: Record<string, unknown>): WaTemplateInfo {
  const components = (Array.isArray(t.components) ? t.components : []) as { type?: string; text?: string }[];
  const body = components.find((c) => String(c.type).toUpperCase() === 'BODY')?.text ?? '';
  return {
    name: String(t.name ?? ''),
    language: String(t.language ?? 'en'),
    category: String(t.category ?? '').toLowerCase(),
    status: templateState(t.status),
    body,
    variables: countVariables(body),
  };
}

export function httpTransport(cfg: WaConfig, fetchImpl: typeof fetch = fetch): WaTransport {
  const call = async (method: string, url: string, body?: unknown, auth: Record<string, string> = cfg.headers) => {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new WaError(`Couldn't reach WhatsApp: ${err instanceof Error ? err.message : err}`, 0, null, true);
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || json.error) {
      const e = json.error ?? json.meta ?? {};
      const code = typeof e.code === 'number' ? e.code : null;
      const raw = [e.message ?? e.developer_message, e.error_data?.details].filter(Boolean).join(': ') || `HTTP ${res.status}`;
      const msg = res.status === 401 ? explainError(190, raw) : explainError(code, raw);
      throw new WaError(msg, res.status, code, res.status >= 500 || res.status === 429 || (code != null && RETRYABLE_CODES.has(code)));
    }
    return json;
  };
  const messagesUrl = cfg.provider === 'meta' ? `${cfg.base}/${cfg.phoneId}/messages` : `${cfg.base}/messages`;
  return {
    async send(payload) {
      const json = await call('POST', messagesUrl, payload);
      const id = json.messages?.[0]?.id;
      if (!id) throw new WaError('WhatsApp accepted the request but returned no message id', 200, null, false);
      return { id: String(id) };
    },
    async templates() {
      const url =
        cfg.provider === 'meta'
          ? `${cfg.base}/${cfg.wabaId}/message_templates?fields=name,status,category,language,components&limit=500`
          : `${cfg.base}/v1/configs/templates?limit=500`;
      const json = await call('GET', url);
      const list = (json.waba_templates ?? json.data ?? []) as Record<string, unknown>[];
      return list.map(toTemplateInfo).filter((t) => t.name);
    },
    async setWebhook(url, verifyToken) {
      if (cfg.provider === '360dialog') {
        await call('POST', `${cfg.base}/v1/configs/webhook`, { url });
        return;
      }
      if (!cfg.appId || !cfg.appSecret) throw new HttpError(400, 'Set WHATSAPP_APP_ID and WHATSAPP_APP_SECRET on the server first.');
      // Point the Meta app's WhatsApp webhook here (Meta checks it with a GET), then subscribe the app to the account.
      await call(
        'POST',
        `${cfg.base}/${cfg.appId}/subscriptions?access_token=${encodeURIComponent(`${cfg.appId}|${cfg.appSecret}`)}`,
        { object: 'whatsapp_business_account', callback_url: url, verify_token: verifyToken, fields: 'messages' },
        {},
      );
      await call('POST', `${cfg.base}/${cfg.wabaId}/subscribed_apps`);
    },
    async createTemplate(spec) {
      if (cfg.provider !== 'meta') throw new HttpError(400, 'Submit templates in the 360dialog dashboard.');
      let header: Record<string, unknown>[] = [];
      if (spec.header === 'image') {
        // Image templates need a sample picture, uploaded first through Meta's resumable upload.
        if (!cfg.appId) throw new HttpError(400, 'Set WHATSAPP_APP_ID on the server to submit image templates.');
        const bytes = fs.readFileSync(new URL('./assets/wa-post-sample.jpg', import.meta.url));
        const session = await call('POST', `${cfg.base}/${cfg.appId}/uploads?file_length=${bytes.length}&file_type=image/jpeg`);
        const token = String(cfg.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const up = await fetchImpl(`${cfg.base}/${session.id}`, { method: 'POST', headers: { authorization: `OAuth ${token}`, file_offset: '0' }, body: bytes, signal: AbortSignal.timeout(60_000) });
        const handle = ((await up.json().catch(() => ({}))) as { h?: string }).h;
        if (!up.ok || !handle) throw new WaError(`Couldn't upload the template's sample image (HTTP ${up.status})`, up.status, null, false);
        header = [{ type: 'HEADER', format: 'IMAGE', example: { header_handle: [handle] } }];
      }
      await call('POST', `${cfg.base}/${cfg.wabaId}/message_templates`, {
        name: spec.name,
        language: 'en',
        category: spec.category.toUpperCase(),
        components: [
          ...header,
          { type: 'BODY', text: spec.body, example: { body_text: [spec.sample] } },
          ...(spec.stop_button ? [{ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Stop promotions' }] }] : []),
        ],
      });
    },
    async media(id) {
      const info = await call('GET', `${cfg.base}/${encodeURIComponent(id)}`);
      let url = String(info.url ?? '');
      // 360dialog serves Meta's media through its own host.
      if (cfg.provider === '360dialog') url = url.replace('https://lookaside.fbsbx.com', cfg.base);
      const res = await fetchImpl(url, { headers: cfg.headers, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new WaError(`Couldn't download the file (HTTP ${res.status})`, res.status, null, false);
      return { mime: String(info.mime_type ?? res.headers.get('content-type') ?? 'application/octet-stream'), data: await res.arrayBuffer() };
    },
  };
}

// ---------- settings and switches ----------

// The chat menu is on unless switched off; the others are off until switched on.
export const automationOn = (db: Db, a: WaAutomation) => (a === 'menu_bot' ? getSetting(db, `wa_auto_${a}`) !== '0' : getSetting(db, `wa_auto_${a}`) === '1');

export function setAutomation(db: Db, a: WaAutomation, on: boolean) {
  if (on && !configured()) throw new HttpError(400, 'Connect WhatsApp first: the API key is not set on the server.');
  if (on && a === 'ai_reply' && !process.env.ANTHROPIC_API_KEY?.trim()) throw new HttpError(400, 'The reply assistant needs a Claude API key (ANTHROPIC_API_KEY) on the server.');
  setSetting(db, `wa_auto_${a}`, on ? '1' : '0');
}

const num = (db: Db, key: string, fallback: number) => {
  const v = Number(getSetting(db, key));
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

export function waSettings(db: Db): WaSettings {
  return {
    payment_reminder_hours: num(db, 'wa_payment_reminder_hours', 3),
    lead_followup_hours: num(db, 'wa_lead_followup_hours', 1),
    reorder_days: num(db, 'wa_reorder_days', 45),
    assistant_notes: getSetting(db, 'wa_assistant_notes') ?? '',
    contact_phone: getSetting(db, 'wa_contact_phone') ?? '+91 99959 60088',
    contact_email: getSetting(db, 'wa_contact_email') ?? 'kochinjerkycompany@gmail.com',
  };
}

export function saveWaSettings(db: Db, s: Partial<WaSettings>) {
  if (s.payment_reminder_hours != null) setSetting(db, 'wa_payment_reminder_hours', String(s.payment_reminder_hours));
  if (s.lead_followup_hours != null) setSetting(db, 'wa_lead_followup_hours', String(s.lead_followup_hours));
  if (s.reorder_days != null) setSetting(db, 'wa_reorder_days', String(s.reorder_days));
  if (s.assistant_notes != null) setSetting(db, 'wa_assistant_notes', s.assistant_notes.trim().slice(0, 6000));
  if (s.contact_phone != null) setSetting(db, 'wa_contact_phone', s.contact_phone.trim());
  if (s.contact_email != null) setSetting(db, 'wa_contact_email', s.contact_email.trim().toLowerCase());
  return waSettings(db);
}

// ---------- contacts and consent ----------

export function getContact(db: Db, phone: string): WaContact | null {
  const p = normalizeIndianPhone(phone);
  if (!p) return null;
  return (
    (db.prepare('SELECT phone, name, opt_in_at, opt_in_source, opted_out_at, marketing_opted_out_at, last_inbound_at FROM wa_contacts WHERE phone = ?').get(p) as
      | WaContact
      | undefined) ?? { phone: p, name: null, opt_in_at: null, opt_in_source: null, opted_out_at: null, marketing_opted_out_at: null, last_inbound_at: null }
  );
}

function upsertContact(db: Db, phone: string, patch: Partial<Omit<WaContact, 'phone'>>) {
  db.prepare('INSERT INTO wa_contacts (phone, updated_at) VALUES (?, ?) ON CONFLICT(phone) DO NOTHING').run(phone, iso());
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (!keys.length) return;
  db.prepare(`UPDATE wa_contacts SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE phone = ?`).run(
    ...keys.map((k) => patch[k] ?? null),
    iso(),
    phone,
  );
}

/** Record that a customer agreed (or no longer agrees) to offers on WhatsApp. */
export function setOptIn(db: Db, phoneRaw: string, on: boolean, name: string | null = null, source = 'app'): WaContact {
  const phone = normalizeIndianPhone(phoneRaw);
  if (!phone) throw new HttpError(400, 'That is not a valid Indian mobile number.');
  const existing = getContact(db, phone)!;
  upsertContact(
    db,
    phone,
    on
      ? { opt_in_at: iso(), opt_in_source: source, opted_out_at: null, marketing_opted_out_at: null, name: existing.name ?? name }
      : { opt_in_at: null, opt_in_source: null, name: existing.name ?? name },
  );
  return getContact(db, phone)!;
}

/** Why a message can't go to this number, or null when it can. */
export function blockReason(db: Db, phone: string, category: WaCategory): string | null {
  const c = getContact(db, phone);
  if (!c) return 'No valid Indian mobile number';
  if (c.opted_out_at) return 'Replied STOP on WhatsApp';
  if (category === 'marketing') {
    if (c.marketing_opted_out_at) return 'Stopped offers on WhatsApp';
    if (!c.opt_in_at) return "Hasn't agreed to offers on WhatsApp";
  }
  return null;
}

// ---------- the queue ----------

const cleanParam = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 1000) || '-';

export function templatePayload(phone: string | null, template: string, params: string[], language = 'en') {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: phone ? phone.replace('+', '') : null,
    type: 'template',
    template: {
      name: template,
      language: { code: language },
      components: params.length ? [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: cleanParam(p) })) }] : [],
    },
  };
}

export const firstName = (name: string | null | undefined) => (name ?? '').trim().split(/\s+/)[0] || 'there';
export const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

export interface EnqueueInput {
  event: string;
  category?: WaCategory;
  phone: string | null | undefined;
  name?: string | null;
  idem: string;
  /** The switch that must be on for this to send; null for messages someone sent by hand. */
  automation: WaAutomation | null;
  template?: string;
  params?: string[];
  language?: string;
  payload?: unknown;
  order_id?: number | null;
  lead_id?: number | null;
  broadcast_id?: number | null;
  send_after?: string | null;
  /** Send even to someone who opted out (only the opt-out confirmation itself). */
  force?: boolean;
}

/** Prepare a message once per idem key. Returns the new row id, or null if it already existed. */
export function enqueue(db: Db, m: EnqueueInput): number | null {
  if (db.prepare('SELECT 1 FROM notifications WHERE idem_key = ?').get(m.idem)) return null;
  const phone = normalizeIndianPhone(m.phone);
  const category = m.category ?? 'utility';
  const block = !phone ? 'No valid Indian mobile number' : m.force ? null : blockReason(db, phone, category);
  const status: WaMessageStatus = block ? 'skipped' : m.automation && !(automationOn(db, m.automation) && configured()) ? 'logged' : 'queued';
  const payload = m.payload ?? templatePayload(phone, m.template!, m.params ?? [], m.language);
  const r = db
    .prepare(
      `INSERT INTO notifications (order_id, lead_id, broadcast_id, event, category, phone, name, payload, idem_key, status, error, created_at, send_after)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(m.order_id ?? null, m.lead_id ?? null, m.broadcast_id ?? null, m.event, category, phone, m.name ?? null, JSON.stringify(payload), m.idem, status, block, iso(), m.send_after ?? null);
  return Number(r.lastInsertRowid);
}

/** A follow-up for a lead added in the app (not store customers, who get order messages instead). */
export function queueLeadFollowup(db: Db, lead: { id: number; first_name: string; last_name?: string; phone: string | null; external_source?: string | null }, now = new Date()) {
  if (lead.external_source || !normalizeIndianPhone(lead.phone)) return;
  enqueue(db, {
    event: 'lead_followup',
    phone: lead.phone,
    name: [lead.first_name, lead.last_name].filter(Boolean).join(' '),
    idem: `lead:${lead.id}:followup`,
    automation: 'lead_followup',
    template: 'kj_lead_followup',
    params: [firstName(lead.first_name)],
    lead_id: lead.id,
    send_after: iso(new Date(now.getTime() + waSettings(db).lead_followup_hours * HOUR)),
  });
}

/** Days until a customer usually orders again: the middle gap between their orders (ms times, oldest first). */
export function reorderGap(times: number[], fallback: number) {
  // Orders a day or two apart are one purchase split up, not a habit.
  const gaps = times.slice(1).map((t, i) => (t - times[i]) / (24 * HOUR)).filter((g) => g >= 3);
  if (!gaps.length) return fallback;
  const sorted = [...gaps].sort((a, b) => a - b);
  const mid = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return Math.min(120, Math.max(10, Math.round(mid)));
}

/** Payment reminders and reorder reminders that have come due. Safe to run often. */
export function scanReminders(db: Db, now = new Date()) {
  const s = waSettings(db);
  if (automationOn(db, 'payment_reminder')) {
    const due = db
      .prepare(
        `SELECT id, number, customer_name, phone, total FROM orders
         WHERE stage = 'new' AND payment_status = 'pending' AND history_only = 0 AND phone IS NOT NULL
           AND placed_at <= ? AND placed_at >= ?`,
      )
      .all(iso(new Date(now.getTime() - s.payment_reminder_hours * HOUR)), iso(new Date(now.getTime() - 72 * HOUR))) as {
      id: number;
      number: string;
      customer_name: string;
      phone: string;
      total: number;
    }[];
    for (const o of due)
      enqueue(db, {
        event: 'payment_reminder',
        phone: o.phone,
        name: o.customer_name,
        idem: `${o.id}:payment_reminder`,
        automation: 'payment_reminder',
        template: 'kj_payment_reminder',
        params: [firstName(o.customer_name), o.number, rupees(o.total)],
        order_id: o.id,
      });
  }
  if (automationOn(db, 'reorder_reminder')) {
    // Each opted-in customer's latest real order, once they are due to run out: the usual gap
    // between their own orders (the middle one, kept between 10 and 120 days), or reorder_days for
    // someone with one order. Sent within a week of that day, once per order.
    const people = db
      .prepare(
        `SELECT c.phone, GROUP_CONCAT(o.placed_at, '|') dates FROM wa_contacts c
         JOIN orders o ON o.phone = c.phone AND o.stage != 'cancelled' AND o.payment_status NOT IN ('refunded', 'pending', 'unpaid') AND o.placed_at >= ?
         WHERE c.opt_in_at IS NOT NULL AND c.opted_out_at IS NULL AND c.marketing_opted_out_at IS NULL
         GROUP BY c.phone`,
      )
      .all(iso(new Date(now.getTime() - 400 * 24 * HOUR))) as { phone: string; dates: string }[];
    const latest = db.prepare(
      "SELECT id, customer_name, phone FROM orders WHERE phone = ? AND stage != 'cancelled' AND payment_status NOT IN ('refunded', 'pending', 'unpaid') ORDER BY placed_at DESC LIMIT 1",
    );
    const rows: { id: number; customer_name: string; phone: string }[] = [];
    for (const p of people) {
      const days = p.dates.split('|').map((d) => Date.parse(d)).sort((a, b) => a - b);
      const gap = reorderGap(days, s.reorder_days);
      const since = (now.getTime() - days[days.length - 1]) / (24 * HOUR);
      if (since < gap || since >= gap + 7) continue;
      const o = latest.get(p.phone) as { id: number; customer_name: string; phone: string } | undefined;
      if (o) rows.push(o);
    }
    for (const o of rows)
      enqueue(db, {
        event: 'reorder_reminder',
        category: 'marketing',
        phone: o.phone,
        name: o.customer_name,
        idem: `reorder:${o.id}`,
        automation: 'reorder_reminder',
        template: 'kj_reorder_reminder',
        params: [firstName(o.customer_name)],
        order_id: o.id,
      });
  }
}

// ---------- templates cache ----------

export function cachedTemplates(db: Db): WaTemplateInfo[] | null {
  const raw = getSetting(db, 'wa_templates');
  return raw ? (JSON.parse(raw) as WaTemplateInfo[]) : null;
}

export async function refreshTemplates(db: Db, transport: WaTransport) {
  try {
    const list = await transport.templates();
    setSetting(db, 'wa_templates', JSON.stringify(list));
    setSetting(db, 'wa_templates_at', iso());
    setSetting(db, 'wa_templates_error', '');
    return list;
  } catch (err) {
    setSetting(db, 'wa_templates_error', err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** Use the language the template was approved in, if it differs from the one in the payload. */
function fixLanguage(db: Db, payload: any) {
  if (payload?.type !== 'template') return payload;
  const approved = (cachedTemplates(db) ?? []).filter((t) => t.name === payload.template.name && t.status === 'approved');
  if (approved.length && !approved.some((t) => t.language === payload.template.language.code)) payload.template.language.code = approved[0].language;
  return payload;
}

// ---------- the sender ----------

let sending = false;

interface QueuedRow {
  id: number;
  event: string;
  category: WaCategory;
  phone: string | null;
  payload: string;
  attempts: number;
  created_at: string;
  order_id: number | null;
  lead_id: number | null;
}

/** Why a queued message should no longer go out, checked just before sending. */
function staleReason(db: Db, m: QueuedRow, now: Date): string | null {
  if (now.getTime() - new Date(m.created_at).getTime() > MAX_AGE_HOURS * HOUR) return 'Too old to send';
  if (!m.phone) return 'No valid Indian mobile number';
  if (m.event !== 'opt_out_reply' && m.event !== 'reply' && !m.event.startsWith('shop_')) {
    const block = blockReason(db, m.phone, m.category);
    if (block) return block;
  }
  if (m.event === 'lead_followup') {
    const lead = db.prepare('SELECT stage FROM leads WHERE id = ?').get(m.lead_id) as { stage: Stage } | undefined;
    if (!lead) return 'The lead was deleted';
    if (CLOSED_STAGES.includes(lead.stage)) return 'The lead is already won or lost';
  }
  if (m.event === 'payment_failed' || m.event === 'cart_reminder') {
    // Don't chase someone who has ordered since the reminder was prepared.
    if (db.prepare("SELECT 1 FROM orders WHERE phone = ? AND stage != 'cancelled' AND payment_status NOT IN ('unpaid', 'refunded') AND placed_at >= ? LIMIT 1").get(m.phone, new Date(Date.parse(m.created_at) - 3 * HOUR).toISOString()))
      return 'They have ordered since';
  }
  if (m.event === 'order_packing' || ['order_shipped', 'out_for_delivery', 'order_delivered', 'ndr_alert'].includes(m.event)) {
    // Checked again here: the order may have moved since the message was prepared.
    const o = db.prepare('SELECT stage, awb, phone FROM orders WHERE id = ?').get(m.order_id) as { stage: string; awb: string | null; phone: string | null } | undefined;
    if (o && m.event === 'order_packing' && o.stage !== 'packing') return 'No longer being packed';
    if (o && m.event !== 'order_packing' && (isUnshipped(o.stage) || !validAwb(o.awb, o.phone))) return 'Not shipped with a valid AWB';
  }
  if (m.event === 'payment_reminder') {
    const o = db.prepare('SELECT stage, payment_status FROM orders WHERE id = ?').get(m.order_id) as { stage: string; payment_status: string } | undefined;
    if (!o || o.stage !== 'new' || o.payment_status !== 'pending') return 'The order is no longer waiting for payment';
  }
  return null;
}

export async function sendDue(db: Db, transport: WaTransport, now = new Date(), limit = 40) {
  if (sending) return { sent: 0, failed: 0, retrying: 0, skipped: 0 };
  sending = true;
  const out = { sent: 0, failed: 0, retrying: 0, skipped: 0 };
  try {
    const rows = db
      .prepare(
        `SELECT id, event, category, phone, payload, attempts, created_at, order_id, lead_id FROM notifications
         WHERE status = 'queued' AND (send_after IS NULL OR send_after <= ?) ORDER BY id LIMIT ?`,
      )
      .all(iso(now), limit) as unknown as QueuedRow[];
    for (const m of rows) {
      const stale = staleReason(db, m, now);
      if (stale) {
        db.prepare("UPDATE notifications SET status = 'skipped', error = ? WHERE id = ?").run(stale, m.id);
        out.skipped++;
        continue;
      }
      try {
        const { _fallback, ...body } = JSON.parse(m.payload);
        const { id } = await transport.send(fixLanguage(db, body));
        db.prepare("UPDATE notifications SET status = 'sent', provider_id = ?, sent_at = ?, status_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?").run(
          id,
          iso(now),
          iso(now),
          m.id,
        );
        out.sent++;
      } catch (err) {
        const e = err instanceof WaError ? err : new WaError(err instanceof Error ? err.message : String(err), 0, null, true);
        if (e.code === 131050 && m.phone) upsertContact(db, m.phone, { marketing_opted_out_at: iso() });
        if (e.retryable && m.attempts + 1 < MAX_ATTEMPTS) {
          const wait = 5 * 2 ** m.attempts * 60_000; // 5, 10, 20, 40 minutes
          db.prepare('UPDATE notifications SET attempts = attempts + 1, error = ?, send_after = ? WHERE id = ?').run(e.message, iso(new Date(now.getTime() + wait)), m.id);
          out.retrying++;
          // A rate limit or an outage affects every message: stop this round.
          if (e.status === 429 || e.status >= 500 || e.status === 0 || e.code === 130429) break;
        } else {
          db.prepare("UPDATE notifications SET status = 'failed', attempts = attempts + 1, error = ?, status_at = ? WHERE id = ?").run(e.message, iso(now), m.id);
          out.failed++;
          sendFallback(db, m.id);
          // A bad key fails everything; stop until someone fixes it.
          if (e.status === 401 || e.code === 190) break;
        }
      }
    }
  } finally {
    sending = false;
  }
  return out;
}

/** A message Meta refused that carries a plain-text stand-in (the catalog): send the text instead. */
function sendFallback(db: Db, id: number) {
  const row = db.prepare('SELECT phone, payload FROM notifications WHERE id = ?').get(id) as { phone: string | null; payload: string | null } | undefined;
  const text = row?.payload ? (JSON.parse(row.payload) as { _fallback?: string })._fallback : null;
  if (row?.phone && text) enqueue(db, { event: 'menu_bot', phone: row.phone, idem: `fallback:${id}`, automation: null, force: true, payload: textReply(row.phone, text) });
}

// ---------- offers (broadcasts) ----------

interface AudienceRow {
  phone: string;
  name: string | null;
}

export function audienceOf(db: Db, audience: WaAudience, days: number | undefined, now = new Date()): AudienceRow[] {
  const rows = db
    .prepare(
      `SELECT c.phone,
              COALESCE((SELECT o.customer_name FROM orders o WHERE o.phone = c.phone ORDER BY o.placed_at DESC LIMIT 1), c.name) AS name,
              (SELECT MAX(o.placed_at) FROM orders o WHERE o.phone = c.phone AND o.stage != 'cancelled'
                 AND o.payment_status NOT IN ('refunded', 'pending', 'unpaid')) AS last_order
       FROM wa_contacts c
       WHERE c.opt_in_at IS NOT NULL AND c.opted_out_at IS NULL AND c.marketing_opted_out_at IS NULL`,
    )
    .all() as unknown as (AudienceRow & { last_order: string | null })[];
  if (audience === 'opted_in') return rows;
  const cutoff = iso(new Date(now.getTime() - (days ?? 60) * 24 * HOUR));
  return rows.filter((r) => r.last_order && r.last_order < cutoff);
}

export function createBroadcast(db: Db, input: WaBroadcastInput, now = new Date()): WaBroadcast {
  if (!configured()) throw new HttpError(400, 'Connect WhatsApp first: the API key is not set on the server.');
  const t = (cachedTemplates(db) ?? []).find((x) => x.name === input.template && x.language === input.language);
  if (!t || t.status !== 'approved') throw new HttpError(400, "That template isn't approved in WhatsApp. Refresh templates and pick an approved one.");
  if (t.variables !== input.params.length) throw new HttpError(400, `This template has ${t.variables} variable${t.variables === 1 ? '' : 's'}; fill in each one.`);
  if (input.params.some((p) => p.type === 'text' && !p.value.trim())) throw new HttpError(400, 'Fill in every variable.');
  const people = audienceOf(db, input.audience, input.days, now);
  if (!people.length) throw new HttpError(400, 'Nobody in this audience has agreed to offers on WhatsApp yet.');
  const r = db
    .prepare('INSERT INTO wa_broadcasts (template, language, params, audience, days, recipients, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(input.template, input.language, JSON.stringify(input.params), input.audience, input.audience === 'lapsed' ? (input.days ?? 60) : null, people.length, iso(now));
  const id = Number(r.lastInsertRowid);
  for (const p of people)
    enqueue(db, {
      event: 'broadcast',
      category: 'marketing',
      phone: p.phone,
      name: p.name,
      idem: `bc:${id}:${p.phone}`,
      automation: null,
      template: input.template,
      language: input.language,
      params: input.params.map((x) => (x.type === 'first_name' ? firstName(p.name) : x.value)),
      broadcast_id: id,
    });
  return listBroadcasts(db).find((b) => b.id === id)!;
}

export function listBroadcasts(db: Db): WaBroadcast[] {
  return db
    .prepare(
      `SELECT b.id, b.template, b.audience, b.days, b.recipients, b.created_at,
              SUM(n.status IN ('sent', 'delivered', 'read')) AS sent,
              SUM(n.status IN ('delivered', 'read')) AS delivered,
              SUM(n.status = 'read') AS read,
              SUM(n.status = 'failed') AS failed
       FROM wa_broadcasts b LEFT JOIN notifications n ON n.broadcast_id = b.id
       GROUP BY b.id ORDER BY b.id DESC LIMIT 50`,
    )
    .all()
    .map((r: any) => ({ ...r, sent: r.sent ?? 0, delivered: r.delivered ?? 0, read: r.read ?? 0, failed: r.failed ?? 0 })) as WaBroadcast[];
}

// ---------- incoming: delivery statuses, replies, opt-outs ----------

const RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3 };
const STOP_ALL = /^\s*(stop|unsubscribe|stop all)\s*[.!]*\s*$/i;
const STOP_OFFERS = /^\s*(stop promotions|stop offers)\s*[.!]*\s*$/i;
const START = /^\s*(start|unstop|subscribe)\s*[.!]*\s*$/i;

const textReply = (phone: string, body: string) => ({
  messaging_product: 'whatsapp',
  recipient_type: 'individual',
  to: phone.replace('+', ''),
  type: 'text',
  text: { body },
});

export function handleWebhook(db: Db, body: any) {
  const out = { statuses: 0, messages: 0, opt_outs: 0 };
  /** Message ids seen for the first time: Meta re-sends webhooks it thinks failed. */
  const fresh = new Set<string>();
  setSetting(db, 'wa_last_webhook_at', iso());
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field && change.field !== 'messages') continue; // echoes and history from the phone app
      const v = change?.value ?? {};
      for (const st of Array.isArray(v.statuses) ? v.statuses : []) {
        const row = db.prepare('SELECT id, status, phone FROM notifications WHERE provider_id = ?').get(String(st.id)) as
          | { id: number; status: string; phone: string | null }
          | undefined;
        if (!row) continue;
        out.statuses++;
        const at = st.timestamp ? iso(new Date(Number(st.timestamp) * 1000)) : iso();
        if (st.status === 'failed') {
          const e = st.errors?.[0] ?? {};
          const code = typeof e.code === 'number' ? e.code : null;
          if (code === 131050 && row.phone) upsertContact(db, row.phone, { marketing_opted_out_at: at });
          db.prepare("UPDATE notifications SET status = 'failed', error = ?, status_at = ? WHERE id = ?").run(
            explainError(code, [e.title, e.error_data?.details].filter(Boolean).join(': ')),
            at,
            row.id,
          );
          sendFallback(db, row.id);
        } else if ((RANK[st.status] ?? -1) > (RANK[row.status] ?? 99)) {
          db.prepare('UPDATE notifications SET status = ?, status_at = ? WHERE id = ?').run(st.status, at, row.id);
        }
      }
      const names = new Map<string, string>();
      for (const c of Array.isArray(v.contacts) ? v.contacts : []) {
        if (c?.wa_id && c.profile?.name) names.set(String(c.wa_id), String(c.profile.name));
        if (c?.user_id && c.profile?.name) names.set(String(c.user_id), String(c.profile.name));
        const p = c?.wa_id ? normalizeIndianPhone(String(c.wa_id)) : null;
        if (p && c?.user_id) rememberUserId(db, String(c.user_id), p);
      }
      for (const msg of Array.isArray(v.messages) ? v.messages : []) {
        const userId = msg.from_user_id ? String(msg.from_user_id) : null;
        let phone = msg.from ? normalizeIndianPhone(String(msg.from)) : null;
        if (phone && userId) rememberUserId(db, userId, phone);
        if (!phone && userId) phone = (db.prepare('SELECT phone FROM wa_user_ids WHERE user_id = ?').get(userId) as { phone: string } | undefined)?.phone ?? null;
        if (!phone) {
          // A username-only customer we've never seen with a number: counted so it isn't lost silently.
          setSetting(db, 'wa_unidentified_inbound', String(Number(getSetting(db, 'wa_unidentified_inbound') ?? 0) + 1));
          continue;
        }
        out.messages++;
        const at = msg.timestamp ? iso(new Date(Number(msg.timestamp) * 1000)) : iso();
        const existing = getContact(db, phone)!;
        upsertContact(db, phone, { last_inbound_at: at, name: existing.name ?? names.get(String(msg.from ?? '')) ?? (userId ? names.get(userId) : undefined) ?? null });
        if (!storeInbound(db, phone, msg, at)) continue; // already handled
        if (msg.id) fresh.add(String(msg.id));
        const text = String(msg.text?.body ?? msg.button?.text ?? msg.interactive?.button_reply?.title ?? '');
        const key = `${phone}:${msg.id ?? at}`;
        if (STOP_OFFERS.test(text)) {
          upsertContact(db, phone, { marketing_opted_out_at: at });
          out.opt_outs++;
          enqueue(db, {
            event: 'opt_out_reply',
            phone,
            idem: `optout:${key}`,
            automation: null,
            force: true,
            payload: textReply(phone, "Done. You won't get offers from Kochin Jerky Company on WhatsApp any more. Order updates will still reach you here."),
          });
        } else if (STOP_ALL.test(text)) {
          upsertContact(db, phone, { opted_out_at: at, marketing_opted_out_at: at });
          out.opt_outs++;
          enqueue(db, {
            event: 'opt_out_reply',
            phone,
            idem: `optout:${key}`,
            automation: null,
            force: true,
            payload: textReply(phone, "Done. You won't get automated messages from Kochin Jerky Company on WhatsApp any more. Reply START to undo."),
          });
        } else if (START.test(text) && (existing.opted_out_at || existing.marketing_opted_out_at)) {
          upsertContact(db, phone, { opted_out_at: null, marketing_opted_out_at: null });
        } else if (TRACKING_QUESTION.test(text) && automationOn(db, 'tracking_reply') && !botOn(db, 'whatsapp')) {
          queueTrackingReply(db, phone, key);
        }
      }
    }
  }
  return { ...out, fresh };
}

function rememberUserId(db: Db, userId: string, phone: string) {
  db.prepare('INSERT INTO wa_user_ids (user_id, phone, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET phone = excluded.phone, updated_at = excluded.updated_at').run(userId, phone, iso());
}

/** Answers a question about an order with its status and tracking, at most once every 6 hours per customer. */
function queueTrackingReply(db: Db, phone: string, key: string, now = new Date()) {
  const recent = db
    .prepare("SELECT 1 FROM notifications WHERE phone = ? AND event = 'tracking_reply' AND created_at >= ?")
    .get(phone, iso(new Date(now.getTime() - 6 * HOUR)));
  if (recent) return;
  const body = trackingReplyText(db, phone, now);
  if (!body) return;
  enqueue(db, { event: 'tracking_reply', phone, idem: `track:${key}`, automation: 'tracking_reply', payload: textReply(phone, body) });
}

export const waWebhookToken =(secret: string) => crypto.createHmac('sha256', secret).update('whatsapp-webhook').digest('base64url').slice(0, 32);

/** Mount before the app-wide JSON parser: it needs the raw body to check Meta's signature. */
export function waWebhook(db: Db, secret: string, appSecret = process.env.WHATSAPP_APP_SECRET?.trim(), after?: (body: any, fresh: Set<string>) => void) {
  const r = express.Router();
  const expected = Buffer.from(waWebhookToken(secret));
  const tokenOk = (t: unknown) => {
    const got = Buffer.from(String(t));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  };
  // Meta's one-time check when the webhook is added in the Meta app: the verify token is the same token.
  r.get('/:token', (req, res) => {
    if (tokenOk(req.params.token) && req.query['hub.mode'] === 'subscribe' && tokenOk(req.query['hub.verify_token'])) {
      res.type('text').send(String(req.query['hub.challenge'] ?? ''));
      return;
    }
    res.status(404).json({ error: 'Not found' });
  });
  r.post(
    '/:token',
    express.json({ limit: '5mb', verify: (req, _res, buf) => ((req as unknown as { rawBody: Buffer }).rawBody = buf) }),
    (req, res) => {
      if (!tokenOk(req.params.token)) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      if (appSecret) {
        const sig = String(req.headers['x-hub-signature-256'] ?? '');
        const want = `sha256=${crypto.createHmac('sha256', appSecret).update((req as unknown as { rawBody?: Buffer }).rawBody ?? '').digest('hex')}`;
        if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) {
          res.status(401).json({ error: 'Bad signature' });
          return;
        }
      }
      try {
        const { fresh, ...out } = handleWebhook(db, req.body);
        after?.(req.body, fresh); // the WhatsApp shop: carts, addresses and payments
        res.json({ ok: true, ...out });
      } catch (err) {
        console.error('WhatsApp webhook failed:', err instanceof Error ? err.message : err);
        res.json({ ok: false }); // answer 200 so the provider doesn't retry a payload we can't read
      }
    },
  );
  return r;
}

// ---------- status and lists for the app ----------

export function waStatus(db: Db, opts: { publicUrl?: string | null; secret: string; blocked: string | null }): WaStatus {
  const env = waConfigFromEnv();
  const cache = cachedTemplates(db);
  const templates: WaTemplateInfo[] = [...(cache ?? [])];
  for (const spec of WA_TEMPLATES)
    if (!templates.some((t) => t.name === spec.name))
      templates.push({ name: spec.name, language: 'en', category: spec.category, status: 'missing', body: spec.body, variables: spec.sample.length });
  const since = iso(new Date(Date.now() - 24 * HOUR));
  const count = (sql: string, ...p: string[]) => (db.prepare(sql).get(...p) as { n: number }).n;
  return {
    provider: env.provider,
    can_submit_templates: env.provider === 'meta' && !!env.cfg,
    configured: !!env.cfg,
    missing: env.missing,
    blocked: opts.blocked,
    webhook_url: opts.publicUrl ? `${opts.publicUrl.replace(/\/+$/, '')}/hooks/wa/${waWebhookToken(opts.secret)}` : null,
    last_webhook_at: getSetting(db, 'wa_last_webhook_at') || null,
    automations: Object.fromEntries(WA_AUTOMATIONS.map((a) => [a, automationOn(db, a)])) as Record<WaAutomation, boolean>,
    settings: waSettings(db),
    templates,
    templates_checked_at: getSetting(db, 'wa_templates_at') || null,
    templates_error: getSetting(db, 'wa_templates_error') || null,
    counts: {
      sent_24h: count("SELECT COUNT(*) AS n FROM notifications WHERE status IN ('sent', 'delivered', 'read') AND sent_at >= ?", since),
      failed_24h: count("SELECT COUNT(*) AS n FROM notifications WHERE status = 'failed' AND status_at >= ?", since),
      queued: count("SELECT COUNT(*) AS n FROM notifications WHERE status = 'queued'"),
      opted_in: count('SELECT COUNT(*) AS n FROM wa_contacts WHERE opt_in_at IS NOT NULL AND opted_out_at IS NULL AND marketing_opted_out_at IS NULL'),
      opted_out: count('SELECT COUNT(*) AS n FROM wa_contacts WHERE opted_out_at IS NOT NULL OR marketing_opted_out_at IS NOT NULL'),
      unread: count('SELECT COUNT(DISTINCT phone) AS n FROM wa_inbound WHERE read_at IS NULL'),
    },
  };
}

export function listMessages(db: Db, q: { status?: string; limit?: number } = {}): WaMessage[] {
  const where = q.status === 'problems' ? "WHERE n.status IN ('failed', 'skipped')" : q.status ? 'WHERE n.status = ?' : '';
  const params = q.status && q.status !== 'problems' ? [q.status] : [];
  return db
    .prepare(
      `SELECT n.id, n.event, n.category, n.phone, COALESCE(n.name, o.customer_name) AS name, n.status, n.error, n.created_at, n.sent_at,
              n.order_id, o.number AS order_number, n.lead_id
       FROM notifications n LEFT JOIN orders o ON o.id = n.order_id ${where}
       ORDER BY n.id DESC LIMIT ?`,
    )
    .all(...params, Math.min(200, q.limit ?? 100)) as unknown as WaMessage[];
}

export function listContacts(db: Db, filter: 'opted_in' | 'opted_out'): WaContact[] {
  const where =
    filter === 'opted_in'
      ? 'opt_in_at IS NOT NULL AND opted_out_at IS NULL AND marketing_opted_out_at IS NULL'
      : '(opted_out_at IS NOT NULL OR marketing_opted_out_at IS NOT NULL)';
  return db
    .prepare(`SELECT phone, name, opt_in_at, opt_in_source, opted_out_at, marketing_opted_out_at, last_inbound_at FROM wa_contacts WHERE ${where} ORDER BY updated_at DESC LIMIT 500`)
    .all() as unknown as WaContact[];
}

// ---------- inbox ----------

const MEDIA_TYPES = new Set(['image', 'document', 'audio', 'video', 'sticker']);
const MEDIA_LABEL: Record<string, string> = { image: 'Photo', document: 'Document', audio: 'Voice note', video: 'Video', sticker: 'Sticker' };

/** Keep what a customer sent, for the inbox. Each WhatsApp message id is stored once. */
/** Saves a customer message. Returns false if it was already saved (a repeated webhook). */
function storeInbound(db: Db, phone: string, msg: any, at: string): boolean {
  const type = String(msg.type ?? 'other');
  let text: string | null = null;
  let media: { id?: string; mime_type?: string; filename?: string; caption?: string } | null = null;
  if (type === 'text') text = msg.text?.body ?? '';
  else if (type === 'button') text = msg.button?.text ?? '';
  else if (type === 'interactive' && msg.interactive?.type === 'nfm_reply')
    text = `Delivery address: ${String(msg.interactive.nfm_reply?.body ?? '').replace(/\s*\n\s*/g, ', ')}`;
  else if (type === 'interactive') text = msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title ?? '';
  else if (type === 'order') {
    const items = Array.isArray(msg.order?.product_items) ? msg.order.product_items : [];
    const list = items.map((i: any) => `${Number(i.quantity) || 1}× ${String(i.product_retailer_id ?? '?')}`).join(', ');
    text = `Sent a cart: ${list || 'empty'}${msg.order?.text ? ` · "${String(msg.order.text)}"` : ''}`;
  }
  else if (type === 'reaction') text = msg.reaction?.emoji ? `Reacted ${msg.reaction.emoji}` : 'Removed a reaction';
  else if (type === 'location') {
    const l = msg.location ?? {};
    text = [l.name, l.address].filter(Boolean).join(', ') || 'Shared a location';
    if (l.latitude != null) text += ` (https://maps.google.com/?q=${l.latitude},${l.longitude})`;
  } else if (MEDIA_TYPES.has(type)) {
    media = msg[type] ?? {};
    text = media?.caption ?? null;
  } else if (type === 'contacts') text = 'Shared a contact';
  else text = 'Sent a message WhatsApp can’t show here';
  // The id of the button or list row tapped, for the chat menu.
  const payload = msg.interactive?.button_reply?.id ?? msg.interactive?.list_reply?.id ?? msg.button?.payload ?? null;
  const r = db.prepare(
    `INSERT OR IGNORE INTO wa_inbound (phone, wa_message_id, type, text, media_id, media_mime, filename, payload, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(phone, msg.id ? String(msg.id) : null, type, text, media?.id ?? null, media?.mime_type ?? null, media?.filename ?? null, payload == null ? null : String(payload), at);
  return Number(r.changes) > 0;
}

/** The text a customer sees for a message we sent. */
export function renderPayload(db: Db, raw: string): string {
  let p: any;
  try {
    p = JSON.parse(raw);
  } catch {
    return '';
  }
  if (p?.type === 'text') return String(p.text?.body ?? '');
  if (p?.type === 'interactive') return String(p.interactive?.body?.text ?? '');
  if (p?.type === 'contacts') {
    const c = p.contacts?.[0] ?? {};
    return ['Contact card: ' + String(c.name?.formatted_name ?? ''), c.phones?.[0]?.phone, c.emails?.[0]?.email].filter(Boolean).join(' · ');
  }
  if (p?.type !== 'template') return '';
  const name = String(p.template?.name ?? '');
  const params: string[] = (p.template?.components ?? []).find((c: any) => c.type === 'body')?.parameters?.map((x: any) => String(x.text ?? '')) ?? [];
  const body =
    (cachedTemplates(db) ?? []).find((t) => t.name === name && t.body)?.body ?? WA_TEMPLATES.find((t) => t.name === name)?.body ?? params.join(' · ');
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => params[Number(n) - 1] ?? '');
}

const SHOWN_OUT = "('queued', 'sent', 'delivered', 'read', 'failed')";

/** Best name for a number: latest order, then a lead with that mobile, then their WhatsApp profile name. */
function nameFor(db: Db, phone: string): { name: string; profile: string | null; lead_id: number | null } {
  const order = db.prepare('SELECT customer_name FROM orders WHERE phone = ? ORDER BY placed_at DESC LIMIT 1').get(phone) as { customer_name: string } | undefined;
  const lead = db
    .prepare("SELECT id, first_name, last_name FROM leads WHERE replace(replace(replace(phone, ' ', ''), '-', ''), '+91', '') = ? LIMIT 1")
    .get(phone.slice(3)) as { id: number; first_name: string; last_name: string } | undefined;
  const profile = (db.prepare('SELECT name FROM wa_contacts WHERE phone = ?').get(phone) as { name: string | null } | undefined)?.name ?? null;
  return {
    name: order?.customer_name || (lead ? `${lead.first_name} ${lead.last_name}`.trim() : '') || profile || phone,
    profile,
    lead_id: lead?.id ?? null,
  };
}

/** Everyone who has written to the business number, latest first. */
export function listChats(db: Db, search = ''): WaChat[] {
  const phones = db
    .prepare(
      `SELECT phone, MAX(at) AS last_at FROM (
         SELECT phone, created_at AS at FROM wa_inbound
         UNION ALL
         SELECT phone, COALESCE(sent_at, created_at) AS at FROM notifications
         WHERE phone IN (SELECT phone FROM wa_inbound) AND status IN ${SHOWN_OUT}
       ) GROUP BY phone ORDER BY last_at DESC LIMIT 300`,
    )
    .all() as { phone: string; last_at: string }[];
  const q = search.trim().toLowerCase();
  const out: WaChat[] = [];
  for (const { phone, last_at } of phones) {
    const { name } = nameFor(db, phone);
    if (q && !name.toLowerCase().includes(q) && !phone.includes(q.replace(/\D/g, '') || '~')) continue;
    const lastIn = db.prepare('SELECT type, text, created_at FROM wa_inbound WHERE phone = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(phone) as
      | { type: string; text: string | null; created_at: string }
      | undefined;
    const lastOut = db
      .prepare(`SELECT payload, COALESCE(sent_at, created_at) AS at FROM notifications WHERE phone = ? AND status IN ${SHOWN_OUT} ORDER BY at DESC, id DESC LIMIT 1`)
      .get(phone) as { payload: string; at: string } | undefined;
    const inIsLast = !!lastIn && (!lastOut || lastIn.created_at >= lastOut.at);
    const preview = inIsLast
      ? lastIn!.text || MEDIA_LABEL[lastIn!.type] || 'Message'
      : `You: ${renderPayload(db, lastOut!.payload)}`;
    out.push({
      phone,
      name,
      last_at,
      preview: preview.replace(/\s+/g, ' ').slice(0, 140),
      last_in: inIsLast,
      unread: (db.prepare('SELECT COUNT(*) AS n FROM wa_inbound WHERE phone = ? AND read_at IS NULL').get(phone) as { n: number }).n,
      needs_team: needsTeam(db, phone),
    });
  }
  return out;
}

/** The reason the reply assistant passed a chat to the team, until someone replies in it. */
export function needsTeam(db: Db, phone: string): string | null {
  const h = db
    .prepare("SELECT reason, created_at FROM wa_ai_runs WHERE phone = ? AND outcome IN ('handoff', 'error', 'capped') ORDER BY id DESC LIMIT 1")
    .get(phone) as { reason: string | null; created_at: string } | undefined;
  if (!h) return null;
  const replied = db.prepare("SELECT 1 FROM notifications WHERE phone = ? AND event = 'reply' AND created_at >= ?").get(phone, h.created_at);
  return replied ? null : h.reason || 'Needs a reply from the team';
}

export function getThread(db: Db, phoneRaw: string): WaThread | null {
  const phone = normalizeIndianPhone(phoneRaw);
  if (!phone) return null;
  const who = nameFor(db, phone);
  const contact = getContact(db, phone)!;
  const inbound = db
    .prepare('SELECT id, type, text, media_id, media_mime, filename, created_at FROM wa_inbound WHERE phone = ? ORDER BY created_at DESC, id DESC LIMIT 200')
    .all(phone) as { id: number; type: string; text: string | null; media_id: string | null; media_mime: string | null; filename: string | null; created_at: string }[];
  const outbound = db
    .prepare(
      `SELECT id, event, payload, status, error, COALESCE(sent_at, created_at) AS at FROM notifications
       WHERE phone = ? AND status IN ${SHOWN_OUT} ORDER BY at DESC, id DESC LIMIT 200`,
    )
    .all(phone) as { id: number; event: string; payload: string; status: WaMessageStatus; error: string | null; at: string }[];
  const messages: WaChatMessage[] = [
    ...inbound.map((m) => ({
      key: `in:${m.id}`,
      direction: 'in' as const,
      text: m.text ?? '',
      label: null,
      status: null,
      error: null,
      at: m.created_at,
      media: m.media_id ? { id: m.media_id, type: m.type, mime: m.media_mime, filename: m.filename } : MEDIA_TYPES.has(m.type) ? { id: '', type: m.type, mime: null, filename: null } : null,
    })),
    ...outbound.map((m) => ({
      key: `out:${m.id}`,
      direction: 'out' as const,
      text: renderPayload(db, m.payload),
      label: m.event === 'reply' ? null : (WA_EVENT_LABELS[m.event] ?? m.event),
      status: m.status,
      error: m.error,
      at: m.at,
      media: null,
    })),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.key.localeCompare(b.key)));
  const last = contact.last_inbound_at;
  return {
    phone,
    name: who.name,
    profile_name: who.profile,
    window_until: last ? iso(new Date(new Date(last).getTime() + REPLY_WINDOW_HOURS * HOUR)) : null,
    opted_out: !!contact.opted_out_at,
    orders: db
      .prepare('SELECT id, number, stage, total, placed_at FROM orders WHERE phone = ? ORDER BY placed_at DESC LIMIT 3')
      .all(phone) as WaThread['orders'],
    lead_id: who.lead_id,
    messages,
    cart: readCarts(db, 'WHERE c.phone = ?', [phone], 1)[0] ?? null,
    shop_on: getSetting(db, 'wa_shop_on') === '1',
  };
}

/** WhatsApp shop carts, newest first. */
export function readCarts(db: Db, where = '', params: (string | number)[] = [], limit = 50): WaCart[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.phone, c.status, c.lines, c.subtotal, c.shipping, c.total, c.problem, c.order_id, o.number AS order_number, c.created_at, c.paid_at
       FROM wa_carts c LEFT JOIN orders o ON o.id = c.order_id ${where} ORDER BY c.id DESC LIMIT ?`,
    )
    .all(...params, limit) as unknown as (Omit<WaCart, 'lines' | 'name'> & { lines: string })[];
  return rows.map((r) => ({ ...r, name: nameFor(db, r.phone).name, lines: JSON.parse(r.lines) as WaCart['lines'] }));
}

export function markChatRead(db: Db, phoneRaw: string) {
  const phone = normalizeIndianPhone(phoneRaw);
  if (phone) db.prepare('UPDATE wa_inbound SET read_at = ? WHERE phone = ? AND read_at IS NULL').run(iso(), phone);
}

/** A message typed by the team. Only allowed within 24 hours of the customer's last message. */
export function queueReply(db: Db, phoneRaw: string, text: string, now = new Date()): number {
  const phone = normalizeIndianPhone(phoneRaw);
  if (!phone) throw new HttpError(400, 'That is not a valid Indian mobile number.');
  if (!configured()) throw new HttpError(400, 'Connect WhatsApp first.');
  const body = text.trim();
  if (!body) throw new HttpError(400, 'Write a message first.');
  const last = getContact(db, phone)!.last_inbound_at;
  if (!last || now.getTime() - new Date(last).getTime() > REPLY_WINDOW_HOURS * HOUR)
    throw new HttpError(400, "It's been more than 24 hours since they last wrote, so WhatsApp only allows approved templates. Ask them to message you, or call them.");
  markChatRead(db, phone);
  return enqueue(db, {
    event: 'reply',
    phone,
    idem: `reply:${crypto.randomUUID()}`,
    automation: null,
    force: true,
    payload: { messaging_product: 'whatsapp', recipient_type: 'individual', to: phone.replace('+', ''), type: 'text', text: { body: body.slice(0, 4096), preview_url: true } },
  })!;
}

/** Templates the app needs that Meta doesn't have yet, submitted for approval. */
export async function submitTemplates(db: Db, transport: WaTransport) {
  const have = new Set((await refreshTemplates(db, transport)).map((t) => t.name));
  const results: { name: string; ok: boolean; error?: string }[] = [];
  for (const spec of WA_TEMPLATES) {
    if (have.has(spec.name)) continue;
    try {
      await transport.createTemplate(spec);
      results.push({ name: spec.name, ok: true });
    } catch (err) {
      results.push({ name: spec.name, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  await refreshTemplates(db, transport).catch(() => undefined);
  return results;
}

// ---------- schedule ----------

export function scheduleWhatsApp(db: Db, transport: WaTransport) {
  jobScheduled(db, 'WhatsApp sending', 1);
  const tick = async () => {
    try {
      scanReminders(db);
      await sendDue(db, transport);
      jobOk(db, 'WhatsApp sending');
    } catch (err) {
      jobFailed(db, 'WhatsApp sending', err);
      console.error('WhatsApp run failed:', err instanceof Error ? err.message : err);
    }
  };
  const templates = () => refreshTemplates(db, transport).catch((err) => console.error('WhatsApp templates:', err instanceof Error ? err.message : err));
  setTimeout(() => void templates(), 15_000).unref();
  setInterval(() => void templates(), 6 * HOUR).unref();
  setInterval(() => void tick(), 30_000).unref();
}
