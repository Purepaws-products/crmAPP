// Finding businesses to sell to: supermarkets, convenience stores, imported-food shops, gyms, or any
// search, in a city anywhere in the world.
//
// Sources: Google Places (best coverage, with phone, website and rating; needs GOOGLE_PLACES_API_KEY,
// billed by Google after a free monthly allowance) and OpenStreetMap (free; Nominatim finds the
// place, Overpass the shops). A background job reads each shop's own website (home and contact
// pages) for a public contact email. Each one gets a fit score; "Add to leads" makes a lead.
import dns from 'node:dns/promises';
import net from 'node:net';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { addActivity, createLead } from './repository.ts';
import { PROSPECT_CATEGORIES, type Prospect, type ProspectCategory, type ProspectSearchInput } from '../shared/prospects.ts';

const iso = (d = new Date()) => d.toISOString();
const UA = 'KochinCRM/1.0 (business prospecting)';

export interface FoundPlace {
  source: 'google' | 'osm';
  ext_id: string;
  name: string;
  address: string | null;
  city: string | null;
  country: string | null;
  phone: string | null;
  website: string | null;
  email: string | null;
  rating: number | null;
  reviews: number | null;
  lat: number | null;
  lng: number | null;
}

export type Fetcher = typeof fetch;

/** What each category searches for. */
const GOOGLE_QUERY: Record<ProspectCategory, string> = {
  supermarket: 'supermarket',
  convenience: 'convenience store',
  imported: 'imported food store',
  gym: 'gym',
  custom: '',
};
const OSM_FILTER: Record<ProspectCategory, string[]> = {
  supermarket: ['["shop"="supermarket"]'],
  convenience: ['["shop"="convenience"]', '["shop"="kiosk"]'],
  imported: ['["shop"="deli"]', '["shop"="confectionery"]', '["shop"="frozen_food"]', '["shop"="health_food"]'],
  gym: ['["leisure"="fitness_centre"]', '["amenity"="gym"]'],
  custom: [],
};

export const placesKey = () => process.env.GOOGLE_PLACES_API_KEY?.trim() || null;

// ---------- Google Places (New) ----------

/** Google's error, turned into what to change in Google Cloud. */
export function placesErrorText(status: number, body: any): string {
  const raw = String(body?.error?.message ?? `HTTP ${status}`);
  const reasons: string[] = (body?.error?.details ?? []).map((d: any) => String(d?.reason ?? '')).filter(Boolean);
  const has = (r: string) => reasons.includes(r) || raw.toUpperCase().includes(r);
  let fix = '';
  if (has('SERVICE_DISABLED') || /has not been used|is disabled/i.test(raw))
    fix = 'Turn on "Places API (New)" in the Google Cloud project that owns this key (APIs & Services → Library). The older "Places API" is a different one.';
  else if (has('API_KEY_INVALID') || /api key not valid/i.test(raw)) fix = 'The key is wrong. Copy it again from Google Cloud → Credentials into GOOGLE_PLACES_API_KEY.';
  else if (has('API_KEY_HTTP_REFERRER_BLOCKED') || /referer/i.test(raw)) fix = 'The key only allows websites. Edit the key → Application restrictions → None.';
  else if (has('API_KEY_IP_ADDRESS_BLOCKED') || has('API_KEY_ANDROID_APP_BLOCKED') || has('API_KEY_IOS_APP_BLOCKED') || /client application/i.test(raw))
    fix = 'The key is locked to certain apps or IP addresses. Edit the key → Application restrictions → None.';
  else if (has('API_KEY_SERVICE_BLOCKED') || /requests to this api .* are blocked/i.test(raw))
    fix = 'The key is restricted to other APIs. Edit the key → API restrictions → tick "Places API (New)".';
  else if (has('BILLING_DISABLED') || /billing/i.test(raw)) fix = 'Billing is off. Link a billing account to the project (Google Cloud → Billing).';
  else if (status === 429 || has('RATE_LIMIT_EXCEEDED') || /quota/i.test(raw)) fix = 'The daily quota is used up. Try later or raise the quota in Google Cloud.';
  return `Google Places: ${fix || raw}${fix ? ` (Google said: ${raw.slice(0, 160)})` : ''}`;
}

