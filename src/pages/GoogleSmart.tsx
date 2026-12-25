// Ads page, Google tab: Start here (is it ready, why no orders), Buyers (what sells, where, who),
// Build my ad (every setting picked from the data, with its reason) and Guide (how to, in order).
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis } from 'recharts';
import { ArrowRight, Ban, Check, CheckCircle2, CircleAlert, Info, MapPin, OctagonAlert, Sparkles } from 'lucide-react';
import { AD_GENDER_LABELS } from '../../shared/audience.ts';
import {
  AREA_TIERS,
  AREA_TIER_LABELS,
  type AreaTier,
  type GoogleBuyers,
  type GooglePlan,
  type PlanChoice,
  type PlanFinding,
  type PlanMath,
  type PlanShare,
  type PlanStep,
  type PlanWhere,
} from '../../shared/google-plan.ts';
import { GOOGLE_INCOMES } from '../../shared/google-tests.ts';
import { useBlockSearches, useConfirmPurchase, useGooglePlan, usePlanDraft, useSetAreaTier } from '../api.ts';
import { useToast } from '../components/Toast.tsx';
import { BuyerMapCard } from './BuyerMap.tsx';
import { fmtCurrency, fmtDate, fmtNumber } from '../format.ts';

export const GOOGLE_VIEWS = { start: 'Start here', buyers: 'Buyers', build: 'Build my ad', results: 'Results', guide: 'Guide' } as const;
export type GoogleView = keyof typeof GOOGLE_VIEWS;
type Go = (v: GoogleView) => void;

const money = (n: number | null) => (n == null ? '–' : fmtCurrency(Math.round(n)));
const small = (n: number | null) => (n == null ? '–' : `₹${n < 10 ? n.toFixed(1) : Math.round(n)}`);
const pct = (n: number) => `${Math.round(n * 100)}%`;
const orders = (n: number) => `${fmtNumber(n)} ${n === 1 ? 'order' : 'orders'}`;

export function GoogleSmart({ view, go, syncedAt }: { view: Exclude<GoogleView, 'results'>; go: Go; syncedAt: string | null }) {
  const q = useGooglePlan(syncedAt);
  if (q.isError) return <div className="empty">The Google plan couldn't be loaded: {q.error.message}</div>;
  if (!q.data) return <div className="loading">Loading…</div>;
  const p = q.data;
  if (view === 'buyers') return <Buyers b={p.buyers} />;
  if (view === 'build') return <Build p={p} go={go} />;
  if (view === 'guide') return <Guide p={p} />;
  return <Start p={p} go={go} />;
}

// ---------- start here ----------

function Start({ p, go }: { p: GooglePlan; go: Go }) {
  const next = p.steps.find((s) => !s.done);
  return (
    <>
      <div className="card gs-ready">
        <Ring value={p.ready} />
        <div className="gs-ready-text">
          <h2>{p.ready >= 90 ? 'Google is ready to sell' : next ? `Next: ${next.label[0].toLowerCase()}${next.label.slice(1)}` : 'All set'}</h2>
          <StepList steps={p.steps} go={go} />
          {next?.go && <button className="btn btn-primary" onClick={() => go(next.go!)}>{next.go === 'guide' ? 'Show me how' : next.go === 'buyers' ? 'Open Buyers' : next.go === 'build' ? 'Build my ad' : 'Open Results'} <ArrowRight aria-hidden /></button>}
        </div>
      </div>
      <Findings p={p} go={go} />
      <div className="grid-2">
        <ClickMath m={p.math} />
        <Versus p={p} />
      </div>
    </>
  );
}

function Ring({ value }: { value: number }) {
  const r = 52;
  const c = 2 * Math.PI * r;
  return (
    <svg className="gs-ring" viewBox="0 0 128 128" role="img" aria-label={`${value}% ready`}>
      <circle cx="64" cy="64" r={r} fill="none" stroke="var(--raised)" strokeWidth="10" />
      <circle cx="64" cy="64" r={r} fill="none" stroke={value >= 90 ? 'var(--good)' : 'var(--red)'} strokeWidth="10" strokeLinecap="round" strokeDasharray={`${(c * value) / 100} ${c}`} transform="rotate(-90 64 64)" style={value ? undefined : { display: 'none' }} />
      <text x="64" y="70" textAnchor="middle" className="gs-ring-num">{value}%</text>
      <text x="64" y="88" textAnchor="middle" className="gs-ring-sub">ready</text>
    </svg>
  );
}

