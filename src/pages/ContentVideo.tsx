// The Video tab of the content studio: plan a short, story or ad; make each shot free in Google Flow
// from its run sheet; upload the clip back; keep count of Flow's free credits.
import { useEffect, useState } from 'react';
import { AutoCard } from './ContentAuto.tsx';
import { Bot, Clapperboard, Copy, Download, FileText, Pencil, RotateCcw, Trash2, Undo2, Upload, X } from 'lucide-react';
import {
  ASPECTS,
  FAIL_REASON_LABELS,
  FLOW_MODELS,
  FLOW_MODEL_INFO,
  RUN_STATUS_LABELS,
  VIDEO_KINDS,
  VIDEO_KIND_INFO,
  flowCredits,
  fitSeconds,
  type Aspect,
  type FlowModel,
  type Resolution,
  type VideoKind,
  type VideoPlan,
  type VideoRun,
} from '../../shared/video.ts';
import { istTime } from '../../shared/content.ts';
import { runSheet, useBrand, useFreeCredits, usePlanVideo, useProducts, useUploadVideo, useVideoAction, useVideoPlans } from '../content-api.ts';
import { assetUrl } from '../content/render.ts';
import { Modal } from '../components/Modal.tsx';
import { useToast } from '../components/Toast.tsx';

const hhmm = (iso: string) => {
  const t = istTime(iso);
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};
const copy = (text: string, toast: (m: string) => void, what = 'Copied') => navigator.clipboard.writeText(text).then(() => toast(what));

export function VideoTab() {
  const { data: plans, isLoading } = useVideoPlans();
  return (
    <div className="ct-video">
      <FreeCard />
      <AutoCard />
      <PlanForm />
      {isLoading && <div className="loading">Loading…</div>}
      {!isLoading && !plans?.length && <p className="empty">No videos planned yet.</p>}
      {plans?.map((p) => <PlanCard key={p.id} plan={p} />)}
    </div>
  );
}

// ---------- free credits ----------

