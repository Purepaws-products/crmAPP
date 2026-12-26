// The connected Gmail account: sends outreach emails from it, reads the replies, and puts meetings
// in its Google Calendar with a Meet link.
//
// Setup (once): in Google Cloud, an OAuth client of type "Web application" with the redirect URI
// shown on the Prospects → Setup tab, the Gmail API and Google Calendar API switched on, and the
// server variables GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET. Then "Connect Gmail".
// The refresh token is kept in the database, encrypted with the session secret.
import crypto from 'node:crypto';
import { getSetting, setSetting, type Db } from './db.ts';
import { authConfigFromEnv } from './auth.ts';

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'openid',
  'email',
];

export interface GmailConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function gmailConfigFromEnv(env: NodeJS.ProcessEnv = process.env): { cfg: GmailConfig | null; missing: string[]; redirect: string | null } {
  const base = env.PUBLIC_URL?.trim().replace(/\/+$/, '') || null;
  const redirect = base ? `${base}/api/outreach/gmail/callback` : null;
  const id = env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '';
  const secret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || '';
  const missing = [
    !id && 'GOOGLE_OAUTH_CLIENT_ID',
    !secret && 'GOOGLE_OAUTH_CLIENT_SECRET',
    !base && 'PUBLIC_URL',
  ].filter(Boolean) as string[];
  if (missing.length) return { cfg: null, missing, redirect };
  return { cfg: { clientId: id, clientSecret: secret, redirectUri: redirect! }, missing, redirect };
}

// ---------- the stored token ----------

