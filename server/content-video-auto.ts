// Auto: Claude in Chrome makes queued free shots in Google Flow on the owner's PC, one at a time.
// The owner starts each session by hand; nothing here can start Flow or spend money on its own.
// A small helper on the PC (scripts/flow-helper.mjs) keeps the reference pictures in a local
// folder and uploads each downloaded clip to the shot being made, using the runner key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import type { Db } from './db.ts';
import { getSetting, setSetting } from './db.ts';
import { HttpError } from './http.ts';
import { assetFile, getAsset, getBrand } from './content.ts';
import { attachClip, getFreeCredits, getRun } from './content-video.ts';
import {
  AUTO_MAX_TRIES,
  AUTO_QUEUED_HOURS,
  AUTO_RUNNING_MINUTES,
  FLOW_MODEL_INFO,
  FLOW_URL,
  inFlowPeak,
  type AutoQueue,
  type AutoShot,
  type FailReason,
  type FlowModel,
  type RefFile,
  type VideoRun,
} from '../shared/video.ts';

const iso = (d = new Date()) => d.toISOString();
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);

/** Adds the try counter to shots made before Auto existed. Safe to run on every start. */
export function migrateVideoAuto(db: Db) {
  const cols = (db.prepare('PRAGMA table_info(content_video_runs)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('attempts')) db.exec('ALTER TABLE content_video_runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
}

// ---------- runner key (for the PC helper only) ----------

const KEY_SETTING = 'video_runner_key';
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Makes a new key, replacing the old one. Only its hash is stored; the key is shown once. */
export function makeRunnerKey(db: Db, now = new Date()) {
  const key = `kjr_${crypto.randomBytes(24).toString('base64url')}`;
  setSetting(db, KEY_SETTING, JSON.stringify({ hash: hash(key), created_at: iso(now) }));
  return { key, created_at: iso(now) };
}
export function runnerKeyStatus(db: Db): { created_at: string | null } {
  const raw = getSetting(db, KEY_SETTING);
  return { created_at: raw ? (JSON.parse(raw) as { created_at: string }).created_at : null };
}
export function revokeRunnerKey(db: Db) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(KEY_SETTING);
}
/** Lets the helper in with `Authorization: Bearer <key>`; used only on /api/runner. */
export function requireRunnerKey(db: Db) {
  return (req: Request, res: Response, next: NextFunction) => {
    const raw = getSetting(db, KEY_SETTING);
    const given = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (raw && given) {
      const a = Buffer.from(hash(given));
      const b = Buffer.from((JSON.parse(raw) as { hash: string }).hash);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
    }
    res.status(401).json({ error: 'Runner key missing or wrong. Make a new one in Content → Video → Auto.' });
  };
}

// ---------- reference pictures under fixed names ----------

/** Every picture a queued shot may need, named the same way every time: toro-1.png, pack-kj-pepper.jpg. */
export function refFiles(db: Db): RefFile[] {
  const out = new Map<number, RefFile>();
  for (const c of getBrand(db).characters) {
    c.refs.forEach((id, i) => {
      const f = assetFile(db, '', id);
      if (f) out.set(id, { asset_id: id, name: `${slug(c.name) || 'character'}-${i + 1}${path.extname(f.file) || '.png'}`, what: `${c.name} reference sheet${i === 0 ? '' : ` ${i + 1}`}` });
    });
  }
  const rows = db.prepare("SELECT refs FROM content_video_runs WHERE status IN ('queued', 'running', 'planned', 'needs_manual', 'failed')").all() as { refs: string }[];
  for (const id of new Set(rows.flatMap((r) => JSON.parse(r.refs) as number[]))) {
    if (out.has(id)) continue;
    const a = getAsset(db, id);
    const f = assetFile(db, '', id);
    if (!a || !f) continue;
    const base = a.kind === 'pack' ? `pack-${slug(a.sku || a.label || String(id))}` : `${a.kind}-${slug(a.label || String(id))}`;
    out.set(id, { asset_id: id, name: `${base}${path.extname(f.file) || '.png'}`, what: a.kind === 'pack' ? 'the real pack' : a.label || a.kind });
  }
  return [...out.values()];
}

// ---------- the queue ----------

const QUEUEABLE = ['planned', 'needs_manual', 'failed'];

export function queueRun(db: Db, id: number, now = new Date()): VideoRun {
  const run = getRun(db, id);
  if (!run) throw new HttpError(404, 'No such shot');
  if (run.tier !== 'free') throw new HttpError(409, 'Only free shots can go to Auto.');
  if (!QUEUEABLE.includes(run.status)) throw new HttpError(409, 'Only shots still to make can go to Auto.');
  db.prepare("UPDATE content_video_runs SET status = 'queued', runner = 'auto', fail_reason = NULL, attempts = 0, claimed_at = NULL, updated_at = ? WHERE id = ?").run(iso(now), id);
  return getRun(db, id)!;
}
export function unqueueRun(db: Db, id: number, now = new Date()): VideoRun {
  const run = getRun(db, id);
  if (!run) throw new HttpError(404, 'No such shot');
  if (run.status !== 'queued') throw new HttpError(409, 'This shot is not waiting for Auto.');
  db.prepare("UPDATE content_video_runs SET status = 'planned', runner = 'manual', updated_at = ? WHERE id = ?").run(iso(now), id);
  return getRun(db, id)!;
}
/** Sends every free shot of a plan that is still to make. Returns how many went. */
export function queuePlan(db: Db, planId: number, now = new Date()) {
  const ids = db.prepare(`SELECT id FROM content_video_runs WHERE plan_id = ? AND tier = 'free' AND status IN ('planned', 'needs_manual', 'failed') ORDER BY shot_no, id`).all(planId) as { id: number }[];
  for (const { id } of ids) queueRun(db, id, now);
  return ids.length;
}

/**
 * Timeouts are worked out when the queue is read, not on timers, because the app may have slept.
 * A shot waiting over AUTO_QUEUED_HOURS goes back to by-hand; one being made over
 * AUTO_RUNNING_MINUTES with no clip counts as a failed try.
 */
export function expireQueue(db: Db, now = new Date()) {
  const waitBefore = iso(new Date(now.getTime() - AUTO_QUEUED_HOURS * 3_600_000));
  db.prepare("UPDATE content_video_runs SET status = 'needs_manual', fail_reason = 'timed_out', updated_at = ? WHERE status = 'queued' AND updated_at < ?").run(iso(now), waitBefore);
  const runBefore = iso(new Date(now.getTime() - AUTO_RUNNING_MINUTES * 60_000));
  const stuck = db.prepare("SELECT id FROM content_video_runs WHERE status = 'running' AND claimed_at < ?").all(runBefore) as { id: number }[];
  for (const { id } of stuck) failRun(db, id, 'timed_out', now);
}

/** A try that didn't give a clip. Flow's pauses and sign-outs aren't the shot's fault and don't count. */
export function failRun(db: Db, id: number, reason: FailReason, now = new Date()): VideoRun {
  const run = getRun(db, id);
  if (!run) throw new HttpError(404, 'No such shot');
  if (run.status !== 'running') throw new HttpError(409, 'This shot is not being made.');
  const free = reason === 'peak_pause' || reason === 'out_of_credits' || reason === 'login_expired';
  const tries = run.attempts + (free ? 0 : 1);
  const status = tries >= AUTO_MAX_TRIES ? 'needs_manual' : 'queued';
  db.prepare('UPDATE content_video_runs SET status = ?, fail_reason = ?, attempts = ?, claimed_at = NULL, updated_at = ? WHERE id = ?').run(status, reason, tries, iso(now), id);
  return getRun(db, id)!;
}

const runningRun = (db: Db) => {
  const r = db.prepare("SELECT id FROM content_video_runs WHERE status = 'running' ORDER BY claimed_at LIMIT 1").get() as { id: number } | undefined;
  return r ? getRun(db, r.id) : null;
};

export function getQueue(db: Db, now = new Date()): AutoQueue {
  expireQueue(db, now);
  const ids = db.prepare("SELECT id FROM content_video_runs WHERE status IN ('queued', 'running') ORDER BY plan_id, shot_no, id").all() as { id: number }[];
  const running = runningRun(db);
  return {
    shots: ids.map(({ id }) => getRun(db, id)!),
    current: running ? autoShot(db, running, now) : null,
    free: getFreeCredits(db, now),
    peak_now: inFlowPeak(iso(now)),
  };
}

/** Takes the next queued shot (or returns the one already being made). Refuses rather than overspend. */
export function claimNext(db: Db, now = new Date()): AutoShot | null {
  expireQueue(db, now);
  const busy = runningRun(db);
  if (busy) return autoShot(db, busy, now);
  if (inFlowPeak(iso(now))) throw new HttpError(409, 'Flow pauses free video now (about 7:30 to 10:30 PM India time). Stop and run the queue later.');
  const next = db.prepare("SELECT id FROM content_video_runs WHERE status = 'queued' ORDER BY plan_id, shot_no, id LIMIT 1").get() as { id: number } | undefined;
  if (!next) return null;
  const run = getRun(db, next.id)!;
  const free = getFreeCredits(db, now);
  if (free.left < run.credits) {
    const when = free.refreshes_at ? ` They come back at ${new Date(free.refreshes_at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })} India time.` : '';
    throw new HttpError(409, `Not enough free credits: this shot needs ${run.credits} and ${free.left} are left.${when} Stop for today.`);
  }
  db.prepare("UPDATE content_video_runs SET status = 'running', claimed_at = ?, updated_at = ? WHERE id = ?").run(iso(now), iso(now), run.id);
  return autoShot(db, getRun(db, run.id)!, now);
}

/** What Claude in Chrome follows for one shot. */
export function autoShot(db: Db, run: VideoRun, now = new Date()): AutoShot {
  const plan = db.prepare('SELECT title FROM content_video_plans WHERE id = ?').get(run.plan_id) as { title: string };
  const names = new Map(refFiles(db).map((r) => [r.asset_id, r]));
  const refs = run.refs.map((id) => names.get(id)).filter((r): r is RefFile => !!r);
  const m = FLOW_MODEL_INFO[run.model as FlowModel];
  const label = m?.label ?? run.model;
  const steps = [
    `In the Flow tab (${FLOW_URL}), open the project "${plan.title}", or make a new project with that name.`,
    'Start a new video from a prompt with pictures (Flow calls them ingredients or frames).',
    `Choose the model "${label}". Shape ${run.aspect === '9:16' ? 'portrait 9:16' : 'landscape 16:9'}${m && m.seconds.length > 1 ? `, ${run.seconds} seconds` : ''}, quality ${run.resolution} where Flow offers it. Make 1 output, not 2 or 4.`,
    refs.length
      ? `Attach these pictures in this order. If Flow already has them uploaded under these names, pick them there; otherwise upload them from the folder C:\\KochinJerky\\Flow\\refs:\n${refs.map((r, i) => `   ${String.fromCharCode(97 + i)}. ${r.name} (${r.what})`).join('\n')}`
      : 'No pictures for this shot.',
    'Paste the prompt below into the prompt box exactly as it is, then generate.',
    `Wait for the clip (usually 1 to 3 minutes). It should cost ${run.credits} credits. If Flow says free video is paused, out of credits, or signed out, press the matching "It failed" button on the runner page and stop.`,
    'If Flow refuses the prompt or the clip clearly ignores the prompt, press "It failed" with that reason. Do not retry on your own.',
    'Download the clip as MP4. The helper on this PC uploads it to the CRM by itself; when it arrives the runner page stops saying "Making" and shows the "Next shot" button again (wait up to 2 minutes).',
    'Then press "Next shot" on the runner page and repeat until it says the queue is empty or to stop.',
  ];
  return {
    run,
    title: plan.title,
    refs,
    steps,
    prompt: run.prompt,
    left: getFreeCredits(db, now).left,
  };
}

/** The clip the helper found in Downloads: goes to the one shot being made. */
export function attachRunnerClip(db: Db, dir: string, file: Parameters<typeof attachClip>[3], now = new Date()): VideoRun {
  const run = runningRun(db);
  if (!run) {
    fs.rmSync(file.tmp, { force: true });
    throw new HttpError(409, 'No shot is being made, so this clip has nowhere to go. Upload it by hand in the Video tab.');
  }
  const made = attachClip(db, dir, run.id, file, null, now);
  db.prepare('UPDATE content_video_runs SET claimed_at = NULL WHERE id = ?').run(run.id);
  return made;
}
