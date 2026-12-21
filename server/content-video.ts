// Video for the content studio (see shared/video.ts): storyboards made into runs, free runs made by
// the owner in Google Flow from a run sheet and uploaded back, and the ledger of Flow's free credits.
// Nothing here calls a paid service; paid generation is a separate, opt-in step.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { z } from 'zod';
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { addVideoFile, assetFile, deleteAsset, getAsset, getBrand, neverSayList, packFor, storeProducts } from './content.ts';
import type { ContentCaller } from './content-ai.ts';
import { claudeProblem } from './claude-errors.ts';
import { checkCopy, type Character } from '../shared/content.ts';
import {
  FLOW_MODEL_INFO,
  VIDEO_KIND_INFO,
  chooseModel,
  fitPlan,
  fitSeconds,
  flowCredits,
  freeCredits,
  runFileName,
  runSheet,
  shotPrompt,
  type Aspect,
  type FailReason,
  type FlowModel,
  type FreeCredits,
  type LedgerEntry,
  type Resolution,
  type RunStatus,
  type SheetRef,
  type VideoKind,
  type VideoPlan,
  type VideoPlanInput,
  type VideoRun,
} from '../shared/video.ts';

export const SCHEMA_VIDEO = `
CREATE TABLE IF NOT EXISTS content_video_plans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,             -- short | story | ad
  title       TEXT NOT NULL,
  idea        TEXT NOT NULL DEFAULT '',
  sku         TEXT,
  characters  TEXT NOT NULL DEFAULT '[]', -- JSON names
  aspect      TEXT NOT NULL DEFAULT '9:16',
  caption     TEXT NOT NULL DEFAULT '',
  notes       TEXT NOT NULL DEFAULT '',
  warnings    TEXT NOT NULL DEFAULT '[]', -- JSON string[]
  created_at  TEXT NOT NULL
);
-- One clip to make. Free runs are made in Flow by hand (runner manual) or, later, by Claude in Chrome (auto).
CREATE TABLE IF NOT EXISTS content_video_runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id         INTEGER NOT NULL,
  shot_no         INTEGER NOT NULL,
  tier            TEXT NOT NULL DEFAULT 'free',   -- free | paid
  provider        TEXT NOT NULL DEFAULT 'flow',   -- flow | gemini | fal
  model           TEXT NOT NULL,
  runner          TEXT NOT NULL DEFAULT 'manual', -- manual | auto
  status          TEXT NOT NULL DEFAULT 'planned',
  fail_reason     TEXT,
  action          TEXT NOT NULL DEFAULT '',
  dialogue        TEXT NOT NULL DEFAULT '',
  speaker         TEXT,
  characters      TEXT NOT NULL DEFAULT '[]',
  shows_pack      INTEGER NOT NULL DEFAULT 0,
  prompt          TEXT NOT NULL,
  refs            TEXT NOT NULL DEFAULT '[]',     -- JSON asset ids
  seconds         REAL NOT NULL,
  resolution      TEXT NOT NULL,
  aspect          TEXT NOT NULL DEFAULT '9:16',
  credits         INTEGER NOT NULL DEFAULT 0,     -- free: Flow credits planned
  est_cost_usd    REAL,                           -- paid
  actual_cost_usd REAL,
  job_id          TEXT,                           -- paid: the provider's job, to resume after a restart
  draft_of        INTEGER,
  asset_id        INTEGER,
  post_id         INTEGER,
  file_name       TEXT NOT NULL,
  claimed_at      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_video_runs_plan ON content_video_runs(plan_id, shot_no);
CREATE INDEX IF NOT EXISTS idx_video_runs_status ON content_video_runs(status);
-- Flow's free credits: what each made clip used, plus corrections for failed or extra tries.
CREATE TABLE IF NOT EXISTS content_free_ledger (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,              -- run | adjust
  provider    TEXT NOT NULL DEFAULT 'flow',
  model       TEXT,
  resolution  TEXT,
  seconds     REAL,
  credits     INTEGER NOT NULL,
  run_id      INTEGER,
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_free_ledger_run ON content_free_ledger(run_id) WHERE kind = 'run';
CREATE INDEX IF NOT EXISTS idx_free_ledger_time ON content_free_ledger(created_at);
`;

