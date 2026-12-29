// Segments of real buyers, messages to them by WhatsApp, email or ad lists, and an honest answer to
// "did it work": part of each segment is left out on purpose, and both groups are compared over 30 days.
import crypto from 'node:crypto';
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { allCustomers, emailKey, phoneKey, type Customer } from './customers.ts';
import { cachedTemplates, enqueue, getContact, waConfigFromEnv } from './whatsapp.ts';
import { inSendWindow, renderEmail, type EmailConfig, type Sender } from './email.ts';
import { guardSender, isSuppressed } from './suppression.ts';
import { stopMailUrl } from './recovery.ts';
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { SEGMENT_KEYS, segmentOf, type GroupResult, type SegmentCampaign, type SegmentCampaignInput, type SegmentChannel, type SegmentKey, type SegmentReport } from '../shared/segments.ts';

const DAY = 86_400_000;
const WINDOW_DAYS = 30;
/** Campaign emails a day, leaving room under Resend's limit for order and workflow emails. */
const EMAILS_PER_DAY = 40;

export const segmentOfCustomer = (c: Customer, now: Date) => segmentOf(c.orders.length, (now.getTime() - Date.parse(c.orders[c.orders.length - 1].placed_at)) / DAY);

/** Whether this person can be reached on a channel, respecting consent and opt-outs. */
function reachable(db: Db, c: Customer, channel: SegmentChannel) {
  if (channel === 'email') {
    const e = emailKey(c.email);
    return !!e && !isSuppressed(db, e) && !db.prepare('SELECT 1 FROM leads WHERE lower(email) = ? AND email_opt_out_at IS NOT NULL').get(e);
  }
  if (channel === 'whatsapp') {
    const w = c.phone ? getContact(db, c.phone) : null;
    return !!w && !!w.opt_in_at && !w.opted_out_at && !w.marketing_opted_out_at;
  }
  return !!(c.phone || c.email);
}

/** People held out of a campaign that is still being measured: nobody else messages them meanwhile. */
function heldOut(db: Db, now: Date) {
  const rows = db
    .prepare('SELECT m.phone, m.email FROM segment_members m JOIN segment_campaigns c ON c.id = m.campaign_id WHERE m.holdout = 1 AND c.created_at >= ?')
    .all(new Date(now.getTime() - WINDOW_DAYS * DAY).toISOString()) as { phone: string | null; email: string | null }[];
  const keys = new Set(rows.flatMap((r) => [phoneKey(r.phone), emailKey(r.email)]).filter(Boolean));
  return (c: { phone: string | null; email: string | null }) => keys.has(phoneKey(c.phone)) || keys.has(emailKey(c.email));
}

/** For the Meta and Google customer lists: a segment, without anyone being held back for comparison. */
export function segmentPeople(db: Db, key: SegmentKey, now = new Date()) {
  const out = heldOut(db, now);
  return allCustomers(db)
    .customers.filter((c) => segmentOfCustomer(c, now) === key && (c.phone || c.email) && !out(c))
    .map((c) => ({ email: emailKey(c.email) || null, phone: c.phone }));
}

