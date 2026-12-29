// Posting from the content studio: Instagram (post, carousel, story) and the Facebook page through
// Meta's Graph API, and WhatsApp to customers who agreed to offers (an approved image template).
// WhatsApp Status has no API: the owner shares the image from their phone.
//
// Settings (environment):
//   META_SOCIAL_TOKEN   optional: a System User token with pages_show_list, pages_read_engagement,
//                       pages_manage_posts, instagram_basic and instagram_content_publish.
//                       Without it, META_ADS_TOKEN is used (it then needs those permissions too).
//   PUBLIC_URL          the CRM's own address; Instagram and WhatsApp fetch the images from it.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { audienceOf, cachedTemplates, enqueue, firstName, waConfigFromEnv } from './whatsapp.ts';
import { getBrand, getPost, neverSayList, setResult, setStatus } from './content.ts';
import { checkCopy, postCopyFields, WA_POST_TEMPLATE, type Channel, type ChannelResult, type ContentStatus, type MetaPage, type Post } from '../shared/content.ts';

const iso = () => new Date().toISOString();
/** A post that was due while the app slept is still sent this long after its time; later ones wait for a new time. */
export const LATE_LIMIT_HOURS = 12;

// ---------- Graph API ----------

export type Graph = (method: 'GET' | 'POST', path: string, params?: Record<string, unknown>, token?: string) => Promise<any>;

export function socialConfigFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const token = env.META_SOCIAL_TOKEN?.trim() || env.META_ADS_TOKEN?.trim() || '';
  return { token, base: `https://graph.facebook.com/${env.META_GRAPH_VERSION?.trim() || 'v23.0'}`, missing: token ? [] : ['META_SOCIAL_TOKEN (or META_ADS_TOKEN)'] };
}

export function httpGraph(base: string, token: string, fetchImpl: typeof fetch = fetch): Graph {
  return async (method, path, params = {}, override) => {
    const url = new URL(`${base}/${path}`);
    const init: RequestInit = { method, headers: { authorization: `Bearer ${override ?? token}` }, signal: AbortSignal.timeout(60_000) };
    if (method === 'GET') for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    else {
      init.headers = { ...init.headers, 'content-type': 'application/json' };
      init.body = JSON.stringify(params);
    }
    const res = await fetchImpl(url, init);
    const body = (await res.json().catch(() => null)) as any;
    if (!res.ok || body?.error) {
      const e = body?.error ?? {};
      const msg = e.error_user_msg || e.message || `Meta answered ${res.status}`;
      if (e.code === 190) throw new HttpError(502, `Meta rejected the access token (expired or revoked). (${msg})`);
      if (e.code === 10 || e.code === 200 || (e.code >= 200 && e.code < 300))
        throw new HttpError(502, `The token is missing a permission for this. It needs pages_manage_posts, instagram_basic and instagram_content_publish. (${msg})`);
      throw new HttpError(502, msg);
    }
    return body;
  };
}

interface Connection {
  page_id: string | null;
  page_name: string | null;
  instagram_id: string | null;
  instagram_name: string | null;
}
export function getConnection(db: Db): Connection {
  const raw = getSetting(db, 'content_meta');
  return raw ? (JSON.parse(raw) as Connection) : { page_id: null, page_name: null, instagram_id: null, instagram_name: null };
}
export function setConnection(db: Db, c: Connection) {
  setSetting(db, 'content_meta', JSON.stringify(c));
}

/** Facebook pages the token can post to, with their linked Instagram accounts. */
export async function listPages(graph: Graph): Promise<MetaPage[]> {
  const r = await graph('GET', 'me/accounts', { fields: 'id,name,instagram_business_account{id,username}', limit: 50 });
  return ((r?.data ?? []) as any[]).map((p) => ({
    id: String(p.id),
    name: String(p.name ?? p.id),
    instagram_id: p.instagram_business_account?.id ? String(p.instagram_business_account.id) : null,
    instagram_name: p.instagram_business_account?.username ? String(p.instagram_business_account.username) : null,
  }));
}

const pageTokens = new Map<string, { token: string; until: number }>();
export async function pageToken(graph: Graph, pageId: string) {
  const hit = pageTokens.get(pageId);
  if (hit && hit.until > Date.now()) return hit.token;
  const r = await graph('GET', pageId, { fields: 'access_token' });
  if (!r?.access_token) throw new HttpError(502, "Meta didn't give a page token. Assign the Facebook page to the System User with full control.");
  pageTokens.set(pageId, { token: String(r.access_token), until: Date.now() + 50 * 60_000 });
  return String(r.access_token);
}

