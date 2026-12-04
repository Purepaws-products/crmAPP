// Outgoing email: configuration, the Resend client, the branded template and unsubscribe links.
import crypto from 'node:crypto';

export const DEFAULT_BRAND = 'Kochin Jerky Co.';
export const DEFAULT_ADDRESS = 'Kochin Jerky (OPC) Pvt. Ltd., Kakkanad, Kochi, Kerala 682037, India';

export interface EmailConfig {
  apiKey: string;
  /** Verified sender, e.g. "Kochin Jerky Co. <hello@kochinjerkycompany.com>". */
  from: string;
  replyTo?: string;
  /** Public address of this CRM, used for unsubscribe links. */
  publicUrl: string;
  /** Where email buttons point, e.g. the online store. */
  shopUrl: string;
  /** Most workflow emails sent in any 24 hours (Resend's free plan allows 100 a day). */
  dailyLimit: number;
  /** Emails go out only between these hours, in `timezone`. */
  timezone: string;
  sendHours: [number, number];
  /** Postal address in the footer, as marketing email rules expect. */
  address: string;
  brand: string;
  /** Pause between sends, to stay under Resend's rate limit. */
  pauseMs: number;
}

export function emailConfigFromEnv(): EmailConfig | null {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  const publicUrl = process.env.PUBLIC_URL?.replace(/\/+$/, '');
  if (!apiKey || !from || !publicUrl) return null;
  const [start, end] = (process.env.EMAIL_SEND_HOURS || '9-19').split('-').map(Number);
  return {
    apiKey,
    from,
    replyTo: process.env.EMAIL_REPLY_TO || undefined,
    publicUrl,
    shopUrl: process.env.SHOP_URL || process.env.WOO_URL || publicUrl,
    dailyLimit: Math.max(1, Number(process.env.EMAIL_DAILY_LIMIT) || 90),
    timezone: process.env.EMAIL_TIMEZONE || 'Asia/Kolkata',
    sendHours: [Number.isFinite(start) ? start : 9, Number.isFinite(end) ? end : 19],
    address: process.env.EMAIL_ADDRESS || DEFAULT_ADDRESS,
    brand: process.env.EMAIL_BRAND || DEFAULT_BRAND,
    pauseMs: 600,
  };
}

/** Which of the email settings are missing, for the setup message in the app. */
export function missingEmailSettings() {
  return ['RESEND_API_KEY', 'EMAIL_FROM', 'PUBLIC_URL'].filter((k) => !process.env[k]);
}

// ---------- sending ----------

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  /** Resend drops a repeat of the same key within 24 hours, so a retry can never send twice. */
  idempotencyKey?: string;
  /** Files to attach; content is base64. */
  attachments?: { filename: string; content: string }[];
}

export class SendError extends Error {
  /** True when retrying later may work (rate limit, outage). False when this address/message is the problem. */
  retryable: boolean;
  /** True when the account or sender setup is wrong, so nothing can be sent until it is fixed. */
  config: boolean;
  constructor(message: string, retryable: boolean, config = false) {
    super(message);
    this.retryable = retryable;
    this.config = config;
  }
}

export type Sender = (msg: OutgoingEmail) => Promise<{ id: string }>;

