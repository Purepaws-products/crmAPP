// Customer lists for Google ads (Customer Match): the same three lists as Meta (all, repeat and
// lapsed buyers), so Search and YouTube ads can bid more for past customers or win old ones back.
// Emails and phone numbers are normalised and hashed (SHA-256) here: Google only receives hashes.
// Each send replaces the list's members (remove all, then add) in one offline data job.
import crypto from 'node:crypto';
import { getSetting, setSetting, type Db } from './db.ts';
import type { GoogleAdsConfig, GoogleMutate, GooglePost } from './google-ads.ts';
import { audienceMembers } from './meta-audiences.ts';
import { AUDIENCE_KEYS, AUDIENCE_LABELS, type AudienceKey, type AudienceStatus } from '../shared/marketing.ts';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const BATCH = 10_000;

/** Google's format: lower-case email (gmail without dots); phone in E.164 (+91…). */
export function googleIdentifiers(p: { email: string | null; phone: string | null }) {
  const ids: Record<string, string>[] = [];
  let email = p.email?.trim().toLowerCase();
  if (email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    const [user, domain] = email.split('@');
    if (domain === 'gmail.com' || domain === 'googlemail.com') email = `${user.split('+')[0].replace(/\./g, '')}@${domain}`;
    ids.push({ hashedEmail: sha(email) });
  }
  let digits = p.phone?.replace(/\D/g, '') ?? '';
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  if (digits.length >= 11 && digits.length <= 15) ids.push({ hashedPhoneNumber: sha(`+${digits}`) });
  return ids;
}

function stored(db: Db): Partial<Record<AudienceKey, { id: string; sent: number; at: string }>> {
  try {
    return JSON.parse(getSetting(db, 'google_audiences') || '{}');
  } catch {
    return {};
  }
}

export function googleAudienceStatus(db: Db, today?: string): AudienceStatus[] {
  const s = stored(db);
  return AUDIENCE_KEYS.map((key) => ({
    key,
    label: AUDIENCE_LABELS[key],
    people: audienceMembers(db, key, today).length,
    audience_id: s[key]?.id ?? null,
    sent: s[key]?.sent ?? null,
    sent_at: s[key]?.at ?? null,
    lookalike_id: null,
  }));
}

/** Makes the Customer Match list the first time, then replaces its members with the list as it is now. */
export async function sendGoogleAudience(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, post: GooglePost, key: AudienceKey, now = new Date()) {
  const people = audienceMembers(db, key, now.toISOString().slice(0, 10))
    .map(googleIdentifiers)
    .filter((ids) => ids.length);
  if (!people.length) throw new Error('Nobody on this list yet.');
  const all = stored(db);
  let id = all[key]?.id;
  const c = `customers/${cfg.customerId}`;
  if (!id) {
    const [made] = await mutate([
      {
        userListOperation: {
          create: {
            name: `Kochin Jerky CRM: ${AUDIENCE_LABELS[key]}`,
            description: 'Customers from the Kochin Jerky CRM, refreshed by the CRM. Do not edit by hand.',
            membershipLifeSpan: 540,
            crmBasedUserList: { uploadKeyType: 'CONTACT_INFO', dataSourceType: 'FIRST_PARTY' },
          },
        },
      },
    ]);
    id = String((made?.userListResult as { resourceName?: string } | undefined)?.resourceName ?? '').split('/').pop() || '';
    if (!id) throw new Error('Google made no list.');
    all[key] = { id, sent: 0, at: now.toISOString() };
    setSetting(db, 'google_audiences', JSON.stringify(all));
  }
  const job = await post(`${c}/offlineUserDataJobs:create`, {
    job: { type: 'CUSTOMER_MATCH_USER_LIST', customerMatchUserListMetadata: { userList: `${c}/userLists/${id}` } },
  });
  const jobName = String(job.resourceName ?? '');
  if (!jobName) throw new Error('Google started no upload.');
  // Replace: the first operation empties the list, the rest add everyone again.
  const ops: Record<string, unknown>[] = [{ removeAll: true }, ...people.map((userIdentifiers) => ({ create: { userIdentifiers } }))];
  for (let i = 0; i < ops.length; i += BATCH) await post(`${jobName}:addOperations`, { operations: ops.slice(i, i + BATCH), enablePartialFailure: true });
  await post(`${jobName}:run`, {});
  all[key] = { id, sent: people.length, at: now.toISOString() };
  setSetting(db, 'google_audiences', JSON.stringify(all));
  return { id, sent: people.length };
}

/** Weekly: refreshes the lists already sent once (sending the first time is the owner's choice). */
export async function refreshGoogleAudiences(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, post: GooglePost, now = new Date()) {
  const last = getSetting(db, 'google_audiences_refreshed');
  if (last && now.getTime() - Date.parse(last) < 7 * 86_400_000) return 0;
  const s = stored(db);
  let n = 0;
  for (const key of AUDIENCE_KEYS) {
    if (!s[key]?.id) continue;
    try {
      await sendGoogleAudience(db, cfg, mutate, post, key, now);
      n++;
    } catch (err) {
      console.error(`Google list "${AUDIENCE_LABELS[key]}" refresh failed:`, err instanceof Error ? err.message : err);
    }
  }
  setSetting(db, 'google_audiences_refreshed', now.toISOString());
  return n;
}