/** Keeps the last Google answer so Setup can show it. */
export function notePlaces(db: Db, error: string | null) {
  setSetting(db, 'places_check', JSON.stringify({ error, at: new Date().toISOString() }));
  if (error) console.error(error);
}
export function placesCheck(db: Db): { error: string | null; at: string | null } {
  try {
    const v = JSON.parse(getSetting(db, 'places_check') || 'null');
    return { error: v?.error ?? null, at: v?.at ?? null };
  } catch {
    return { error: null, at: null };
  }
}

/** One tiny search (ids only, the cheapest kind) to see if the key works. */
export async function checkPlacesKey(db: Db, key: string, f: Fetcher = fetch): Promise<string | null> {
  let error: string | null = null;
  try {
    const res = await f('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.id' },
      body: JSON.stringify({ textQuery: 'supermarket in Kochi', pageSize: 1 }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) error = placesErrorText(res.status, await res.json().catch(() => null));
  } catch (err) {
    error = `Google Places: ${err instanceof Error ? err.message : String(err)}`;
  }
  notePlaces(db, error);
  if (!error) console.log('Google Places key works.');
  return error;
}

const FIELDS = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.addressComponents',
  'places.nationalPhoneNumber',
  'places.internationalPhoneNumber',
  'places.websiteUri',
  'places.rating',
  'places.userRatingCount',
  'places.location',
  'places.businessStatus',
  'nextPageToken',
].join(',');

export async function googleSearch(key: string, query: string, max: number, f: Fetcher = fetch): Promise<FoundPlace[]> {
  const out: FoundPlace[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 3 && out.length < max; page++) {
    const res = await f('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': FIELDS },
      body: JSON.stringify({ textQuery: query, pageSize: 20, ...(pageToken ? { pageToken } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => null)) as any;
    if (!res.ok) throw new HttpError(502, placesErrorText(res.status, body));
    for (const p of body?.places ?? []) {
      if (p.businessStatus && p.businessStatus !== 'OPERATIONAL') continue;
      const comp = (type: string) => (p.addressComponents ?? []).find((c: any) => (c.types ?? []).includes(type))?.longText ?? null;
      out.push({
        source: 'google',
        ext_id: String(p.id),
        name: p.displayName?.text ?? 'Unnamed',
        address: p.formattedAddress ?? null,
        city: comp('locality') ?? comp('administrative_area_level_3') ?? comp('administrative_area_level_2'),
        country: comp('country'),
        phone: p.internationalPhoneNumber ?? p.nationalPhoneNumber ?? null,
        website: p.websiteUri ?? null,
        email: null,
        rating: typeof p.rating === 'number' ? p.rating : null,
        reviews: typeof p.userRatingCount === 'number' ? p.userRatingCount : null,
        lat: p.location?.latitude ?? null,
        lng: p.location?.longitude ?? null,
      });
    }
    pageToken = body?.nextPageToken;
    if (!pageToken) break;
  }
  return out.slice(0, max);
}

// ---------- OpenStreetMap ----------

export async function osmSearch(category: ProspectCategory, place: string, max: number, f: Fetcher = fetch): Promise<FoundPlace[]> {
  const filters = OSM_FILTER[category];
  if (!filters.length) return [];
  const geo = await f(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(place)}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en' },
    signal: AbortSignal.timeout(15_000),
  });
  const hits = (await geo.json().catch(() => [])) as { boundingbox?: string[]; display_name?: string }[];
  const bb = hits[0]?.boundingbox?.map(Number);
  if (!bb || bb.length !== 4 || bb.some((n) => !Number.isFinite(n))) throw new HttpError(400, `The map couldn't find "${place}". Try a city name.`);
  // Nominatim gives south, north, west, east; Overpass wants south, west, north, east. Big areas are capped to the centre.
  let [s, n, w, e] = bb;
  const capLat = 0.6;
  const capLng = 0.6;
  if (n - s > capLat) [s, n] = [(s + n) / 2 - capLat / 2, (s + n) / 2 + capLat / 2];
  if (e - w > capLng) [w, e] = [(w + e) / 2 - capLng / 2, (w + e) / 2 + capLng / 2];
  const box = `${s},${w},${n},${e}`;
  const q = `[out:json][timeout:25];(${filters.map((x) => `nwr${x}(${box});`).join('')});out center tags ${Math.min(200, max * 2)};`;
  const res = await f('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `data=${encodeURIComponent(q)}`,
    signal: AbortSignal.timeout(40_000),
  });
  if (!res.ok) throw new HttpError(502, `The free map is busy (HTTP ${res.status}). Try again in a minute.`);
  const body = (await res.json().catch(() => null)) as { elements?: any[] } | null;
  const country = hits[0]?.display_name?.split(',').pop()?.trim() ?? null;
  return (body?.elements ?? [])
    .filter((x) => x.tags?.name)
    .slice(0, max)
    .map((x) => {
      const t = x.tags;
      const site = t.website ?? t['contact:website'] ?? null;
      return {
        source: 'osm' as const,
        ext_id: `${x.type}/${x.id}`,
        name: t.name,
        address: [t['addr:housenumber'], t['addr:street'], t['addr:suburb'], t['addr:city'], t['addr:postcode']].filter(Boolean).join(', ') || null,
        city: t['addr:city'] ?? place.split(',')[0].trim(),
        country,
        phone: t.phone ?? t['contact:phone'] ?? null,
        website: site && !/^https?:\/\//i.test(site) ? `https://${site}` : site,
        email: t.email ?? t['contact:email'] ?? null,
        rating: null,
        reviews: null,
        lat: x.lat ?? x.center?.lat ?? null,
        lng: x.lon ?? x.center?.lon ?? null,
      };
    });
}

