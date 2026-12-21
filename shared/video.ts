// Video for the content studio: short cartoon clips made free in Google Flow (by the owner, from a run
// sheet the CRM writes) or, later, paid through an API. A video plan is a storyboard; each shot is a
// run. Free runs spend Flow's daily credits, tracked in a ledger here because Flow has no API.
import type { Character } from './content.ts';

/** ad: a promotion or launch; story: one clip for Instagram or WhatsApp Status; short: a cartoon short for Reels and Shorts. */
export const VIDEO_KINDS = ['short', 'story', 'ad'] as const;
export type VideoKind = (typeof VIDEO_KINDS)[number];
export const VIDEO_KIND_INFO: Record<VideoKind, { label: string; hint: string; shots: number; seconds: number }> = {
  short: { label: 'Cartoon short', hint: 'An infographic-style cartoon for Reels and Shorts, 3 to 5 clips', shots: 4, seconds: 24 },
  story: { label: 'Daily story', hint: 'One clip for Instagram or WhatsApp Status', shots: 1, seconds: 8 },
  ad: { label: 'Ad', hint: 'A promotion or launch, 3 to 5 clips with the product', shots: 4, seconds: 24 },
};

export const ASPECTS = ['9:16', '16:9'] as const;
export type Aspect = (typeof ASPECTS)[number];

// ---------- Google Flow (free) ----------
// Reported December 2026: re-check flow.google when Google changes them, and edit here only.
export const FLOW_DAILY_CREDITS = 50;
/** Flow's allowance refreshes 24 hours after the first generation that used it. */
export const FLOW_WINDOW_HOURS = 24;
/** Free video is reported paused at peak times: 2 to 5 PM UTC (7:30 to 10:30 PM in India). */
export const FLOW_PEAK_UTC = { from: 14, to: 17 } as const;

export const FLOW_MODELS = ['veo-3.1-lite', 'omni-flash-1.2'] as const;
export type FlowModel = (typeof FLOW_MODELS)[number];
export const RESOLUTIONS = ['360p', '720p'] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export interface FlowModelInfo {
  /** As it appears in Flow's model menu. */
  label: string;
  resolutions: Resolution[];
  /** Clip lengths Flow offers. */
  seconds: number[];
  /** Credits per clip, or per second at each resolution. */
  perClip: number | null;
  perSecond: Partial<Record<Resolution, number>>;
  good_for: string;
}
export const FLOW_MODEL_INFO: Record<FlowModel, FlowModelInfo> = {
  'veo-3.1-lite': {
    label: 'Veo 3.1 Lite',
    resolutions: ['720p'],
    seconds: [4, 6, 8],
    perClip: 10,
    perSecond: {},
    good_for: 'Plain shots: action, mood, product moments. Cheapest for 6 to 8 seconds.',
  },
  'omni-flash-1.2': {
    label: 'Omni Flash 1.2',
    resolutions: ['360p', '720p'],
    seconds: [2, 3, 4, 5, 6, 7, 8, 9, 10],
    perClip: null,
    perSecond: { '360p': 1, '720p': 3 },
    good_for: 'Talking characters and editing by chat. 360p for cheap drafts.',
  },
};

export function flowCredits(model: FlowModel, resolution: Resolution, seconds: number): number {
  const m = FLOW_MODEL_INFO[model];
  if (m.perClip != null) return m.perClip;
  return Math.ceil(seconds) * (m.perSecond[resolution] ?? m.perSecond['720p']!);
}

/** The nearest clip length the model offers, at least as long as asked (or its longest). */
export function fitSeconds(model: FlowModel, seconds: number): number {
  const opts = FLOW_MODEL_INFO[model].seconds;
  return opts.find((s) => s >= seconds) ?? opts[opts.length - 1];
}

/** The cheapest model that suits a shot: Omni only when someone speaks (Veo Lite otherwise). */
export function chooseModel(shot: { seconds: number; dialogue: string }): { model: FlowModel; resolution: Resolution; seconds: number } {
  if (shot.dialogue.trim()) return { model: 'omni-flash-1.2', resolution: '720p', seconds: fitSeconds('omni-flash-1.2', shot.seconds) };
  return { model: 'veo-3.1-lite', resolution: '720p', seconds: fitSeconds('veo-3.1-lite', shot.seconds) };
}

export const inFlowPeak = (iso: string) => {
  const h = new Date(iso).getUTCHours();
  return h >= FLOW_PEAK_UTC.from && h < FLOW_PEAK_UTC.to;
};

export interface LedgerEntry {
  id: number;
  /** run: a clip made from a run; adjust: a failed or retried generation, or a correction. */
  kind: 'run' | 'adjust';
  model: string | null;
  resolution: string | null;
  seconds: number | null;
  /** Credits spent; negative gives credits back. */
  credits: number;
  run_id: number | null;
  note: string;
  created_at: string;
}

export interface FreeCredits {
  limit: number;
  used: number;
  left: number;
  /** When the allowance comes back (24 hours after the window's first spend), or null if nothing is spent. */
  refreshes_at: string | null;
  /** Spending in the current window, newest first. */
  entries: LedgerEntry[];
  peak_now: boolean;
}

