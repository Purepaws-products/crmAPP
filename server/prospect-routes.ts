// /api/outreach: finding businesses, the email sequences, replies, meetings, and buyer insights.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import { checkPlacesKey, listProspects, placesCheck, placesKey, runEmailFinder, prospectsToLeads, recentSearches, searchProspects, skipProspects, type Fetcher } from './prospects.ts';
import { authUrl, disconnectGmail, finishConnect, gmailAccount, gmailConfigFromEnv, gmailError, httpGmail, type GmailApi } from './gmail.ts';
import {
  bookMeeting,
  dismissDraft,
  enrollLeads,
  freeSlots,
  listCampaigns,
  listMeetings,
  listReplies,
  outreachSettings,
  runOutreach,
  saveCampaign,
  saveOutreachSettings,
  sendDraft,
  sentToday,
  stopEnrollment,
} from './outreach.ts';
import { analyseBuyers, buyerInsights } from './buyer-insights.ts';
import type { ContentCaller } from './content-ai.ts';
import { PROSPECT_CATEGORIES, type OutreachStatus } from '../shared/prospects.ts';

export interface OutreachDeps {
  env?: NodeJS.ProcessEnv;
  fetcher?: Fetcher;
  /** Swapped in tests; by default the connected Gmail account. */
  gmail?: () => GmailApi | null;
  caller: ContentCaller | null;
}