const key = () => crypto.createHash('sha256').update(`${authConfigFromEnv().secret}:gmail`).digest();
function seal(text: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const out = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), out].map((b) => b.toString('base64url')).join('.');
}
function open(sealed: string) {
  const [iv, tag, data] = sealed.split('.').map((s) => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

export function gmailAccount(db: Db): { email: string; refresh: string } | null {
  const raw = getSetting(db, 'gmail_auth');
  if (!raw) return null;
  try {
    return JSON.parse(open(raw));
  } catch {
    return null; // the session secret changed: connect again
  }
}
export const gmailError = (db: Db) => getSetting(db, 'gmail_error') || null;
export const disconnectGmail = (db: Db) => (setSetting(db, 'gmail_auth', ''), setSetting(db, 'gmail_error', ''));

export function authUrl(db: Db, cfg: GmailConfig) {
  const state = crypto.randomBytes(16).toString('base64url');
  setSetting(db, 'gmail_oauth_state', JSON.stringify({ state, at: Date.now() }));
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

export async function finishConnect(db: Db, cfg: GmailConfig, code: string, state: string, f: typeof fetch = fetch) {
  const saved = JSON.parse(getSetting(db, 'gmail_oauth_state') || '{}') as { state?: string; at?: number };
  if (!saved.state || saved.state !== state || Date.now() - (saved.at ?? 0) > 15 * 60_000) throw new Error('The sign-in link expired. Press Connect Gmail again.');
  setSetting(db, 'gmail_oauth_state', '');
  const res = await f('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, grant_type: 'authorization_code' }),
  });
  const t = (await res.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; expires_in?: number; error_description?: string; scope?: string };
  if (!res.ok || !t.refresh_token || !t.access_token) throw new Error(`Google refused the sign-in: ${t.error_description ?? `HTTP ${res.status}`}`);
  const missing = ['gmail.send', 'gmail.readonly', 'calendar.events'].filter((s) => !(t.scope ?? '').includes(s));
  if (missing.length) throw new Error(`Tick every box on Google's screen (missing: ${missing.join(', ')}). Press Connect Gmail again.`);
  const who = await f('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { Authorization: `Bearer ${t.access_token}` } });
  const email = ((await who.json().catch(() => ({}))) as { emailAddress?: string }).emailAddress;
  if (!email) throw new Error("Couldn't read the Gmail address");
  setSetting(db, 'gmail_auth', seal(JSON.stringify({ email, refresh: t.refresh_token })));
  setSetting(db, 'gmail_error', '');
  cache = { token: t.access_token, until: Date.now() + ((t.expires_in ?? 3600) - 120) * 1000 };
  return email;
}

// ---------- the API ----------

export interface GmailMessage {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  messageId: string | null;
  date: string;
  text: string;
  labels: string[];
}

export interface GmailApi {
  me: string;
  send(raw: string, threadId?: string | null): Promise<{ id: string; threadId: string }>;
  message(id: string): Promise<GmailMessage>;
  thread(threadId: string): Promise<GmailMessage[]>;
  busy(fromIso: string, toIso: string): Promise<{ start: string; end: string }[]>;
  createEvent(e: { summary: string; description: string; start: string; end: string; attendee: string }): Promise<{ id: string; link: string | null }>;
}

let cache: { token: string; until: number } | null = null;

async function accessToken(db: Db, cfg: GmailConfig, f: typeof fetch) {
  if (cache && cache.until > Date.now()) return cache.token;
  const acc = gmailAccount(db);
  if (!acc) throw new Error('Gmail is not connected');
  const res = await f('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token: acc.refresh, client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'refresh_token' }),
  });
  const t = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !t.access_token) {
    const msg = t.error === 'invalid_grant' ? 'Google signed the app out of Gmail. Press Connect Gmail again on Prospects → Setup.' : `Gmail sign-in failed: ${t.error_description ?? `HTTP ${res.status}`}`;
    setSetting(db, 'gmail_error', msg);
    throw new Error(msg);
  }
  cache = { token: t.access_token, until: Date.now() + ((t.expires_in ?? 3600) - 120) * 1000 };
  return cache.token;
}

const header = (m: any, name: string) => (m.payload?.headers ?? []).find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
const b64 = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

function textOf(part: any): string {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return b64(part.body.data);
  for (const p of part.parts ?? []) {
    const t = textOf(p);
    if (t) return t;
  }
  if (part.mimeType === 'text/html' && part.body?.data)
    return b64(part.body.data).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ');
  return '';
}

const toMessage = (m: any): GmailMessage => ({
  id: m.id,
  threadId: m.threadId,
  from: header(m, 'From'),
  to: header(m, 'To'),
  subject: header(m, 'Subject'),
  messageId: header(m, 'Message-ID') || header(m, 'Message-Id') || null,
  date: new Date(Number(m.internalDate) || Date.now()).toISOString(),
  text: textOf(m.payload).trim(),
  labels: m.labelIds ?? [],
});

/** The live Gmail and Calendar API for the connected account, or null when not connected. */
export function httpGmail(db: Db, cfg: GmailConfig | null, f: typeof fetch = fetch): GmailApi | null {
  const acc = gmailAccount(db);
  if (!cfg || !acc) return null;
  const call = async (url: string, init: RequestInit = {}) => {
    const token = await accessToken(db, cfg, f);
    const res = await f(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => null)) as any;
    if (!res.ok) throw new Error(`Google: ${body?.error?.message ?? `HTTP ${res.status}`}`);
    return body;
  };
  const G = 'https://gmail.googleapis.com/gmail/v1/users/me';
  return {
    me: acc.email,
    send: async (raw, threadId) => {
      const b = await call(`${G}/messages/send`, { method: 'POST', body: JSON.stringify({ raw: Buffer.from(raw).toString('base64url'), ...(threadId ? { threadId } : {}) }) });
      return { id: b.id, threadId: b.threadId };
    },
    message: async (id) => toMessage(await call(`${G}/messages/${id}?format=full`)),
    thread: async (id) => ((await call(`${G}/threads/${id}?format=full`)).messages ?? []).map(toMessage),
    busy: async (from, to) => {
      const b = await call('https://www.googleapis.com/calendar/v3/freeBusy', { method: 'POST', body: JSON.stringify({ timeMin: from, timeMax: to, timeZone: 'Asia/Kolkata', items: [{ id: 'primary' }] }) });
      return b.calendars?.primary?.busy ?? [];
    },
    createEvent: async (e) => {
      const b = await call('https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all', {
        method: 'POST',
        body: JSON.stringify({
          summary: e.summary,
          description: e.description,
          start: { dateTime: e.start, timeZone: 'Asia/Kolkata' },
          end: { dateTime: e.end, timeZone: 'Asia/Kolkata' },
          attendees: [{ email: e.attendee }],
          conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } },
        }),
      });
      return { id: b.id, link: b.hangoutLink ?? b.htmlLink ?? null };
    },
  };
}

/** A plain-text email, as Gmail wants it (RFC 2822). */
export function rawEmail(m: { from: string; to: string; subject: string; text: string; inReplyTo?: string | null; unsubscribe?: string | null }) {
  const enc = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);
  const lines = [
    `From: ${m.from}`,
    `To: ${m.to}`,
    `Subject: ${enc(m.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`, `References: ${m.inReplyTo}`] : []),
    ...(m.unsubscribe ? [`List-Unsubscribe: <mailto:${m.unsubscribe}?subject=unsubscribe>`] : []),
  ];
  return `${lines.join('\r\n')}\r\n\r\n${Buffer.from(m.text).toString('base64').replace(/.{76}/g, '$&\r\n')}`;
}
