// Customer lists for Meta ads: past buyers, repeat buyers and lapsed buyers from the CRM's orders,
// uploaded as Custom Audiences, so ads can reach people like your buyers (a lookalike) or win old
// customers back. Emails and phone numbers are hashed (SHA-256) here: Meta only ever receives the
// hashes, matches them to accounts and doesn't keep the list.
import crypto from 'node:crypto';
import { getSetting, setSetting, type Db } from './db.ts';
import type { MetaAdsConfig, MetaPost } from './meta-ads.ts';
import { AUDIENCE_KEYS, AUDIENCE_LABELS, type AudienceKey, type AudienceStatus } from '../shared/marketing.ts';
import { segmentPeople } from './segments.ts';
import type { SegmentKey } from '../shared/segments.ts';

/** Orders that count as sales (all channels). */
const SOLD = "payment_status IN ('paid', 'cod', 'credit') AND stage != 'cancelled'";

interface Person {
  email: string | null;
  phone: string | null;
}

/** The people on one list, one per customer (matched by email, else phone). */
export function audienceMembers(db: Db, key: AudienceKey, today = new Date().toISOString().slice(0, 10)): Person[] {
  if (key.startsWith('seg_')) return segmentPeople(db, key.slice(4) as SegmentKey, new Date(`${today}T23:59:59Z`));
  const rows = db
    .prepare(
      `SELECT LOWER(TRIM(email)) email, phone, COUNT(*) n, MAX(date(placed_at, '+330 minutes')) last
       FROM orders WHERE ${SOLD} AND (NULLIF(TRIM(email), '') IS NOT NULL OR phone IS NOT NULL)
       GROUP BY COALESCE(NULLIF(LOWER(TRIM(email)), ''), phone)`,
    )
    .all() as { email: string | null; phone: string | null; n: number; last: string }[];
  const cut = new Date(Date.parse(`${today}T00:00:00Z`) - 90 * 86_400_000).toISOString().slice(0, 10);
  const keep = rows.filter((r) => (key === 'all_buyers' ? true : key === 'repeat_buyers' ? r.n >= 2 : r.last < cut));
  return keep.map((r) => ({ email: r.email || null, phone: r.phone }));
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Meta's matching format: lower-case email; phone as digits with the country code. */
export function hashPerson(p: Person): [string, string] {
  const email = p.email?.trim().toLowerCase();
  const phone = p.phone?.replace(/\D/g, '');
  return [email && email.includes('@') ? sha(email) : '', phone && phone.length >= 11 ? sha(phone) : ''];
}

function stored(db: Db): Partial<Record<AudienceKey, { id: string; sent: number; at: string }>> {
  try {
    return JSON.parse(getSetting(db, 'meta_audiences') || '{}');
  } catch {
    return {};
  }
}

export function audienceStatus(db: Db, today?: string): AudienceStatus[] {
  const s = stored(db);
  let lookalike: { id: string; at: string } | null = null;
  try {
    lookalike = JSON.parse(getSetting(db, 'meta_lookalike') || 'null');
  } catch {
    lookalike = null;
  }
  return AUDIENCE_KEYS.map((key) => ({
    key,
    label: AUDIENCE_LABELS[key],
    people: audienceMembers(db, key, today).length,
    audience_id: s[key]?.id ?? null,
    sent: s[key]?.sent ?? null,
    sent_at: s[key]?.at ?? null,
    lookalike_id: key === 'all_buyers' ? (lookalike?.id ?? null) : null,
  }));
}

const BATCH = 10_000;

/** Creates the audience the first time, then replaces its members with the list as it is now. */
export async function sendAudience(db: Db, cfg: MetaAdsConfig, post: MetaPost, key: AudienceKey, now = new Date()) {
  const members = audienceMembers(db, key, now.toISOString().slice(0, 10)).map(hashPerson).filter(([e, p]) => e || p);
  if (!members.length) throw new Error('Nobody on this list yet.');
  const all = stored(db);
  let id = all[key]?.id;
  if (!id) {
    const made = (await post(`${cfg.accountId}/customaudiences`, {
      name: `Kochin Jerky CRM: ${AUDIENCE_LABELS[key]}`,
      subtype: 'CUSTOM',
      description: 'Customers from the Kochin Jerky CRM, refreshed by the CRM. Do not edit by hand.',
      customer_file_source: 'USER_PROVIDED_ONLY',
    })) as { id: string };
    id = made.id;
    all[key] = { id, sent: 0, at: now.toISOString() };
    setSetting(db, 'meta_audiences', JSON.stringify(all));
  }
  // Replace in one session: Meta swaps the old members for these once the last batch arrives.
  const session = { session_id: Math.floor(now.getTime() / 1000), estimated_num_total: members.length };
  for (let i = 0, seq = 1; i < members.length; i += BATCH, seq++) {
    await post(`${id}/usersreplace`, {
      payload: { schema: ['EMAIL', 'PHONE'], data: members.slice(i, i + BATCH) },
      session: { ...session, batch_seq: seq, last_batch_flag: i + BATCH >= members.length },
    });
  }
  all[key] = { id, sent: members.length, at: now.toISOString() };
  setSetting(db, 'meta_audiences', JSON.stringify(all));
  return { id, sent: members.length };
}

/** A 1% India lookalike of all buyers: the people on Facebook and Instagram most like them. */
export async function createLookalike(db: Db, cfg: MetaAdsConfig, post: MetaPost, now = new Date()) {
  const source = stored(db).all_buyers?.id;
  if (!source) throw new Error('Send "All buyers" to Meta first.');
  const made = (await post(`${cfg.accountId}/customaudiences`, {
    name: 'Kochin Jerky CRM: people like our buyers (1% India)',
    subtype: 'LOOKALIKE',
    origin_audience_id: source,
    lookalike_spec: JSON.stringify({ type: 'similarity', ratio: 0.01, country: 'IN' }),
  })) as { id: string };
  setSetting(db, 'meta_lookalike', JSON.stringify({ id: made.id, at: now.toISOString() }));
  return made.id;
}

/** Weekly: refreshes the lists already sent once (sending the first time is the owner's choice). */
export async function refreshAudiences(db: Db, cfg: MetaAdsConfig, post: MetaPost, now = new Date()) {
  const last = getSetting(db, 'meta_audiences_refreshed');
  if (last && now.getTime() - Date.parse(last) < 7 * 86_400_000) return 0;
  const s = stored(db);
  let n = 0;
  for (const key of AUDIENCE_KEYS) {
    if (!s[key]?.id) continue;
    try {
      await sendAudience(db, cfg, post, key, now);
      n++;
    } catch (err) {
      console.error(`Meta audience "${AUDIENCE_LABELS[key]}" refresh failed:`, err instanceof Error ? err.message : err);
    }
  }
  setSetting(db, 'meta_audiences_refreshed', now.toISOString());
  return n;
}