export function startCampaign(db: Db, input: SegmentCampaignInput, now = new Date()) {
  if (input.channel === 'email') {
    if (!input.subject?.trim() || !input.body?.trim()) throw new HttpError(400, 'Write the subject and the email');
  }
  let params: NonNullable<SegmentCampaignInput['params']> = [];
  if (input.channel === 'whatsapp') {
    if (!waConfigFromEnv().cfg) throw new HttpError(400, 'Connect WhatsApp first: the API key is not set on the server.');
    const t = (cachedTemplates(db) ?? []).find((x) => x.name === input.template && x.language === input.language);
    if (!t || t.status !== 'approved' || t.category.toLowerCase() !== 'marketing') throw new HttpError(400, 'Pick an approved marketing template');
    params = input.params ?? [];
    if (t.variables !== params.length || params.some((p) => p.type === 'text' && !p.value.trim())) throw new HttpError(400, 'Fill in every variable');
  }
  const held = heldOut(db, now);
  const people = allCustomers(db).customers.filter((c) => segmentOfCustomer(c, now) === input.segment && reachable(db, c, input.channel) && !held(c));
  if (!people.length) throw new HttpError(400, 'Nobody in this segment can be reached this way');

  return transaction(db, () => {
    const id = Number(
      db
        .prepare('INSERT INTO segment_campaigns (name, segment, channel, holdout_pct, subject, body, button_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          input.name.trim(),
          input.segment,
          input.channel,
          input.holdout_pct,
          (input.channel === 'whatsapp' ? input.template : input.subject?.trim()) ?? null,
          input.body?.trim() ?? null,
          input.button_label?.trim() || null,
          now.toISOString(),
        ).lastInsertRowid,
    );
    // Chosen by a hash, so it's random but the same every time it is worked out.
    const order = [...people].sort((a, b) => hash(id, a.key).localeCompare(hash(id, b.key)));
    // Asked to compare, at least one person is left out.
    const hold = input.holdout_pct && people.length > 1 ? Math.max(1, Math.round((people.length * input.holdout_pct) / 100)) : 0;
    const add = db.prepare('INSERT INTO segment_members (campaign_id, person, name, phone, email, holdout, status) VALUES (?, ?, ?, ?, ?, ?, ?)');
    order.forEach((c, i) => {
      const holdout = i < hold;
      const status = holdout ? 'held' : input.channel === 'email' ? 'queued' : input.channel === 'ads' ? 'listed' : 'sent';
      add.run(id, c.key, c.name, c.phone, c.email, holdout ? 1 : 0, status);
      if (!holdout && input.channel === 'whatsapp')
        enqueue(db, {
          event: 'broadcast',
          category: 'marketing',
          phone: c.phone,
          name: c.name,
          idem: `seg:${id}:${c.phone}`,
          automation: null,
          template: input.template,
          language: input.language,
          params: params.map((p) => (p.type === 'first_name' ? c.name.trim().split(/\s+/)[0] || 'there' : p.value)),
        });
    });
    return id;
  });
}
const hash = (id: number, person: string) => crypto.createHash('sha256').update(`${id}:${person}`).digest('hex');

