// Outreach to shops and businesses from the connected Gmail: a short email sequence, the replies
// read back, sorted by Claude with a drafted answer for the owner to approve, and meetings booked
// in Google Calendar.
//
// Rules that keep it safe for a small sender:
//  - Weekdays and Saturday, inside the sending hours (India time), at most `daily_limit` a day and
//    one email every 2 minutes.
//  - Any reply stops the sequence (except an out-of-office). "Stop" / "unsubscribe" adds the address
//    to the opt-out list for good. Bounces stop it too.
//  - Every email says how to opt out. Nothing Claude writes is sent without the owner pressing Send.
import { z } from 'zod';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { addActivity } from './repository.ts';
import { rawEmail, type GmailApi, type GmailMessage } from './gmail.ts';
import type { ContentCaller } from './content-ai.ts';
import { REPLY_KINDS, type OutreachCampaign, type OutreachReply, type OutreachSettings, type OutreachStep, type ReplyKind } from '../shared/prospects.ts';

const iso = (d = new Date()) => d.toISOString();
const DAY = 86_400_000;
const IST = 330 * 60_000;

const DEFAULT_SETTINGS: OutreachSettings = {
  sender_name: 'Kochin Jerky Company',
  signature: 'Kochin Jerky Company\nKochi, Kerala\nkochinjerkycompany.com',
  facts: '',
  daily_limit: 40,
  start_hour: 10,
  end_hour: 18,
  meeting_minutes: 30,
};

