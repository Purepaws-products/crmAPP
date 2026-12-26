// Ads, Google: creative tests. Same keywords, same budget, 2–5 search ads rotating evenly. Build a
// test here, create it in Google (paused), start it when ready, and see which ad brings store orders.
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, FlaskConical, ImageUp, Pause, Play, Plus, Sparkles, Square, Trash2, X } from 'lucide-react';
import { AD_GENDERS, AD_GENDER_LABELS } from '../../shared/audience.ts';
import { istDate, type Post } from '../../shared/content.ts';
import { usePosts } from '../content-api.ts';
import { MAX_DAILY_TOTAL } from '../../shared/ad-tests.ts';
import {
  GOOGLE_INDIA,
  excludedAges,
  GOOGLE_INCOMES,
  GOOGLE_LIMITS as L,
  GOOGLE_MIN_DAILY_PER_AD,
  GOOGLE_TEST_KIND_LABELS,
  GOOGLE_TEST_STATUS_LABELS,
  type GoogleTestKind,
  type GoogleAdInput,
  type GooglePlace,
  type GoogleTest,
  type GoogleTestAd,
  type GoogleTestInput,
} from '../../shared/google-tests.ts';
import {
  useAddGoogleAd,
  useCreateGoogleTest,
  useDeleteGoogleTest,
  useGoogleAdIdeas,
  useGoogleAdsStatus,
  useGooglePlaces,
  useGoogleTest,
  useGoogleTestAction,
  useGoogleTests,
  useGoogleTestSuggestions,
  usePauseGoogleAd,
  useRemoveGoogleAd,
  useSetGoogleAutopilot,
  useUpdateGoogleAd,
  useUpdateGoogleTest,
  useChangeGoogleBudget,
  useAdBalances,
  useSetGoogleBalance,
  uploadGoogleImage,
} from '../api.ts';
import { cutFor, preview, tooSmall } from './google-images.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';
import { VerdictBadge } from './MarketingInsights.tsx';

const money = (n: number | null) => (n == null ? '–' : fmtCurrency(Math.round(n)));
const indiaToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const statusClass = (s: GoogleTest['status']) => (s === 'running' ? ' won' : s === 'finished' || s === 'stopped' ? ' lost' : '');
/**
 * The money model, the same for both kinds: daily_budget is the most the whole test spends a day.
 * Picture ads each get an equal share (each is its own campaign); search ads share one budget.
 */
const share = (t: Pick<GoogleTestInput, 'kind' | 'daily_budget'>, ads: number) => (t.kind === 'picture' ? Math.floor(t.daily_budget / Math.max(1, ads)) : t.daily_budget);
const totalFor = (kind: GoogleTestKind | undefined, min: number, ads: number) => (kind === 'picture' ? min * Math.max(1, ads) : min);
/** What it spends a day right now: paused picture ads stop spending their share. */
const spendNow = (t: GoogleTest) => {
  if (t.kind !== 'picture') return t.daily_budget;
  const live = t.ads.filter((a) => !a.paused_reason).length;
  return share(t, t.ads.length) * live;
};
/** The money in the Google Ads account, as the owner typed it last (Google doesn't tell apps a prepaid balance). */
const BALANCE_KEY = 'google-balance';
const readBalance = () => Number(localStorage.getItem(BALANCE_KEY)) || 2000;
/**
 * The Google balance: what the Money in the ad accounts card knows (typed there or here, less the spend
 * since), else the last amount typed on this device. Typing here saves it for both once the box is left.
 */
function useBalance() {
  const known = useAdBalances().data?.find((b) => b.platform === 'google')?.left;
  const saveIt = useSetGoogleBalance();
  const [draft, setDraft] = useState<number | null>(null);
  const balance = draft ?? (known != null ? Math.max(0, Math.round(known)) : readBalance());
  const set = (n: number) => (setDraft(n), localStorage.setItem(BALANCE_KEY, String(n)));
  const commit = () => {
    if (draft != null && draft !== Math.round(known ?? -1)) saveIt.mutate(draft, { onSettled: () => setDraft(null) });
  };
  return [balance, set, commit] as const;
}
/**
 * A total a day and days that fit the balance: keep the days if the balance allows the least a day,
 * else run fewer days at the least. Totals are rounded down to ₹10.
 */
function fitBalance(balance: number, least: number, days: number, canChangeDays: boolean) {
  const daily = Math.floor(balance / Math.max(1, days) / 10) * 10;
  if (daily >= least) return { daily: Math.min(daily, MAX_DAILY_TOTAL), days, fits: true };
  if (!canChangeDays) return { daily: least, days, fits: false };
  const fewer = Math.floor(balance / Math.max(1, least));
  return { daily: least, days: Math.max(1, fewer), fits: fewer >= 1 };
}
/** Days left of a test in Google, today included. */
const daysLeft = (t: GoogleTest) => (t.end_date ? Math.max(1, Math.round((Date.parse(t.end_date) - Date.parse(indiaToday())) / 86_400_000) + 1) : t.days);
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const APPROVAL: Record<string, string> = { APPROVED: 'Approved', APPROVED_LIMITED: 'Approved, limited', DISAPPROVED: 'Disapproved', AREA_OF_INTEREST_ONLY: 'Limited', UNKNOWN: 'In review', UNSPECIFIED: 'In review' };

// ---------- list ----------