function StepList({ steps, go }: { steps: PlanStep[]; go: Go }) {
  const now = steps.findIndex((s) => !s.done);
  return (
    <ol className="steps gs-steps">
      {steps.map((s, i) => (
        <li key={s.id} className={s.done ? 'done' : i === now ? 'now' : ''}>
          <span className="step-mark">{s.done ? <Check aria-label="Done" size={14} /> : i + 1}</span>
          {s.done || !s.go ? <span className="step-text">{s.label}</span> : <button className="link-btn step-text" onClick={() => go(s.go!)}>{s.label}</button>}
        </li>
      ))}
    </ol>
  );
}

const LEVEL = {
  stop: { icon: OctagonAlert, word: 'Blocks orders', cls: 'stop' },
  fix: { icon: CircleAlert, word: 'Fix', cls: 'fix' },
  info: { icon: Info, word: 'Good to know', cls: 'info' },
  ok: { icon: CheckCircle2, word: 'Fine', cls: 'ok' },
} as const;

function Findings({ p, go }: { p: GooglePlan; go: Go }) {
  return (
    <div className="card">
      <div className="card-header"><h2>{p.versus.google.orders ? 'What would bring more orders' : "Why Google isn't bringing orders"}</h2></div>
      <div className="card-body">
        {p.findings.length === 0 ? <p className="subtle">Nothing stands in the way right now. Check again after the next sync.</p> : (
          <ul className="gs-findings">{p.findings.map((f) => <Finding key={f.id} f={f} p={p} go={go} />)}</ul>
        )}
      </div>
    </div>
  );
}

function Finding({ f, p, go }: { f: PlanFinding; p: GooglePlan; go: Go }) {
  const block = useBlockSearches();
  const confirm = useConfirmPurchase();
  const toast = useToast();
  const L = LEVEL[f.level];
  return (
    <li className={`gs-finding ${L.cls}`}>
      <L.icon aria-hidden />
      <div>
        <span className="gs-level">{L.word}</span>
        <strong>{f.title}</strong>
        <p>{f.detail}</p>
        {f.steps.length > 0 && (
          <details>
            <summary>How to fix it</summary>
            <ol>{f.steps.map((s) => <li key={s}>{s}</li>)}</ol>
          </details>
        )}
        {f.action === 'build' && <button className="btn btn-sm" onClick={() => go('build')}><Sparkles aria-hidden /> Build my ad</button>}
        {f.action === 'pincodes' && <button className="btn btn-sm" onClick={() => go('buyers')}><MapPin aria-hidden /> Sort pincodes</button>}
        {f.action === 'block' && (
          <button
            className="btn btn-sm"
            disabled={block.isPending}
            onClick={() =>
              window.confirm(`Block these in all your Google search campaigns?\n\n${p.block.terms.slice(0, 15).join('\n')}${p.block.terms.length > 15 ? `\n…and ${p.block.terms.length - 15} more` : ''}\n\nYour ads stop showing on exactly these searches. You can undo it in Google Ads under Negative keywords.`) &&
              block.mutate(p.block.terms, { onSuccess: (r) => toast(`${r.blocked} blocked in Google`), onError: (e) => toast(e.message) })
            }
          >
            <Ban aria-hidden /> {block.isPending ? 'Blocking…' : 'Block them now'}
          </button>
        )}
        {f.action === 'confirm_purchase' && (
          <button
            className="btn btn-sm"
            disabled={confirm.isPending}
            onClick={() => window.confirm('Did your test order show up in Google Ads under Goals → Conversions?\n\nThe app will then let ads bid for orders. If Google never saw the order, that spends money blind.') && confirm.mutate(true, { onSuccess: () => toast('Noted: ads can now bid for orders'), onError: (e) => toast(e.message) })}
          >
            <Check aria-hidden /> Google recorded my test order
          </button>
        )}
      </div>
    </li>
  );
}