export function resendSender(cfg: Pick<EmailConfig, 'apiKey' | 'from' | 'replyTo'>): Sender {
  return async (msg) => {
    let res: Response;
    try {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.apiKey}`,
          'content-type': 'application/json',
          ...(msg.idempotencyKey ? { 'idempotency-key': msg.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          from: cfg.from,
          to: [msg.to],
          subject: msg.subject,
          html: msg.html,
          text: msg.text,
          headers: msg.headers,
          ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
          ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}),
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new SendError(`Couldn't reach Resend: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
    if (res.ok && body.id) return { id: body.id };
    const message = body.message || `Resend returned ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new SendError(message, true, true);
    if (res.status === 429 || res.status >= 500) throw new SendError(message, true);
    throw new SendError(message, false);
  };
}

// ---------- unsubscribe links ----------

const sig = (leadId: number, secret: string) =>
  crypto.createHmac('sha256', secret).update(`unsubscribe:${leadId}`).digest('base64url').slice(0, 32);

export const unsubscribeToken = (leadId: number, secret: string) => `${leadId}.${sig(leadId, secret)}`;

export function verifyUnsubscribeToken(token: unknown, secret: string): number | null {
  if (typeof token !== 'string') return null;
  const [id, given] = token.split('.');
  const leadId = Number(id);
  if (!Number.isInteger(leadId) || leadId <= 0 || !given) return null;
  const expected = sig(leadId, secret);
  if (given.length !== expected.length) return null;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected)) ? leadId : null;
}

// ---------- template ----------

export interface TemplateInput {
  subject: string;
  body: string;
  buttonLabel: string | null;
  firstName: string;
  /** Button link, already carrying tracking parameters. */
  buttonUrl: string;
  unsubscribeUrl: string;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Fills {{first_name}} and {{shop_url}}. Unknown placeholders are left as typed so mistakes are visible in previews. */
export function fillVariables(text: string, vars: { firstName: string; shopUrl: string }) {
  return text
    .replace(/\{\{\s*first_name\s*\}\}/gi, vars.firstName)
    .replace(/\{\{\s*shop_url\s*\}\}/gi, vars.shopUrl);
}

/** A friendly first name, or "there" ("Hi there") when the store didn't give us one. */
export function greetingName(first: string | null | undefined) {
  const f = (first ?? '').trim();
  if (!f || f === '(unknown)' || f.includes('@')) return 'there';
  return f.charAt(0).toUpperCase() + f.slice(1);
}

export function withTracking(url: string, campaign: string) {
  try {
    const u = new URL(url);
    u.searchParams.set('utm_source', 'crm');
    u.searchParams.set('utm_medium', 'email');
    u.searchParams.set('utm_campaign', campaign);
    return u.toString();
  } catch {
    return url;
  }
}

/** Builds the HTML and plain-text versions of one email in the brand's look: white card, black header, one red button. */
export function renderEmail(cfg: Pick<EmailConfig, 'brand' | 'address' | 'shopUrl'>, t: TemplateInput) {
  const vars = { firstName: t.firstName, shopUrl: t.buttonUrl };
  const subject = fillVariables(t.subject, vars).replace(/\s+/g, ' ').trim();
  const body = fillVariables(t.body, vars).replace(/\r\n/g, '\n').trim();
  const paragraphs = body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  // A closing like "Warm regards,\nThe team" goes below the button, where a sign-off belongs.
  const last = paragraphs.at(-1) ?? '';
  const signOff = t.buttonLabel && paragraphs.length > 1 && /^[^\n]{1,40},\n[^\n]{1,60}$/.test(last) ? paragraphs.pop()! : null;

  const red = '#b9121b';
  const font = "'Helvetica Neue', Helvetica, Arial, sans-serif";
  const para = (p: string) =>
    `<p style="margin:0 0 16px;font:400 16px/26px ${font};color:#262626;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`;
  const htmlParagraphs = paragraphs.map(para).join('');
  const button = t.buttonLabel
    ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 8px;"><tr><td style="border-radius:8px;background:${red};">
<a href="${escapeHtml(t.buttonUrl)}" style="display:inline-block;padding:13px 24px;font:600 15px/20px ${font};color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(t.buttonLabel)}</a>
</td></tr></table>`
    : '';

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(paragraphs[1] ?? paragraphs[0] ?? '').slice(0, 140)}</span>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f4f4f5;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;">
<tr><td style="background:#141414;padding:20px 32px;">
<a href="${escapeHtml(cfg.shopUrl)}" style="font:600 20px/24px ${font};letter-spacing:0.02em;color:#ffffff;text-decoration:none;">${escapeHtml(cfg.brand)}</a>
</td></tr>
<tr><td style="padding:32px 32px 16px;">${htmlParagraphs}${button}${signOff ? `<div style="height:16px;"></div>${para(signOff)}` : ''}</td></tr>
<tr><td style="padding:16px 32px 28px;border-top:1px solid #ededed;font:400 12px/18px ${font};color:#737373;">
${escapeHtml(cfg.address)}<br>
You're getting this because you've shopped with or contacted ${escapeHtml(cfg.brand.replace(/\.$/, ''))}.
<a href="${escapeHtml(t.unsubscribeUrl)}" style="color:#737373;text-decoration:underline;">Unsubscribe</a>
</td></tr>
</table></td></tr></table>
</body></html>`;

  const text = [
    ...paragraphs,
    ...(t.buttonLabel ? [`${t.buttonLabel}: ${t.buttonUrl}`] : []),
    ...(signOff ? [signOff] : []),
    '--',
    cfg.address,
    `Unsubscribe: ${t.unsubscribeUrl}`,
  ].join('\n\n');

  return { subject, html, text };
}

/** Is `now` inside the sending window? Returns the local hour too, for messages. */
export function inSendWindow(cfg: Pick<EmailConfig, 'timezone' | 'sendHours'>, now: Date) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: cfg.timezone }).format(now),
  );
  const [start, end] = cfg.sendHours;
  return hour >= start && hour < end;
}