// ---------- scoring and saving ----------

const CATEGORY_FIT: Record<ProspectCategory, number> = { imported: 30, supermarket: 25, convenience: 20, gym: 20, custom: 15 };
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|store|stores|supermarket|mart|ltd|pvt|llp|branch)\b/g, '').trim();

export function fitScore(p: Pick<Prospect, 'category' | 'rating' | 'reviews' | 'website' | 'email' | 'phone'>, chain: number) {
  let s = CATEGORY_FIT[p.category] ?? 15;
  if (p.rating != null) s += p.rating >= 4.3 ? 15 : p.rating >= 4 ? 10 : p.rating >= 3.5 ? 4 : 0;
  if (p.reviews) s += Math.min(20, Math.round(Math.log10(p.reviews + 1) * 7));
  if (p.website) s += 8;
  if (p.email) s += 12;
  if (p.phone) s += 5;
  if (chain > 1) s += Math.min(15, chain * 3);
  return Math.min(100, s);
}

/** Refreshes every prospect's score, counting branches of the same name as a chain. */
function rescore(db: Db) {
  const rows = db.prepare('SELECT id, name, category, rating, reviews, website, email, phone FROM prospects').all() as unknown as (Pick<Prospect, 'id' | 'name' | 'category' | 'rating' | 'reviews' | 'website' | 'email' | 'phone'>)[];
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(norm(r.name), (counts.get(norm(r.name)) ?? 0) + 1);
  const up = db.prepare('UPDATE prospects SET score = ? WHERE id = ?');
  for (const r of rows) up.run(fitScore(r, counts.get(norm(r.name)) ?? 1), r.id);
}

export interface SearchDeps {
  fetcher?: Fetcher;
  googleKey?: string | null;
}