/**
 * Today's free credits from the ledger. A window opens with the first spend after the last window
 * closed and lasts 24 hours; everything inside it counts against the 50.
 */
export function freeCredits(entries: LedgerEntry[], now: string, limit = FLOW_DAILY_CREDITS): FreeCredits {
  const sorted = [...entries].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const span = FLOW_WINDOW_HOURS * 3_600_000;
  const t = Date.parse(now);
  let start: number | null = null;
  for (const e of sorted) {
    const at = Date.parse(e.created_at);
    if (at > t) break;
    if (e.credits > 0 && (start == null || at >= start + span)) start = at;
  }
  const open = start != null && t < start + span;
  const inWindow = open ? sorted.filter((e) => Date.parse(e.created_at) >= start! && Date.parse(e.created_at) <= t) : [];
  const used = Math.max(0, inWindow.reduce((s, e) => s + e.credits, 0));
  return {
    limit,
    used,
    left: Math.max(0, limit - used),
    refreshes_at: open ? new Date(start! + span).toISOString() : null,
    entries: inWindow.reverse(),
    peak_now: inFlowPeak(now),
  };
}

// ---------- plans and runs ----------

export const RUN_STATUSES = ['planned', 'queued', 'running', 'made', 'needs_manual', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  planned: 'To make',
  queued: 'Queued for Claude',
  running: 'Being made',
  made: 'Made',
  needs_manual: 'Do it by hand',
  failed: 'Failed',
  cancelled: 'Dropped',
};
export const FAIL_REASONS = ['interface_changed', 'peak_pause', 'out_of_credits', 'safety_refusal', 'login_expired', 'timed_out', 'other'] as const;
export type FailReason = (typeof FAIL_REASONS)[number];