const iso = (d = new Date()) => d.toISOString();
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
/** Rejected clips are deleted from the library after this many days. */
export const DROPPED_KEEP_DAYS = 14;

// ---------- the free-credit ledger ----------

interface LedgerRow extends Omit<LedgerEntry, 'kind'> {
  kind: LedgerEntry['kind'];
}
function ledgerSince(db: Db, since: string): LedgerEntry[] {
  return db.prepare('SELECT id, kind, model, resolution, seconds, credits, run_id, note, created_at FROM content_free_ledger WHERE created_at >= ? ORDER BY created_at').all(since) as unknown as LedgerRow[];
}
export function getFreeCredits(db: Db, now = new Date()): FreeCredits {
  // Two windows back is enough to find where the current one opened.
  return freeCredits(ledgerSince(db, iso(new Date(now.getTime() - 48 * 3_600_000))), iso(now));
}
export function adjustCredits(db: Db, credits: number, note: string, now = new Date()) {
  db.prepare("INSERT INTO content_free_ledger (kind, credits, note, created_at) VALUES ('adjust', ?, ?, ?)").run(credits, note.slice(0, 200), iso(now));
  return getFreeCredits(db, now);
}
/** The owner reads what Flow says is left; the ledger is corrected to match. */
export function matchFlow(db: Db, left: number, now = new Date()) {
  const c = getFreeCredits(db, now);
  const delta = c.limit - left - c.used;
  return delta ? adjustCredits(db, delta, `Matched Flow: ${left} left`, now) : c;
}

// ---------- reading plans and runs ----------

interface RunRow {
  id: number;
  plan_id: number;
  shot_no: number;
  tier: 'free' | 'paid';
  provider: string;
  model: string;
  runner: 'manual' | 'auto';
  status: RunStatus;
  fail_reason: FailReason | null;
  action: string;
  dialogue: string;
  speaker: string | null;
  characters: string;
  shows_pack: number;
  prompt: string;
  refs: string;
  seconds: number;
  resolution: Resolution;
  aspect: Aspect;
  credits: number;
  draft_of: number | null;
  asset_id: number | null;
  attempts: number | null;
  file_name: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}
const toRun = (r: RunRow): VideoRun => ({
  id: r.id,
  plan_id: r.plan_id,
  shot_no: r.shot_no,
  tier: r.tier,
  provider: r.provider,
  model: r.model,
  runner: r.runner,
  status: r.status,
  fail_reason: r.fail_reason,
  action: r.action,
  dialogue: r.dialogue,
  speaker: r.speaker,
  characters: JSON.parse(r.characters) as string[],
  shows_pack: !!r.shows_pack,
  prompt: r.prompt,
  refs: JSON.parse(r.refs) as number[],
  seconds: r.seconds,
  resolution: r.resolution,
  aspect: r.aspect,
  credits: r.credits,
  draft_of: r.draft_of,
  asset_id: r.asset_id,
  attempts: r.attempts ?? 0,
  file_name: r.file_name,
  created_at: r.created_at,
  updated_at: r.updated_at,
  finished_at: r.finished_at,
});
const runRow = (db: Db, id: number) => db.prepare('SELECT * FROM content_video_runs WHERE id = ?').get(id) as RunRow | undefined;
export function getRun(db: Db, id: number): VideoRun | null {
  const r = runRow(db, id);
  return r ? toRun(r) : null;
}

