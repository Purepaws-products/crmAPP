// Ads step 4: creative tests. Build a test here, create it in Meta (paused), start it when ready,
// and watch which creative brings store orders. Test mode may pause losers; it never spends more.
import { fetchStatePlaces, useAdIdeaList } from '../intel-api.ts';
import { useEffect, useState, type FormEvent } from 'react';
import { usePosts } from '../content-api.ts';
import { istDate, type Post } from '../../shared/content.ts';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, FlaskConical, ImageUp, Pause, Play, Plus, Square, Trash2, X } from 'lucide-react';
import {
  MAX_DAILY_TOTAL,
  MIN_DAILY_PER_CREATIVE,
  TEST_STATUS_LABELS,
  type AdTest,
  type AdTestInput,
  type AdVariantInput,
  type GeoPick,
  type MetaAssets,
} from '../../shared/ad-tests.ts';
import {
  fetchWhoBuysPlaces,
  uploadAdImage,
  useAddVariant,
  useAdTest,
  useAdTests,
  useCreateAdTest,
  useDeleteAdTest,
  useMarketingStatus,
  useMetaAssets,
  useMetaLocations,
  usePauseVariant,
  useRemoveVariant,
  useSetAutopilot,
  useTestAction,
  useUpdateAdTest,
  useWhoBuys,
} from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';
import { AD_GENDERS, AD_GENDER_LABELS } from '../../shared/audience.ts';
import { StudioAds, VariantWords } from './MarketingStudio.tsx';
import { suggestionText } from './MarketingAudience.tsx';
import { VerdictBadge } from './MarketingInsights.tsx';

const money = (n: number | null) => (n == null ? '–' : fmtCurrency(Math.round(n)));
const indiaToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const statusClass = (s: AdTest['status']) => (s === 'running' ? ' won' : s === 'finished' || s === 'stopped' ? ' lost' : '');

function blankTest(assets: MetaAssets | undefined): AdTestInput {
  const page = assets?.pages[0];
  return {
    name: '',
    daily_budget: 150,
    days: 7,
    start_date: indiaToday(),
    age_min: 22,
    age_max: 55,
    gender: 'all',
    locations: [{ key: 'IN', type: 'country', name: 'India' }],
    optimize_for: 'PURCHASE',
    page_id: page?.id ?? '',
    instagram_id: page?.instagram_id ?? null,
    pixel_id: assets?.pixels[0]?.id ?? '',
    link: 'https://kochinjerkycompany.com/',
    coupon_code: null,
  };
}

// ---------- list ----------