export async function sendCampaignEmails(db: Db, cfg: EmailConfig, sender: Sender, secret: string, now = new Date()) {
  if (!inSendWindow(cfg, now)) return 0;
  const today = (db.prepare("SELECT COUNT(*) n FROM segment_members m JOIN segment_campaigns c ON c.id = m.campaign_id WHERE c.channel = 'email' AND m.sent_at >= ?").get(new Date(now.getTime() - DAY).toISOString()) as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT m.campaign_id, m.person, m.name, m.email, c.subject, c.body, c.button_label FROM segment_members m JOIN segment_campaigns c ON c.id = m.campaign_id
       WHERE m.status = 'queued' ORDER BY c.id LIMIT ?`,
    )
    .all(Math.max(0, Math.min(10, EMAILS_PER_DAY - today))) as { campaign_id: number; person: string; name: string; email: string; subject: string; body: string; button_label: string | null }[];
  const send = guardSender(db, sender);
  const mark = db.prepare('UPDATE segment_members SET status = ?, sent_at = ? WHERE campaign_id = ? AND person = ?');
  let sent = 0;
  for (const m of rows) {
    const stop = stopMailUrl(cfg.publicUrl, m.email.toLowerCase(), secret);
    const msg = renderEmail(cfg, { subject: m.subject, body: m.body, buttonLabel: m.button_label, firstName: m.name.trim().split(/\s+/)[0] || 'there', buttonUrl: cfg.shopUrl, unsubscribeUrl: stop });
    try {
      await send({ to: m.email, subject: msg.subject, html: msg.html, text: msg.text, headers: { 'List-Unsubscribe': `<${stop}>` }, idempotencyKey: `segment:${m.campaign_id}:${m.person}` });
      mark.run('sent', now.toISOString(), m.campaign_id, m.person);
      sent++;
    } catch (err) {
      mark.run('failed', now.toISOString(), m.campaign_id, m.person);
      console.error('Segment email failed:', err instanceof Error ? err.message : err);
    }
  }
  return sent;
}

/** Two-proportion z-test; small groups are called too small rather than guessed at. */
export function verdict(a: GroupResult, b: GroupResult): SegmentCampaign['verdict'] {
  if (!b.people) return 'no_holdout';
  if (a.people < 30 || b.people < 30 || a.ordered + b.ordered < 10) return 'too_small';
  const p = (a.ordered + b.ordered) / (a.people + b.people);
  const se = Math.sqrt(p * (1 - p) * (1 / a.people + 1 / b.people));
  if (!se) return 'no_difference';
  const z = (a.ordered / a.people - b.ordered / b.people) / se;
  return Math.abs(z) < 1.96 ? 'no_difference' : z > 0 ? 'better' : 'worse';
}

export function segmentReport(db: Db, now = new Date()): SegmentReport {
  const { customers, rows } = allCustomers(db);
  const segments = SEGMENT_KEYS.map((key) => {
    const people = customers.filter((c) => segmentOfCustomer(c, now) === key);
    return {
      key,
      customers: people.length,
      revenue: Math.round(people.reduce((s, c) => s + c.orders.reduce((a, o) => a + o.revenue, 0), 0)),
      whatsapp: people.filter((c) => reachable(db, c, 'whatsapp')).length,
      email: people.filter((c) => reachable(db, c, 'email')).length,
    };
  });

  const campaigns = db.prepare('SELECT * FROM segment_campaigns ORDER BY id DESC LIMIT 50').all() as {
    id: number;
    name: string;
    segment: SegmentKey;
    channel: SegmentChannel;
    holdout_pct: number;
    created_at: string;
  }[];
  const members = db.prepare('SELECT phone, email, holdout, status FROM segment_members WHERE campaign_id = ?');
  return {
    segments,
    campaigns: campaigns.map((c) => {
      const all = members.all(c.id) as { phone: string | null; email: string | null; holdout: number; status: string }[];
      const from = c.created_at;
      const to = new Date(Date.parse(from) + WINDOW_DAYS * DAY).toISOString();
      const inWindow = rows.filter((o) => o.placed_at > from && o.placed_at <= to);
      const group = (holdout: number): GroupResult => {
        const list = all.filter((m) => m.holdout === holdout);
        let ordered = 0;
        let value = 0;
        for (const m of list) {
          const theirs = inWindow.filter((o) => (m.phone && phoneKey(o.phone) === phoneKey(m.phone)) || (m.email && emailKey(o.email) === emailKey(m.email)));
          if (theirs.length) ordered++;
          value += theirs.reduce((s, o) => s + o.profit + o.ads, 0);
        }
        return { people: list.length, ordered, ordered_pct: list.length ? Math.round((ordered / list.length) * 1000) / 10 : 0, value_per_person: list.length ? Math.round((value / list.length) * 100) / 100 : 0 };
      };
      const messaged = group(0);
      const held = group(1);
      // WhatsApp delivery is tracked by the message queue; email and ad lists on the member rows.
      const states =
        c.channel === 'whatsapp'
          ? (db.prepare('SELECT status FROM notifications WHERE idem_key LIKE ?').all(`seg:${c.id}:%`) as { status: string }[])
          : all;
      const count = (...s: string[]) => states.filter((m) => s.includes(m.status)).length;
      return {
        ...c,
        sent: count('sent', 'delivered', 'read', 'listed'),
        waiting: count('queued'),
        failed: count('failed', 'skipped'),
        days: Math.min(WINDOW_DAYS, Math.floor((now.getTime() - Date.parse(from)) / DAY)),
        messaged,
        held_out: held,
        verdict: verdict(messaged, held),
      };
    }),
  };
}

export function scheduleSegments(db: Db, deps: { email: EmailConfig; sender: Sender; secret: string }) {
  jobScheduled(db, 'Segment emails', 10);
  const run = async () => {
    try {
      await sendCampaignEmails(db, deps.email, deps.sender, deps.secret);
      jobOk(db, 'Segment emails');
    } catch (err) {
      jobFailed(db, 'Segment emails', err);
      console.error('Segment emails failed:', err instanceof Error ? err.message : err);
    }
  };
  setTimeout(() => void run(), 3 * 60_000).unref();
  setInterval(() => void run(), 10 * 60_000).unref();
}