export async function searchProspects(db: Db, input: ProspectSearchInput, deps: SearchDeps = {}, now = new Date()) {
  const f = deps.fetcher ?? fetch;
  const key = deps.googleKey !== undefined ? deps.googleKey : placesKey();
  const what = input.category === 'custom' ? input.query?.trim() : (input.query?.trim() || GOOGLE_QUERY[input.category]);
  if (!what) throw new HttpError(400, 'Type what to look for');
  if (!PROSPECT_CATEGORIES.includes(input.category)) throw new HttpError(400, 'Pick a kind of business');
  const max = Math.min(60, Math.max(5, input.max ?? 40));
  const found: FoundPlace[] = [];
  const errors: string[] = [];
  const useGoogle = !!key && input.source !== 'osm';
  const useOsm = input.source !== 'google' && input.category !== 'custom';
  if (!useGoogle && !useOsm) throw new HttpError(400, 'Add GOOGLE_PLACES_API_KEY on the server to search Google, or pick a kind of business for the free map.');
  if (useGoogle)
    await googleSearch(key!, `${what} in ${input.place}`, max, f).then(
      (r) => (found.push(...r), notePlaces(db, null)),
      (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(msg);
        notePlaces(db, msg);
      },
    );
  if (useOsm) await osmSearch(input.category, input.place, max, f).then((r) => found.push(...r), (e) => errors.push(e instanceof Error ? e.message : String(e)));
  if (!found.length && errors.length) throw new HttpError(502, errors.join(' · '));

  return transaction(db, () => {
    const search = Number(
      db
        .prepare('INSERT INTO prospect_searches (category, query, place, source, found, new_count, error, created_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?)')
        .run(input.category, what, input.place, useGoogle && useOsm ? 'both' : useGoogle ? 'google' : 'osm', errors.join(' · ') || null, iso(now)).lastInsertRowid,
    );
    // The same shop from both sources: keep the Google one (it has the rating and phone).
    const googleNames = new Set(found.filter((p) => p.source === 'google').map((p) => `${norm(p.name)}|${(p.city ?? '').toLowerCase()}`));
    const ins = db.prepare(
      `INSERT INTO prospects (source, ext_id, search_id, name, category, address, city, country, phone, website, email, email_source, rating, reviews, lat, lng, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, ext_id) DO UPDATE SET phone = COALESCE(excluded.phone, phone), website = COALESCE(excluded.website, website),
         rating = COALESCE(excluded.rating, rating), reviews = COALESCE(excluded.reviews, reviews), updated_at = excluded.updated_at`,
    );
    const known = db.prepare('SELECT 1 FROM prospects WHERE source = ? AND ext_id = ?');
    let fresh = 0;
    let kept = 0;
    for (const p of found) {
      if (p.source === 'osm' && googleNames.has(`${norm(p.name)}|${(p.city ?? '').toLowerCase()}`)) continue;
      if (!known.get(p.source, p.ext_id)) fresh++;
      kept++;
      ins.run(p.source, p.ext_id, search, p.name.slice(0, 200), input.category, p.address, p.city, p.country, p.phone, p.website, p.email, p.email ? 'listing' : null, p.rating, p.reviews, p.lat, p.lng, iso(now), iso(now));
    }
    db.prepare('UPDATE prospect_searches SET found = ?, new_count = ? WHERE id = ?').run(kept, fresh, search);
    rescore(db);
    return { search_id: search, found: kept, new: fresh, errors };
  });
}

export function listProspects(db: Db, f: { status?: string; category?: string; q?: string; search_id?: number } = {}): Prospect[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.status) (where.push('status = ?'), args.push(f.status));
  if (f.category) (where.push('category = ?'), args.push(f.category));
  if (f.search_id) (where.push('search_id = ?'), args.push(f.search_id));
  if (f.q) (where.push('(name LIKE ? OR city LIKE ? OR address LIKE ?)'), args.push(`%${f.q}%`, `%${f.q}%`, `%${f.q}%`));
  return db.prepare(`SELECT * FROM prospects ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY score DESC, id DESC LIMIT 500`).all(...args) as unknown as Prospect[];
}

export const recentSearches = (db: Db) => db.prepare('SELECT * FROM prospect_searches ORDER BY id DESC LIMIT 20').all();

export function skipProspects(db: Db, ids: number[], skip = true) {
  const st = db.prepare(`UPDATE prospects SET status = ?, updated_at = ? WHERE id = ? AND status != 'lead'`);
  for (const id of ids) st.run(skip ? 'skipped' : 'new', iso(), id);
}

const CATEGORY_TITLE: Record<ProspectCategory, string> = { supermarket: 'Supermarket', convenience: 'Convenience store', imported: 'Imported food store', gym: 'Gym', custom: 'Business' };

/** Makes leads from prospects (Pipeline: New, source Cold outreach). Returns the lead ids. */
export function prospectsToLeads(db: Db, ids: number[]) {
  return transaction(db, () => {
    const made: number[] = [];
    for (const id of ids) {
      const p = db.prepare('SELECT * FROM prospects WHERE id = ?').get(id) as unknown as Prospect | undefined;
      if (!p || p.status === 'lead') continue;
      const lead = createLead(db, {
        first_name: p.name.slice(0, 60),
        last_name: '',
        email: p.email ?? '',
        phone: p.phone,
        company: p.name.slice(0, 120),
        title: CATEGORY_TITLE[p.category],
        source: 'cold_outreach',
        stage: 'new',
        value: 0,
        owner: 'Unassigned',
        notes: [p.address, p.website, p.rating != null ? `Google rating ${p.rating} (${p.reviews ?? 0} reviews)` : null].filter(Boolean).join('\n') || null,
        expected_close_date: null,
      } as any);
      db.prepare("UPDATE prospects SET status = 'lead', lead_id = ?, updated_at = ? WHERE id = ?").run(lead.id, iso(), id);
      addActivity(db, lead.id, 'note', `Found by prospecting (${CATEGORY_TITLE[p.category]}${p.city ? `, ${p.city}` : ''})`);
      made.push(lead.id);
    }
    return made;
  });
}