interface PlanRow {
  id: number;
  kind: VideoKind;
  title: string;
  idea: string;
  sku: string | null;
  characters: string;
  aspect: Aspect;
  caption: string;
  notes: string;
  warnings: string;
  created_at: string;
}
function toPlan(db: Db, p: PlanRow, credits: FreeCredits): VideoPlan {
  const runs = (db.prepare('SELECT * FROM content_video_runs WHERE plan_id = ? ORDER BY shot_no, id').all(p.id) as unknown as RunRow[]).map(toRun);
  return {
    id: p.id,
    kind: p.kind,
    title: p.title,
    idea: p.idea,
    sku: p.sku,
    characters: JSON.parse(p.characters) as string[],
    aspect: p.aspect,
    caption: p.caption,
    notes: p.notes,
    warnings: JSON.parse(p.warnings) as string[],
    runs,
    fit: fitPlan(runs, credits.left, credits.refreshes_at),
    created_at: p.created_at,
  };
}
export function getPlan(db: Db, id: number, now = new Date()): VideoPlan | null {
  const p = db.prepare('SELECT * FROM content_video_plans WHERE id = ?').get(id) as PlanRow | undefined;
  return p ? toPlan(db, p, getFreeCredits(db, now)) : null;
}
export function listPlans(db: Db, now = new Date(), limit = 30): VideoPlan[] {
  const credits = getFreeCredits(db, now);
  return (db.prepare('SELECT * FROM content_video_plans ORDER BY id DESC LIMIT ?').all(limit) as unknown as PlanRow[]).map((p) => toPlan(db, p, credits));
}
export function deletePlan(db: Db, id: number) {
  return transaction(db, () => {
    db.prepare('DELETE FROM content_video_runs WHERE plan_id = ?').run(id);
    return db.prepare('DELETE FROM content_video_plans WHERE id = ?').run(id).changes > 0;
  });
}

// ---------- planning ----------

const VIDEO_DIRECTION_SYSTEM = `You are the director of short cartoon videos for Kochin Jerky Company, a small jerky maker in Kochi, Kerala. You write the storyboard for one video that a video AI (Google's Veo or Omni in the Flow app) will make clip by clip. The videos go on Instagram Reels, Stories and YouTube Shorts and must stop the scroll: a clear hook in the first two seconds, one idea, a payoff.

Kinds:
- "short": a viral, infographic-style cartoon short. The characters act out one surprising, true idea about jerky, protein, heat or snacking, like a mini explainer with a joke. 3 to 5 clips.
- "story": one clip for a daily story: a quick gag, reaction or tease. 1 clip.
- "ad": a promotion or launch: hook, the product moment, a reason to buy. 3 to 5 clips.

For each clip write:
- action: what we see, in present tense, concrete and visual: who is where, what they do, the camera (angle, move, framing) and the light. 40 to 90 words. Name the characters exactly as given. The model remembers nothing between clips, so never say "again" or refer to earlier clips.
- seconds: 4 to 8 (one clip for a story can be up to 8).
- dialogue: one short spoken line, or "" for none. Most clips need none. Speech costs more, so use it only where it makes the joke.
- speaker: who says it, or null.
- characters: the names of the characters in this clip.
- shows_pack: true only when the product pack should be in the clip.

Rules:
- Follow the brand's video rules exactly.
- Never put text, captions, numbers, prices, logos or label words in the picture. Facts and figures go in the caption or are added afterwards; say what the visual is instead (a character flexing, a meter filling, a pile shrinking).
- Only say facts from the brand's fact list. Never claim anything in the never-say list.
- Keep it kind and funny; no violence beyond cartoon slapstick, no real people.

Also write a short title (under 50 characters) and a caption for the post in the brand's voice (two or three short lines, no hashtags).`;

const StoryboardOut = z.object({
  title: z.string(),
  caption: z.string(),
  shots: z
    .array(
      z.object({
        action: z.string(),
        seconds: z.number(),
        dialogue: z.string(),
        speaker: z.string().nullable(),
        characters: z.array(z.string()),
        shows_pack: z.boolean(),
      }),
    )
    .min(1)
    .max(6),
});
type Storyboard = z.infer<typeof StoryboardOut>;

/** Without Claude: the idea split into even clips, for the owner to edit. */
function plainStoryboard(input: VideoPlanInput, cast: Character[]): Storyboard {
  const n = input.kind === 'story' ? 1 : Math.min(5, Math.max(1, Math.ceil(input.seconds / 8)));
  const each = Math.min(8, Math.max(4, Math.round(input.seconds / n)));
  return {
    title: input.idea.trim().slice(0, 50) || VIDEO_KIND_INFO[input.kind].label,
    caption: '',
    shots: Array.from({ length: n }, (_, i) => ({
      action: n === 1 ? input.idea.trim() : `Part ${i + 1} of ${n}: ${input.idea.trim()}`,
      seconds: each,
      dialogue: '',
      speaker: null,
      characters: cast.map((c) => c.name),
      shows_pack: input.kind === 'ad' && i === n - 1,
    })),
  };
}