export function GoogleTestsPage() {
  const status = useGoogleAdsStatus();
  const tests = useGoogleTests();
  const [params] = useSearchParams();
  const [adding, setAdding] = useState<GoogleTestKind | null>(params.has('new') ? (params.get('kind') === 'picture' ? 'picture' : 'search') : null);
  const connected = status.data?.connected;
  return (
    <>
      <div className="page-header">
        <div>
          <Link to="/marketing?platform=google" className="back-link"><ArrowLeft aria-hidden /> Ads · Google</Link>
          <h1>Google ad tests</h1>
          <p className="muted">Same people, same budget, different ads: words on Google Search, or your own pictures on YouTube, Discover and Gmail. The one that brings store orders cheapest wins.</p>
        </div>
        {connected && !adding && (
          <div className="header-actions">
            <button className="btn" onClick={() => setAdding('search')}><Plus aria-hidden /> New search ads test</button>
            <button className="btn btn-primary" onClick={() => setAdding('picture')}><ImageUp aria-hidden /> New picture ads test</button>
          </div>
        )}
      </div>
      {status.data && !connected && <div className="empty">Connect Google Ads on the Ads page first.</div>}
      {adding && connected && <NewTest key={adding} kind={adding} onCancel={() => setAdding(null)} />}
      {tests.isLoading && <div className="loading">Loading…</div>}
      {tests.data && tests.data.length === 0 && !adding && connected && (
        <div className="card"><div className="card-body">
          <p>No tests yet. A test shows 2 to 5 search ads to people searching the same keywords, taking turns evenly, so you can see which words sell.</p>
          <p className="subtle">Nothing spends until you press Start, the app pauses each test on its last day, and it keeps any test under {fmtCurrency(MAX_DAILY_TOTAL)} a day.</p>
        </div></div>
      )}
      {tests.data && tests.data.length > 0 && (
        <div className="card">
          <div className="table-wrap"><table className="table">
            <thead>
              <tr><th>Test</th><th>Status</th><th className="right">Ads</th><th className="right">A day</th><th>Runs</th><th className="right">Spent</th><th className="right">Store orders</th></tr>
            </thead>
            <tbody>
              {tests.data.map((t) => (
                <tr key={t.id}>
                  <td><Link to={`/marketing/google-tests/${t.id}`}>{t.name}</Link>{t.autopilot && <span className="subtle"> · test mode</span>}</td>
                  <td><span className={`badge${statusClass(t.status)}`}>{GOOGLE_TEST_STATUS_LABELS[t.status]}</span></td>
                  <td className="right num">{t.ads.length}</td>
                  <td className="right num">{money(t.daily_budget)}</td>
                  <td>{fmtDate(t.start_date)}{t.end_date ? ` – ${fmtDate(t.end_date)}` : ` · ${t.days} days`}</td>
                  <td className="right num">{money(t.ads.reduce((s, a) => s + a.spend, 0))}</td>
                  <td className="right num">{fmtNumber(t.ads.reduce((s, a) => s + a.store_orders, 0))}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
    </>
  );
}

function NewTest({ kind, onCancel }: { kind: GoogleTestKind; onCancel: () => void }) {
  const tips = useGoogleTestSuggestions();
  const create = useCreateGoogleTest();
  const nav = useNavigate();
  const toast = useToast();
  if (tips.isLoading) return <div className="loading">Loading…</div>;
  const blank: GoogleTestInput = {
    name: '',
    kind,
    business_name: 'Kochin Jerky Company',
    logo_asset: null,
    logo_url: null,
    // The total a day and days: enough for two ads (and Google's minimum when it has named one), within the balance.
    ...(() => {
      const least = Math.max(GOOGLE_MIN_DAILY_PER_AD * 2, totalFor(kind, tips.data?.min_daily?.[kind] ?? 0, 2));
      const fit = fitBalance(readBalance(), least, 14, true);
      return { daily_budget: fit.daily, days: Math.max(3, Math.min(14, fit.days)) };
    })(),
    max_cpc: 10,
    start_date: indiaToday(),
    locations: tips.data?.locations ?? [GOOGLE_INDIA],
    age_min: tips.data?.audience?.age_min ?? 18,
    age_max: tips.data?.audience?.age_max ?? 65,
    gender: tips.data?.audience?.gender ?? 'all',
    keywords: tips.data?.keywords ?? [],
    link: 'https://kochinjerkycompany.com/',
    coupon_code: null,
  };
  return (
    <div className="card">
      <div className="card-header"><h2>New Google ad test</h2></div>
      <div className="card-body">
        <TestForm
          initial={blank}
          ads={2}
          busy={create.isPending}
          submitLabel="Save and write the ads"
          onCancel={onCancel}
          onSubmit={(s) => create.mutate(s, { onSuccess: (t) => nav(`/marketing/google-tests/${t.id}`), onError: (e) => toast(e.message) })}
        />
      </div>
    </div>
  );
}

// ---------- settings form ----------

function TestForm({ initial, ads, busy, submitLabel, onSubmit, onCancel }: { initial: GoogleTestInput; ads: number; busy: boolean; submitLabel: string; onSubmit: (s: GoogleTestInput) => void; onCancel?: () => void }) {
  const [s, setS] = useState(initial);
  const [keywords, setKeywords] = useState(initial.keywords.join('\n'));
  const [negatives, setNegatives] = useState((initial.negatives ?? []).join('\n'));
  const sales = s.bidding === 'sales' && s.kind !== 'picture';
  const set = <K extends keyof GoogleTestInput>(k: K, v: GoogleTestInput[K]) => setS((x) => ({ ...x, [k]: v }));
  const n = Math.max(2, ads);
  const picture = s.kind === 'picture';
  const tips = useGoogleTestSuggestions().data;
  const googleMin = tips?.min_daily?.[s.kind ?? 'search'] ?? 0;
  const min = Math.max(googleMin ? totalFor(s.kind, googleMin, n) : 0, GOOGLE_MIN_DAILY_PER_AD * n);
  const total = s.daily_budget;
  const clicks = s.max_cpc ? Math.floor(s.daily_budget / s.max_cpc) : 0;
  const toast = useToast();
  const [logoBusy, setLogoBusy] = useState(false);
  const uploadLogo = async (file: File | undefined) => {
    if (!file) return;
    if (!['image/jpeg', 'image/png'].includes(file.type)) return toast('Use a JPG or PNG image.');
    setLogoBusy(true);
    try {
      const { asset } = await uploadGoogleImage(await cutFor(file, 'logo'), 'logo');
      const url = await preview(file, 128, 128);
      setS((x) => ({ ...x, logo_asset: asset, logo_url: url }));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setLogoBusy(false);
    }
  };
  const who = tips?.audience;
  const left = excludedAges(s.age_min, s.age_max).length;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit({ ...s, keywords: lines(keywords), negatives: lines(negatives), coupon_code: s.coupon_code?.trim() || null });
  };
  return (
    <form className="test-form" onSubmit={submit}>
      <label className="field wide">
        <span>Name</span>
        <input className="input" required minLength={2} maxLength={80} placeholder="Gift box vs high protein" value={s.name} onChange={(e) => set('name', e.target.value)} />
      </label>
      <div className="field wide">
        <span>Kind of ads</span>
        <div className="seg" role="group" aria-label="Kind of ads">
          {(Object.keys(GOOGLE_TEST_KIND_LABELS) as GoogleTestKind[]).map((k) => (
            <button key={k} type="button" disabled={ads > 0 && (s.kind ?? 'search') !== k} aria-pressed={(s.kind ?? 'search') === k} onClick={() => set('kind', k)}>{GOOGLE_TEST_KIND_LABELS[k]}</button>
          ))}
        </div>
        <small className="subtle">
          {picture
            ? 'Each ad has its own picture, headline and text, shown in YouTube, Discover and Gmail feeds. Each gets its own campaign and budget, like Meta ad sets, so Google can\'t favour one.'
            : 'Text ads on Google Search for your keywords, taking turns evenly.'}
          {ads > 0 && ' Remove the ads to change the kind.'}
        </small>
      </div>
      <label className="field">
        <span>Total to spend a day (₹), for the whole test</span>
        <input className="input num" type="number" min={min} max={MAX_DAILY_TOTAL} step={10} value={s.daily_budget} onChange={(e) => set('daily_budget', Number(e.target.value))} />
        <small className={s.daily_budget < min || total > MAX_DAILY_TOTAL ? 'warn' : 'subtle'}>
          {picture ? `Split equally: ${money(share(s, n))} a day for each of ${n} ads.` : `The ${n} ads share it.`} At most {money(total * s.days)} over {s.days} days. The least is {money(min)}
          {googleMin > 0 ? ` (Google's minimum is ${money(googleMin)} a day${picture ? ' for each picture ad' : ''}).` : '.'} You can change it later.
        </small>
        {s.daily_budget < min && (
          <button type="button" className="btn btn-sm" onClick={() => set('daily_budget', min)}>Use {money(min)}</button>
        )}
      </label>
      <BalanceFit total={s.daily_budget} days={s.days} least={min} canChangeDays onFit={(f) => setS((x) => ({ ...x, daily_budget: f.daily, days: f.days }))} />
      {picture ? (
        <div className="field">
          <span>Price of a click</span>
          <small className="subtle">Google sets it, to get the most clicks for the money. Picture ads (Demand Gen) don't take a cap.</small>
        </div>
      ) : sales ? (
        <label className="field">
          <span>Most per order (₹, optional)</span>
          <input className="input num" type="number" min={1} max={5000} step={5} value={s.target_cpa ?? ''} onChange={(e) => set('target_cpa', e.target.value ? Number(e.target.value) : null)} />
          <small className="subtle">Leave empty until Google has counted about 15 purchases in a month: too tight a limit stops the ads showing.</small>
        </label>
      ) : (
        <label className="field">
          <span>Most for one click (₹)</span>
          <input className="input num" type="number" min={1} max={200} step={1} value={s.max_cpc} onChange={(e) => set('max_cpc', Number(e.target.value))} />
          <small className="subtle">At least {fmtNumber(clicks)} clicks a day for the budget. Raise it if Google says ads are "below first page bid".</small>
        </label>
      )}
      {picture && (
        <>
          <div className="field">
            <span>Logo (shown with every ad)</span>
            <div className="btn-row">
              {s.logo_url && <img className="upload-preview" src={s.logo_url} alt="" />}
              <label className="btn">
                <ImageUp aria-hidden /> {logoBusy ? 'Uploading to Google…' : s.logo_asset ? 'Change logo' : 'Upload JPG or PNG'}
                <input type="file" accept="image/jpeg,image/png" hidden disabled={logoBusy} onChange={(e) => uploadLogo(e.target.files?.[0])} />
              </label>
            </div>
            <small className="subtle">Square works best; it's cut to a square.</small>
          </div>
          <label className="field">
            <span>Business name</span>
            <input className="input" required maxLength={L.businessName} value={s.business_name ?? ''} onChange={(e) => set('business_name', e.target.value)} />
          </label>
        </>
      )}
      {!picture && (
        <div className="field">
          <span>What Google works towards</span>
          <div className="seg" role="group" aria-label="What Google works towards">
            <button type="button" aria-pressed={sales} onClick={() => set('bidding', 'sales')}>Orders</button>
            <button type="button" aria-pressed={!sales} onClick={() => set('bidding', 'clicks')}>Clicks</button>
          </div>
          <small className="subtle">Orders needs purchase tracking: see <Link to="/marketing?platform=google&view=guide">the guide</Link>.</small>
        </div>
      )}
      <label className="field">
        <span>Days</span>
        <input className="input num" type="number" min={3} max={30} value={s.days} onChange={(e) => set('days', Number(e.target.value))} />
        <small className="subtle">14 days gives each ad enough searches to compare.</small>
      </label>
      <label className="field">
        <span>First day</span>
        <input className="input" type="date" min={indiaToday()} value={s.start_date} onChange={(e) => set('start_date', e.target.value)} />
      </label>
      {!picture && <label className="field wide">
        <span>Keywords, one a line</span>
        <textarea className="input" rows={6} value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder={'beef jerky\nbuy jerky online'} />
        <small className="subtle">
          The ads show when someone searches these words (in this order, with anything around them). {lines(keywords).length} of {L.maxKeywords}. Filled in from searches that already sold, when there are any.
        </small>
      </label>}
      {!picture && <label className="field wide">
        <span>Keep away from, one a line</span>
        <textarea className="input" rows={4} value={negatives} onChange={(e) => setNegatives(e.target.value)} placeholder={'dog\nrecipe'} />
        <small className="subtle">The ads never show on a search with these words in it.</small>
      </label>}
      {who && (
        <div className="field wide">
          <span>Best audience so far</span>
          <div className="btn-row">
            {AD_GENDER_LABELS[who.gender]}, {who.age_min} to {who.age_max === 65 ? '65+' : who.age_max}
            {tips!.locations.length > 0 && tips!.locations[0].id !== GOOGLE_INDIA.id && `, in ${tips!.locations.map((p) => p.name).join(', ')}`}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setS((x) => ({ ...x, age_min: who.age_min, age_max: who.age_max, gender: who.gender, locations: tips!.locations.length ? tips!.locations : x.locations }))}
            >
              Use it
            </button>
          </div>
          <small className="subtle">From Who buys on the Ads page. You can change any of it below.</small>
        </div>
      )}
      {picture ? (
        <div className="field wide">
          <span>Who sees them</span>
          <small className="subtle">All ages and genders in the places below. Google doesn't let picture campaigns leave out age or gender groups; it finds the buyers itself from who clicks.</small>
        </div>
      ) : (<>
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
          <input className="input num age" type="number" min={18} max={65} aria-label="Youngest" value={s.age_min ?? 18} onChange={(e) => set('age_min', Number(e.target.value))} />
          to
          <input className="input num age" type="number" min={18} max={65} aria-label="Oldest" value={s.age_max ?? 65} onChange={(e) => set('age_max', Number(e.target.value))} />
        </div>
        <small className="subtle">Google works in age groups (18–24, 25–34 …): {left ? `${left} group${left === 1 ? ' is' : 's are'} left out.` : 'all ages.'} People Google can't place by age still see the ads.</small>
      </div>
      </>)}
      <GooglePlaces value={s.locations} onChange={(v) => set('locations', v)} />
      <label className="field">
        <span>Shop page the ads open</span>
        <input className="input" type="url" required value={s.link} onChange={(e) => set('link', e.target.value)} />
      </label>
      <label className="field">
        <span>Discount code (optional)</span>
        <input className="input" maxLength={60} placeholder="GOOGLE10" value={s.coupon_code ?? ''} onChange={(e) => set('coupon_code', e.target.value)} />
        <small className="subtle">Orders that use it count for this test too. Make the code in WooCommerce first.</small>
      </label>
      <div className="field wide btn-row">
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : submitLabel}</button>
        {onCancel && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}

function GooglePlaces({ value, onChange }: { value: GooglePlace[]; onChange: (v: GooglePlace[]) => void }) {
  const places = useGooglePlaces();
  const [q, setQ] = useState('');
  const has = (p: GooglePlace) => value.some((v) => v.id === p.id);
  const pick = (p: GooglePlace) => onChange(p.id === GOOGLE_INDIA.id ? [GOOGLE_INDIA] : [...value.filter((v) => v.id !== GOOGLE_INDIA.id), p]);
  const options = (places.data ?? []).filter((p) => !has(p) && q.trim().length >= 1 && p.name.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 8);
  return (
    <div className="field wide">
      <span>Where</span>
      <div className="chips">
        {value.map((p) => (
          <span key={p.id} className="chip">
            {p.name}
            {value.length > 1 && <button type="button" aria-label={`Remove ${p.name}`} onClick={() => onChange(value.filter((v) => v.id !== p.id))}><X aria-hidden /></button>}
          </span>
        ))}
      </div>
      <input className="input" placeholder={places.isError ? "Couldn't read Google's places" : 'Add a state…'} value={q} onChange={(e) => setQ(e.target.value)} disabled={places.isError} />
      {options.length > 0 && (
        <ul className="pick-list">
          {options.map((p) => <li key={p.id}><button type="button" className="link-btn" onClick={() => (pick(p), setQ(''))}>{p.name}</button></li>)}
        </ul>
      )}
      <small className="subtle">Pick India, or the states where your buyers are (filled in from Who buys when known).</small>
    </div>
  );
}

// ---------- one test ----------

export function GoogleTestPage() {
  const id = Number(useParams().id);
  const q = useGoogleTest(id);
  const t = q.data;
  if (q.isLoading) return <div className="loading">Loading…</div>;
  if (!t) return <div className="empty">This test couldn't be found. <Link to="/marketing/google-tests">All tests</Link></div>;
  const n = t.ads.length;
  return (
    <>
      <div className="page-header">
        <div>
          <Link to="/marketing/google-tests" className="back-link"><ArrowLeft aria-hidden /> Google ad tests</Link>
          <h1>{t.name} <span className={`badge${statusClass(t.status)}`}>{GOOGLE_TEST_STATUS_LABELS[t.status]}</span></h1>
          <p className="muted">
            {GOOGLE_TEST_KIND_LABELS[t.kind ?? 'search']} · {t.days} days from {fmtDate(t.start_date)}
            {t.end_date && ` to ${fmtDate(t.end_date)}`}
            {t.started_at && ` · started ${fmtRelative(t.started_at)}`}
          </p>
        </div>
        <TestButtons t={t} />
      </div>
      {t.error && t.status === 'draft' && <GoogleRefused t={t} />}
      <HowItWorks kind={t.kind ?? 'search'} sales={t.bidding === 'sales'} />
      {t.status === 'draft' && <NextSteps t={t} />}
      <MoneyCard t={t} />
      {t.status === 'draft' ? <DraftSettings t={t} /> : <Autopilot t={t} />}
      <Ads t={t} />
      {t.status === 'draft' && n < L.maxAds && t.kind !== 'picture' && <ClaudeAds t={t} />}
      {t.status === 'draft' && n < L.maxAds && <AdEditor t={t} />}
      <ActionLog actions={t.actions} />
    </>
  );
}

/** Google's refusal, with the fix as one button when there is one. Nothing was made, so nothing was spent. */
function GoogleRefused({ t }: { t: GoogleTest }) {
  const act = useGoogleTestAction(t.id);
  const tips = useGoogleTestSuggestions().data;
  const raise = useRaiseAndCreate(t);
  const learned = tips?.min_daily?.[t.kind ?? 'search'] ?? null;
  const need = learned ? totalFor(t.kind, learned, t.ads.length) : null;
  const budgetProblem = /per-day minimum|minimum|at least ₹\d+ a day/i.test(t.error ?? '');
  return (
    <div className="card alert-card">
      <div className="card-body">
        <p className="warn"><strong>Google refused it:</strong> {t.error}</p>
        {budgetProblem && need && need > t.daily_budget && need <= MAX_DAILY_TOTAL && (
          <div className="btn-row">
            <button className="btn btn-primary" disabled={raise.busy} onClick={() => raise.run(need)}>
              {raise.busy ? 'Working…' : `Set the total to ${money(need)} a day and create`}
            </button>
            <span className="subtle">At most {money(need * t.days)} over {t.days} days. It's made paused: nothing is spent until you press Start.</span>
          </div>
        )}
        {budgetProblem && need && need > MAX_DAILY_TOTAL && (
          <p>That's {money(need)} a day, over this app's {money(MAX_DAILY_TOTAL)} limit for one test. Remove an ad or two (picture ads each need Google's minimum), or test words as a search test.</p>
        )}
        {budgetProblem && !need && (
          <div className="btn-row">
            <button className="btn btn-primary" disabled={act.isPending} onClick={() => act.mutate('create', { onError: () => undefined })}>
              {act.isPending ? 'Asking Google…' : 'Ask Google for its minimum'}
            </button>
            <span className="subtle">The app reads the exact amount from Google's answer and offers to set it. Nothing is made or spent.</span>
          </div>
        )}
        {!budgetProblem && <p className="subtle">Nothing was made in Google and nothing was spent. Fix what it names and press Create in Google again.</p>}
        <p className="subtle"><Link to="/errors">Full details in the error log</Link></p>
      </div>
    </div>
  );
}

/** Saves a new total a day on a draft, then creates it in Google. */
function useRaiseAndCreate(t: GoogleTest) {
  const save = useUpdateGoogleTest(t.id);
  const act = useGoogleTestAction(t.id);
  const toast = useToast();
  return {
    busy: save.isPending || act.isPending,
    run: (total: number) =>
      save.mutate(
        { ...t, daily_budget: total },
        { onSuccess: () => act.mutate('create', { onSuccess: () => toast('Created in Google, paused. Check it, then press Start.'), onError: (e) => toast(e.message) }), onError: (e) => toast(e.message) },
      ),
  };
}

/** How the Google tests work, in five lines, open the first time. */
function HowItWorks({ kind, sales }: { kind: GoogleTestKind; sales: boolean }) {
  const [open, setOpen] = useState(() => localStorage.getItem('gt-how') !== 'seen');
  const toggle = () => {
    localStorage.setItem('gt-how', 'seen');
    setOpen(!open);
  };
  return (
    <div className="card">
      <div className="card-header">
        <h2>How it works</h2>
        <button className="btn btn-sm" onClick={toggle}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <div className="card-body">
          <ol className="how">
            <li><strong>You set one number: the total to spend a day.</strong> Change it any time in the Money box, before or after the test starts.</li>
            <li>
              {kind === 'picture'
                ? 'The app splits it equally: each picture ad gets its own small campaign with its share, so Google shows each one fairly in YouTube, Discover and Gmail.'
                : sales ? 'One search campaign holds it. Google shows the ad more likely to bring an order more often.' : 'One search campaign holds it. The ads take turns on your keywords, so each gets a fair share of the searches.'}
            </li>
            <li>
              {kind === 'picture'
                ? 'Google charges only for clicks and sets each click\'s price itself, to get the most clicks for the money.'
                : sales ? 'Google charges for clicks, but sets each price by how likely that person is to order. Some clicks cost much more than others.' : 'Google charges only for clicks, never more than your "most per click".'}{' '}
              It keeps to the total a day (a busy day may go a little over; it evens out). Type the money in your Google account in the Money box and press <strong>Fit</strong>, and the test won't run out part way.
            </li>
            <li>Nothing is spent until you press <strong>Start</strong>. <strong>Create in Google</strong> only sets it up, paused. <strong>Stop</strong> pauses it at once.</li>
            <li>The app counts store orders from each ad. After 3 days, test mode can pause the losers for you; the winner is the one that sells cheapest.</li>
          </ol>
        </div>
      )}
    </div>
  );
}

/** What is left before the test can run, in order, with the next one marked. */
function NextSteps({ t }: { t: GoogleTest }) {
  const tips = useGoogleTestSuggestions();
  const n = t.ads.length;
  const picture = t.kind === 'picture';
  const min = tips.data?.min_daily?.[t.kind ?? 'search'] ?? null;
  const steps: { done: boolean; text: string }[] = [
    { done: true, text: `Settings: ${picture ? 'picture ads' : `${t.keywords.length} keywords`}, ${t.days} days. Change them any time before creating.` },
    ...(picture ? [{ done: !!t.logo_asset, text: 'Upload your logo (Settings → Change): Google shows it with every picture ad.' }] : []),
    { done: n >= L.minAds, text: n >= L.minAds ? `${n} ads to compare.` : `Add at least ${L.minAds} ads below (${n} so far)${picture ? ': upload a picture for each' : ''}.` },
    ...(min
      ? [{
          done: t.daily_budget >= totalFor(t.kind, min, n),
          text: t.daily_budget >= totalFor(t.kind, min, n) ? `Total meets Google's minimum.` : `Set the total to at least ${money(totalFor(t.kind, min, n))} a day in the Money box (Google's minimum is ${money(min)} a day${t.kind === 'picture' ? ' for each picture ad' : ''}).`,
        }]
      : []),
    { done: false, text: 'Press "Create in Google (paused)". Nothing is spent yet: you check it, then press Start.' },
  ];
  const now = steps.findIndex((x) => !x.done);
  return (
    <div className="card">
      <div className="card-header"><h2>Next steps</h2></div>
      <div className="card-body">
        <ol className="steps">
          {steps.map((x, i) => (
            <li key={i} className={x.done ? 'done' : i === now ? 'now' : ''}>
              <span className="step-mark">{x.done ? <Check aria-hidden size={14} /> : i + 1}</span>
              <span className="step-text">{x.text}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

/** The money: one total a day, the most per click, and how long. Changes go to Google at once once the test is there. */
function MoneyCard({ t }: { t: GoogleTest }) {
  const save = useUpdateGoogleTest(t.id);
  const change = useChangeGoogleBudget(t.id);
  const tips = useGoogleTestSuggestions().data;
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [total, setTotal] = useState(t.daily_budget);
  const [cpc, setCpc] = useState(t.max_cpc);
  const [days, setDays] = useState(t.days);
  if (t.status === 'finished') return null;
  const draft = t.status === 'draft';
  const picture = t.kind === 'picture';
  const n = t.ads.length;
  const learned = tips?.min_daily?.[t.kind ?? 'search'] ?? 0;
  const least = Math.max(GOOGLE_MIN_DAILY_PER_AD * Math.max(1, n), learned ? totalFor(t.kind, learned, n) : 0);
  const busy = save.isPending || change.isPending;
  const presets = [...new Set([least, 500, 1000, 2000].filter((x) => x >= least && x <= MAX_DAILY_TOTAL))].sort((a, b) => a - b);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const done = () => (setOpen(false), toast(draft ? 'Saved' : 'Changed in Google'));
    if (draft) save.mutate({ ...t, daily_budget: total, max_cpc: cpc, days }, { onSuccess: done, onError: (err) => toast(err.message) });
    else change.mutate({ daily_budget: total, max_cpc: cpc }, { onSuccess: done, onError: (err) => toast(err.message) });
  };
  return (
    <div className="card">
      <div className="card-header">
        <h2>Money</h2>
        <button className="btn btn-sm btn-primary" onClick={() => (setOpen(!open), setTotal(t.daily_budget), setCpc(t.max_cpc), setDays(t.days))}>{open ? 'Close' : 'Change the amount'}</button>
      </div>
      <div className="card-body">
        {!open ? (
          <>
            <div className="money-row">
              <div><span className="money-big">{money(t.daily_budget)}</span><span className="subtle"> a day in total</span></div>
              <div><span className="money-big">{money(t.daily_budget * t.days)}</span><span className="subtle"> at most over {t.days} days</span></div>
              {!picture && (t.bidding === 'sales'
                ? <div><span className="money-big">{t.target_cpa ? money(t.target_cpa) : 'Orders'}</span><span className="subtle"> {t.target_cpa ? 'aimed for per order' : 'is what Google bids for'}</span></div>
                : <div><span className="money-big">{money(t.max_cpc)}</span><span className="subtle"> at most a click</span></div>)}
            </div>
            <p className="subtle">
              {picture
                ? n ? `Split equally: ${money(share(t, n))} a day for each of the ${n} picture ads.` : 'Split equally between the picture ads you add.'
                : n ? `One budget, shared by the ${n} ads.` : 'One budget, shared by the ads you add.'}
              {t.status === 'running' && picture && spendNow(t) < t.daily_budget && ` Paused ads stop spending: ${money(spendNow(t))} a day now.`}
              {learned > 0 && ` Google asks for at least ${money(learned)} a day ${picture ? 'for each picture ad' : 'for the campaign'}${n ? `, so at least ${money(totalFor(t.kind, learned, n))} in total` : ''}.`}
              {t.daily_budget < least && <strong className="warn"> Below the least it can be: set it to {money(least)} or more.</strong>}
            </p>
            <BalanceFit
              total={t.daily_budget}
              days={draft ? t.days : daysLeft(t)}
              least={least}
              canChangeDays={draft}
              busy={busy}
              onFit={(f) =>
                draft
                  ? save.mutate({ ...t, daily_budget: f.daily, days: f.days }, { onSuccess: () => toast('Fitted to your balance'), onError: (err) => toast(err.message) })
                  : change.mutate({ daily_budget: f.daily, max_cpc: t.max_cpc }, { onSuccess: () => toast('Fitted to your balance, in Google'), onError: (err) => toast(err.message) })
              }
            />
          </>
        ) : (
          <form className="test-form" onSubmit={submit}>
            <label className="field wide">
              <span>Total to spend a day (₹), for the whole test</span>
              <input className="input num" type="number" min={1} max={MAX_DAILY_TOTAL} step={10} value={total} onChange={(e) => setTotal(Number(e.target.value))} />
              <div className="chips">
                {presets.map((x) => (
                  <button key={x} type="button" className="btn btn-sm" aria-pressed={total === x} onClick={() => setTotal(x)}>{money(x)}{x === least ? ' (least)' : ''}</button>
                ))}
              </div>
              <small className={total < least || total > MAX_DAILY_TOTAL ? 'warn' : 'subtle'}>
                {picture && n ? `${money(share({ kind: t.kind, daily_budget: total }, n))} a day for each of ${n} picture ads. ` : ''}
                At most {money(total * (draft ? days : t.days))} over {draft ? days : t.days} days. The least it can be is {money(least)}
                {learned ? ` (Google's minimum${picture ? ` × ${Math.max(1, n)} ads` : ''})` : ` (${money(GOOGLE_MIN_DAILY_PER_AD)} for each ad, so each gets seen)`}.
              </small>
            </label>
            <BalanceFit total={total} days={draft ? days : daysLeft(t)} least={least} canChangeDays={draft} onFit={(f) => (setTotal(f.daily), setDays(f.days))} />
            {!picture && t.bidding !== 'sales' && (
              <label className="field">
                <span>Most for one click (₹)</span>
                <input className="input num" type="number" min={1} max={200} step={1} value={cpc} onChange={(e) => setCpc(Number(e.target.value))} />
                <small className="subtle">About {fmtNumber(Math.floor(total / Math.max(1, cpc)))} clicks a day at the most. Raise it if Google says "below first page bid".</small>
              </label>
            )}
            {draft && (
              <label className="field">
                <span>Days</span>
                <input className="input num" type="number" min={3} max={60} value={days} onChange={(e) => setDays(Number(e.target.value))} />
                <small className="subtle">7–14 days is enough to see a winner.</small>
              </label>
            )}
            <div className="field wide btn-row">
              <button className="btn btn-primary" disabled={busy}>{busy ? (draft ? 'Saving…' : 'Changing in Google…') : draft ? 'Save' : 'Change in Google'}</button>
              <button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/** The money in the Google account, what the test would spend, and one button to make it fit. */
function BalanceFit({ total, days, least, canChangeDays, busy, onFit }: { total: number; days: number; least: number; canChangeDays: boolean; busy?: boolean; onFit: (f: { daily: number; days: number }) => void }) {
  const [balance, setBalance, commitBalance] = useBalance();
  const spend = total * days;
  const fit = fitBalance(balance, least, days, canChangeDays);
  const over = spend > balance;
  const same = fit.daily === total && fit.days === days;
  return (
    <div className="field wide">
      <span>Money in your Google Ads account (₹)</span>
      <div className="btn-row">
        <input className="input num" type="number" min={0} step={100} value={balance} onChange={(e) => setBalance(Math.max(0, Number(e.target.value)))} onBlur={commitBalance} aria-label="Money in your Google Ads account" />
        {!same && fit.fits && (
          <button type="button" className={`btn btn-sm${over ? ' btn-primary' : ''}`} disabled={busy} onClick={() => onFit(fit)}>
            Fit to {money(balance)}: {money(fit.daily)} a day{fit.days !== days ? ` for ${fit.days} days` : ''}
          </button>
        )}
      </div>
      <small className={over ? 'warn' : 'subtle'}>
        {over
          ? `This can spend ${money(spend)} (${money(total)} × ${days} days), more than the ${money(balance)} in the account. Google stops the ads when the money runs out, part way through the test.`
          : `It spends at most ${money(spend)} of your ${money(balance)}, leaving ${money(balance - spend)}.`}
        {!fit.fits && ` ${money(balance)} is less than one day at the least (${money(least)}): add money in Google, or use fewer ads.`}
        {fit.fits && fit.days < 7 && canChangeDays && !same && ' A short test: 7 days or more gives a clearer winner, so fewer ads may be better.'}
        {' '}Google can spend up to twice the amount on a busy day, but evens it out over the days.
      </small>
    </div>
  );
}

function TestButtons({ t }: { t: GoogleTest }) {
  const act = useGoogleTestAction(t.id);
  const del = useDeleteGoogleTest();
  const nav = useNavigate();
  const toast = useToast();
  const n = t.ads.length;
  const live = t.ads.filter((a) => !a.paused_reason).length;
  const ended = !!t.end_date && t.end_date < indiaToday();
  const raise = useRaiseAndCreate(t);
  const run = (a: 'create' | 'start' | 'stop', ok: string) =>
    act.mutate(a, {
      onSuccess: () => toast(ok),
      onError: (e) => {
        // Google wants a bigger budget: ask once, in plain numbers, then do it.
        const need = Number((e as { details?: Record<string, unknown> | null }).details?.min_total) || 0;
        if (a === 'create' && need > t.daily_budget && need <= MAX_DAILY_TOTAL) {
          if (window.confirm(`${e.message}\n\nSet the total to ${fmtCurrency(need)} a day (at most ${fmtCurrency(need * t.days)} over ${t.days} days) and create it now? It's made paused: nothing is spent until you press Start.`)) raise.run(need);
        } else toast(e.message);
      },
    });
  const busy = act.isPending;
  return (
    <div className="header-actions">
      {t.status === 'draft' && (
        <>
          <button className="btn" disabled={del.isPending} onClick={() => window.confirm(`Delete the draft "${t.name}"?`) && del.mutate(t.id, { onSuccess: () => nav('/marketing/google-tests') })}>
            <Trash2 aria-hidden /> Delete
          </button>
          <button className="btn btn-primary" disabled={busy || raise.busy || n < L.minAds || (t.kind === 'picture' && !t.logo_asset)} title={n < L.minAds ? 'Write at least two ads' : t.kind === 'picture' && !t.logo_asset ? 'Upload the logo in the settings first' : undefined} onClick={() => run('create', 'Created in Google, paused')}>
            <FlaskConical aria-hidden /> {busy ? 'Creating…' : 'Create in Google (paused)'}
          </button>
        </>
      )}
      {(t.status === 'created' || t.status === 'stopped') && (
        <button
          className="btn btn-primary"
          disabled={busy || ended || !live}
          title={ended ? 'Its end date has passed: make a new test' : !live ? 'Every ad is paused: resume one first' : undefined}
          onClick={() =>
            window.confirm(`Start "${t.name}"? This spends money: up to ${fmtCurrency(spendNow(t))} a day${t.end_date ? ` until ${fmtDate(t.end_date)}` : ''}${t.kind === 'picture' || t.bidding === 'sales' ? '' : `, at most ${fmtCurrency(t.max_cpc)} a click`}.`) &&
            run('start', 'Started: the ads show once Google approves them')
          }
        >
          <Play aria-hidden /> {busy ? 'Starting…' : `Start · ${fmtCurrency(spendNow(t))} a day`}
        </button>
      )}
      {t.status === 'running' && (
        <button className="btn" disabled={busy} onClick={() => window.confirm(`Stop "${t.name}"? ${t.kind === 'picture' ? 'Its campaigns pause.' : 'The campaign pauses.'}`) && run('stop', 'Stopped')}>
          <Square aria-hidden /> {busy ? 'Stopping…' : 'Stop'}
        </button>
      )}
    </div>
  );
}

function DraftSettings({ t }: { t: GoogleTest }) {
  const save = useUpdateGoogleTest(t.id);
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
            {t.kind === 'picture' ? 'All ages and genders' : `${AD_GENDER_LABELS[t.gender ?? 'all']}, ages ${t.age_min ?? 18}–${t.age_max ?? 65}`} · {t.keywords.length} keyword{t.keywords.length === 1 ? '' : 's'} ({t.keywords.slice(0, 5).join(', ')}{t.keywords.length > 5 ? '…' : ''}) · {t.locations.map((p) => p.name).join(', ')} · opens {t.link}
            {t.coupon_code && ` · code ${t.coupon_code.toUpperCase()}`}
            {!!t.negatives?.length && ` · keeps away from ${t.negatives.slice(0, 4).join(', ')}${t.negatives.length > 4 ? ` and ${t.negatives.length - 4} more` : ''}`}
            {!!t.skip_incomes?.length && ` · leaves out incomes: ${t.skip_incomes.map((x) => GOOGLE_INCOMES[x].toLowerCase()).join(', ')}`}
          </p>
        ) : (
          <TestForm
            initial={t}
            ads={t.ads.length}
            busy={save.isPending}
            submitLabel="Save"
            onCancel={() => setOpen(false)}
            onSubmit={(s) => save.mutate(s, { onSuccess: () => setOpen(false), onError: (e) => toast(e.message) })}
          />
        )}
      </div>
    </div>
  );
}

function Autopilot({ t }: { t: GoogleTest }) {
  const set = useSetGoogleAutopilot(t.id);
  const toast = useToast();
  return (
    <div className="card">
      <div className="card-body autopilot">
        <label className="check">
          <input type="checkbox" checked={t.autopilot} disabled={set.isPending || t.status === 'finished'} onChange={(e) => set.mutate(e.target.checked, { onError: (err) => toast(err.message) })} />
          <strong>Test mode</strong>
        </label>
        <p className="subtle">
          After each Google sync, once the test has run 3 days, the app pauses any ad judged <em>Drop</em>. It only pauses: it never raises the budget or a bid, never starts anything,
          and always leaves one ad running. On the last day it pauses the whole campaign either way. Everything it does is listed below.
        </p>
      </div>
    </div>
  );
}

/** Roughly how the ad looks on Google: the first headlines, the link words, the first description. */
function SearchPreview({ a, link }: { a: GoogleAdInput; link: string }) {
  let host = 'kochinjerkycompany.com';
  try {
    host = new URL(a.link ?? link).hostname.replace(/^www\./, '');
  } catch {
    // keep the default
  }
  return (
    <div className="serp">
      <span className="serp-url">Sponsored · {[host, a.path1, a.path2].filter(Boolean).join(' › ')}</span>
      <span className="serp-title">{a.headlines.slice(0, 3).join(' | ')}</span>
      <span className="serp-text">{a.descriptions.slice(0, 2).join(' ')}</span>
    </div>
  );
}

/** A picture ad roughly as it shows in a feed: the wide picture, the logo line, the first headline and text. */
function PicturePreview({ a, t }: { a: GoogleAdInput; t: GoogleTest }) {
  return (
    <div className="gpic">
      {a.image_url ? <img src={a.image_url} alt="" /> : <div className="gpic-empty">No picture yet</div>}
      <div className="gpic-text">
        <span className="gpic-by">{t.logo_url && <img src={t.logo_url} alt="" />}Sponsored · {t.business_name}</span>
        <strong>{a.headlines[0] ?? 'Headline'}</strong>
        <span>{a.descriptions[0] ?? ''}</span>
      </div>
    </div>
  );
}

function Ads({ t }: { t: GoogleTest }) {
  const remove = useRemoveGoogleAd(t.id);
  const pause = usePauseGoogleAd(t.id);
  const toast = useToast();
  const [editing, setEditing] = useState<number | null>(null);
  const inGoogle = t.status !== 'draft';
  if (!t.ads.length) return <div className="card"><div className="card-body"><p className="subtle">{t.kind === 'picture' ? 'Add two to five picture ads to compare. Make each one different on purpose: a different picture or promise, not a few changed words.' : 'Write two to five ads to compare. Make each one different on purpose: a different promise, not a few changed words.'}</p></div></div>;
  const running = t.ads.filter((a) => a.ad_id && !a.paused_reason).length;
  return (
    <div className="card">
      <div className="card-header"><h2>Ads</h2>{inGoogle && <span className="subtle">Results since the start, updated with each Google sync</span>}</div>
      <div className="table-wrap"><table className="table">
        <thead>
          <tr>
            <th>Ad</th>
            {inGoogle && <><th className="right">Spent</th><th className="right">Clicks</th><th className="right">Click rate</th><th className="right">Store orders</th><th className="right">Per order</th><th>Verdict</th></>}
            <th />
          </tr>
        </thead>
        <tbody>
          {t.ads.map((a: GoogleTestAd) =>
            editing === a.id ? (
              <tr key={a.id}><td colSpan={inGoogle ? 8 : 2}><AdEditor t={t} ad={a} onDone={() => setEditing(null)} /></td></tr>
            ) : (
              <tr key={a.id}>
                <td>
                  <span className="cell-primary">{a.label}</span>
                  {t.kind === 'picture' ? <PicturePreview a={a} t={t} /> : <SearchPreview a={a} link={t.link} />}
                  <span className="cell-secondary">
                    {a.headlines.length} headlines, {a.descriptions.length} descriptions
                    {a.approval && ` · ${APPROVAL[a.approval] ?? a.approval.toLowerCase()}`}
                    {a.paused_reason && ` · ${a.paused_reason}`}
                  </span>
                </td>
                {inGoogle && (
                  <>
                    <td className="right num">{money(a.spend)}</td>
                    <td className="right num">{fmtNumber(a.clicks)}</td>
                    <td className="right num">{a.impressions ? `${((a.clicks / a.impressions) * 100).toFixed(1)}%` : '–'}</td>
                    <td className="right num">{fmtNumber(a.store_orders)}</td>
                    <td className="right num">{a.store_orders ? money(a.spend / a.store_orders) : '–'}</td>
                    <td><VerdictBadge v={a.verdict} /></td>
                  </>
                )}
                <td className="right">
                  {!inGoogle && (
                    <div className="btn-row">
                      <button className="btn btn-sm" onClick={() => setEditing(a.id)}>Edit</button>
                      <button className="btn btn-sm" aria-label={`Remove ${a.label}`} onClick={() => remove.mutate(a.id, { onError: (e) => toast(e.message) })}><Trash2 aria-hidden /></button>
                    </div>
                  )}
                  {inGoogle && a.ad_id && t.status !== 'finished' && (
                    <button
                      className="btn btn-sm"
                      disabled={pause.isPending || (!a.paused_reason && running <= 1)}
                      title={!a.paused_reason && running <= 1 ? 'The last ad running: stop the test instead' : undefined}
                      onClick={() => pause.mutate({ ad: a.id, pause: !a.paused_reason }, { onError: (e) => toast(e.message) })}
                    >
                      {a.paused_reason ? <><Play aria-hidden /> Resume</> : <><Pause aria-hidden /> Pause</>}
                    </button>
                  )}
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table></div>
    </div>
  );
}

function Count({ list, max }: { list: string[]; max: number }) {
  const long = list.filter((x) => x.length > max).length;
  return <small className={long ? 'warn' : 'subtle'}>{list.length} written{long ? ` · ${long} longer than ${max} letters` : ''}</small>;
}

function AdEditor({ t, ad, onDone }: { t: GoogleTest; ad?: GoogleTestAd; onDone?: () => void }) {
  const add = useAddGoogleAd(t.id);
  const update = useUpdateGoogleAd(t.id);
  const tips = useGoogleTestSuggestions();
  const toast = useToast();
  const [label, setLabel] = useState(ad?.label ?? '');
  const [heads, setHeads] = useState(ad?.headlines.join('\n') ?? 'Kochin Jerky Company\n');
  const [descs, setDescs] = useState(ad?.descriptions.join('\n') ?? '');
  const [path1, setPath1] = useState(ad?.path1 ?? '');
  const [path2, setPath2] = useState(ad?.path2 ?? '');
  const [link, setLink] = useState(ad?.link ?? '');
  const [source, setSource] = useState<'write' | 'content' | 'copy' | 'upload'>('write');
  const [picked, setPicked] = useState<number | null>(null);
  const picture = t.kind === 'picture';
  const [img, setImg] = useState({ landscape: ad?.image_landscape ?? null, square: ad?.image_square ?? null, url: ad?.image_url ?? null, post: ad?.content_post_id ?? null } as { landscape: string | null; square: string | null; url: string | null; post: number | null });
  const [imgBusy, setImgBusy] = useState(false);
  const [imgNote, setImgNote] = useState('');
  const H = picture ? L.pictureHeadline : L.headline;
  const D = picture ? L.pictureDescription : L.description;
  const maxH = picture ? L.maxPictureHeadlines : L.maxHeadlines;
  const maxD = picture ? L.maxPictureDescriptions : L.maxDescriptions;
  const busy = add.isPending || update.isPending || imgBusy;
  const input: GoogleAdInput = {
    label: label.trim(),
    headlines: lines(heads),
    descriptions: lines(descs),
    path1: picture ? null : path1.trim() || null,
    path2: picture ? null : path2.trim() || null,
    link: link.trim() || null,
    ...(picture ? { image_landscape: img.landscape, image_square: img.square, image_url: img.url, content_post_id: img.post } : {}),
  };
  /** Cuts one picture to Google's wide and square sizes and uploads both. */
  const takePicture = async (blob: Blob, post: number | null = null) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(blob.type)) return toast('Use a JPG or PNG picture.');
    if (blob.size > 8 * 1024 * 1024) return toast('That picture is over 8 MB.');
    setImgBusy(true);
    setImgNote('');
    try {
      if (await tooSmall(blob)) setImgNote('This picture is small: it may look blurry. 1200 pixels wide or more is best.');
      const [l, q] = await Promise.all([
        cutFor(blob, 'landscape').then((b) => uploadGoogleImage(b, 'landscape')),
        cutFor(blob, 'square').then((b) => uploadGoogleImage(b, 'square')),
      ]);
      setImg({ landscape: l.asset, square: q.asset, url: await preview(blob, 360, 188), post });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setImgBusy(false);
    }
  };
  const reset = () => {
    setLabel('');
    setHeads('Kochin Jerky Company\n');
    setDescs('');
    setPath1('');
    setPath2('');
    setLink('');
    setPicked(null);
    setSource('write');
    setImg({ landscape: null, square: null, url: null, post: null });
    setImgNote('');
  };
  /** A content studio post as a start: its slide lines become headlines, its caption sentences descriptions. */
  const fromPost = (p: Post) => {
    setPicked(p.id);
    setLabel((x) => x || p.title.slice(0, 60));
    const short = (list: string[], max: number) => [...new Set(list.map((x) => x.replace(/\s+/g, ' ').trim()).filter((x) => x && x.length <= max))];
    const slideLines = p.slides.flatMap((sl) => [sl.headline.replace(/\n/g, ' '), ...sl.headline.split('\n'), sl.sub]);
    setHeads((picture ? short(slideLines, H) : ['Kochin Jerky Company', ...short(slideLines, H)]).slice(0, maxH).join('\n'));
    const sentences = (p.captions.facebook || p.captions.instagram).split(/(?<=[.!?])\s+|\n+/);
    setDescs(short(sentences.map((x) => x.replace(/#\S+/g, '')), D).slice(0, maxD).join('\n'));
    if (picture) {
      const src = p.render_urls[0];
      if (!src) return toast('That post has no picture yet: render it in Content first, or upload one.');
      fetch(src)
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error("Couldn't load the post's picture"))))
        .then((b) => takePicture(b, p.id))
        .catch((e: Error) => toast(e.message));
    }
  };
  const fromAd = (a: GoogleTestAd) => {
    setPicked(a.id);
    setLabel(`${a.label} (new version)`.slice(0, 60));
    setHeads(a.headlines.join('\n'));
    setDescs(a.descriptions.join('\n'));
    setPath1(a.path1 ?? '');
    setPath2(a.path2 ?? '');
    setLink(a.link ?? '');
    if (picture) setImg({ landscape: a.image_landscape ?? null, square: a.image_square ?? null, url: a.image_url ?? null, post: a.content_post_id ?? null });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ad) update.mutate({ ad: ad.id, input }, { onSuccess: () => onDone?.(), onError: (err) => toast(err.message) });
    else add.mutate(input, { onSuccess: () => (reset(), toast('Ad added')), onError: (err) => toast(err.message) });
  };
  const phrases = tips.data?.phrases ?? [];
  if (!ad && !picture && source === 'upload') {
    return (
      <div className="card">
        <div className="card-header"><h2>Add one yourself</h2><span className="subtle">{t.ads.length} of {L.maxAds}</span></div>
        <div className="card-body test-form">
          <div className="field wide">
            <span>From</span>
            <div className="seg" role="group" aria-label="Ad from">
              <button type="button" onClick={() => setSource('write')}>Write it</button>
              <button type="button" onClick={() => setSource('content')}>The content studio</button>
              {t.ads.length > 0 && <button type="button" onClick={() => setSource('copy')}>One of these ads</button>}
              <button type="button" aria-pressed><ImageUp aria-hidden /> Upload a picture</button>
            </div>
          </div>
          <PictureTestFrom t={t} />
        </div>
      </div>
    );
  }
  const inner = (
    <form className="test-form" onSubmit={submit}>
      <label className="field">
        <span>Name it</span>
        <input className="input" required maxLength={60} placeholder="High protein angle" value={label} onChange={(e) => setLabel(e.target.value)} />
      </label>
      {!ad && (
        <div className="field wide">
          <span>From</span>
          <div className="seg" role="group" aria-label="Ad from">
            <button type="button" aria-pressed={source === 'write'} onClick={() => (setSource('write'), setPicked(null))}>{picture ? 'Upload a picture' : 'Write it'}</button>
            <button type="button" aria-pressed={source === 'content'} onClick={() => (setSource('content'), setPicked(null))}>The content studio</button>
            {t.ads.length > 0 && <button type="button" aria-pressed={source === 'copy'} onClick={() => (setSource('copy'), setPicked(null))}>One of these ads</button>}
            {!picture && <button type="button" aria-pressed={source === 'upload'} onClick={() => (setSource('upload'), setPicked(null))}><ImageUp aria-hidden /> Upload a picture</button>}
          </div>
        </div>
      )}
      {!ad && source === 'content' && <StudioPostPick picked={picked} onPick={fromPost} picture={picture} />}
      {picture && (ad || source === 'write') && (
        <div className="field wide">
          <span>Picture</span>
          <div className="btn-row">
            <label className="btn">
              <ImageUp aria-hidden /> {imgBusy ? 'Uploading to Google…' : img.landscape ? 'Change picture' : 'Upload JPG or PNG'}
              <input type="file" accept="image/jpeg,image/png" hidden disabled={imgBusy} onChange={(e) => e.target.files?.[0] && takePicture(e.target.files[0])} />
            </label>
          </div>
          <small className="subtle">Cut from the middle to Google's wide (1200×628) and square (1200×1200) sizes, so keep the jerky and words near the centre.</small>
        </div>
      )}
      {picture && imgBusy && source !== 'write' && <p className="subtle field wide">Uploading the picture to Google…</p>}
      {picture && imgNote && <p className="warn field wide">{imgNote}</p>}
      {!ad && source === 'copy' && (
        <div className="field wide">
          <span>Start from</span>
          <div className="chips">
            {t.ads.map((a) => (
              <button key={a.id} type="button" className="btn btn-sm" aria-pressed={picked === a.id} onClick={() => fromAd(a)}>{a.label}</button>
            ))}
          </div>
          <small className="subtle">{picture ? 'Copies its picture and text so you can change one thing: upload a new picture below, or change a headline.' : 'Copies its text so you can change one thing, like the opening headline or the offer.'}</small>
        </div>
      )}
      <label className="field">
        <span>Headlines, one a line ({picture ? 1 : L.minHeadlines}–{maxH}, up to {H} letters)</span>
        <textarea className="input" rows={8} value={heads} onChange={(e) => setHeads(e.target.value)} placeholder={'Kerala Beef Jerky\n25g Protein a Pack\nFree Shipping Over ₹499'} />
        <Count list={lines(heads)} max={H} />
      </label>
      <label className="field">
        <span>Descriptions, one a line ({picture ? 1 : L.minDescriptions}–{maxD}, up to {D} letters)</span>
        <textarea className="input" rows={8} value={descs} onChange={(e) => setDescs(e.target.value)} placeholder="Slow-dried beef with Kerala spices. Order online, delivered across India." />
        <Count list={lines(descs)} max={D} />
      </label>
      {!picture && <div className="field">
        <span>Link words (optional, up to {L.path} letters each)</span>
        <div className="btn-row">
          <input className="input" maxLength={L.path} placeholder="beef-jerky" value={path1} onChange={(e) => setPath1(e.target.value)} />
          <input className="input" maxLength={L.path} placeholder="kerala" value={path2} disabled={!path1.trim()} onChange={(e) => setPath2(e.target.value)} />
        </div>
      </div>}
      <label className="field">
        <span>Different link for this ad (optional)</span>
        <input className="input" type="url" placeholder={t.link} value={link} onChange={(e) => setLink(e.target.value)} />
      </label>
      <div className="field">
        <span>How it may look</span>
        {picture ? <PicturePreview a={input} t={t} /> : <SearchPreview a={input} link={t.link} />}
        {!picture && phrases.length > 0 && <small className="subtle">Searches that already sold: {phrases.slice(0, 6).join(', ')}. Using their words in headlines helps.</small>}
      </div>
      <div className="field wide btn-row">
        <button className="btn btn-primary" disabled={busy || (picture && !(img.landscape && img.square))} title={picture && !img.landscape ? 'Add a picture first' : undefined}>{busy ? (imgBusy ? 'Uploading…' : 'Saving…') : ad ? 'Save' : <><Plus aria-hidden /> Add ad</>}</button>
        {onDone && <button type="button" className="btn" onClick={onDone}>Cancel</button>}
      </div>
    </form>
  );
  if (ad) return inner;
  return (
    <div className="card">
      <div className="card-header"><h2>Add one yourself</h2><span className="subtle">{t.ads.length} of {L.maxAds}</span></div>
      <div className="card-body">
        <p className="subtle">{picture ? 'Google shows the picture with one headline and one text at a time, so each must make sense on its own.' : 'Google mixes the headlines and descriptions, so each must make sense on its own.'}</p>
        {inner}
      </div>
    </div>
  );
}

/** Search ads are words only: pictures need a picture test, made here from this one's settings. */
function PictureTestFrom({ t }: { t: GoogleTest }) {
  const create = useCreateGoogleTest();
  const nav = useNavigate();
  const toast = useToast();
  const make = () =>
    create.mutate(
      {
        name: `${t.name} – pictures`.slice(0, 80),
        kind: 'picture',
        business_name: 'Kochin Jerky Company',
        logo_asset: null,
        logo_url: null,
        daily_budget: t.daily_budget, // the same total a day, split between the picture ads
        max_cpc: t.max_cpc,
        days: t.days,
        start_date: t.start_date < indiaToday() ? indiaToday() : t.start_date,
        locations: t.locations,
        age_min: t.age_min,
        age_max: t.age_max,
        gender: t.gender,
        keywords: [],
        link: t.link,
        coupon_code: null,
      },
      { onSuccess: (n) => (toast('Picture test made: upload the logo, then add the pictures'), nav(`/marketing/google-tests/${n.id}`)), onError: (e) => toast(e.message) },
    );
  return (
    <div className="field wide">
      <p>
        This is a <strong>search ads</strong> test: Google shows search ads as words only, so it has no room for a picture.
        Your own pictures go in a <strong>picture ads</strong> test, shown in YouTube, Discover and Gmail feeds.
      </p>
      <div className="btn-row">
        <button type="button" className="btn btn-primary" disabled={create.isPending} onClick={make}>
          <ImageUp aria-hidden /> {create.isPending ? 'Making it…' : 'Make a picture ads test with these settings'}
        </button>
      </div>
      <small className="subtle">Same places, ages, link and days. You upload the logo once, then each ad's picture, headline and text.</small>
    </div>
  );
}

/** Content studio posts, newest first: their words are a start for a search ad. */
function StudioPostPick({ picked, onPick, picture = false }: { picked: number | null; onPick: (p: Post) => void; picture?: boolean }) {
  const day = (n: number) => istDate(new Date(Date.now() + n * 86_400_000).toISOString());
  const { data, isLoading } = usePosts(day(-90), day(60));
  const posts = (data ?? []).filter((p) => p.format !== 'story').reverse().slice(0, 24);
  return (
    <div className="field wide">
      <span>Post</span>
      {isLoading ? (
        <span className="subtle">Loading posts…</span>
      ) : posts.length ? (
        <div className="ct-picker" role="radiogroup" aria-label="Post from the content studio">
          {posts.map((p) => (
            <button key={p.id} type="button" role="radio" className="ct-pick" aria-checked={picked === p.id} title={p.title} onClick={() => onPick(p)}>
              {p.render_urls[0] ? <img src={p.render_urls[0]} alt={p.title} loading="lazy" /> : <span className="ct-pick-title">{p.title}</span>}
            </button>
          ))}
        </div>
      ) : (
        <span className="subtle">No posts yet. Make one in <Link to="/content">Content</Link>, then pick it here.</span>
      )}
      <small className="subtle">{picture ? "Uses the post's picture (cut to Google's sizes), its picture lines as headlines and its Facebook caption as descriptions." : "Uses the post's picture lines as headlines and its Facebook caption as descriptions, as a start: search ads are text only."}</small>
    </div>
  );
}

/** Claude writes the ads (like the content studio does for Meta tests); they land in the draft to read and edit. */
function ClaudeAds({ t }: { t: GoogleTest }) {
  const write = useGoogleAdIdeas(t.id);
  const toast = useToast();
  const room = L.maxAds - t.ads.length;
  const [count, setCount] = useState(Math.min(3, room));
  const [brief, setBrief] = useState('');
  const [done, setDone] = useState<{ summary: string; notes: string[] } | null>(null);
  const n = Math.min(count, room);
  return (
    <div className="card">
      <div className="card-header"><h2><Sparkles aria-hidden style={{ width: 18, height: 18 }} /> Let Claude write the ads</h2></div>
      <div className="card-body">
        <p className="subtle">Claude reads your brand guide, products, best sellers, who buys and what people searched, and writes ads that each lead on a different reason to buy. They're added below for you to read and change.</p>
        <div className="test-form">
          <label className="field">
            <span>How many</span>
            <input className="input num" type="number" min={1} max={room} value={n} onChange={(e) => setCount(Number(e.target.value))} />
          </label>
          <label className="field wide">
            <span>Anything to aim for (optional)</span>
            <input className="input" maxLength={1500} placeholder="Christmas gifting vs everyday protein snack" value={brief} onChange={(e) => setBrief(e.target.value)} />
          </label>
          <div className="field wide btn-row">
            <button
              className="btn btn-primary"
              disabled={write.isPending || n < 1}
              onClick={() => write.mutate({ count: n, brief }, { onSuccess: (r) => (setDone(r), toast(`${r.test.ads.length - t.ads.length} ads added`)), onError: (e) => toast(e.message) })}
            >
              {write.isPending ? 'Writing… (up to a minute)' : `Write ${n} ad${n === 1 ? '' : 's'}`}
            </button>
          </div>
        </div>
        {done && (
          <>
            <p>{done.summary}</p>
            {done.notes.length > 0 && <ul className="warn">{done.notes.map((x) => <li key={x}>{x}</li>)}</ul>}
          </>
        )}
      </div>
    </div>
  );
}

function ActionLog({ actions }: { actions: { id: number; at: string; by: string; detail: string; ok: boolean }[] }) {
  if (!actions.length) return null;
  return (
    <div className="card">
      <div className="card-header"><h2>What changed in Google</h2></div>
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