/** 100 clicks as dots: how many must buy to break even at today's click price, next to how many do. */
function ClickMath({ m }: { m: PlanMath }) {
  const price = m.google_cpc ?? 10;
  const need = m.break_even ? (price / m.break_even) * 100 : null;
  const have = m.rate * 100;
  const dots = need == null ? 0 : Math.min(100, Math.ceil(need));
  return (
    <div className="card">
      <div className="card-header"><h2>What a click must earn</h2></div>
      <div className="card-body gs-math">
        {need == null ? <p className="subtle">This fills in once there are paid orders to work from.</p> : (
          <>
            <p>At {small(price)} a click{m.google_cpc == null ? ' (an example)' : ''}, <strong>{need < 1 ? 'fewer than 1' : need.toFixed(1)}</strong> of every 100 people must order to break even.</p>
            <div className="gs-dots" role="img" aria-label={`${dots} of 100 clicks must order`}>
              {Array.from({ length: 100 }, (_, i) => <i key={i} className={i < dots ? 'on' : undefined} />)}
            </div>
            <p>
              {m.rate_from === 'guess' ? 'Too few ad orders yet to know how many do. The app assumes 1 in 100.' : <>From your {m.rate_from === 'meta' ? 'Meta' : 'Google'} ads, about <strong>{have.toFixed(1)}</strong> in 100 do.</>}{' '}
              So a click is worth about <strong>{small(m.affordable_cpc)}</strong>.
            </p>
            <p className="subtle">An average order is {money(m.aov)} and leaves {money(m.break_even)} after making, packing and fees. Bigger orders let you pay more per click.</p>
          </>
        )}
      </div>
    </div>
  );
}

function Versus({ p }: { p: GooglePlan }) {
  const { google: g, meta: m, days } = p.versus;
  const rows: [string, number, number, (n: number) => string][] = [
    ['Spent', m.spend, g.spend, money],
    ['Days with ads', m.days, g.days, fmtNumber],
    ['Clicks', m.clicks, g.clicks, fmtNumber],
    ['Store orders', m.orders, g.orders, fmtNumber],
  ];
  return (
    <div className="card">
      <div className="card-header"><h2>Meta and Google, last {days} days</h2></div>
      <div className="card-body gs-versus">
        {rows.map(([label, a, b, f]) => {
          const max = Math.max(a, b, 1);
          return (
            <div key={label}>
              <span className="subtle">{label}</span>
              <Hbar name="Meta" value={f(a)} width={a / max} tone="ink" />
              <Hbar name="Google" value={f(b)} width={b / max} />
            </div>
          );
        })}
        <p className="subtle">{m.spend > 0 && g.spend > 0 && m.spend > g.spend * 2 ? 'Not a fair race yet: compare what each order costs only once Google has spent a similar amount.' : 'Meta finds people who may like jerky. Google finds people already typing it. The same ad rarely suits both.'}</p>
      </div>
    </div>
  );
}

function Hbar({ name, value, width, tone, note }: { name: string; value: string; width: number; tone?: 'ink' | 'high' | 'mid' | 'low' | 'unset'; note?: string }) {
  return (
    <div className="gs-hbar">
      <span className="gs-hbar-name" title={name}>{name}{note && <small>{note}</small>}</span>
      <span className="gs-hbar-track"><i className={tone} style={{ width: `${width > 0 ? Math.max(1.5, width * 100) : 0}%` }} /></span>
      <span className="gs-hbar-value num">{value}</span>
    </div>
  );
}

// ---------- buyers ----------

function Buyers({ b }: { b: GoogleBuyers }) {
  if (!b.orders) return <div className="empty">No online orders in the last year yet. This page fills itself in from your orders</div>;
  const top = Math.max(...b.products.map((x) => x.revenue), 1);
  return (
    <>
      <BuyerMapCard b={b} />
      <div className="kpis">
        <div className="kpi"><div className="kpi-label">Online orders</div><div className="kpi-value num">{fmtNumber(b.orders)}</div><div className="kpi-sub">since {fmtDate(b.since)}</div></div>
        <div className="kpi"><div className="kpi-label">Customers</div><div className="kpi-value num">{fmtNumber(b.customers)}</div><div className="kpi-sub">{(b.orders / b.customers).toFixed(1)} orders each</div></div>
        <div className="kpi"><div className="kpi-label">Average order</div><div className="kpi-value num">{money(b.revenue / b.orders)}</div><div className="kpi-sub">what the customer paid</div></div>
        <div className="kpi"><div className="kpi-label">Best seller</div><div className="kpi-value gs-kpi-text">{b.products[0]?.name ?? '–'}</div><div className="kpi-sub">{b.products[0] ? `${pct(b.products[0].share)} of sales` : ''}</div></div>
      </div>
      <div className="grid-2">
        <div className="card">
          <div className="card-header"><h2>What sells</h2></div>
          <div className="card-body">
            {b.products.slice(0, 8).map((x) => <Hbar key={x.name} name={x.name} note={orders(x.orders)} value={money(x.revenue)} width={x.revenue / top} />)}
          </div>
        </div>
        <Areas b={b} />
      </div>
      <Pincodes b={b} />
      <div className="grid-2">
        <ShareCard title="Cities" rows={b.cities.slice(0, 8)} unit="orders" />
        <People b={b} />
      </div>
      <Hours hours={b.hours} />
    </>
  );
}