/** Each character's main sheet, then the pack shot when the pack is in the clip. Flow takes up to three pictures. */
function shotRefs(db: Db, cast: Character[], showsPack: boolean, sku: string | null): number[] {
  const out = cast.map((c) => c.refs[0]).filter((id): id is number => id != null);
  const pack = showsPack ? packFor(db, sku) : null;
  return [...(pack ? [pack] : []), ...out].slice(0, 3);
}

export async function planVideo(db: Db, call: ContentCaller | null, input: VideoPlanInput, now = new Date()): Promise<VideoPlan> {
  const b = getBrand(db);
  const byName = new Map(b.characters.map((c) => [c.name.toLowerCase(), c]));
  const cast = input.characters.map((n) => {
    const c = byName.get(n.trim().toLowerCase());
    if (!c) throw new HttpError(400, `No character called ${n} in the brand guide.`);
    return c;
  });
  const product = storeProducts(db).find((p) => p.sku === input.sku) ?? null;

  let board: Storyboard;
  let notes = '';
  if (!call) {
    board = plainStoryboard(input, cast);
    notes = 'Claude is not set up, so the idea was split into even clips. Edit each shot before making it.';
  } else {
    const user = [
      `Kind: ${input.kind} (${VIDEO_KIND_INFO[input.kind].hint}). Target length: about ${input.seconds} seconds. Frame: ${input.aspect}.`,
      `The idea: ${input.idea.trim()}`,
      product ? `Product: ${product.name}. ${product.description.slice(0, 300)}` : 'No specific product.',
      '',
      'Characters:',
      ...(cast.length ? cast.map((c) => `- ${c.name}: ${c.look} Personality: ${c.personality}`) : ['- none: no characters, objects and food only']),
      '',
      'Video rules:',
      ...b.video_rules.split('\n').filter(Boolean).map((l) => `- ${l}`),
      '',
      `Brand voice: ${b.voice}`,
      'Facts we can say:',
      ...b.facts.split('\n').filter(Boolean).map((l) => `- ${l}`),
      'Never say:',
      ...b.never_say.split('\n').filter(Boolean).map((l) => `- ${l}`),
    ].join('\n');
    try {
      board = await call(VIDEO_DIRECTION_SYSTEM, user, StoryboardOut);
    } catch (err) {
      const why = claudeProblem(err);
      if (!why) throw err;
      console.error('Video plan without Claude:', why);
      board = plainStoryboard(input, cast);
      notes = `${why} The idea was split into even clips instead. Edit each shot before making it.`;
    }
  }
  if (input.kind === 'story') board.shots = board.shots.slice(0, 1);

  const warnings = checkCopy(
    Object.fromEntries([['caption', board.caption], ...board.shots.map((s, i) => [`shot ${i + 1} line`, s.dialogue])]),
    neverSayList(b),
  )
    .filter((i) => i.level === 'error')
    .map((i) => `${i.field}: ${i.text}`);

  const at = iso(now);
  const title = board.title.trim().slice(0, 80) || VIDEO_KIND_INFO[input.kind].label;
  return transaction(db, () => {
    const planId = Number(
      db
        .prepare('INSERT INTO content_video_plans (kind, title, idea, sku, characters, aspect, caption, notes, warnings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.kind, title, input.idea.trim(), input.sku, JSON.stringify(cast.map((c) => c.name)), input.aspect, board.caption.trim(), notes, JSON.stringify(warnings), at).lastInsertRowid,
    );
    board.shots.forEach((s, i) => {
      const inShot = cast.filter((c) => s.characters.some((n) => n.trim().toLowerCase() === c.name.toLowerCase()));
      const pick = chooseModel({ seconds: Math.min(10, Math.max(2, s.seconds)), dialogue: s.dialogue });
      insertRun(db, {
        plan_id: planId,
        shot_no: i + 1,
        title,
        action: s.action.trim(),
        dialogue: s.dialogue.trim(),
        speaker: s.speaker?.trim() || null,
        cast: inShot,
        shows_pack: s.shows_pack && !!input.sku,
        sku: input.sku,
        product: product?.name ?? null,
        rules: b.video_rules,
        model: pick.model,
        resolution: pick.resolution,
        seconds: pick.seconds,
        aspect: input.aspect,
        draft_of: null,
        at,
      });
    });
    return getPlan(db, planId, now)!;
  });
}

function insertRun(
  db: Db,
  r: {
    plan_id: number;
    shot_no: number;
    title: string;
    action: string;
    dialogue: string;
    speaker: string | null;
    cast: Character[];
    shows_pack: boolean;
    sku: string | null;
    product: string | null;
    rules: string;
    model: FlowModel;
    resolution: Resolution;
    seconds: number;
    aspect: Aspect;
    draft_of: number | null;
    at: string;
    prompt?: string;
  },
) {
  const prompt =
    r.prompt ??
    shotPrompt({ action: r.action, dialogue: r.dialogue, speaker: r.speaker, cast: r.cast, rules: r.rules, seconds: r.seconds, aspect: r.aspect, product: r.product, shows_pack: r.shows_pack });
  return Number(
    db
      .prepare(
        `INSERT INTO content_video_runs (plan_id, shot_no, model, action, dialogue, speaker, characters, shows_pack, prompt, refs, seconds, resolution, aspect, credits, draft_of, file_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.plan_id,
        r.shot_no,
        r.model,
        r.action,
        r.dialogue,
        r.speaker,
        JSON.stringify(r.cast.map((c) => c.name)),
        r.shows_pack ? 1 : 0,
        prompt,
        JSON.stringify(shotRefs(db, r.cast, r.shows_pack, r.sku)),
        r.seconds,
        r.resolution,
        r.aspect,
        flowCredits(r.model, r.resolution, r.seconds),
        r.draft_of,
        runFileName(r.plan_id, r.shot_no, r.title, r.draft_of != null),
        r.at,
        r.at,
      ).lastInsertRowid,
  );
}

// ---------- changing runs ----------

const EDITABLE: RunStatus[] = ['planned', 'needs_manual', 'failed'];

export interface RunPatch {
  action?: string;
  dialogue?: string;
  speaker?: string | null;
  characters?: string[];
  shows_pack?: boolean;
  model?: FlowModel;
  resolution?: Resolution;
  seconds?: number;
  /** A prompt written by hand; otherwise it is rebuilt from the shot. */
  prompt?: string;
}

export function updateRun(db: Db, id: number, patch: RunPatch, now = new Date()): VideoRun {
  const run = getRun(db, id);
  if (!run) throw new HttpError(404, 'No such shot');
  if (!EDITABLE.includes(run.status)) throw new HttpError(409, 'This shot is already made or being made.');
  const plan = db.prepare('SELECT * FROM content_video_plans WHERE id = ?').get(run.plan_id) as unknown as PlanRow;
  const b = getBrand(db);
  const model = patch.model ?? (run.model as FlowModel);
  const info = FLOW_MODEL_INFO[model];
  const resolution = info.resolutions.includes(patch.resolution ?? run.resolution) ? (patch.resolution ?? run.resolution) : info.resolutions[info.resolutions.length - 1];
  const seconds = fitSeconds(model, patch.seconds ?? run.seconds);
  const names = patch.characters ?? run.characters;
  const cast = b.characters.filter((c) => names.some((n) => n.toLowerCase() === c.name.toLowerCase()));
  const next = {
    action: patch.action?.trim() ?? run.action,
    dialogue: patch.dialogue?.trim() ?? run.dialogue,
    speaker: patch.speaker === undefined ? run.speaker : patch.speaker?.trim() || null,
    shows_pack: (patch.shows_pack ?? run.shows_pack) && !!plan.sku,
  };
  const product = storeProducts(db).find((p) => p.sku === plan.sku)?.name ?? null;
  const prompt =
    patch.prompt?.trim() ||
    shotPrompt({ ...next, cast, rules: b.video_rules, seconds, aspect: run.aspect, product });
  db.prepare(
    `UPDATE content_video_runs SET action = ?, dialogue = ?, speaker = ?, characters = ?, shows_pack = ?, model = ?, resolution = ?, seconds = ?, credits = ?, prompt = ?, refs = ?, updated_at = ? WHERE id = ?`,
  ).run(
    next.action,
    next.dialogue,
    next.speaker,
    JSON.stringify(cast.map((c) => c.name)),
    next.shows_pack ? 1 : 0,
    model,
    resolution,
    seconds,
    run.tier === 'free' ? flowCredits(model, resolution, seconds) : run.credits,
    prompt,
    JSON.stringify(shotRefs(db, cast, next.shows_pack, plan.sku)),
    iso(now),
    id,
  );
  return getRun(db, id)!;
}

/** A cheap 360p Omni test of a shot, before spending the full credits on the final. */
export function draftRun(db: Db, id: number, now = new Date()): VideoRun {
  const run = getRun(db, id);
  if (!run) throw new HttpError(404, 'No such shot');
  if (run.draft_of != null) throw new HttpError(400, 'This is already a draft.');
  const plan = db.prepare('SELECT * FROM content_video_plans WHERE id = ?').get(run.plan_id) as unknown as PlanRow;
  const b = getBrand(db);
  const cast = b.characters.filter((c) => run.characters.some((n) => n.toLowerCase() === c.name.toLowerCase()));
  const seconds = fitSeconds('omni-flash-1.2', run.seconds);
  const newId = insertRun(db, {
    plan_id: run.plan_id,
    shot_no: run.shot_no,
    title: plan.title,
    action: run.action,
    dialogue: run.dialogue,
    speaker: run.speaker,
    cast,
    shows_pack: run.shows_pack,
    sku: plan.sku,
    product: null,
    rules: b.video_rules,
    model: 'omni-flash-1.2',
    resolution: '360p',
    seconds,
    aspect: run.aspect,
    draft_of: run.id,
    at: iso(now),
    // Same words as the final, with the length the draft runs for.
    prompt: run.prompt.replace(/^A \d+(\.\d+)?-second/, `A ${seconds}-second`),
  });
  return getRun(db, newId)!;
}

/** Drop a shot (and its clip, after DROPPED_KEEP_DAYS), or bring a dropped one back. */
export function setDropped(db: Db, id: number, dropped: boolean, now = new Date()): VideoRun {
  const run = getRun(db, id);
  if (!run) throw new HttpError(404, 'No such shot');
  if (dropped) {
    if (run.status === 'running') throw new HttpError(409, 'This shot is being made. Wait for it, or mark it failed first.');
    db.prepare("UPDATE content_video_runs SET status = 'cancelled', updated_at = ? WHERE id = ?").run(iso(now), id);
  } else {
    if (run.status !== 'cancelled') throw new HttpError(409, 'This shot is not dropped.');
    db.prepare('UPDATE content_video_runs SET status = ?, updated_at = ? WHERE id = ?').run(run.asset_id ? 'made' : 'planned', iso(now), id);
  }
  return getRun(db, id)!;
}

/** Clips of dropped shots go after two weeks, to keep the disk clear. Returns how many were deleted. */
export function pruneDropped(db: Db, dir: string, now = new Date()) {
  const before = iso(new Date(now.getTime() - DROPPED_KEEP_DAYS * 86_400_000));
  const rows = db.prepare("SELECT id, asset_id FROM content_video_runs WHERE status = 'cancelled' AND asset_id IS NOT NULL AND updated_at < ?").all(before) as { id: number; asset_id: number }[];
  for (const r of rows) {
    deleteAsset(db, dir, r.asset_id);
    db.prepare('UPDATE content_video_runs SET asset_id = NULL WHERE id = ?').run(r.id);
  }
  return rows.length;
}

// ---------- run sheets ----------

export function sheetFor(db: Db, id: number, now = new Date()): { text: string; refs: (SheetRef & { url: string })[] } {
  const run = getRun(db, id);
  if (!run) throw new HttpError(404, 'No such shot');
  const plan = db.prepare('SELECT * FROM content_video_plans WHERE id = ?').get(run.plan_id) as unknown as PlanRow;
  const shots = (db.prepare('SELECT COUNT(DISTINCT shot_no) n FROM content_video_runs WHERE plan_id = ?').get(run.plan_id) as { n: number }).n;
  const refs = run.refs
    .map((rid, i) => {
      const a = getAsset(db, rid);
      const f = assetFile(db, '', rid);
      if (!a || !f) return null;
      const ext = path.extname(f.file) || '.png';
      const what = a.kind === 'character' ? `${a.label || 'character'} reference sheet` : a.kind === 'pack' ? 'the real pack' : a.label || a.kind;
      return { id: rid, url: a.url, what, file_name: `kj-v${run.plan_id}-s${run.shot_no}-ref${i + 1}-${slug(a.label || a.kind) || a.kind}${ext}` };
    })
    .filter((r): r is SheetRef & { url: string } => !!r);
  return { text: runSheet({ run, title: plan.title, shots, refs, left: getFreeCredits(db, now).left }), refs };
}

// ---------- video files ----------

export const VIDEO_TYPES: Record<string, { ext: string }> = {
  'video/mp4': { ext: 'mp4' },
  'video/quicktime': { ext: 'mov' },
  'video/webm': { ext: 'webm' },
};
/** Most bytes one upload may be; Hostinger's own limit may be lower. */
export const MAX_VIDEO_BYTES = Number(process.env.MAX_VIDEO_MB || 300) * 1024 * 1024;

/** Checks the first bytes really are a video of the kind claimed. */
export function sniffVideo(head: Buffer): 'mp4' | 'webm' | null {
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  if (head.length >= 8 && ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(head.toString('latin1', 4, 8))) return 'mp4';
  return null;
}

/** Walks the boxes in an MP4 / MOV buffer slice. */
function* boxes(buf: Buffer, start: number, end: number): Generator<{ type: string; body: number; end: number }> {
  let i = start;
  while (i + 8 <= end) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let body = i + 8;
    if (size === 1) {
      if (i + 16 > end) return;
      size = Number(buf.readBigUInt64BE(i + 8));
      body = i + 16;
    } else if (size === 0) size = end - i;
    if (size < 8 || i + size > end) return;
    yield { type, body, end: i + size };
    i += size;
  }
}

/** Width, height and length of an MP4 or MOV, read from its moov box (no ffmpeg needed). */
export function mp4Info(file: string): { width: number | null; height: number | null; duration_s: number | null } {
  const none = { width: null, height: null, duration_s: null };
  const fd = fs.openSync(file, 'r');
  try {
    const total = fs.fstatSync(fd).size;
    const head = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= total) {
      fs.readSync(fd, head, 0, 16, pos);
      let size = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      let hdr = 8;
      if (size === 1) {
        size = Number(head.readBigUInt64BE(8));
        hdr = 16;
      } else if (size === 0) size = total - pos;
      if (size < hdr) return none;
      if (type === 'moov') {
        if (size > 64 * 1024 * 1024) return none;
        const moov = Buffer.alloc(size - hdr);
        fs.readSync(fd, moov, 0, moov.length, pos + hdr);
        return parseMoov(moov);
      }
      pos += size;
    }
    return none;
  } finally {
    fs.closeSync(fd);
  }
}

function parseMoov(moov: Buffer) {
  let duration_s: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  for (const b of boxes(moov, 0, moov.length)) {
    if (b.type === 'mvhd') {
      const v = moov[b.body];
      const timescale = moov.readUInt32BE(b.body + (v === 1 ? 20 : 12));
      const dur = v === 1 ? Number(moov.readBigUInt64BE(b.body + 24)) : moov.readUInt32BE(b.body + 16);
      if (timescale) duration_s = Math.round((dur / timescale) * 100) / 100;
    }
    if (b.type === 'trak' && width == null) {
      for (const t of boxes(moov, b.body, b.end)) {
        if (t.type !== 'tkhd') continue;
        const v = moov[t.body];
        const at = t.body + (v === 1 ? 88 : 76);
        if (at + 8 > t.end) continue;
        const w = moov.readUInt32BE(at) / 65536;
        const h = moov.readUInt32BE(at + 4) / 65536;
        if (w && h) {
          width = Math.round(w);
          height = Math.round(h);
        }
      }
    }
  }
  return { width, height, duration_s };
}

/**
 * Streams an uploaded video to a temporary file in the content folder (never into memory), checks
 * its first bytes, and reads its size and length. The caller renames or deletes the file.
 */
export async function receiveVideo(
  req: Request,
  dir: string,
  maxBytes = MAX_VIDEO_BYTES,
  hint: { width?: number; height?: number; duration_s?: number } = {},
): Promise<{ tmp: string; mime: string; ext: string; width: number | null; height: number | null; duration_s: number | null }> {
  const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const type = VIDEO_TYPES[mime];
  if (!type) throw new HttpError(415, 'Send an MP4, MOV or WebM video.');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > maxBytes) throw new HttpError(413, `That video is over ${Math.round(maxBytes / 1048576)} MB.`);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.upload-${crypto.randomBytes(8).toString('hex')}`);
  const out = fs.createWriteStream(tmp);
  let bytes = 0;
  let head = Buffer.alloc(0);
  try {
    await new Promise<void>((resolve, reject) => {
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
        if (bytes > maxBytes) {
          req.pause();
          reject(new HttpError(413, `That video is over ${Math.round(maxBytes / 1048576)} MB.`));
          return;
        }
        if (!out.write(chunk)) {
          req.pause();
          out.once('drain', () => req.resume());
        }
      });
      req.on('end', () => out.end(resolve));
      req.on('error', reject);
      out.on('error', reject);
    });
    if (!bytes) throw new HttpError(400, 'The video was empty.');
    const kind = sniffVideo(head);
    if (!kind || (kind === 'webm') !== (type.ext === 'webm')) throw new HttpError(415, 'That file is not the video it says it is.');
    const info = kind === 'mp4' ? mp4Info(tmp) : { width: null, height: null, duration_s: null };
    // WebM headers are harder to read; the browser's own reading is used instead.
    return {
      tmp,
      mime,
      ext: type.ext,
      width: info.width ?? hint.width ?? null,
      height: info.height ?? hint.height ?? null,
      duration_s: info.duration_s ?? hint.duration_s ?? null,
    };
  } catch (e) {
    out.destroy();
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * A clip for a run, made in Flow and uploaded back. The run is made, and the ledger records the credits
 * once, however many times the clip is replaced. `credits` overrides the planned amount when the
 * owner knows what it really used.
 */
export function attachClip(
  db: Db,
  dir: string,
  runId: number,
  file: { tmp: string; mime: string; ext: string; width: number | null; height: number | null; duration_s: number | null },
  credits: number | null,
  now = new Date(),
): VideoRun {
  const run = getRun(db, runId);
  if (!run) {
    fs.rmSync(file.tmp, { force: true });
    throw new HttpError(404, 'No such shot');
  }
  const plan = db.prepare('SELECT * FROM content_video_plans WHERE id = ?').get(run.plan_id) as unknown as PlanRow;
  const old = run.asset_id;
  return transaction(db, () => {
    const asset = addVideoFile(db, dir, file.tmp, { ...file, sku: plan.sku, label: run.file_name.replace(/\.mp4$/, ''), source: 'ai' });
    db.prepare("UPDATE content_video_runs SET status = 'made', fail_reason = NULL, asset_id = ?, finished_at = ?, updated_at = ? WHERE id = ?").run(asset.id, iso(now), iso(now), runId);
    if (run.tier === 'free') {
      const spent = credits ?? run.credits;
      const had = db.prepare("SELECT id FROM content_free_ledger WHERE kind = 'run' AND run_id = ?").get(runId) as { id: number } | undefined;
      if (had) {
        if (credits != null) db.prepare('UPDATE content_free_ledger SET credits = ? WHERE id = ?').run(spent, had.id);
      } else {
        db.prepare("INSERT INTO content_free_ledger (kind, model, resolution, seconds, credits, run_id, note, created_at) VALUES ('run', ?, ?, ?, ?, ?, ?, ?)").run(
          run.model,
          run.resolution,
          run.seconds,
          spent,
          runId,
          `${plan.title}, shot ${run.shot_no}${run.draft_of != null ? ' (draft)' : ''}`,
          iso(now),
        );
      }
    }
    if (old && old !== asset.id) deleteAsset(db, dir, old);
    return getRun(db, runId)!;
  });
}