// ---------- contact emails from the shop's own website ----------

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const BAD_EMAIL = /\.(png|jpe?g|gif|webp|svg|css|js)$|@(example|domain|email|sentry|wixpress|sentry-next)\.|^(no-?reply|noreply|donotreply)@/i;

function privateIp(ip: string) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  return l === '::1' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:');
}

/** Reads one public page, refusing private addresses and following at most 3 redirects. */
async function getPage(url: string, f: Fetcher, checkHost: (h: string) => Promise<boolean>) {
  let u = new URL(url);
  for (let i = 0; i < 4; i++) {
    if (!/^https?:$/.test(u.protocol) || !(await checkHost(u.hostname))) return null;
    const res = await f(u.toString(), { redirect: 'manual', headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(8_000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      u = new URL(res.headers.get('location')!, u);
      continue;
    }
    if (!res.ok || !(res.headers.get('content-type') ?? 'text/html').includes('html')) return null;
    const text = await res.text();
    return text.slice(0, 400_000);
  }
  return null;
}

const publicHost = async (host: string) => {
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) return false;
  try {
    const addrs = await dns.lookup(host, { all: true });
    return addrs.length > 0 && addrs.every((a) => !privateIp(a.address));
  } catch {
    return false;
  }
};

export function emailsIn(html: string, site: string) {
  const host = new URL(site).hostname.replace(/^www\./, '');
  const found = new Set<string>();
  for (const m of html.matchAll(/mailto:([^"'?>\s]+)/gi)) found.add(decodeURIComponent(m[1]).toLowerCase());
  for (const m of html.replace(/<script[\s\S]*?<\/script>/gi, ' ').matchAll(EMAIL)) found.add(m[0].toLowerCase());
  const ok = [...found].filter((e) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e) && !BAD_EMAIL.test(e));
  // The shop's own domain first, then sales/info-style boxes.
  const rank = (e: string) => (e.endsWith(`@${host}`) ? 0 : 1) * 10 + (/^(sales|purchase|purchases|buying|procurement|info|contact|hello|enquiry|enquiries)@/.test(e) ? 0 : 1);
  return ok.sort((a, b) => rank(a) - rank(b));
}

export async function findEmail(site: string, f: Fetcher = fetch, checkHost = publicHost): Promise<string | null> {
  let base: URL;
  try {
    base = new URL(site);
  } catch {
    return null;
  }
  for (const path of ['', '/contact', '/contact-us', '/pages/contact', '/about', '/about-us']) {
    const html = await getPage(new URL(path || '/', base).toString(), f, checkHost).catch(() => null);
    if (!html) continue;
    const e = emailsIn(html, base.toString())[0];
    if (e) return e;
  }
  return null;
}

let finding = false;
/** Looks for a contact email on a few prospects' websites. Safe to run often. */
export async function runEmailFinder(db: Db, f: Fetcher = fetch, checkHost = publicHost, now = new Date()) {
  if (finding) return 0;
  finding = true;
  let n = 0;
  try {
    const rows = db
      .prepare("SELECT id, website, lead_id FROM prospects WHERE email IS NULL AND website IS NOT NULL AND email_checked_at IS NULL AND status != 'skipped' ORDER BY score DESC LIMIT 5")
      .all() as { id: number; website: string; lead_id: number | null }[];
    for (const r of rows) {
      const email = await findEmail(r.website, f, checkHost).catch(() => null);
      db.prepare("UPDATE prospects SET email = COALESCE(?, email), email_source = CASE WHEN ? IS NOT NULL THEN 'website' ELSE email_source END, email_checked_at = ?, updated_at = ? WHERE id = ?").run(email, email, iso(now), iso(now), r.id);
      if (email && r.lead_id) db.prepare("UPDATE leads SET email = ? WHERE id = ? AND (email IS NULL OR email = '')").run(email, r.lead_id);
      if (email) n++;
    }
    if (rows.length) rescore(db);
  } finally {
    finding = false;
  }
  return n;
}