function ShareCard({ title, rows, unit }: { title: string; rows: PlanShare[]; unit: string }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div className="card">
      <div className="card-header"><h2>{title}</h2><span className="subtle">by {unit}</span></div>
      <div className="card-body">{rows.length ? rows.map((r) => <Hbar key={r.label} name={r.label} value={fmtNumber(Math.round(r.value))} width={r.value / max} />) : <p className="subtle">Nothing yet</p>}</div>
    </div>
  );
}

function Areas({ b }: { b: GoogleBuyers }) {
  const max = Math.max(...b.tiers.map((t) => t.orders), 1);
  const ranked = b.tiers.filter((t) => t.tier !== 'unset' && t.orders >= 10).sort((a, c) => c.aov - a.aov);
  // Only worth saying when the gap is real.
  const best = ranked.length > 1 && ranked[0].aov >= ranked[1].aov * 1.1 ? ranked[0] : null;
  return (
    <div className="card">
      <div className="card-header"><h2>Areas by income</h2><span className="subtle">by orders</span></div>
      <div className="card-body">
        {b.tiers.map((t) => <Hbar key={t.tier} name={AREA_TIER_LABELS[t.tier]} note={t.orders ? `${money(t.aov)} an order, ${fmtNumber(t.repeat_customers)} bought again` : undefined} value={fmtNumber(t.orders)} width={t.orders / max} tone={t.tier} />)}
        <p className="subtle">
          {best ? `${AREA_TIER_LABELS[best.tier]} areas place the biggest orders: ${money(best.aov)} on average. ` : ''}
          India has no official income figure per pincode. Well-known areas start with an estimate; you know the rest better, so sort them below.
        </p>
      </div>
    </div>
  );
}

