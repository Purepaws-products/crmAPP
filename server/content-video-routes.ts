// /api/content/videos: video plans, free runs made in Flow, clip uploads and the free-credit ledger.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import { addVideoFile, assetFile } from './content.ts';
import type { ContentCaller } from './content-ai.ts';
import {
  adjustCredits,
  attachClip,
  deletePlan,
  draftRun,
  getFreeCredits,
  getPlan,
  getRun,
  listPlans,
  matchFlow,
  planVideo,
  pruneDropped,
  receiveVideo,
  setDropped,
  sheetFor,
  updateRun,
} from './content-video.ts';
import { attachRunnerClip, claimNext, refFiles, requireRunnerKey, failRun, getQueue, makeRunnerKey, queuePlan, queueRun, revokeRunnerKey, runnerKeyStatus, unqueueRun } from './content-video-auto.ts';
import { ASPECTS, FAIL_REASONS, FLOW_DAILY_CREDITS, FLOW_MODELS, RESOLUTIONS, VIDEO_KINDS } from '../shared/video.ts';

const planSchema = z.object({
  kind: z.enum(VIDEO_KINDS),
  idea: z.string().trim().min(3, 'Say what the video is about').max(2000),
  characters: z.array(z.string().trim().min(1).max(40)).max(6).default([]),
  sku: z.string().trim().max(40).nullable().default(null),
  seconds: z.number().int().min(4).max(60),
  aspect: z.enum(ASPECTS).default('9:16'),
});
const runPatchSchema = z.object({
  action: z.string().max(2000).optional(),
  dialogue: z.string().max(300).optional(),
  speaker: z.string().max(40).nullable().optional(),
  characters: z.array(z.string().max(40)).max(6).optional(),
  shows_pack: z.boolean().optional(),
  model: z.enum(FLOW_MODELS).optional(),
  resolution: z.enum(RESOLUTIONS).optional(),
  seconds: z.number().min(1).max(15).optional(),
  prompt: z.string().max(8000).optional(),
});
/** What the browser read from the video, used when the file's own header can't be read (WebM). */
const hintSchema = z.object({
  width: z.coerce.number().int().positive().max(10000).optional(),
  height: z.coerce.number().int().positive().max(10000).optional(),
  duration_s: z.coerce.number().positive().max(36000).optional(),
});