// ---------- publishing ----------

export interface PublishDeps {
  graph: Graph | null;
  publicUrl: string | null;
  /** Posts need a passed brand check before they go out (set when Claude is available). */
  reviewRequired?: boolean;
  /** Waits between Instagram's "is the image ready" checks (shortened in tests). */
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const igCaption = (p: Post) => [p.captions.instagram.trim(), p.hashtags.trim()].filter(Boolean).join('\n\n');

async function igReady(graph: Graph, id: string, sleep: (ms: number) => Promise<void>) {
  for (let i = 0; i < 12; i++) {
    const r = await graph('GET', id, { fields: 'status_code' });
    if (!r?.status_code || r.status_code === 'FINISHED' || r.status_code === 'PUBLISHED') return;
    if (r.status_code === 'ERROR' || r.status_code === 'EXPIRED') throw new HttpError(502, "Instagram couldn't process the image. Check that the CRM's PUBLIC_URL opens from outside.");
    await sleep(i < 3 ? 1500 : 5000);
  }
  throw new HttpError(502, 'Instagram took too long to process the image. Try again in a few minutes.');
}

export async function postInstagram(graph: Graph, igId: string, p: Post, urls: string[], sleep = wait): Promise<ChannelResult> {
  let creation: string;
  if (p.format === 'story') {
    creation = (await graph('POST', `${igId}/media`, { image_url: urls[0], media_type: 'STORIES' })).id;
  } else if (p.format === 'carousel') {
    const children: string[] = [];
    for (const u of urls) {
      const c = (await graph('POST', `${igId}/media`, { image_url: u, is_carousel_item: true })).id;
      await igReady(graph, c, sleep);
      children.push(c);
    }
    creation = (await graph('POST', `${igId}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption: igCaption(p) })).id;
  } else {
    creation = (await graph('POST', `${igId}/media`, { image_url: urls[0], caption: igCaption(p) })).id;
  }
  await igReady(graph, creation, sleep);
  const media = String((await graph('POST', `${igId}/media_publish`, { creation_id: creation })).id);
  const link = await graph('GET', media, { fields: 'permalink' }).catch(() => null);
  return { ok: true, id: media, url: link?.permalink ?? null, at: iso() };
}

export async function postFacebook(graph: Graph, pageId: string, p: Post, urls: string[]): Promise<ChannelResult> {
  const token = await pageToken(graph, pageId);
  const message = p.captions.facebook.trim();
  if (urls.length === 1) {
    const r = await graph('POST', `${pageId}/photos`, { url: urls[0], message, published: true }, token);
    const id = String(r.post_id ?? r.id);
    return { ok: true, id, url: `https://www.facebook.com/${id}`, at: iso() };
  }
  const ids: string[] = [];
  for (const u of urls) ids.push(String((await graph('POST', `${pageId}/photos`, { url: u, published: false }, token)).id));
  const r = await graph('POST', `${pageId}/feed`, { message, attached_media: ids.map((id) => ({ media_fbid: id })) }, token);
  return { ok: true, id: String(r.id), url: `https://www.facebook.com/${r.id}`, at: iso() };
}

const waText = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 600);

export function waTemplateState(db: Db) {
  const t = (cachedTemplates(db) ?? []).find((x) => x.name === WA_POST_TEMPLATE);
  return { status: t?.status ?? 'missing', language: t?.language ?? 'en' };
}

/** Queues the post's first image with its WhatsApp text for every customer who agreed to offers. */
export function sendWhatsAppPost(db: Db, p: Post, imageUrl: string): ChannelResult {
  if (!waConfigFromEnv().cfg) throw new HttpError(400, 'Connect WhatsApp first: the API key is not set on the server.');
  const t = waTemplateState(db);
  if (t.status !== 'approved') throw new HttpError(400, `The WhatsApp template ${WA_POST_TEMPLATE} isn't approved yet (${t.status}). Submit it under WhatsApp → Settings.`);
  const people = audienceOf(db, 'opted_in', undefined);
  if (!people.length) throw new HttpError(400, 'Nobody has agreed to offers on WhatsApp yet.');
  const text = waText(p.captions.whatsapp);
  if (!text) throw new HttpError(400, 'Write the WhatsApp text first.');
  const b = db
    .prepare('INSERT INTO wa_broadcasts (template, language, params, audience, days, recipients, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(WA_POST_TEMPLATE, t.language, JSON.stringify([{ type: 'first_name' }, { type: 'text', value: text }]), 'opted_in', null, people.length, iso());
  const broadcast = Number(b.lastInsertRowid);
  for (const person of people) {
    enqueue(db, {
      event: 'broadcast',
      category: 'marketing',
      phone: person.phone,
      name: person.name,
      idem: `post:${p.id}:${person.phone}`,
      automation: null,
      broadcast_id: broadcast,
      payload: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: person.phone.replace('+', ''),
        type: 'template',
        template: {
          name: WA_POST_TEMPLATE,
          language: { code: t.language },
          components: [
            { type: 'header', parameters: [{ type: 'image', image: { link: imageUrl } }] },
            { type: 'body', parameters: [{ type: 'text', text: firstName(person.name) }, { type: 'text', text }] },
          ],
        },
      },
    });
  }
  return { ok: true, id: String(broadcast), sent: people.length, at: iso() };
}

/** Why a post can't go out yet; empty when it can. */
export function readiness(db: Db, p: Post, deps: Pick<PublishDeps, 'graph' | 'publicUrl' | 'reviewRequired'>): string[] {
  const out: string[] = [];
  const conn = getConnection(db);
  if (!p.channels.length) out.push('Pick at least one place to post it.');
  if (!p.renders_fresh) out.push('Save the post so its images match the design.');
  else if (p.review_fresh && p.review?.verdict === 'stop' && !p.review.overridden) out.push('The brand check found problems that stop this post: fix them, or choose Post anyway.');
  // Posts scheduled before the check existed were approved by hand; they still go out.
  else if (deps.reviewRequired && !p.review_fresh && p.status !== 'scheduled') out.push('Run the brand check on the post as it is now.');
  const errors = checkCopy(postCopyFields(p), neverSayList(getBrand(db))).filter((i) => i.level === 'error');
  for (const e of errors) out.push(`${e.field}: ${e.text}.`);
  const needsWeb = p.channels.some((c) => c !== 'whatsapp') || p.wa_broadcast;
  if (needsWeb && !deps.publicUrl) out.push('Set PUBLIC_URL on the server so Meta can fetch the images.');
  if ((p.channels.includes('instagram') || p.channels.includes('facebook')) && !deps.graph) out.push('Connect Meta: set META_SOCIAL_TOKEN on the server.');
  if (p.channels.includes('instagram') && !conn.instagram_id) out.push('Pick the Instagram account under Content → Settings.');
  if (p.channels.includes('facebook') && !conn.page_id) out.push('Pick the Facebook page under Content → Settings.');
  if (p.channels.includes('instagram') && p.format !== 'story' && !p.captions.instagram.trim()) out.push('Write the Instagram caption.');
  if (p.channels.includes('facebook') && !p.captions.facebook.trim()) out.push('Write the Facebook caption.');
  if (p.wa_broadcast && !p.channels.includes('whatsapp')) out.push('Tick WhatsApp to send it to customers.');
  return out;
}

/** Posts to every chosen channel that hasn't already succeeded. Safe to retry after a failure. */
export async function publishPost(db: Db, deps: PublishDeps, id: number): Promise<Post> {
  const p = getPost(db, id);
  if (!p) throw new HttpError(404, 'No such post');
  if (p.status === 'published') return p;
  if (p.status === 'publishing') throw new HttpError(409, 'This post is being posted right now.');
  const problems = readiness(db, p, deps);
  if (problems.length) throw new HttpError(400, problems.join(' '));
  setStatus(db, id, 'publishing');
  const urls = p.render_urls.map((u) => `${deps.publicUrl}${u}`);
  const conn = getConnection(db);
  let failed = false;
  const run = async (channel: Channel, fn: () => Promise<ChannelResult> | ChannelResult) => {
    if (p.results[channel]?.ok) return;
    try {
      setResult(db, id, channel, await fn());
    } catch (err) {
      failed = true;
      setResult(db, id, channel, { ok: false, error: err instanceof Error ? err.message : String(err), at: iso() });
    }
  };
  if (p.channels.includes('instagram')) await run('instagram', () => postInstagram(deps.graph!, conn.instagram_id!, p, urls, deps.sleep));
  if (p.channels.includes('facebook')) await run('facebook', () => postFacebook(deps.graph!, conn.page_id!, p, urls));
  if (p.channels.includes('whatsapp') && p.wa_broadcast) await run('whatsapp', () => sendWhatsAppPost(db, p, urls[0]));
  setStatus(db, id, failed ? 'failed' : 'published');
  return getPost(db, id)!;
}

/** Approve a post to go out by itself at its time. */
export function schedulePost(db: Db, deps: Pick<PublishDeps, 'graph' | 'publicUrl'>, id: number, at: string, now = new Date()) {
  const p = getPost(db, id);
  if (!p) throw new HttpError(404, 'No such post');
  if (p.status === 'published' || p.status === 'publishing') throw new HttpError(409, 'This post is already out.');
  if (Date.parse(at) < now.getTime() - 60_000) throw new HttpError(400, 'Pick a time in the future, or post it now.');
  const problems = readiness(db, p, deps);
  if (problems.length) throw new HttpError(400, problems.join(' '));
  setStatus(db, id, 'scheduled', at);
  return getPost(db, id)!;
}

export function unschedulePost(db: Db, id: number) {
  const p = getPost(db, id);
  if (!p) throw new HttpError(404, 'No such post');
  if (p.status === 'scheduled' || p.status === 'failed') setStatus(db, id, 'draft');
  return getPost(db, id)!;
}

/** Posts whose time has come. Posts missed by more than LATE_LIMIT_HOURS go back to draft with a note. */
export async function runDue(db: Db, deps: PublishDeps, now = new Date()) {
  setSetting(db, 'content_checked_at', now.toISOString());
  const due = db.prepare("SELECT id, scheduled_at FROM content_posts WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at").all(now.toISOString()) as {
    id: number;
    scheduled_at: string;
  }[];
  const done: number[] = [];
  for (const d of due) {
    if (now.getTime() - Date.parse(d.scheduled_at) > LATE_LIMIT_HOURS * 3_600_000) {
      setStatus(db, d.id, 'failed');
      for (const c of getPost(db, d.id)!.channels)
        setResult(db, d.id, c, { ok: false, error: `Missed its time by more than ${LATE_LIMIT_HOURS} hours while the CRM was asleep. Pick a new time.`, at: now.toISOString() });
      continue;
    }
    try {
      await publishPost(db, deps, d.id);
    } catch (err) {
      setStatus(db, d.id, 'failed');
      console.error(`Content post ${d.id} failed:`, err instanceof Error ? err.message : err);
    }
    done.push(d.id);
  }
  return done;
}

export function scheduleContent(db: Db, deps: PublishDeps) {
  jobScheduled(db, 'Content posting', 1);
  // Posts stuck "posting" after a restart go back to failed, so they can be retried.
  db.prepare("UPDATE content_posts SET status = 'failed' WHERE status = 'publishing'").run();
  const tick = () =>
    runDue(db, deps)
      .then(() => jobOk(db, 'Content posting'))
      .catch((err) => (jobFailed(db, 'Content posting', err), console.error('Content posting check failed:', err instanceof Error ? err.message : err)));
  setTimeout(() => void tick(), 20_000).unref();
  setInterval(() => void tick(), 60_000).unref();
}

export function contentStatus(db: Db, deps: Pick<PublishDeps, 'graph' | 'publicUrl'>, aiReady: boolean): ContentStatus {
  const conn = getConnection(db);
  const env = socialConfigFromEnv();
  const t = waTemplateState(db);
  return {
    ai_ready: aiReady,
    meta: { ready: !!deps.graph, missing: env.missing, ...conn },
    public_url: deps.publicUrl,
    whatsapp: { ready: !!waConfigFromEnv().cfg, template: WA_POST_TEMPLATE, template_status: t.status, opted_in: audienceOf(db, 'opted_in', undefined).length },
    checked_at: getSetting(db, 'content_checked_at') || null,
    store_products: (JSON.parse(getSetting(db, 'content_store_products') || '[]') as unknown[]).length,
    assets: (db.prepare("SELECT COUNT(*) n FROM content_assets WHERE kind != 'render'").get() as { n: number }).n,
  };
}