function Pincodes({ b }: { b: GoogleBuyers }) {
  const [all, setAll] = useState(false);
  const [filter, setFilter] = useState<AreaTier | 'unset' | 'all'>('all');
  const set = useSetAreaTier();
  const toast = useToast();
  const list = b.pincodes.filter((p) => filter === 'all' || p.tier === filter);
  const rows = all ? list : list.slice(0, 12);
  if (!b.pincodes.length) return null;
  const max = b.pincodes[0].orders;
  return (
    <div className="card">
      <div className="card-header gs-wrap">
        <h2>Pincodes that buy</h2>
        <div className="seg" role="group" aria-label="Show">
          {(['all', ...AREA_TIERS, 'unset'] as const).map((k) => <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>{k === 'all' ? 'All' : k === 'unset' ? 'Not sorted' : k[0].toUpperCase() + k.slice(1)}</button>)}
        </div>
      </div>
      <div className="card-body">
        <ul className="gs-pins">
          {rows.map((p) => (
            <li key={p.pincode}>
              <Hbar name={p.pincode} note={p.area ?? p.state ?? undefined} value={orders(p.orders)} width={p.orders / max} tone={p.tier} />
              <div className="gs-pin-row">
                <span className="subtle">{money(p.aov)} an order{p.tier_by === 'estimate' && ' · our estimate'}</span>
                <div className="seg" role="group" aria-label={`Income in ${p.pincode}`}>
                  {AREA_TIERS.map((t) => (
                    <button key={t} aria-pressed={p.tier === t} disabled={set.isPending} onClick={() => set.mutate({ pincode: p.pincode, tier: p.tier === t && p.tier_by === 'you' ? null : t }, { onError: (e) => toast(e.message) })}>
                      {t[0].toUpperCase() + t.slice(1)}
                    </button>
                  ))}
                </div>
              </div>
            </li>
          ))}
        </ul>
        {!rows.length && <p className="subtle">None here</p>}
        {list.length > 12 && <button className="link-btn" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${list.length}`}</button>}
      </div>
    </div>
  );
}

function People({ b }: { b: GoogleBuyers }) {
  const word = b.people_from === 'purchases' ? 'purchases' : 'add-to-carts';
  const ageMax = Math.max(...b.ages.map((a) => a.value), 1);
  const genderMax = Math.max(...b.genders.map((a) => a.value), 1);
  return (
    <div className="card">
      <div className="card-header"><h2>Age and gender</h2></div>
      <div className="card-body">
        {b.people_from ? (
          <>
            {b.ages.map((a) => <Hbar key={a.label} name={a.label} value={pct(a.share)} width={a.value / ageMax} />)}
            <div className="gs-gap" />
            {b.genders.map((a) => <Hbar key={a.label} name={a.label} value={pct(a.share)} width={a.value / genderMax} tone="ink" />)}
            <p className="subtle">From {fmtNumber(Math.round(b.people_total))} {word} counted by Meta. Orders don't say a customer's age or gender, so this is the best source there is.</p>
          </>
        ) : <p className="subtle">Orders don't say a customer's age or gender. This fills in from Meta once it has counted 30 purchases or add-to-carts.</p>}
      </div>
    </div>
  );
}

function Hours({ hours }: { hours: number[] }) {
  const label = (h: number) => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
  const data = hours.map((n, h) => ({ h, label: label(h), n }));
  // The busiest three hours in a row.
  const best = data.map((_, i) => ({ i, n: hours[i] + hours[(i + 1) % 24] + hours[(i + 2) % 24] })).sort((a, b) => b.n - a.n)[0];
  return (
    <div className="card">
      <div className="card-header"><h2>When people order</h2></div>
      <div className="card-body">
        <div className="gs-hours">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 12 }} barCategoryGap={2}>
              <XAxis dataKey="label" interval={5} tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={{ fill: '#737373', fontSize: 12 }} />
              <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} content={({ active, payload }) => {
                const d = active && (payload?.[0]?.payload as (typeof data)[number] | undefined);
                return d ? <div className="chart-tooltip"><div className="t-label">{d.label}</div>{orders(d.n)}</div> : null;
              }} />
              <Bar dataKey="n" fill="#b9121b" radius={[3, 3, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
        <p className="subtle">Busiest from {label(best.i)} to {label((best.i + 3) % 24)}. Good hours for posts and WhatsApp offers. Ads run all day: Google adjusts by the hour itself.</p>
      </div>
    </div>
  );
}

// ---------- build ----------

const WHERE: Record<PlanWhere, string> = { states: 'Best states', pincodes: 'Best pincodes', india: 'All India' };

function Build({ p, go }: { p: GooglePlan; go: Go }) {
  const s = p.settings;
  const draft = usePlanDraft();
  const nav = useNavigate();
  const toast = useToast();
  const [goal, setGoal] = useState(s.goal.value);
  const [where, setWhere] = useState<PlanWhere>(s.where.value);
  const [daily, setDaily] = useState(s.daily_budget.value);
  const [days, setDays] = useState(s.days.value);
  const total = daily * days;
  const be = p.math.break_even;
  const canSell = p.tracking === 'ready';
  const make = () =>
    draft.mutate(
      { goal, where, daily_budget: daily, days },
      {
        onSuccess: (r) => {
          toast(r.missing.length ? `Draft ready. Google doesn't offer ${r.missing.join(', ')} as places` : 'Draft ready: read the two ads, then create it');
          nav(`/marketing/google-tests/${r.test.id}`);
        },
        onError: (e) => toast(e.message),
      },
    );
  return (
    <>
      {!canSell && (
        <div className="card alert-card"><div className="card-body">
          <p><strong className="warn">Purchase tracking isn't proven yet.</strong> You can run this ad to learn which searches bring people, but Google can't look for buyers until that's fixed. Fixing it first is the better use of the money.</p>
          <button className="btn btn-sm" style={{ marginTop: 12 }} onClick={() => go('guide')}>Show me how</button>
        </div></div>
      )}
      <div className="grid-main">
        <div className="card">
          <div className="card-header"><h2><Sparkles aria-hidden style={{ width: 18, height: 18, verticalAlign: '-3px' }} /> Settings the app picked</h2></div>
          <div className="card-body gs-picks">
            <Pick label="Goal" c={s.goal}>
              <div className="seg" role="group" aria-label="Goal">
                <button aria-pressed={goal === 'sales'} disabled={!canSell} title={canSell ? undefined : 'Needs purchase tracking'} onClick={() => setGoal('sales')}>Get orders</button>
                <button aria-pressed={goal === 'clicks'} onClick={() => setGoal('clicks')}>Learn from clicks</button>
              </div>
            </Pick>
            <Pick label="Where" c={s.where}>
              <div className="seg" role="group" aria-label="Where">
                {(['states', 'pincodes', 'india'] as const).map((w) => (
                  <button key={w} aria-pressed={where === w} disabled={(w === 'states' && !s.states.length) || (w === 'pincodes' && !s.pincodes.length)} onClick={() => setWhere(w)}>{WHERE[w]}</button>
                ))}
              </div>
              {where === 'pincodes' && <span className="subtle">{s.pincodes.length} high and mid income pincodes that already ordered. That's a small crowd for a niche search, so the ads may show rarely.</span>}
              {where === 'states' && s.states.length > 0 && <span className="gs-tags">{s.states.map((x) => <i key={x}>{x}</i>)}</span>}
            </Pick>
            {goal === 'clicks'
              ? <Pick label="Most for a click" c={s.max_cpc}><strong className="num">{money(s.max_cpc.value)}</strong></Pick>
              : <Pick label="Most per order" c={s.target_cpa}><strong className="num">{s.target_cpa.value ? money(s.target_cpa.value) : 'No limit yet'}</strong></Pick>}
            <Pick label="Age" c={s.ages}><strong>{s.ages.value.min} to {s.ages.value.max === 65 ? '65+' : s.ages.value.max}</strong></Pick>
            <Pick label="Gender" c={s.gender}><strong>{AD_GENDER_LABELS[s.gender.value]}</strong></Pick>
            <Pick label="Income" c={s.skip_incomes}><strong>{s.skip_incomes.value.length ? `Everyone except ${s.skip_incomes.value.map((x) => GOOGLE_INCOMES[x].toLowerCase()).join(', ')}` : 'Every income group'}</strong></Pick>
            <Pick label="Lead with" c={s.lead_product}><strong>{s.lead_product.value ?? 'Your jerky range'}</strong></Pick>
            <Pick label="Show on searches for" c={s.keywords}><span className="gs-tags">{s.keywords.value.slice(0, 10).map((k) => <i key={k}>{k}</i>)}{s.keywords.value.length > 10 && <i>+{s.keywords.value.length - 10} more</i>}</span></Pick>
            <Pick label="Keep away from" c={s.negatives}><span className="gs-tags away">{s.negatives.value.slice(0, 8).map((k) => <i key={k}>{k}</i>)}{s.negatives.value.length > 8 && <i>+{s.negatives.value.length - 8} more</i>}</span></Pick>
          </div>
        </div>
        <div className="card gs-money">
          <div className="card-header"><h2>Money</h2></div>
          <div className="card-body">
            <label className="field">
              <span className="field-label">A day</span>
              <span className="gs-money-big num">{money(daily)}</span>
              <input type="range" min={s.min_daily} max={Math.max(1500, s.daily_budget.value)} step={10} value={daily} onChange={(e) => setDaily(Number(e.target.value))} />
            </label>
            <label className="field">
              <span className="field-label">For how long</span>
              <span className="gs-money-big num">{days} days</span>
              <input type="range" min={7} max={30} step={1} value={days} onChange={(e) => setDays(Number(e.target.value))} />
            </label>
            <p>At most <strong className="num">{money(total)}</strong> in all.{be ? <> It pays for itself at <strong className="num">{fmtNumber(Math.ceil(total / be))}</strong> {Math.ceil(total / be) === 1 ? 'order' : 'orders'}.</> : ''}</p>
            <p className="subtle">{s.daily_budget.why}{days < 14 ? ' Under 14 days is mostly luck.' : ''}</p>
            <button className="btn btn-primary gs-wide" disabled={draft.isPending} onClick={make}><Sparkles aria-hidden /> {draft.isPending ? 'Building…' : 'Build my ad'}</button>
            <p className="subtle">Makes a draft with two ads written. Nothing is spent until you create it in Google and press Start.</p>
          </div>
        </div>
      </div>
    </>
  );
}