export function videoRouter(db: Db, opts: { dir: () => string; caller: () => ContentCaller | null }) {
  const r = express.Router();

  // ---------- plans ----------
  r.get('/', (_req, res) => {
    pruneDropped(db, opts.dir());
    res.json(listPlans(db));
  });
  r.post('/plan', async (req, res) => res.status(201).json(await planVideo(db, opts.caller(), parse(planSchema, req.body))));
  r.get('/plans/:id', (req, res) => {
    const p = getPlan(db, parseId(req));
    if (!p) throw new HttpError(404, 'No such video plan');
    res.json(p);
  });
  r.delete('/plans/:id', (req, res) => {
    if (!deletePlan(db, parseId(req))) throw new HttpError(404, 'No such video plan');
    res.status(204).end();
  });

  // ---------- shots (runs) ----------
  r.get('/runs/:id', (req, res) => {
    const run = getRun(db, parseId(req));
    if (!run) throw new HttpError(404, 'No such shot');
    res.json(run);
  });
  r.patch('/runs/:id', (req, res) => res.json(updateRun(db, parseId(req), parse(runPatchSchema, req.body))));
  r.post('/runs/:id/draft', (req, res) => res.status(201).json(draftRun(db, parseId(req))));
  r.post('/runs/:id/drop', (req, res) => res.json(setDropped(db, parseId(req), true)));
  r.post('/runs/:id/restore', (req, res) => res.json(setDropped(db, parseId(req), false)));
  r.get('/runs/:id/sheet', (req, res) => res.json(sheetFor(db, parseId(req))));
  /** The clip made in Flow. ?credits= records what it really used, when that differs from the plan. */
  r.post('/runs/:id/upload', async (req, res) => {
    const id = parseId(req);
    if (!getRun(db, id)) throw new HttpError(404, 'No such shot');
    const q = parse(hintSchema.extend({ credits: z.coerce.number().int().min(0).max(FLOW_DAILY_CREDITS * 3).optional() }), req.query);
    const file = await receiveVideo(req, opts.dir(), undefined, q);
    res.status(201).json(attachClip(db, opts.dir(), id, file, q.credits ?? null));
  });

  /** A finished video made outside the studio (vlogs, recipes, travel), straight into the library. */
  r.post('/upload', async (req, res) => {
    const q = parse(hintSchema.extend({ label: z.string().max(120).optional(), sku: z.string().max(40).optional() }), req.query);
    const file = await receiveVideo(req, opts.dir(), undefined, q);
    res.status(201).json(addVideoFile(db, opts.dir(), file.tmp, { ...file, sku: q.sku || null, label: q.label ?? '', source: 'upload' }));
  });

  // ---------- Auto: Claude in Chrome makes queued shots in Flow ----------
  r.get('/queue', (_req, res) => res.json(getQueue(db)));
  r.post('/queue/next', (_req, res) => res.json({ shot: claimNext(db) }));
  r.post('/plans/:id/queue', (req, res) => {
    const id = parseId(req);
    if (!getPlan(db, id)) throw new HttpError(404, 'No such video plan');
    res.json({ queued: queuePlan(db, id) });
  });
  r.post('/runs/:id/queue', (req, res) => res.json(queueRun(db, parseId(req))));
  r.post('/runs/:id/unqueue', (req, res) => res.json(unqueueRun(db, parseId(req))));
  r.post('/runs/:id/fail', (req, res) => {
    const { reason } = parse(z.object({ reason: z.enum(FAIL_REASONS) }), req.body);
    res.json(failRun(db, parseId(req), reason));
  });
  /** The key the PC helper uses. Shown once when made; making a new one stops the old. */
  r.get('/runner-key', (_req, res) => res.json(runnerKeyStatus(db)));
  r.post('/runner-key', (_req, res) => res.status(201).json(makeRunnerKey(db)));
  r.delete('/runner-key', (_req, res) => {
    revokeRunnerKey(db);
    res.status(204).end();
  });

  // ---------- free credits ----------
  r.get('/free', (_req, res) => res.json(getFreeCredits(db)));
  /** A failed or extra try in Flow (positive), or credits given back (negative). */
  r.post('/free/adjust', (req, res) => {
    const { credits, note } = parse(
      z.object({ credits: z.number().int().min(-FLOW_DAILY_CREDITS).max(FLOW_DAILY_CREDITS).refine((n) => n !== 0, 'Enter the credits used'), note: z.string().trim().max(200).default('') }),
      req.body,
    );
    res.json(adjustCredits(db, credits, note || (credits > 0 ? 'Extra try in Flow' : 'Credits back')));
  });
  /** What Flow itself says is left. */
  r.post('/free/match', (req, res) => {
    const { left } = parse(z.object({ left: z.number().int().min(0).max(FLOW_DAILY_CREDITS) }), req.body);
    res.json(matchFlow(db, left));
  });

  return r;
}

/**
 * /api/runner: for the helper on the owner's PC only, signed in with the runner key, not the team
 * password. It can list and fetch reference pictures and hand in the clip for the shot being made.
 */
export function runnerRouter(db: Db, opts: { dir: () => string }) {
  const r = express.Router();
  r.use(requireRunnerKey(db));
  r.get('/ping', (_req, res) => res.json({ ok: true, queue: getQueue(db).shots.length }));
  r.get('/refs', (_req, res) => res.json(refFiles(db)));
  r.get('/refs/:name', (req, res) => {
    const ref = refFiles(db).find((f) => f.name === req.params.name);
    const file = ref ? assetFile(db, opts.dir(), ref.asset_id) : null;
    if (!file) throw new HttpError(404, 'No such picture');
    res.type(file.mime).sendFile(file.file);
  });
  r.post('/clip', async (req, res) => {
    const q = parse(hintSchema, req.query);
    const file = await receiveVideo(req, opts.dir(), undefined, q);
    res.status(201).json(attachRunnerClip(db, opts.dir(), file));
  });
  return r;
}