export function AdTestsPage() {
  const status = useMarketingStatus();
  const tests = useAdTests();
  const [params] = useSearchParams();
  const [adding, setAdding] = useState(params.has('who') || params.has('idea'));
  const connected = status.data?.connected;

  return (
    <>
      <div className="page-header">
        <div>
          <Link to="/marketing" className="back-link"><ArrowLeft aria-hidden /> Ads</Link>
          <h1>Creative tests</h1>
          <p className="muted">Same people, same budget, different creatives. The one that brings store orders cheapest wins.</p>
        </div>
        {connected && !adding && (
          <div className="header-actions">
            <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus aria-hidden /> New test</button>
          </div>
        )}
      </div>
      {status.data && !connected && <div className="empty">Connect Meta ads on the Ads page first.</div>}
      {adding && connected && <NewTest onCancel={() => setAdding(false)} />}
      {tests.isLoading && <div className="loading">Loading…</div>}
      {tests.data && tests.data.length === 0 && !adding && connected && (
        <div className="card"><div className="card-body">
          <p>No tests yet. A test puts 2 to 5 creatives in front of the same people with the same budget each, so you can see which one sells.</p>
          <p className="subtle">Nothing spends until you press Start on a test, and the app stops any test at {fmtCurrency(MAX_DAILY_TOTAL)} a day.</p>
        </div></div>
      )}
      {tests.data && tests.data.length > 0 && (
        <div className="card">
          <div className="table-wrap"><table className="table">
            <thead>
              <tr><th>Test</th><th>Status</th><th className="right">Creatives</th><th className="right">A day</th><th>Runs</th><th className="right">Spent</th><th className="right">Store orders</th></tr>
            </thead>
            <tbody>
              {tests.data.map((t) => {
                const spend = t.variants.reduce((s, v) => s + v.spend, 0);
                const orders = t.variants.reduce((s, v) => s + v.store_orders, 0);
                return (
                  <tr key={t.id}>
                    <td><Link to={`/marketing/tests/${t.id}`}>{t.name}</Link>{t.autopilot && <span className="subtle"> · test mode</span>}</td>
                    <td><span className={`badge${statusClass(t.status)}`}>{TEST_STATUS_LABELS[t.status]}</span></td>
                    <td className="right num">{t.variants.length}</td>
                    <td className="right num">{money(t.daily_budget * Math.max(1, t.variants.length))}</td>
                    <td>{fmtDate(t.start_date)}{t.end_date ? ` – ${fmtDate(t.end_date)}` : ` · ${t.days} days`}</td>
                    <td className="right num">{money(spend)}</td>
                    <td className="right num">{fmtNumber(orders)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        </div>
      )}
    </>
  );
}

function NewTest({ onCancel }: { onCancel: () => void }) {
  const assets = useMetaAssets();
  const create = useCreateAdTest();
  const nav = useNavigate();
  const toast = useToast();
  if (assets.isLoading) return <div className="loading">Reading your pages and pixels from Meta…</div>;
  if (assets.isError && !assets.data) return <div className="card alert-card"><div className="card-body"><p className="warn">Couldn't read your pages from Meta: {assets.error.message}</p></div></div>;
  return (
    <div className="card">
      <div className="card-header"><h2>New creative test</h2></div>
      <div className="card-body">
        <TestForm
          assets={assets.data!}
          initial={blankTest(assets.data)}
          variants={1}
          busy={create.isPending}
          submitLabel="Save and add creatives"
          onCancel={onCancel}
          onSubmit={(s) => create.mutate(s, { onSuccess: (t) => nav(`/marketing/tests/${t.id}`), onError: (e) => toast(e.message) })}
        />
      </div>
    </div>
  );
}

// ---------- settings form ----------

/** The pixel exists on the store but Meta hasn't connected it to this ad account. */
function PixelHelp() {
  const again = useMetaAssets();
  return (
    <small className="warn">
      Meta hasn't connected the store's pixel to this ad account. In Meta Business settings, open Data sources, Datasets, pick the pixel, then Connected assets, and add the ad account. You can save and make the ads now; the pixel is only needed before Create in Meta.{' '}
      <button type="button" className="link-btn" disabled={again.isFetching} onClick={() => again.refetch()}>{again.isFetching ? 'Checking…' : 'Check again'}</button>
    </small>
  );
}

function TestForm({
  assets,
  initial,
  variants,
  busy,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  assets: MetaAssets;
  initial: AdTestInput;
  variants: number;
  busy: boolean;
  submitLabel: string;
  onSubmit: (s: AdTestInput) => void;
  onCancel?: () => void;
}) {
  const [s, setS] = useState(initial);
  const set = <K extends keyof AdTestInput>(k: K, v: AdTestInput[K]) => setS((x) => ({ ...x, [k]: v }));
  // Picks the store's pixel as soon as Meta lists it.
  const pixel = assets.pixels[0]?.id;
  useEffect(() => {
    if (pixel) setS((x) => (x.pixel_id ? x : { ...x, pixel_id: pixel }));
  }, [pixel]);
  const n = Math.max(2, variants);
  const total = s.daily_budget * n;
  const who = useWhoBuys().data?.suggestion;
  const toast = useToast();
  const [params] = useSearchParams();
  const [filling, setFilling] = useState(false);
  // Arriving from "Set up this test" on Ad insights.
  const wanted = params.get('idea');
  const ideas = useAdIdeaList(!!wanted).data;
  const idea = wanted && ideas ? [...ideas.ideas, ...(ideas.claude?.ideas ?? [])].find((i) => i.id === wanted) : undefined;
  const fillIdea = !!idea && !initial.name;
  useEffect(() => {
    if (!fillIdea) return;
    const a = idea.audience;
    setS((x) => ({ ...x, name: idea.title.slice(0, 80), age_min: a.age_min, age_max: a.age_max, gender: a.gender, daily_budget: idea.daily_budget, days: idea.days }));
    if (a.states.length)
      fetchStatePlaces(a.states)
        .then((places) => places.length && setS((x) => ({ ...x, locations: places })))
        .catch((e) => toast(`Pick the states yourself: ${e instanceof Error ? e.message : String(e)}`));
  }, [fillIdea]); // eslint-disable-line react-hooks/exhaustive-deps
  const fillWho = async () => {
    if (!who) return;
    setFilling(true);
    try {
      const places = await fetchWhoBuysPlaces();
      setS((x) => ({ ...x, age_min: who.age_min, age_max: who.age_max, gender: who.gender, locations: places.length ? places : [{ key: 'IN', type: 'country', name: 'India' }] }));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setFilling(false);
    }
  };
  // Arriving from "Test ads on this audience": fill it in once.
  const fillOnOpen = params.has('who') && !initial.name && !!who;
  useEffect(() => {
    if (fillOnOpen) void fillWho();
  }, [fillOnOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit({ ...s, coupon_code: s.coupon_code?.trim() || null });
  };

  return (
    <form className="test-form" onSubmit={submit}>
      <label className="field wide">
        <span>Name</span>
        <input className="input" required minLength={2} maxLength={80} placeholder="Christmas: gift box vs pouch" value={s.name} onChange={(e) => set('name', e.target.value)} />
      </label>
      <label className="field">
        <span>Budget per creative, a day (₹)</span>
        <input className="input num" type="number" min={MIN_DAILY_PER_CREATIVE} step={10} value={s.daily_budget} onChange={(e) => set('daily_budget', Number(e.target.value))} />
        <small className={total > MAX_DAILY_TOTAL ? 'warn' : 'subtle'}>
          With {n} creatives: {money(total)} a day, up to {money(total * s.days)} in all.
        </small>
      </label>
      <label className="field">
        <span>Days</span>
        <input className="input num" type="number" min={3} max={30} value={s.days} onChange={(e) => set('days', Number(e.target.value))} />
        <small className="subtle">7 days lets each creative get past Meta's first days.</small>
      </label>
      <label className="field">
        <span>First day</span>
        <input className="input" type="date" min={indiaToday()} value={s.start_date} onChange={(e) => set('start_date', e.target.value)} />
      </label>
      {idea && (
        <div className="field wide">
          <span>The idea</span>
          <small className="subtle">{idea.plan} Make one creative for each: {idea.angles.join(' / ')}.</small>
        </div>
      )}
      {who && (
        <div className="field wide">
          <span>Best audience so far</span>
          <div className="btn-row">
            {suggestionText(who)}
            <button type="button" className="btn btn-sm" disabled={filling} onClick={fillWho}>{filling ? 'Filling in…' : 'Use it'}</button>
          </div>
          <small className="subtle">From Who buys on the Ads page. You can change any of it below.</small>
        </div>
      )}
      <div className="field">
        <span>Show to</span>
        <div className="seg" role="group" aria-label="Show to">
          {AD_GENDERS.map((g) => (
            <button key={g} type="button" aria-pressed={(s.gender ?? 'all') === g} onClick={() => set('gender', g)}>{AD_GENDER_LABELS[g]}</button>
          ))}
        </div>
      </div>
      <div className="field">
        <span>Ages</span>
        <div className="btn-row">
          <input className="input num age" type="number" min={18} max={65} aria-label="Youngest" value={s.age_min} onChange={(e) => set('age_min', Number(e.target.value))} />
          to
          <input className="input num age" type="number" min={18} max={65} aria-label="Oldest" value={s.age_max} onChange={(e) => set('age_max', Number(e.target.value))} />
        </div>
      </div>
      <Places value={s.locations} onChange={(v) => set('locations', v)} />
      <label className="field">
        <span>Meta should look for</span>
        <select className="input" value={s.optimize_for} onChange={(e) => set('optimize_for', e.target.value as AdTestInput['optimize_for'])}>
          <option value="PURCHASE">Purchases</option>
          <option value="ADD_TO_CART">Add to carts (learns faster on small budgets)</option>
        </select>
      </label>
      <label className="field">
        <span>Facebook page</span>
        <select
          className="input"
          required
          value={s.page_id}
          onChange={(e) => {
            const p = assets.pages.find((x) => x.id === e.target.value);
            setS((x) => ({ ...x, page_id: e.target.value, instagram_id: p?.instagram_id ?? null }));
          }}
        >
          {!assets.pages.length && <option value="">No pages found</option>}
          {assets.pages.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <small className="subtle">
          {(() => {
            const p = assets.pages.find((x) => x.id === s.page_id);
            return p?.instagram_name ? `Also runs on Instagram as @${p.instagram_name}.` : 'No Instagram account linked to this page: Facebook only.';
          })()}
        </small>
      </label>
      <label className="field">
        <span>Pixel</span>
        <select className="input" value={s.pixel_id} onChange={(e) => set('pixel_id', e.target.value)}>
          {!s.pixel_id && <option value="">{assets.pixels.length ? 'Pick the pixel' : 'No pixels found'}</option>}
          {assets.pixels.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {!assets.pixels.length && <PixelHelp />}
      </label>
      <label className="field wide">
        <span>Shop link</span>
        <input className="input" type="url" required value={s.link} onChange={(e) => set('link', e.target.value)} />
        <small className="subtle">Where the ads send people. Tracking tags are added for you.</small>
      </label>
      <label className="field">
        <span>Discount code (optional)</span>
        <input className="input" placeholder="xmas20" value={s.coupon_code ?? ''} onChange={(e) => set('coupon_code', e.target.value)} />
        <small className="subtle">Orders using it count for this test.</small>
      </label>
      <div className="btn-row wide">
        <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Saving…' : submitLabel}</button>
        {onCancel && <button className="btn" type="button" onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}

function Places({ value, onChange }: { value: GeoPick[]; onChange: (v: GeoPick[]) => void }) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const found = useMetaLocations(debounced);
  const add = (g: GeoPick) => {
    // India as a whole and parts of it don't mix: picking a state or city replaces "India".
    const rest = value.filter((x) => x.key !== g.key && x.type !== 'country');
    onChange([...rest, g.type === 'city' ? { ...g, radius_km: 25 } : g]);
    setQ('');
  };
  return (
    <div className="field wide">
      <span>Places</span>
      <div className="chips">
        {value.map((g) => (
          <span key={g.key} className="chip">
            {g.name}{g.type === 'city' && ` + ${g.radius_km ?? 25} km`}
            <button type="button" aria-label={`Remove ${g.name}`} onClick={() => onChange(value.filter((x) => x.key !== g.key))}><X aria-hidden /></button>
          </span>
        ))}
        {!value.length && <span className="subtle">Pick at least one place.</span>}
        {!value.some((g) => g.type === 'country') && (
          <button type="button" className="link-btn" onClick={() => onChange([{ key: 'IN', type: 'country', name: 'India' }])}>All India</button>
        )}
      </div>
      <input className="input" placeholder="Add a state or city: Kerala, Bengaluru…" value={q} onChange={(e) => setQ(e.target.value)} />
      {debounced.length >= 2 && found.data && (
        <ul className="pick-list">
          {found.data.length === 0 && <li className="subtle">Nothing found.</li>}
          {found.data.map((g) => (
            <li key={g.key}><button type="button" className="link-btn" onClick={() => add(g)}>{g.name}</button> <span className="subtle">{g.type === 'city' ? 'city' : 'state'}</span></li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- one test ----------

export function AdTestPage() {
  const id = Number(useParams().id);
  const q = useAdTest(id);
  const t = q.data;
  if (q.isLoading) return <div className="loading">Loading…</div>;
  if (!t) return <div className="empty">This test couldn't be found. <Link to="/marketing/tests">All tests</Link></div>;
  const n = t.variants.length;
  const daily = t.daily_budget * n;
  return (
    <>
      <div className="page-header">
        <div>
          <Link to="/marketing/tests" className="back-link"><ArrowLeft aria-hidden /> Creative tests</Link>
          <h1>{t.name} <span className={`badge${statusClass(t.status)}`}>{TEST_STATUS_LABELS[t.status]}</span></h1>
          <p className="muted">
            {n} creative{n === 1 ? '' : 's'} at {money(t.daily_budget)} a day each ({money(daily)} a day) · {t.days} days from {fmtDate(t.start_date)}
            {t.end_date && ` to ${fmtDate(t.end_date)}`}
            {t.started_at && ` · started ${fmtRelative(t.started_at)}`}
          </p>
        </div>
        <TestButtons t={t} />
      </div>
      {t.error && t.status === 'draft' && (
        <div className="card alert-card"><div className="card-body"><p className="warn">Meta stopped part way: {t.error} Fix it and press Create in Meta again; what's already made is kept.</p></div></div>
      )}
      {t.status === 'draft' ? <DraftSettings t={t} /> : <Autopilot t={t} />}
      {t.status === 'draft' && n < 5 && <StudioAds t={t} />}
      <Variants t={t} />
      {t.status === 'draft' && n < 5 && <AddVariant t={t} />}
      <ActionLog actions={t.actions} />
    </>
  );
}

function TestButtons({ t }: { t: AdTest }) {
  const act = useTestAction(t.id);
  const del = useDeleteAdTest();
  const nav = useNavigate();
  const toast = useToast();
  const n = t.variants.length;
  // Creatives paused one by one stay paused when the test starts again.
  const live = t.variants.filter((v) => !v.paused_reason).length;
  const daily = t.daily_budget * live;
  const ended = !!t.end_date && t.end_date < indiaToday();
  const run = (a: 'create' | 'start' | 'stop', ok: string) => act.mutate(a, { onSuccess: () => toast(ok), onError: (e) => toast(e.message) });
  const busy = act.isPending;

  return (
    <div className="header-actions">
      {t.status === 'draft' && (
        <>
          <button className="btn" disabled={del.isPending} onClick={() => window.confirm(`Delete the draft "${t.name}"?`) && del.mutate(t.id, { onSuccess: () => nav('/marketing/tests') })}>
            <Trash2 aria-hidden /> Delete
          </button>
          <button className="btn btn-primary" disabled={busy || n < 2} title={n < 2 ? 'Add at least two creatives' : undefined} onClick={() => run('create', 'Created in Meta, paused')}>
            <FlaskConical aria-hidden /> {busy ? 'Creating…' : 'Create in Meta (paused)'}
          </button>
        </>
      )}
      {(t.status === 'created' || t.status === 'stopped') && (
        <button
          className="btn btn-primary"
          disabled={busy || ended || !live}
          title={ended ? 'Its end date has passed: make a new test' : !live ? 'Every creative is paused: resume one first' : undefined}
          onClick={() =>
            window.confirm(
              `Start "${t.name}"? This spends money: up to ${fmtCurrency(daily)} a day (${live} creative${live === 1 ? '' : 's'} × ${fmtCurrency(t.daily_budget)})${t.end_date ? ` until ${fmtDate(t.end_date)}` : ''}.`,
            ) && run('start', 'Started: the ads go live once Meta approves them')
          }
        >
          <Play aria-hidden /> {busy ? 'Starting…' : `Start · ${fmtCurrency(daily)} a day`}
        </button>
      )}
      {t.status === 'running' && (
        <button className="btn" disabled={busy} onClick={() => window.confirm(`Stop "${t.name}"? All its ads pause.`) && run('stop', 'Stopped')}>
          <Square aria-hidden /> {busy ? 'Stopping…' : 'Stop'}
        </button>
      )}
    </div>
  );
}

function DraftSettings({ t }: { t: AdTest }) {
  const assets = useMetaAssets();
  const save = useUpdateAdTest(t.id);
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <div className="card">
      <div className="card-header">
        <h2>Settings</h2>
        <button className="btn btn-sm" onClick={() => setOpen(!open)}>{open ? 'Close' : 'Change'}</button>
      </div>
      <div className="card-body">
        {!open ? (
          <p className="subtle">
            {AD_GENDER_LABELS[t.gender ?? 'all']}, ages {t.age_min}–{t.age_max} in {t.locations.map((g) => g.name).join(', ')} · looking for {t.optimize_for === 'PURCHASE' ? 'purchases' : 'add to carts'} · sends people to {t.link}
            {t.coupon_code && ` · code ${t.coupon_code.toUpperCase()}`}
          </p>
        ) : assets.data ? (
          <TestForm
            assets={assets.data}
            initial={t}
            variants={t.variants.length}
            busy={save.isPending}
            submitLabel="Save"
            onCancel={() => setOpen(false)}
            onSubmit={(s) => save.mutate(s, { onSuccess: () => { setOpen(false); toast('Saved'); }, onError: (e) => toast(e.message) })}
          />
        ) : (
          <p className="subtle">{assets.isError ? `Couldn't read your pages from Meta: ${assets.error.message}` : 'Reading your pages from Meta…'}</p>
        )}
      </div>
    </div>
  );
}

function Autopilot({ t }: { t: AdTest }) {
  const set = useSetAutopilot(t.id);
  const toast = useToast();
  return (
    <div className="card">
      <div className="card-body autopilot">
        <label className="check">
          <input type="checkbox" checked={t.autopilot} disabled={set.isPending || t.status === 'finished'} onChange={(e) => set.mutate(e.target.checked, { onError: (err) => toast(err.message) })} />
          <strong>Test mode</strong>
        </label>
        <p className="subtle">
          After each ads sync (every 3 hours), and once a creative has run 3 days, the app pauses any creative judged <em>Drop</em>. It only pauses: it never
          raises a budget or starts anything, and it always leaves one creative running. Everything it does is listed below.
        </p>
      </div>
    </div>
  );
}

function Variants({ t }: { t: AdTest }) {
  const remove = useRemoveVariant(t.id);
  const pause = usePauseVariant(t.id);
  const toast = useToast();
  const inMeta = t.status !== 'draft';
  if (!t.variants.length) return <div className="card"><div className="card-body"><p className="subtle">Add two to five creatives to compare.</p></div></div>;
  return (
    <div className="card">
      <div className="card-header"><h2>Creatives</h2>{inMeta && <span className="subtle">Results since the start</span>}</div>
      <div className="table-wrap"><table className="table">
        <thead>
          <tr>
            <th>Creative</th>
            {inMeta && <><th className="right">Spent</th><th className="right">Clicks</th><th className="right">Add to cart</th><th className="right">Store orders</th><th className="right">Per order</th><th>Verdict</th></>}
            <th />
          </tr>
        </thead>
        <tbody>
          {t.variants.map((v) => (
            <tr key={v.id}>
              <td>
                <div className="variant">
                  {v.image_url && <a href={v.image_url} target="_blank" rel="noreferrer" title="See the picture"><img src={v.image_url} alt={v.label} className={inMeta ? undefined : 'big'} /></a>}
                  <div>
                    <strong>{v.label}</strong>
                    <span className="subtle">{v.source === 'page_post' ? `Facebook post ${v.post_id}` : v.headline}</span>
                    {!inMeta && v.source !== 'page_post' && <VariantWords t={t} v={v} />}
                    {v.paused_reason && <span className="subtle warn">{v.paused_reason}</span>}
                  </div>
                </div>
              </td>
              {inMeta && (
                <>
                  <td className="right num">{money(v.spend)}</td>
                  <td className="right num">{fmtNumber(v.link_clicks)}</td>
                  <td className="right num">{fmtNumber(v.add_to_cart)}</td>
                  <td className="right num">{fmtNumber(v.store_orders)}</td>
                  <td className="right num">{v.store_orders ? money(v.spend / v.store_orders) : '–'}</td>
                  <td><VerdictBadge v={v.verdict} />{v.verdict && <span className="subtle verdict-reason">{v.verdict.reason}</span>}</td>
                </>
              )}
              <td className="right">
                {!inMeta ? (
                  <button className="btn btn-sm" disabled={remove.isPending} aria-label={`Remove ${v.label}`} onClick={() => remove.mutate(v.id, { onError: (e) => toast(e.message) })}><Trash2 aria-hidden /></button>
                ) : v.adset_id && t.status !== 'finished' ? (
                  <button
                    className="btn btn-sm"
                    disabled={pause.isPending}
                    onClick={() => pause.mutate({ variant: v.id, pause: !v.paused_reason }, { onError: (e) => toast(e.message) })}
                  >
                    {v.paused_reason ? <><Play aria-hidden /> Resume</> : <><Pause aria-hidden /> Pause</>}
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </div>
  );
}

const blankVariant = (): AdVariantInput => ({ label: '', source: 'image', image_hash: null, image_url: null, post_id: null, primary_text: '', headline: '', description: null, link: null });

function AddVariant({ t }: { t: AdTest }) {
  const add = useAddVariant(t.id);
  const toast = useToast();
  const [v, setV] = useState(blankVariant);
  const [uploading, setUploading] = useState(false);
  const [studioId, setStudioId] = useState<number | null>(null);
  const set = <K extends keyof AdVariantInput>(k: K, val: AdVariantInput[K]) => setV((x) => ({ ...x, [k]: val }));

  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!['image/jpeg', 'image/png'].includes(file.type)) return toast('Use a JPG or PNG image.');
    if (file.size > 8 * 1024 * 1024) return toast('That image is over 8 MB.');
    setUploading(true);
    try {
      const r = await uploadAdImage(file);
      setV((x) => ({ ...x, image_hash: r.hash, image_url: r.url ?? URL.createObjectURL(file) }));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  };
  const fromStudio = async (p: Post) => {
    const url = p.render_urls[0];
    if (!url) return;
    setUploading(true);
    try {
      const blob = await (await fetch(url)).blob();
      setStudioId(null);
      const r = await uploadAdImage(new File([blob], `content-${p.id}.jpg`, { type: 'image/jpeg' }));
      setV((x) => ({
        ...x,
        source: 'content',
        content_post_id: p.id,
        label: x.label || p.title.slice(0, 60),
        image_hash: r.hash,
        image_url: r.url ?? url,
        primary_text: x.primary_text || p.captions.facebook.slice(0, 2000),
        headline: x.headline || p.slides[0].headline.replace(/\s+/g, ' ').slice(0, 255),
      }));
      setStudioId(p.id);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    add.mutate(
      { ...v, description: v.description?.trim() || null, link: v.link?.trim() || null },
      { onSuccess: () => { setV(blankVariant()); setStudioId(null); toast('Creative added'); }, onError: (err) => toast(err.message) },
    );
  };

  return (
    <div className="card">
      <div className="card-header"><h2>Add one yourself</h2><span className="subtle">{t.variants.length} of 5</span></div>
      <div className="card-body">
        <form className="test-form" onSubmit={submit}>
          <label className="field">
            <span>Name it</span>
            <input className="input" required maxLength={60} placeholder="Gift box photo" value={v.label} onChange={(e) => set('label', e.target.value)} />
          </label>
          <div className="field wide">
            <span>From</span>
            <div className="seg" role="group" aria-label="Creative from">
              <button type="button" aria-pressed={v.source === 'image'} onClick={() => set('source', 'image')}>An image</button>
              <button type="button" aria-pressed={v.source === 'page_post'} onClick={() => set('source', 'page_post')}>A Facebook post</button>
              <button type="button" aria-pressed={v.source === 'content'} onClick={() => setV((x) => ({ ...x, source: 'content', image_hash: null, image_url: null }))}>The content studio</button>
            </div>
          </div>
          {v.source !== 'page_post' ? (
            <>
              {v.source === 'content' ? (
                <StudioPick picked={studioId} busy={uploading} onPick={fromStudio} />
              ) : (
              <div className="field wide">
                <span>Image</span>
                <div className="btn-row">
                  {v.image_url && <img className="upload-preview" src={v.image_url} alt="" />}
                  <label className="btn">
                    <ImageUp aria-hidden /> {uploading ? 'Uploading to Meta…' : v.image_hash ? 'Change image' : 'Upload JPG or PNG'}
                    <input type="file" accept="image/jpeg,image/png" hidden disabled={uploading} onChange={(e) => upload(e.target.files?.[0])} />
                  </label>
                </div>
                <small className="subtle">Square (1080 × 1080) works on Facebook and Instagram.</small>
              </div>
              )}
              <label className="field wide">
                <span>Main text</span>
                <textarea className="input" rows={3} required maxLength={2000} placeholder="Real beef jerky, slow-smoked in Kochi…" value={v.primary_text} onChange={(e) => set('primary_text', e.target.value)} />
              </label>
              <label className="field">
                <span>Headline</span>
                <input className="input" required maxLength={255} placeholder="20% off with XMAS20" value={v.headline} onChange={(e) => set('headline', e.target.value)} />
              </label>
              <label className="field">
                <span>Description (optional)</span>
                <input className="input" maxLength={255} value={v.description ?? ''} onChange={(e) => set('description', e.target.value)} />
              </label>
              <label className="field wide">
                <span>Different link for this creative (optional)</span>
                <input className="input" type="url" placeholder={t.link} value={v.link ?? ''} onChange={(e) => set('link', e.target.value)} />
              </label>
            </>
          ) : (
            <label className="field wide">
              <span>Facebook post link or id</span>
              <input className="input" required placeholder="https://www.facebook.com/… or 1234_5678" value={v.post_id ?? ''} onChange={(e) => set('post_id', e.target.value)} />
              <small className="subtle">A post on your page, used as it is: its text, picture and button.</small>
            </label>
          )}
          <div className="btn-row wide">
            <button className="btn btn-primary" type="submit" disabled={add.isPending || uploading || (v.source !== 'page_post' && !v.image_hash)}>
              <Plus aria-hidden /> {add.isPending ? 'Adding…' : 'Add creative'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Finished posts from the content studio (their images are drawn), newest first. */
function StudioPick({ picked, busy, onPick }: { picked: number | null; busy: boolean; onPick: (p: Post) => void }) {
  const day = (n: number) => istDate(new Date(Date.now() + n * 86_400_000).toISOString());
  const { data, isLoading } = usePosts(day(-90), day(60));
  const ready = (data ?? []).filter((p) => p.format !== 'story' && p.renders_fresh && p.render_urls[0]).reverse();
  return (
    <div className="field wide">
      <span>Post</span>
      {isLoading ? (
        <span className="subtle">Loading posts…</span>
      ) : ready.length ? (
        <div className="ct-picker" role="radiogroup" aria-label="Post from the content studio">
          {ready.map((p) => (
            <button key={p.id} type="button" role="radio" className="ct-pick" aria-checked={picked === p.id} disabled={busy} title={p.title} onClick={() => onPick(p)}>
              <img src={p.render_urls[0]} alt={p.title} loading="lazy" />
            </button>
          ))}
        </div>
      ) : (
        <span className="subtle">No finished posts yet. Design one in <Link to="/content">Content</Link> and save it, then pick it here.</span>
      )}
      <small className="subtle">{busy ? 'Sending the image to Meta…' : 'Uses the first slide as the ad image, and the Facebook caption and headline as a start.'}</small>
    </div>
  );
}

function ActionLog({ actions }: { actions: { id: number; at: string; by: string; detail: string; ok: boolean }[] }) {
  if (!actions.length) return null;
  return (
    <div className="card">
      <div className="card-header"><h2>What changed in Meta</h2></div>
      <ul className="ad-list">
        {actions.map((a) => (
          <li key={a.id}>
            <span className={a.ok ? undefined : 'warn'}>{a.ok ? '' : 'Failed: '}{a.detail}</span>
            <span className="subtle">{a.by === 'autopilot' ? 'Test mode' : 'You'} · {fmtRelative(a.at)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