function Pick<T>({ label, c, children }: { label: string; c: PlanChoice<T>; children: React.ReactNode }) {
  return (
    <div className="gs-pick">
      <span className="gs-pick-label">{label}<small className={c.from}>{c.from === 'data' ? 'Your data' : 'Safe default'}</small></span>
      <div>{children}<p className="subtle">{c.why}</p></div>
    </div>
  );
}

// ---------- guide ----------

const GUIDE: { id: string; title: string; why: string; steps: string[] }[] = [
  {
    id: 'tracking',
    title: 'Tell Google when someone buys',
    why: 'The most important step. Meta already knows who bought; Google has to be told.',
    steps: [
      'In WordPress open Marketing → Google for WooCommerce.',
      'Connect your WordPress.com account, then the Google account that owns your ads.',
      'Under Google Ads choose your existing ad account, and accept the invitation email if one arrives.',
      'In Google Ads open Goals → Conversions. "Purchase" should be there, marked Primary. Set page views, add to cart and the rest to Secondary.',
      'If another plugin also sends purchases to Google Ads, turn one off, or each order counts twice.',
    ],
  },
  {
    id: 'proof',
    title: 'Prove it with one test order',
    why: 'Ten minutes now saves a budget spent blind.',
    steps: [
      'Search on Google on your phone, click your own ad, and place a small order. Pay the way customers do.',
      'Stay until the order confirmation page shows: that page is what tells Google.',
      'The next day, Goals → Conversions should say "Recording conversions" beside Purchase.',
      'Here, on Start here, press "Google recorded my test order".',
    ],
  },
  {
    id: 'build',
    title: 'Build the ad',
    why: 'The app fills in everything from your orders. You check it.',
    steps: [
      'On Buyers, tap High, Mid or Low for the pincodes that buy most.',
      'On Build my ad, set the money and press Build my ad.',
      'Read both ads out loud. Change anything that isn\'t true or doesn\'t sound like you.',
      'Press Create in Google (paused), look at it, then press Start.',
    ],
  },
  {
    id: 'run',
    title: 'Leave it for 14 days',
    why: 'Google learns for about a week. Every big change can start that again.',
    steps: [
      'Days 1 to 7: don\'t change words, places or bidding. Changing the daily amount is fine.',
      'Once a week: block the wasted searches on Start here.',
      'Day 14: keep the ad that brings orders for less than one leaves you. Stop the other.',
      'If it makes money and Results says the budget ran out, raise it by about a fifth at a time.',
    ],
  },
];