export interface VideoRun {
  id: number;
  plan_id: number;
  shot_no: number;
  tier: 'free' | 'paid';
  provider: string;
  model: string;
  runner: 'manual' | 'auto';
  status: RunStatus;
  fail_reason: FailReason | null;
  /** What happens in the shot, as planned; the full prompt is built from it with the cast and house rules. */
  action: string;
  dialogue: string;
  speaker: string | null;
  characters: string[];
  shows_pack: boolean;
  /** The complete, standalone prompt to paste into Flow. */
  prompt: string;
  /** Library pictures to attach in Flow, in order. */
  refs: number[];
  seconds: number;
  resolution: Resolution;
  aspect: Aspect;
  /** Free: Flow credits it should use. */
  credits: number;
  /** A cheap 360p test of another run. */
  draft_of: number | null;
  asset_id: number | null;
  file_name: string;
  /** Failed Auto tries; at AUTO_MAX_TRIES the shot goes back to by-hand. */
  attempts: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface VideoPlan {
  id: number;
  kind: VideoKind;
  title: string;
  idea: string;
  sku: string | null;
  characters: string[];
  aspect: Aspect;
  /** A caption idea for when it is posted. */
  caption: string;
  notes: string;
  /** Words in the plan the brand can't say. */
  warnings: string[];
  runs: VideoRun[];
  /** Whether the shots still to make fit in today's free credits. */
  fit: PlanFit;
  created_at: string;
}

export interface VideoPlanInput {
  kind: VideoKind;
  idea: string;
  characters: string[];
  sku: string | null;
  /** Target length in seconds; the planner splits it into clips. */
  seconds: number;
  aspect: Aspect;
}

export interface PlanFit {
  credits: number;
  left: number;
  fits: boolean;
  /** Run ids that don't fit in what is left, in shot order. */
  over: number[];
  refreshes_at: string | null;
}

/** Which planned shots fit in the credits left, in shot order. */
export function fitPlan(runs: Pick<VideoRun, 'id' | 'credits' | 'status' | 'tier'>[], left: number, refreshes_at: string | null): PlanFit {
  const todo = runs.filter((r) => r.tier === 'free' && ['planned', 'queued', 'needs_manual'].includes(r.status));
  let room = left;
  const over: number[] = [];
  for (const r of todo) {
    if (r.credits <= room) room -= r.credits;
    else over.push(r.id);
  }
  const credits = todo.reduce((s, r) => s + r.credits, 0);
  return { credits, left, fits: !over.length, over, refreshes_at };
}

/** File name the clip should be saved as, so it can be matched back to its run. */
export const runFileName = (planId: number, shotNo: number, title: string, draft = false) =>
  `kj-v${planId}-s${shotNo}${draft ? '-draft' : ''}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'clip'}.mp4`;

/**
 * The full standalone prompt for one shot. Video models don't remember earlier shots, so every
 * prompt restates the characters and the house rules.
 */
export function shotPrompt(p: {
  action: string;
  dialogue: string;
  speaker: string | null;
  cast: (Pick<Character, 'name' | 'look' | 'never_changes'> & { refs?: number[] })[];
  rules: string;
  seconds: number;
  aspect: Aspect;
  product: string | null;
  shows_pack: boolean;
}): string {
  const rules = p.rules
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return [
    `A ${p.seconds}-second ${p.aspect === '9:16' ? 'vertical 9:16' : 'horizontal 16:9'} clip for Kochin Jerky, a jerky brand from Kochi, Kerala.`,
    `Shot: ${p.action.trim()}`,
    p.dialogue.trim() && `${p.speaker ? `${p.speaker} says` : 'Spoken line'}: "${p.dialogue.trim()}"`,
    ...p.cast.map((c) => `${c.name}: ${[c.look.trim(), c.never_changes.trim() && `Always: ${c.never_changes.trim()}`, c.refs?.length && 'Match the attached reference sheet exactly.'].filter(Boolean).join(' ')}`),
    p.shows_pack && p.product && `The product is ${p.product}: show the pack only as in the attached pack photo, label facing away or out of focus. Never draw or invent label text.`,
    rules.length && `Style and rules:\n${rules.map((r) => `- ${r}`).join('\n')}`,
    'No on-screen text, captions, letters, numbers, logos or watermarks.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface SheetRef {
  id: number;
  /** Name to save it under, so it is easy to find when attaching in Flow. */
  file_name: string;
  /** What it is: a character's sheet or the pack. */
  what: string;
}

export const FLOW_URL = 'https://labs.google/fx/tools/flow';

/**
 * The run sheet for a free shot: numbered steps a person or a browser agent can follow in Flow
 * without guessing. Flow's button names change, so each step says what to do as well as where.
 */
export function runSheet(p: { run: VideoRun; title: string; shots: number; refs: SheetRef[]; left: number }): string {
  const { run } = p;
  const m = FLOW_MODEL_INFO[run.model as FlowModel];
  const label = m?.label ?? run.model;
  const draft = run.draft_of != null;
  const steps = [
    `Open Google Flow (${FLOW_URL}) in Chrome, signed in to the Google account you use for Flow. Open the project "${p.title}", or start a new project with that name.`,
    'Start a new video from a text prompt with reference pictures (Flow calls them ingredients; the button name may differ).',
    `In the model menu choose "${label}". Set the shape to ${run.aspect === '9:16' ? 'portrait 9:16' : 'landscape 16:9'}${m && m.seconds.length > 1 ? `, the length to ${run.seconds} seconds` : ''} and the quality to ${run.resolution} where Flow offers it.`,
    p.refs.length
      ? `Attach these pictures, in this order:\n${p.refs.map((r, i) => `   ${String.fromCharCode(97 + i)}. ${r.file_name} (${r.what})`).join('\n')}`
      : 'No pictures to attach for this shot.',
    'Paste the prompt below into the prompt box exactly as it is.',
    `Generate. It should use ${run.credits} credit${run.credits === 1 ? '' : 's'}. If Flow says free video is paused (peak hours, about 7:30 to 10:30 PM India time), stop and do it in the morning.`,
    'Watch the clip. If it is wrong, change the prompt and generate again. Each try uses credits: note the extra tries under Free credits in the Video tab.',
    `Download the clip as MP4${draft ? '' : ` at ${run.resolution}`} and save it as ${run.file_name}`,
    `In the CRM: Content → Video → "${p.title}" → shot ${run.shot_no} → Upload clip.`,
  ];
  return [
    `RUN SHEET: ${p.title}, shot ${run.shot_no} of ${p.shots}${draft ? ' (360p draft)' : ''}  [run ${run.id}]`,
    `Free · Google Flow · ${label} · ${run.resolution} · ${run.seconds} s · ${run.aspect} · ${run.credits} credits (${p.left} left now)`,
    '',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    'PROMPT',
    '------',
    run.prompt,
    '------',
  ].join('\n');
}

// ---------- Auto (Claude in Chrome on the owner's PC) ----------

/** A queued shot not started within this many hours goes back to by-hand. */
export const AUTO_QUEUED_HOURS = 6;
/** A shot being made with no clip after this long counts as a failed try. */
export const AUTO_RUNNING_MINUTES = 30;
/** Failed tries before a shot goes back to by-hand. */
export const AUTO_MAX_TRIES = 3;
export const FAIL_REASON_LABELS: Record<FailReason, string> = {
  interface_changed: 'Flow looked different',
  peak_pause: 'Free video paused',
  out_of_credits: 'Out of credits',
  safety_refusal: 'Flow refused the prompt',
  login_expired: 'Signed out of Flow',
  timed_out: 'Took too long',
  other: 'Something else',
};

/** A reference picture under the fixed name it has in the PC folder and in Flow. */
export interface RefFile {
  asset_id: number;
  name: string;
  what: string;
}
export interface AutoShot {
  run: VideoRun;
  title: string;
  refs: RefFile[];
  steps: string[];
  prompt: string;
  left: number;
}
export interface AutoQueue {
  shots: VideoRun[];
  current: AutoShot | null;
  free: FreeCredits;
  peak_now: boolean;
}