export function outreachSettings(db: Db): OutreachSettings {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(getSetting(db, 'outreach_settings') || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
export function saveOutreachSettings(db: Db, s: Partial<OutreachSettings>) {
  const next = { ...outreachSettings(db), ...s };
  if (next.start_hour >= next.end_hour) throw new HttpError(400, 'The sending hours must start before they end');
  setSetting(db, 'outreach_settings', JSON.stringify(next));
  return next;
}

// ---------- campaigns ----------

export const DEFAULT_STEPS: OutreachStep[] = [
  {
    day: 0,
    subject: 'Meat jerky for {business}',
    body:
      "Hello {business} team,\n\nI'm writing from Kochin Jerky Company in Kochi, Kerala. We make meat jerky (beef and chicken) in several flavours, packed as ready-to-eat snacks.\n\nWe think it would suit your shelves{city_part}, and we'd be glad to send a few sample packs and our trade price list. Would that be useful? Just reply with the right person or address to send them to.\n\nThank you,\n{sender}",
  },
  {
    day: 4,
    subject: 'Re: Meat jerky for {business}',
    body: "Hello again,\n\nJust following up on my note about stocking Kochin Jerky at {business}. Happy to send samples and the trade price list, or to have a short call if that's easier.\n\nThank you,\n{sender}",
  },
  {
    day: 10,
    subject: 'Re: Meat jerky for {business}',
    body: "Hello,\n\nI won't keep writing, so this is my last note for now. If high-protein meat snacks could work for {business} later on, reply any time and we'll send samples.\n\nBest wishes,\n{sender}",
  },
];

function campaignRow(db: Db, id: number) {
  const r = db.prepare('SELECT * FROM outreach_campaigns WHERE id = ?').get(id) as { id: number; name: string; steps: string; status: 'active' | 'paused' } | undefined;
  if (!r) throw new HttpError(404, 'Campaign not found');
  return { ...r, steps: JSON.parse(r.steps) as OutreachStep[] };
}

export function listCampaigns(db: Db): OutreachCampaign[] {
  if (!db.prepare('SELECT 1 FROM outreach_campaigns LIMIT 1').get())
    db.prepare("INSERT INTO outreach_campaigns (name, steps, status, created_at, updated_at) VALUES ('Shops: samples and price list', ?, 'active', ?, ?)").run(JSON.stringify(DEFAULT_STEPS), iso(), iso());
  return (db.prepare('SELECT * FROM outreach_campaigns ORDER BY id').all() as { id: number; name: string; steps: string; status: 'active' | 'paused' }[]).map((c) => {
    const n = db
      .prepare("SELECT COUNT(*) enrolled, SUM(status = 'active') active, SUM(status IN ('replied')) replied FROM outreach_enrollments WHERE campaign_id = ?")
      .get(c.id) as { enrolled: number; active: number | null; replied: number | null };
    return { id: c.id, name: c.name, steps: JSON.parse(c.steps), status: c.status, enrolled: n.enrolled, active: n.active ?? 0, replied: n.replied ?? 0 };
  });
}

export function saveCampaign(db: Db, input: { name: string; steps: OutreachStep[]; status: 'active' | 'paused' }, id?: number) {
  if (!input.steps.length) throw new HttpError(400, 'Add at least one email');
  const steps = [...input.steps].sort((a, b) => a.day - b.day);
  if (steps[0].day !== 0) throw new HttpError(400, 'The first email goes on day 0');
  for (const s of steps) if (!s.body.includes('{sender}')) throw new HttpError(400, 'Keep {sender} in each email: it becomes your name');
  if (id) {
    campaignRow(db, id);
    db.prepare('UPDATE outreach_campaigns SET name = ?, steps = ?, status = ?, updated_at = ? WHERE id = ?').run(input.name, JSON.stringify(steps), input.status, iso(), id);
    return id;
  }
  return Number(db.prepare('INSERT INTO outreach_campaigns (name, steps, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(input.name, JSON.stringify(steps), input.status, iso(), iso()).lastInsertRowid);
}

const optedOut = (db: Db, email: string) => !!db.prepare('SELECT 1 FROM outreach_optouts WHERE email = ?').get(email.toLowerCase());

/** Starts the sequence for leads that have an email. Returns how many were added and why others weren't. */
export function enrollLeads(db: Db, campaignId: number, leadIds: number[], now = new Date()) {
  campaignRow(db, campaignId);
  const skipped: string[] = [];
  let added = 0;
  transaction(db, () => {
    for (const id of leadIds) {
      const l = db.prepare('SELECT id, company, email, stage FROM leads WHERE id = ?').get(id) as { id: number; company: string; email: string; stage: string } | undefined;
      if (!l) continue;
      const email = (l.email ?? '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) (skipped.push(`${l.company}: no email`), 0);
      else if (optedOut(db, email)) skipped.push(`${l.company}: asked not to be emailed`);
      else if (['won', 'lost'].includes(l.stage)) skipped.push(`${l.company}: already ${l.stage}`);
      else if (db.prepare("SELECT 1 FROM outreach_enrollments WHERE lead_id = ? AND status = 'active'").get(id)) skipped.push(`${l.company}: already in a sequence`);
      else {
        const r = db
          .prepare("INSERT OR IGNORE INTO outreach_enrollments (campaign_id, lead_id, email, step, next_at, status, started_at, updated_at) VALUES (?, ?, ?, 0, ?, 'active', ?, ?)")
          .run(campaignId, id, email, iso(now), iso(now), iso(now));
        if (r.changes) added++;
        else skipped.push(`${l.company}: was in this campaign before`);
      }
    }
  });
  return { added, skipped };
}

export function stopEnrollment(db: Db, leadId: number, status = 'stopped') {
  db.prepare("UPDATE outreach_enrollments SET status = ?, updated_at = ? WHERE lead_id = ? AND status = 'active'").run(status, iso(), leadId);
}

// ---------- sending ----------

function fill(text: string, v: Record<string, string>) {
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));
}

const optOutLine = "\n\n--\nIf you'd rather not hear from us, reply \"stop\" and we won't email again.";

function inHours(s: OutreachSettings, now: Date) {
  const t = new Date(now.getTime() + IST);
  const h = t.getUTCHours() + t.getUTCMinutes() / 60;
  return t.getUTCDay() !== 0 && h >= s.start_hour && h < s.end_hour;
}

export const sentToday = (db: Db, now = new Date()) => {
  const start = new Date(Math.floor((now.getTime() + IST) / DAY) * DAY - IST);
  return (db.prepare("SELECT COUNT(*) n FROM outreach_messages WHERE direction = 'out' AND at >= ?").get(iso(start)) as { n: number }).n;
};

/** Sends due sequence emails (a few per run). */
export async function sendDue(db: Db, gmail: GmailApi, now = new Date()) {
  const s = outreachSettings(db);
  if (!inHours(s, now)) return 0;
  const last = db.prepare("SELECT MAX(at) at FROM outreach_messages WHERE direction = 'out'").get() as { at: string | null };
  if (last.at && now.getTime() - Date.parse(last.at) < 2 * 60_000) return 0;
  if (sentToday(db, now) >= s.daily_limit) return 0;
  const due = db
    .prepare(
      `SELECT e.*, l.company, l.notes, c.steps, c.status cstatus FROM outreach_enrollments e JOIN leads l ON l.id = e.lead_id JOIN outreach_campaigns c ON c.id = e.campaign_id
       WHERE e.status = 'active' AND e.next_at <= ? AND c.status = 'active' ORDER BY e.next_at LIMIT 1`,
    )
    .all(iso(now)) as any[];
  let sent = 0;
  for (const e of due) {
    const steps = JSON.parse(e.steps) as OutreachStep[];
    const step = steps[e.step];
    if (!step || optedOut(db, e.email)) {
      db.prepare("UPDATE outreach_enrollments SET status = ?, updated_at = ? WHERE id = ?").run(step ? 'unsubscribed' : 'done', iso(now), e.id);
      continue;
    }
    const prospect = db.prepare('SELECT city FROM prospects WHERE lead_id = ?').get(e.lead_id) as { city: string | null } | undefined;
    const vars = { business: e.company, city: prospect?.city ?? '', city_part: prospect?.city ? ` in ${prospect.city}` : '', sender: `${s.signature}` };
    const subject = e.step > 0 && e.first_subject ? `Re: ${e.first_subject.replace(/^re:\s*/i, '')}` : fill(step.subject, vars);
    const text = fill(step.body, vars) + optOutLine;
    try {
      const r = await gmail.send(rawEmail({ from: `${s.sender_name} <${gmail.me}>`, to: e.email, subject, text, inReplyTo: e.last_msg_id, unsubscribe: gmail.me }), e.thread_id);
      const msg = await gmail.message(r.id).catch(() => null);
      const next = steps[e.step + 1];
      db.prepare(
        `UPDATE outreach_enrollments SET step = step + 1, thread_id = ?, first_subject = COALESCE(first_subject, ?), last_msg_id = COALESCE(?, last_msg_id),
           next_at = ?, status = ?, updated_at = ? WHERE id = ?`,
      ).run(r.threadId, subject, msg?.messageId ?? null, next ? iso(new Date(Date.parse(e.started_at) + next.day * DAY)) : null, next ? 'active' : 'done', iso(now), e.id);
      db.prepare("INSERT OR IGNORE INTO outreach_messages (enrollment_id, lead_id, direction, gmail_id, thread_id, rfc_id, from_addr, subject, body, at) VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?)").run(
        e.id, e.lead_id, r.id, r.threadId, msg?.messageId ?? null, gmail.me, subject, text, iso(now),
      );
      if (e.step === 0) db.prepare("UPDATE leads SET stage = 'contacted', stage_changed_at = ?, updated_at = ? WHERE id = ? AND stage = 'new'").run(iso(now), iso(now), e.lead_id);
      addActivity(db, e.lead_id, 'email', `Outreach email ${e.step + 1} sent: ${subject}`);
      sent++;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      console.error(`Outreach email to ${e.company} failed: ${m}`);
      db.prepare('UPDATE outreach_enrollments SET next_at = ?, updated_at = ? WHERE id = ?').run(iso(new Date(now.getTime() + 3 * 3_600_000)), iso(now), e.id);
    }
  }
  return sent;
}

// ---------- replies ----------

const addressOf = (from: string) => (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
/** The new part of a reply, without the quoted email below it. */
export function freshText(text: string) {
  const cut = text.search(/\n\s*(On .{5,120} wrote:|-{2,}\s*Original Message|From: .+\n(Sent|Date): )/i);
  return (cut > 0 ? text.slice(0, cut) : text)
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join('\n')
    .trim()
    .slice(0, 4000);
}

const STAGE_FOR: Partial<Record<ReplyKind, string>> = { interested: 'qualified', prices: 'qualified', samples: 'qualified', meeting: 'qualified', not_interested: 'lost', unsubscribe: 'lost' };

const answerSchema = z.object({
  kind: z.enum(REPLY_KINDS),
  summary: z.string(),
  reply: z.string().nullable(),
});

/** Free meeting times on the next working days, 30 minutes, inside 10:00–17:00 India time. */
export async function freeSlots(gmail: GmailApi, minutes: number, now = new Date(), count = 3) {
  const from = new Date(now.getTime() + DAY);
  const to = new Date(now.getTime() + 8 * DAY);
  const busy = (await gmail.busy(iso(from), iso(to)).catch(() => [])).map((b) => [Date.parse(b.start), Date.parse(b.end)]);
  const out: string[] = [];
  for (let d = 1; d <= 8 && out.length < count; d++) {
    const dayStartIst = Math.floor((now.getTime() + IST) / DAY) * DAY + d * DAY; // midnight IST as if UTC
    const weekday = new Date(dayStartIst).getUTCDay();
    if (weekday === 0) continue;
    for (const hour of [11, 15, 12, 16]) {
      const start = dayStartIst + hour * 3_600_000 - IST;
      const end = start + minutes * 60_000;
      if (busy.some(([a, b]) => start < b && end > a)) continue;
      out.push(new Date(start).toISOString());
      break; // one a day, so the times are spread out
    }
  }
  return out;
}

export const slotText = (isoTime: string) =>
  new Date(isoTime).toLocaleString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST';

async function understand(db: Db, caller: ContentCaller | null, company: string, ours: string, theirs: string, slots: string[]) {
  const t = theirs.toLowerCase();
  // Plain cases without Claude.
  if (/^(stop|unsubscribe|remove me|please remove)\b/.test(t)) return { kind: 'unsubscribe' as ReplyKind, summary: 'Asked us to stop emailing', reply: null };
  if (/\b(out of (the )?office|on leave|on vacation|auto-?reply|automatic reply)\b/.test(t) && theirs.length < 800) return { kind: 'out_of_office' as ReplyKind, summary: 'Automatic out-of-office reply', reply: null };
  if (!caller) return { kind: 'other' as ReplyKind, summary: theirs.slice(0, 160), reply: null };
  const s = outreachSettings(db);
  const products = (db.prepare("SELECT name, pack_grams, sale_price FROM items WHERE stage = 'finished' AND active = 1 AND sale_price > 0 ORDER BY name").all() as { name: string; pack_grams: number | null; sale_price: number }[])
    .map((p) => `- ${p.name}${p.pack_grams ? ` (${p.pack_grams} g)` : ''}: MRP ₹${p.sale_price}`)
    .join('\n');
  const system = `You handle replies to Kochin Jerky Company's wholesale outreach emails to shops, supermarkets and gyms.
Sort the reply into one kind: interested, prices (asks for prices or margins), samples, meeting (asks for a call or visit), not_now, not_interested, unsubscribe, out_of_office, bounce, other.
Write a short summary (one line) and, unless the kind is not_interested, unsubscribe, out_of_office or bounce, a reply for the owner to approve: warm, plain, under 120 words, signed with the signature.
Use only the facts given. Never invent trade prices, margins, minimum orders, delivery times, certifications or health claims, and never say "no preservatives". If they ask for something not in the facts, say we'll send it and leave a line in square brackets for the owner, like [add trade price list].
When they want to talk, offer the meeting times given (India time). Retail MRPs may be mentioned as MRP only.`;
  const user = `Shop: ${company}
Our facts:
${s.facts || '(none written yet)'}
Products (MRP):
${products || '(none)'}
Meeting times we can offer: ${slots.map(slotText).join('; ') || 'none known; ask what suits them'}
Signature:
${s.signature}

Our last email:
${ours.slice(0, 1500)}

Their reply:
${theirs}`;
  return caller(system, user, answerSchema);
}

/** Reads new replies in the outreach threads (a few threads per run). */
export async function readReplies(db: Db, gmail: GmailApi, caller: ContentCaller | null, now = new Date()) {
  const threads = db
    .prepare(
      `SELECT e.id, e.lead_id, e.thread_id, e.email, e.status, l.company FROM outreach_enrollments e JOIN leads l ON l.id = e.lead_id
       WHERE e.thread_id IS NOT NULL AND e.status IN ('active', 'done', 'replied') AND e.updated_at >= ?
       ORDER BY COALESCE(e.checked_at, '') LIMIT 15`,
    )
    .all(iso(new Date(now.getTime() - 45 * DAY))) as { id: number; lead_id: number; thread_id: string; email: string; status: string; company: string }[];
  let n = 0;
  for (const th of threads) {
    db.prepare('UPDATE outreach_enrollments SET checked_at = ? WHERE id = ?').run(iso(now), th.id);
    let msgs: GmailMessage[];
    try {
      msgs = await gmail.thread(th.thread_id);
    } catch (err) {
      console.error(`Outreach: reading the thread with ${th.company} failed: ${err instanceof Error ? err.message : err}`);
      continue;
    }
    for (const m of msgs) {
      const from = addressOf(m.from);
      if (from === gmail.me.toLowerCase() || db.prepare('SELECT 1 FROM outreach_messages WHERE gmail_id = ?').get(m.id)) continue;
      const bounce = /mailer-daemon|postmaster/i.test(from) || /delivery status notification|undeliverable|address not found/i.test(m.subject);
      const body = freshText(m.text);
      const ours = (db.prepare("SELECT body FROM outreach_messages WHERE lead_id = ? AND direction = 'out' ORDER BY at DESC LIMIT 1").get(th.lead_id) as { body: string } | undefined)?.body ?? '';
      const slots = bounce ? [] : await freeSlots(gmail, outreachSettings(db).meeting_minutes, now);
      const a = bounce ? { kind: 'bounce' as ReplyKind, summary: 'The email bounced: the address may be wrong', reply: null } : await understand(db, caller, th.company, ours, body, slots).catch((err) => {
        console.error(`Outreach: Claude couldn't read the reply from ${th.company}: ${err instanceof Error ? err.message : err}`);
        return { kind: 'other' as ReplyKind, summary: body.slice(0, 160), reply: null };
      });
      transaction(db, () => {
        db.prepare(
          `INSERT OR IGNORE INTO outreach_messages (enrollment_id, lead_id, direction, gmail_id, thread_id, rfc_id, from_addr, subject, body, at, kind, summary, draft, draft_status, slots)
           VALUES (?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(th.id, th.lead_id, m.id, m.threadId, m.messageId, from, m.subject, body, m.date, a.kind, a.summary, a.reply, a.reply ? 'pending' : 'none', JSON.stringify(a.kind === 'meeting' || a.kind === 'interested' ? slots : []));
        if (a.kind === 'out_of_office') {
          db.prepare("UPDATE outreach_enrollments SET next_at = ? WHERE id = ? AND status = 'active'").run(iso(new Date(now.getTime() + 5 * DAY)), th.id);
        } else {
          const status = a.kind === 'bounce' ? 'bounced' : a.kind === 'unsubscribe' ? 'unsubscribed' : 'replied';
          db.prepare('UPDATE outreach_enrollments SET status = ?, last_msg_id = COALESCE(?, last_msg_id), updated_at = ? WHERE id = ?').run(status, m.messageId, iso(now), th.id);
          if (a.kind === 'unsubscribe') db.prepare('INSERT OR IGNORE INTO outreach_optouts (email, reason, at) VALUES (?, ?, ?)').run(th.email, 'Asked to stop', iso(now));
          const stage = STAGE_FOR[a.kind];
          if (stage) db.prepare("UPDATE leads SET stage = ?, stage_changed_at = ?, updated_at = ?, closed_at = CASE WHEN ? = 'lost' THEN ? ELSE closed_at END WHERE id = ? AND stage NOT IN ('won', 'proposal', 'negotiation')").run(stage, iso(now), iso(now), stage, iso(now), th.lead_id);
        }
        addActivity(db, th.lead_id, 'email', `Reply: ${a.summary}`);
      });
      n++;
    }
  }
  return n;
}

export function listReplies(db: Db, onlyWaiting = false): OutreachReply[] {
  return (
    db
      .prepare(
        `SELECT m.id, m.lead_id, l.company, l.email, l.stage, m.subject, m.body, m.at, m.kind, m.summary, m.draft, m.draft_status, m.slots
         FROM outreach_messages m JOIN leads l ON l.id = m.lead_id WHERE m.direction = 'in' ${onlyWaiting ? "AND m.draft_status = 'pending'" : ''}
         ORDER BY m.at DESC LIMIT 200`,
      )
      .all() as any[]
  ).map((r) => ({ ...r, slots: r.slots ? JSON.parse(r.slots) : [] }));
}

/** The owner approved (and maybe edited) a drafted answer: send it in the same thread. */
export async function sendDraft(db: Db, gmail: GmailApi, replyId: number, text: string, now = new Date()) {
  const r = db.prepare("SELECT m.*, l.company FROM outreach_messages m JOIN leads l ON l.id = m.lead_id WHERE m.id = ? AND m.direction = 'in'").get(replyId) as any;
  if (!r) throw new HttpError(404, 'Reply not found');
  if (r.draft_status === 'sent') throw new HttpError(409, 'Already answered');
  if (/\[[^\]]{3,}\]/.test(text)) throw new HttpError(400, 'Fill in or remove the parts in [square brackets] first');
  const s = outreachSettings(db);
  const subject = r.subject?.toLowerCase().startsWith('re:') ? r.subject : `Re: ${r.subject ?? ''}`;
  const sent = await gmail.send(rawEmail({ from: `${s.sender_name} <${gmail.me}>`, to: r.from_addr, subject, text, inReplyTo: r.rfc_id }), r.thread_id);
  db.prepare("UPDATE outreach_messages SET draft = ?, draft_status = 'sent' WHERE id = ?").run(text, replyId);
  db.prepare("INSERT OR IGNORE INTO outreach_messages (enrollment_id, lead_id, direction, gmail_id, thread_id, from_addr, subject, body, at) VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?)").run(
    r.enrollment_id, r.lead_id, sent.id, sent.threadId, gmail.me, subject, text, iso(now),
  );
  if (r.enrollment_id) db.prepare("UPDATE outreach_enrollments SET status = 'replied', updated_at = ? WHERE id = ?").run(iso(now), r.enrollment_id);
  addActivity(db, r.lead_id, 'email', `Answered ${r.company}: ${subject}`);
}

export const dismissDraft = (db: Db, replyId: number) => db.prepare("UPDATE outreach_messages SET draft_status = 'dismissed' WHERE id = ? AND draft_status = 'pending'").run(replyId);

/** Books a meeting in Google Calendar with a Meet link; Google emails the invite. */
export async function bookMeeting(db: Db, gmail: GmailApi, leadId: number, start: string, now = new Date()) {
  const l = db.prepare('SELECT id, company, email FROM leads WHERE id = ?').get(leadId) as { id: number; company: string; email: string } | undefined;
  if (!l) throw new HttpError(404, 'Lead not found');
  const to = (db.prepare("SELECT from_addr FROM outreach_messages WHERE lead_id = ? AND direction = 'in' ORDER BY at DESC LIMIT 1").get(leadId) as { from_addr: string } | undefined)?.from_addr ?? l.email;
  if (!to) throw new HttpError(400, 'This lead has no email for the invite');
  const t = Date.parse(start);
  if (!Number.isFinite(t) || t < now.getTime()) throw new HttpError(400, 'Pick a time in the future');
  const minutes = outreachSettings(db).meeting_minutes;
  const ev = await gmail.createEvent({
    summary: `Kochin Jerky × ${l.company}`,
    description: 'A short call about stocking Kochin Jerky. Booked from the Kochin Jerky CRM.',
    start: iso(new Date(t)),
    end: iso(new Date(t + minutes * 60_000)),
    attendee: to,
  });
  db.prepare('INSERT INTO outreach_meetings (lead_id, event_id, start_at, minutes, link, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(leadId, ev.id, iso(new Date(t)), minutes, ev.link, iso(now));
  db.prepare("UPDATE leads SET stage = 'proposal', stage_changed_at = ?, updated_at = ? WHERE id = ? AND stage IN ('new', 'contacted', 'qualified')").run(iso(now), iso(now), leadId);
  addActivity(db, leadId, 'meeting', `Meeting booked for ${slotText(iso(new Date(t)))}${ev.link ? ` · ${ev.link}` : ''}`);
  return ev;
}

export const listMeetings = (db: Db, now = new Date()) =>
  db
    .prepare('SELECT m.*, l.company FROM outreach_meetings m JOIN leads l ON l.id = m.lead_id WHERE m.start_at >= ? ORDER BY m.start_at LIMIT 50')
    .all(iso(new Date(now.getTime() - DAY)));

let running = false;
/** One run: send what is due, then read replies. */
export async function runOutreach(db: Db, gmail: GmailApi | null, caller: ContentCaller | null, now = new Date()) {
  if (!gmail || running) return { sent: 0, replies: 0 };
  running = true;
  try {
    const sent = await sendDue(db, gmail, now);
    const replies = await readReplies(db, gmail, caller, now);
    return { sent, replies };
  } finally {
    running = false;
  }
}