function FreeCard() {
  const { data: c } = useFreeCredits();
  const act = useVideoAction();
  const toast = useToast();
  const [open, setOpen] = useState<'adjust' | 'match' | null>(null);
  const [n, setN] = useState('');
  const [note, setNote] = useState('');
  if (!c) return null;
  const submit = () => {
    const v = Number(n);
    if (!Number.isInteger(v)) return toast('Enter a whole number');
    act.mutate(
      open === 'adjust' ? { path: '/free/adjust', body: { credits: v, note } } : { path: '/free/match', body: { left: v } },
      { onSuccess: () => (setOpen(null), setN(''), setNote('')), onError: (e) => toast(e.message) },
    );
  };
  return (
    <section className="card ct-free">
      <div className="card-body ct-free-body">
        <div className="ct-free-meter" role="meter" aria-valuemin={0} aria-valuemax={c.limit} aria-valuenow={c.left} aria-label="Free Flow credits left">
          <span className="ct-free-big">{c.left}</span>
          <span className="subtle">of {c.limit} free Flow credits left</span>
          <span className="ct-free-bar">
            <span style={{ width: `${(c.left / c.limit) * 100}%` }} />
          </span>
          <span className="subtle">{c.refreshes_at ? `All ${c.limit} back at ${hhmm(c.refreshes_at)}` : 'Refreshes 24 hours after your first clip'}</span>
        </div>
        <div className="ct-free-tools">
          {c.peak_now && <p className="ct-warn">Flow pauses free video about now (7:30 to 10:30 PM). Make clips in the morning.</p>}
          {!c.peak_now && <p className="subtle">Free video is often paused 7:30 to 10:30 PM. Mornings work best.</p>}
          <div className="ct-sheet-actions">
            <button className="btn" onClick={() => setOpen('adjust')}>
              Note an extra try
            </button>
            <button className="btn" onClick={() => setOpen('match')}>
              Match what Flow shows
            </button>
          </div>
        </div>
      </div>
      {c.entries.length > 0 && (
        <details className="ct-free-log">
          <summary className="subtle">What used them ({c.entries.length})</summary>
          <ul>
            {c.entries.map((e) => (
              <li key={e.id}>
                <span>{hhmm(e.created_at)}</span> <span>{e.note || e.kind}</span> <strong>{e.credits > 0 ? `−${e.credits}` : `+${-e.credits}`}</strong>
              </li>
            ))}
          </ul>
        </details>
      )}
      {open && (
        <Modal
          title={open === 'adjust' ? 'Note an extra try' : 'Match what Flow shows'}
          onClose={() => setOpen(null)}
          footer={
            <>
              <button className="btn" onClick={() => setOpen(null)}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={act.isPending || n === ''} onClick={submit}>
                Save
              </button>
            </>
          }
        >
          <div className="ct-stack">
            <div className="field">
              <label htmlFor="free-n">{open === 'adjust' ? 'Credits it used' : 'Credits Flow says are left'}</label>
              <input id="free-n" className="input" type="number" inputMode="numeric" value={n} onChange={(e) => setN(e.target.value)} autoFocus />
              <span className="subtle">{open === 'adjust' ? 'A failed or redone clip. Use a minus number to give credits back.' : 'The ledger is corrected to match Flow.'}</span>
            </div>
            {open === 'adjust' && (
              <div className="field">
                <label htmlFor="free-note">Why</label>
                <input id="free-note" className="input" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Blurry, redid shot 2" />
              </div>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}

// ---------- planning ----------

function PlanForm() {
  const { data: brand } = useBrand();
  const { data: products } = useProducts();
  const plan = usePlanVideo();
  const toast = useToast();
  const [kind, setKind] = useState<VideoKind>('short');
  const [idea, setIdea] = useState('');
  const [cast, setCast] = useState<string[]>([]);
  const [sku, setSku] = useState('');
  const [seconds, setSeconds] = useState(VIDEO_KIND_INFO.short.seconds);
  const [aspect, setAspect] = useState<Aspect>('9:16');
  const pick = (k: VideoKind) => (setKind(k), setSeconds(VIDEO_KIND_INFO[k].seconds));
  return (
    <section className="card">
      <div className="card-header">
        <h2>Plan a video</h2>
      </div>
      <form
        className="card-body ct-stack"
        onSubmit={(e) => {
          e.preventDefault();
          plan.mutate({ kind, idea, characters: cast, sku: sku || null, seconds, aspect }, { onSuccess: () => (setIdea(''), toast('Planned. Make each shot from its run sheet.')), onError: (err) => toast(err.message) });
        }}
      >
        <div className="seg" role="group" aria-label="Kind of video">
          {VIDEO_KINDS.map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => pick(k)} title={VIDEO_KIND_INFO[k].hint}>
              {VIDEO_KIND_INFO[k].label}
            </button>
          ))}
        </div>
        <span className="subtle">{VIDEO_KIND_INFO[kind].hint}</span>
        <div className="field">
          <label htmlFor="v-idea">The idea</label>
          <textarea
            id="v-idea"
            className="textarea"
            rows={3}
            value={idea}
            maxLength={2000}
            onChange={(e) => setIdea(e.target.value)}
            placeholder={kind === 'story' ? 'Cock tries Ghost Jerky and his comb catches fire' : 'Why jerky beats chips: Toro shows protein per bite with a meter'}
          />
        </div>
        {!!brand?.characters.length && (
          <div className="field">
            <span className="field-label">Characters</span>
            <div className="ct-chips" role="group" aria-label="Characters">
              {brand.characters.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  className="ct-chip"
                  aria-pressed={cast.includes(c.name)}
                  onClick={() => setCast(cast.includes(c.name) ? cast.filter((x) => x !== c.name) : [...cast, c.name])}
                  title={c.refs.length ? undefined : 'No reference sheet yet: add one in the Brand guide'}
                >
                  {c.name}
                  {!c.refs.length && ' ·'}
                </button>
              ))}
            </div>
            {cast.some((n) => !brand.characters.find((c) => c.name === n)?.refs.length) && (
              <span className="subtle">Characters marked · have no reference sheet yet, so they may look different in each clip.</span>
            )}
          </div>
        )}
        <div className="form-grid">
          <div className="field">
            <label htmlFor="v-sku">Product</label>
            <select id="v-sku" className="select" value={sku} onChange={(e) => setSku(e.target.value)}>
              <option value="">None</option>
              {products?.map((p) => (
                <option key={p.sku} value={p.sku}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="v-sec">Length (seconds)</label>
            <input id="v-sec" className="input" type="number" min={4} max={60} value={seconds} onChange={(e) => setSeconds(Number(e.target.value))} disabled={kind === 'story'} />
          </div>
          <div className="field">
            <label htmlFor="v-aspect">Frame</label>
            <select id="v-aspect" className="select" value={aspect} onChange={(e) => setAspect(e.target.value as Aspect)}>
              {ASPECTS.map((a) => (
                <option key={a} value={a}>
                  {a === '9:16' ? 'Tall 9:16 (Reels, Shorts, Stories)' : 'Wide 16:9'}
                </option>
              ))}
            </select>
          </div>
        </div>
        <button className="btn btn-primary ct-self-start" type="submit" disabled={plan.isPending || idea.trim().length < 3}>
          <Clapperboard aria-hidden /> {plan.isPending ? 'Writing the storyboard…' : 'Plan it'}
        </button>
      </form>
    </section>
  );
}

// ---------- a plan and its shots ----------

function PlanCard({ plan }: { plan: VideoPlan }) {
  const act = useVideoAction();
  const toast = useToast();
  const shots = new Set(plan.runs.map((r) => r.shot_no)).size;
  const made = plan.runs.filter((r) => r.status === 'made' && r.draft_of == null).length;
  const { fit } = plan;
  return (
    <section className="card ct-plan">
      <div className="card-header ct-plan-head">
        <h2>{plan.title}</h2>
        <span className="badge">{VIDEO_KIND_INFO[plan.kind].label}</span>
        <span className="subtle">
          {made} of {shots} shots made
        </span>
        <span className="ct-spacer" />
        {plan.runs.some((r) => r.tier === 'free' && ['planned', 'needs_manual', 'failed'].includes(r.status)) && (
          <button
            className="btn btn-sm"
            title="Queue every shot still to make for Claude in Chrome"
            onClick={() => act.mutate({ path: `/plans/${plan.id}/queue` }, { onSuccess: (r) => toast(`${(r as { queued: number }).queued} shot(s) sent to Auto`), onError: (e) => toast(e.message) })}
          >
            <Bot aria-hidden /> Send all to Auto
          </button>
        )}
        <button className="icon-btn" aria-label={`Delete ${plan.title}`} onClick={() => confirm('Delete this plan? Clips already made stay in the library.') && act.mutate({ path: `/plans/${plan.id}`, method: 'DELETE' })}>
          <Trash2 size={16} />
        </button>
      </div>
      <div className="card-body ct-stack">
        {plan.notes && <p className="subtle">{plan.notes}</p>}
        {plan.warnings.map((w) => (
          <p key={w} className="ct-warn">
            {w}
          </p>
        ))}
        {fit.credits > 0 && (
          <p className={fit.fits ? 'subtle' : 'ct-warn'}>
            {fit.fits
              ? `The shots left need ${fit.credits} credits; you have ${fit.left}.`
              : `The shots left need ${fit.credits} credits and you have ${fit.left}. Make what fits now and the rest ${fit.refreshes_at ? `after ${hhmm(fit.refreshes_at)}` : 'tomorrow'}, shorten a shot, or switch it to Omni 360p.`}
          </p>
        )}
        {plan.caption && (
          <div className="ct-caption">
            <span className="field-label">Caption idea</span>
            <p>{plan.caption}</p>
            <button className="btn btn-sm" onClick={() => copy(plan.caption, toast)}>
              <Copy aria-hidden /> Copy
            </button>
          </div>
        )}
        <ol className="ct-runs">
          {plan.runs.map((r) => (
            <RunRow key={r.id} run={r} plan={plan} over={fit.over.includes(r.id)} />
          ))}
        </ol>
      </div>
    </section>
  );
}

function RunRow({ run, plan, over }: { run: VideoRun; plan: VideoPlan; over: boolean }) {
  const act = useVideoAction();
  const upload = useUploadVideo();
  const toast = useToast();
  const [sheet, setSheet] = useState(false);
  const [edit, setEdit] = useState(false);
  const model = FLOW_MODEL_INFO[run.model as FlowModel];
  const editable = ['planned', 'needs_manual', 'failed'].includes(run.status);
  const err = (e: Error) => toast(e.message);
  return (
    <li className={`ct-run${run.status === 'cancelled' ? ' ct-run-dropped' : ''}`}>
      <div className="ct-run-head">
        <strong>
          Shot {run.shot_no}
          {run.draft_of != null && ' · draft'}
        </strong>
        <span className={`badge ct-run-${run.status}`}>{RUN_STATUS_LABELS[run.status]}</span>
        <span className="subtle">
          {model?.label ?? run.model} · {run.resolution} · {run.seconds} s · {run.credits} credits
        </span>
        {over && run.status === 'planned' && <span className="ct-warn-tag">Over today's credits</span>}
        {run.fail_reason && ['queued', 'needs_manual', 'failed'].includes(run.status) && (
          <span className="ct-warn-tag">
            {FAIL_REASON_LABELS[run.fail_reason]}
            {run.attempts ? ` · ${run.attempts} failed ${run.attempts === 1 ? 'try' : 'tries'}` : ''}
          </span>
        )}
      </div>
      <p className="ct-run-action">{run.action}</p>
      {run.dialogue && (
        <p className="subtle">
          {run.speaker ?? 'Line'}: “{run.dialogue}”
        </p>
      )}
      {run.asset_id && run.status !== 'cancelled' && <video className="ct-run-video" src={assetUrl(run.asset_id)} controls preload="metadata" playsInline />}
      <div className="ct-sheet-actions">
        {run.status !== 'cancelled' && (
          <button className="btn btn-sm" onClick={() => setSheet(true)}>
            <FileText aria-hidden /> Run sheet
          </button>
        )}
        {run.status !== 'cancelled' && (
          <label className={`btn btn-sm${upload.isPending ? ' disabled' : ' btn-primary'}`}>
            <Upload aria-hidden /> {upload.isPending ? 'Uploading…' : run.asset_id ? 'Replace clip' : 'Upload clip'}
            <input
              type="file"
              accept="video/mp4,video/quicktime,video/webm"
              hidden
              disabled={upload.isPending}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) upload.mutate({ file, to: { run: run.id } }, { onSuccess: () => toast(`Shot ${run.shot_no} made`), onError: err });
              }}
            />
          </label>
        )}
        {editable && run.tier === 'free' && (
          <button className="btn btn-sm" title="Claude in Chrome makes it in Flow on your PC" onClick={() => act.mutate({ path: `/runs/${run.id}/queue` }, { onError: err })}>
            <Bot aria-hidden /> Send to Auto
          </button>
        )}
        {run.status === 'queued' && (
          <button className="btn btn-sm" onClick={() => act.mutate({ path: `/runs/${run.id}/unqueue` }, { onError: err })}>
            <Undo2 aria-hidden /> Take back
          </button>
        )}
        {editable && (
          <button className="btn btn-sm" onClick={() => setEdit(true)}>
            <Pencil aria-hidden /> Edit
          </button>
        )}
        {editable && run.draft_of == null && run.resolution !== '360p' && (
          <button className="btn btn-sm" title="Test the prompt cheaply at 360p before the final" onClick={() => act.mutate({ path: `/runs/${run.id}/draft` }, { onError: err })}>
            360p draft ({flowCredits('omni-flash-1.2', '360p', fitSeconds('omni-flash-1.2', run.seconds))} credits)
          </button>
        )}
        {run.status === 'cancelled' ? (
          <button className="btn btn-sm" onClick={() => act.mutate({ path: `/runs/${run.id}/restore` }, { onError: err })}>
            <RotateCcw aria-hidden /> Bring back
          </button>
        ) : (
          run.status !== 'running' && (
            <button className="btn btn-sm" title={run.asset_id ? 'The clip is deleted after 14 days' : undefined} onClick={() => act.mutate({ path: `/runs/${run.id}/drop` }, { onError: err })}>
              <X aria-hidden /> Drop
            </button>
          )
        )}
      </div>
      {sheet && <SheetModal run={run} plan={plan} onClose={() => setSheet(false)} />}
      {edit && <EditModal run={run} onClose={() => setEdit(false)} />}
    </li>
  );
}

function SheetModal({ run, plan, onClose }: { run: VideoRun; plan: VideoPlan; onClose: () => void }) {
  const toast = useToast();
  const [data, setData] = useState<Awaited<ReturnType<typeof runSheet>> | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    runSheet(run.id).then(
      (d) => live && setData(d),
      (e: Error) => live && setFailed(e.message),
    );
    return () => {
      live = false;
    };
  }, [run.id]);
  return (
    <Modal
      title={`Run sheet: ${plan.title}, shot ${run.shot_no}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Close
          </button>
          <button className="btn" disabled={!data} onClick={() => data && copy(run.prompt, toast, 'Prompt copied')}>
            <Copy aria-hidden /> Copy prompt
          </button>
          <button className="btn btn-primary" disabled={!data} onClick={() => data && copy(data.text, toast, 'Run sheet copied')}>
            <Copy aria-hidden /> Copy sheet
          </button>
        </>
      }
    >
      {failed && <p className="ct-warn">{failed}</p>}
      {!data && !failed && <div className="loading">Loading…</div>}
      {data && (
        <div className="ct-stack">
          {data.refs.length > 0 && (
            <div className="field">
              <span className="field-label">Pictures to attach (download, then attach in this order)</span>
              <div className="ct-downloads">
                {data.refs.map((r) => (
                  <a key={r.id} className="btn btn-sm" href={r.url} download={r.file_name} title={r.what}>
                    <Download aria-hidden /> {r.file_name}
                  </a>
                ))}
              </div>
            </div>
          )}
          <pre className="ct-sheet-text">{data.text}</pre>
        </div>
      )}
    </Modal>
  );
}

function EditModal({ run, onClose }: { run: VideoRun; onClose: () => void }) {
  const { data: brand } = useBrand();
  const act = useVideoAction();
  const toast = useToast();
  const [action, setAction] = useState(run.action);
  const [dialogue, setDialogue] = useState(run.dialogue);
  const [speaker, setSpeaker] = useState(run.speaker ?? '');
  const [cast, setCast] = useState(run.characters);
  const [model, setModel] = useState(run.model as FlowModel);
  const [resolution, setResolution] = useState<Resolution>(run.resolution);
  const [seconds, setSeconds] = useState(run.seconds);
  const [prompt, setPrompt] = useState(run.prompt);
  const [ownPrompt, setOwnPrompt] = useState(false);
  const info = FLOW_MODEL_INFO[model];
  const res = info.resolutions.includes(resolution) ? resolution : info.resolutions[info.resolutions.length - 1];
  const secs = fitSeconds(model, seconds);
  const save = () =>
    act.mutate(
      {
        path: `/runs/${run.id}`,
        method: 'PATCH',
        body: { action, dialogue, speaker: speaker || null, characters: cast, model, resolution: res, seconds: secs, ...(ownPrompt ? { prompt } : {}) },
      },
      { onSuccess: onClose, onError: (e) => toast(e.message) },
    );
  return (
    <Modal
      title={`Edit shot ${run.shot_no}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={act.isPending} onClick={save}>
            Save ({flowCredits(model, res, secs)} credits)
          </button>
        </>
      }
    >
      <div className="ct-stack">
        <div className="field">
          <label htmlFor="e-action">What happens</label>
          <textarea id="e-action" className="textarea" rows={4} value={action} onChange={(e) => setAction(e.target.value)} />
        </div>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="e-line">Spoken line</label>
            <input id="e-line" className="input" value={dialogue} maxLength={300} onChange={(e) => setDialogue(e.target.value)} placeholder="None" />
          </div>
          <div className="field">
            <label htmlFor="e-speaker">Who says it</label>
            <input id="e-speaker" className="input" value={speaker} maxLength={40} onChange={(e) => setSpeaker(e.target.value)} />
          </div>
        </div>
        {!!brand?.characters.length && (
          <div className="ct-chips" role="group" aria-label="Characters in this shot">
            {brand.characters.map((c) => (
              <button key={c.name} type="button" className="ct-chip" aria-pressed={cast.includes(c.name)} onClick={() => setCast(cast.includes(c.name) ? cast.filter((x) => x !== c.name) : [...cast, c.name])}>
                {c.name}
              </button>
            ))}
          </div>
        )}
        <div className="form-grid">
          <div className="field">
            <label htmlFor="e-model">Flow model</label>
            <select id="e-model" className="select" value={model} onChange={(e) => setModel(e.target.value as FlowModel)}>
              {FLOW_MODELS.map((m) => (
                <option key={m} value={m}>
                  {FLOW_MODEL_INFO[m].label}
                </option>
              ))}
            </select>
            <span className="subtle">{info.good_for}</span>
          </div>
          <div className="field">
            <label htmlFor="e-res">Quality</label>
            <select id="e-res" className="select" value={res} onChange={(e) => setResolution(e.target.value as Resolution)}>
              {info.resolutions.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="e-sec">Seconds</label>
            <select id="e-sec" className="select" value={secs} onChange={(e) => setSeconds(Number(e.target.value))}>
              {info.seconds.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        </div>
        <label className="ct-check">
          <input type="checkbox" checked={ownPrompt} onChange={(e) => setOwnPrompt(e.target.checked)} /> Write the prompt myself
        </label>
        {ownPrompt ? (
          <textarea className="textarea" rows={10} value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label="Prompt" />
        ) : (
          <span className="subtle">The prompt is rebuilt from the shot, the characters and the video rules when you save.</span>
        )}
      </div>
    </Modal>
  );
}