function Guide({ p }: { p: GooglePlan }) {
  const done = new Set(p.steps.filter((s) => s.done).map((s) => s.id));
  const next = GUIDE.find((g) => !done.has(g.id))?.id;
  return (
    <>
      {GUIDE.map((g, i) => (
        <details className="card gs-guide" key={g.id} open={g.id === next}>
          <summary>
            <span className={`step-mark${done.has(g.id) ? ' done' : ''}`}>{done.has(g.id) ? <Check aria-label="Done" size={16} /> : i + 1}</span>
            <span><strong>{g.title}</strong><span className="subtle">{g.why}</span></span>
          </summary>
          <ol>{g.steps.map((s) => <li key={s}>{s}</li>)}</ol>
        </details>
      ))}
      <div className="card">
        <div className="card-header"><h2>Google's words, in plain English</h2></div>
        <div className="card-body">
          <dl className="gs-words">
            <dt>Conversion</dt><dd>An order, once tracking is set up.</dd>
            <dt>Negative keyword</dt><dd>A word that keeps your ad away, like "dog".</dd>
            <dt>Primary goal</dt><dd>What Google works towards. Should only be Purchase.</dd>
            <dt>Demand Gen</dt><dd>Picture ads on YouTube, Discover and Gmail.</dd>
            <dt>Quality score</dt><dd>How well the ad and page match the search. Low means dearer clicks.</dd>
            <dt>Break-even</dt><dd>What an order leaves after costs. Pay more than that for an order and you lose money.</dd>
          </dl>
          <p className="subtle">Want picture ads too? <Link to="/marketing/google-tests?new=1&kind=picture">Make a picture test</Link>, best after search ads are selling.</p>
        </div>
      </div>
    </>
  );
}