export function outreachRouter(db: Db, deps: OutreachDeps) {
  const r = express.Router();
  const env = deps.env ?? process.env;
  const gmail = () => (deps.gmail ? deps.gmail() : httpGmail(db, gmailConfigFromEnv(env).cfg));
  const needGmail = () => {
    const g = gmail();
    if (!g) throw new HttpError(400, 'Connect Gmail first (Prospects → Setup)');
    return g;
  };

  const status = (): OutreachStatus => {
    const g = gmailConfigFromEnv(env);
    const acc = gmailAccount(db);
    return {
      gmail: { configured: !!g.cfg, connected: !!acc, email: acc?.email ?? null, missing: g.missing, redirect_uri: g.redirect, error: gmailError(db) },
      places: !!(env.GOOGLE_PLACES_API_KEY?.trim() || placesKey()),
      places_error: placesCheck(db).error,
      places_checked_at: placesCheck(db).at,
      claude: !!deps.caller,
      settings: outreachSettings(db),
      sent_today: sentToday(db),
      queued: (db.prepare("SELECT COUNT(*) n FROM outreach_enrollments WHERE status = 'active'").get() as { n: number }).n,
      replies_waiting: (db.prepare("SELECT COUNT(*) n FROM outreach_messages WHERE direction = 'in' AND draft_status = 'pending'").get() as { n: number }).n,
    };
  };

  r.get('/status', (_req, res) => res.json(status()));

  r.post('/places/check', async (_req, res) => {
    const key = env.GOOGLE_PLACES_API_KEY?.trim() || null;
    if (!key) throw new HttpError(400, 'GOOGLE_PLACES_API_KEY is not set on the server');
    const error = await checkPlacesKey(db, key, deps.fetcher);
    res.json({ ok: !error, error });
  });
  r.put('/settings', (req, res) => {
    const b = parse(
      z.object({
        sender_name: z.string().trim().min(1).max(80).optional(),
        signature: z.string().max(500).optional(),
        facts: z.string().max(4000).optional(),
        daily_limit: z.number().int().min(1).max(200).optional(),
        start_hour: z.number().int().min(0).max(23).optional(),
        end_hour: z.number().int().min(1).max(24).optional(),
        meeting_minutes: z.number().int().min(15).max(120).optional(),
      }),
      req.body,
    );
    saveOutreachSettings(db, b);
    res.json(status());
  });

  // ---------- Gmail ----------
  r.get('/gmail/connect', (_req, res) => {
    const { cfg, missing } = gmailConfigFromEnv(env);
    if (!cfg) throw new HttpError(400, `Add these on the server first: ${missing.join(', ')}`);
    res.json({ url: authUrl(db, cfg) });
  });
  r.get('/gmail/callback', async (req, res) => {
    const { cfg } = gmailConfigFromEnv(env);
    const q = req.query as Record<string, string>;
    const back = (msg: string) => res.redirect(`/prospects?tab=setup&gmail=${encodeURIComponent(msg)}`);
    if (!cfg) return back('Gmail is not set up on the server');
    if (q.error) return back(q.error === 'access_denied' ? 'You cancelled the Google sign-in' : `Google said: ${q.error}`);
    try {
      const email = await finishConnect(db, cfg, String(q.code ?? ''), String(q.state ?? ''), deps.fetcher);
      back(`connected:${email}`);
    } catch (err) {
      back(err instanceof Error ? err.message : String(err));
    }
  });
  r.post('/gmail/disconnect', (_req, res) => {
    disconnectGmail(db);
    res.json(status());
  });
  r.post('/run', async (_req, res) => res.json(await runOutreach(db, needGmail(), deps.caller)));

  // ---------- finding businesses ----------
  r.get('/prospects', (req, res) => {
    const q = parse(z.object({ status: z.enum(['new', 'lead', 'skipped']).optional(), category: z.enum(PROSPECT_CATEGORIES).optional(), q: z.string().max(80).optional(), search_id: z.coerce.number().int().optional() }), req.query);
    res.json({ prospects: listProspects(db, q), searches: recentSearches(db) });
  });
  r.post('/prospects/search', async (req, res) => {
    const b = parse(
      z.object({ category: z.enum(PROSPECT_CATEGORIES), query: z.string().trim().max(80).nullish(), place: z.string().trim().min(2).max(100), source: z.enum(['both', 'google', 'osm']).optional(), max: z.number().int().min(5).max(60).optional() }),
      req.body,
    );
    res.json(await searchProspects(db, b, { fetcher: deps.fetcher, googleKey: env.GOOGLE_PLACES_API_KEY?.trim() || null }));
  });
  const ids = z.object({ ids: z.array(z.number().int()).min(1).max(200) });
  r.post('/prospects/skip', (req, res) => {
    const b = parse(ids.extend({ skip: z.boolean().optional() }), req.body);
    skipProspects(db, b.ids, b.skip ?? true);
    res.json({ ok: true });
  });
  r.post('/prospects/to-leads', (req, res) => {
    const b = parse(ids.extend({ campaign_id: z.number().int().optional() }), req.body);
    const leads = prospectsToLeads(db, b.ids);
    const enrolled = b.campaign_id ? enrollLeads(db, b.campaign_id, leads) : null;
    res.json({ leads: leads.length, enrolled });
  });

  // ---------- campaigns ----------
  r.get('/campaigns', (_req, res) => res.json(listCampaigns(db)));
  const campaign = z.object({
    name: z.string().trim().min(1).max(80),
    status: z.enum(['active', 'paused']),
    steps: z.array(z.object({ day: z.number().int().min(0).max(90), subject: z.string().trim().min(1).max(150), body: z.string().trim().min(20).max(3000) })).min(1).max(5),
  });
  r.post('/campaigns', (req, res) => res.status(201).json({ id: saveCampaign(db, parse(campaign, req.body)) }));
  r.put('/campaigns/:id', (req, res) => res.json({ id: saveCampaign(db, parse(campaign, req.body), parseId(req)) }));
  r.post('/campaigns/:id/enroll', (req, res) => res.json(enrollLeads(db, parseId(req), parse(ids, req.body).ids)));
  r.post('/leads/:id/stop', (req, res) => {
    stopEnrollment(db, parseId(req));
    res.json({ ok: true });
  });
  r.get('/leads/:id/thread', (req, res) => {
    res.json(db.prepare('SELECT id, direction, subject, body, at, kind, summary FROM outreach_messages WHERE lead_id = ? ORDER BY at').all(parseId(req)));
  });

  // ---------- replies and meetings ----------
  r.get('/replies', (req, res) => res.json(listReplies(db, req.query.waiting === '1')));
  r.post('/replies/:id/send', async (req, res) => {
    const { text } = parse(z.object({ text: z.string().trim().min(5).max(5000) }), req.body);
    await sendDraft(db, needGmail(), parseId(req), text);
    res.json({ ok: true });
  });
  r.post('/replies/:id/dismiss', (req, res) => {
    dismissDraft(db, parseId(req));
    res.json({ ok: true });
  });
  r.get('/slots', async (_req, res) => res.json(await freeSlots(needGmail(), outreachSettings(db).meeting_minutes, new Date(), 6)));
  r.post('/meetings', async (req, res) => {
    const b = parse(z.object({ lead_id: z.number().int(), start: z.string().min(10).max(40) }), req.body);
    res.status(201).json(await bookMeeting(db, needGmail(), b.lead_id, b.start));
  });
  r.get('/meetings', (_req, res) => res.json(listMeetings(db)));

  // ---------- buyers ----------
  r.get('/buyers', (_req, res) => res.json(buyerInsights(db)));
  r.post('/buyers/analyse', async (_req, res) => {
    if (!deps.caller) throw new HttpError(400, 'Add ANTHROPIC_API_KEY on the server to ask Claude');
    try {
      res.json(await analyseBuyers(db, deps.caller));
    } catch (err) {
      throw err instanceof HttpError ? err : new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  return r;
}

let scheduled = false;
/** Every 5 minutes: due outreach emails and new replies. Every 2 minutes: contact emails from shop websites. */
export function scheduleOutreach(db: Db, caller: ContentCaller | null) {
  if (scheduled) return;
  scheduled = true;
  jobScheduled(db, 'Outreach', 5);
  const tick = async () => {
    try {
      await runOutreach(db, httpGmail(db, gmailConfigFromEnv().cfg), caller);
      jobOk(db, 'Outreach');
    } catch (err) {
      jobFailed(db, 'Outreach', err);
      console.error('Outreach run failed:', err instanceof Error ? err.message : err);
    }
  };
  setTimeout(() => void tick(), 3 * 60_000).unref();
  const key = placesKey();
  if (key) setTimeout(() => void checkPlacesKey(db, key), 20_000).unref();
  setInterval(() => void tick(), 5 * 60_000).unref();
  setInterval(() => void runEmailFinder(db).catch((err) => console.error('Finding shop emails failed:', err instanceof Error ? err.message : err)), 2 * 60_000).unref();
}
