// Ads → Analysis: Meta and Google together, the period against the one before, worked out on the
// server in code (server/ad-analytics.ts). Charts follow one rule set: one y-axis per chart, blue for
// Meta and brand red for Google (checked for colour blindness), status colours only with a label,
// and a Table view behind every chart.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis, ZAxis } from 'recharts';
import { AlertTriangle, ArrowDownRight, ArrowLeft, ArrowUpRight, CheckCircle2, Info, Printer } from 'lucide-react';
import { useAdAnalytics } from '../api.ts';
import { ChartCard } from '../components/Charts.tsx';
import { fmtCompactCurrency, fmtCurrency, fmtDate, fmtNumber } from '../format.ts';
import { DIAGNOSIS_LABELS, DIAGNOSIS_TONE, type AdScore, type AnalyticsKpi, type Diagnosis, type KpiFormat } from '../../shared/ad-analytics.ts';

const META = '#257de0';
const GOOGLE = '#b9121b';
const CONTEXT = '#a3a3a3';
const AXIS = { fill: '#737373', fontSize: 12 };
const GRID = 'rgb(23 23 23 / 6%)';
const TONE_COLOR = { good: '#15803d', watch: '#b45309', bad: '#b42318', neutral: '#a3a3a3' } as const;
const PERIODS = [7, 14, 30, 90] as const;
const DAY = 86_400_000;
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function fmt(v: number | null, f: KpiFormat) {
  if (v == null || !Number.isFinite(v)) return '–';
  if (f === 'money') return v >= 100000 ? fmtCompactCurrency(v) : fmtCurrency(v);
  if (f === 'pct') return `${(v * 100).toFixed(v < 0.1 ? 2 : 1)}%`;
  if (f === 'x') return `${v.toFixed(1)}×`;
  return fmtNumber(Math.round(v));
}
const pct = (n: number | null) => (n == null ? '–' : `${Math.round(n * 100)}%`);
const shortDate = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

export function MarketingAnalysisPage() {
  const [days, setDays] = useState<(typeof PERIODS)[number]>(30);
  // Yesterday back: today is still filling in on both platforms.
  const to = localDay(new Date(Date.now() - DAY));
  const from = localDay(new Date(Date.now() - days * DAY));
  const q = useAdAnalytics(from, to);
  const a = q.data;

  return (
    <div className="page aa">
      <div className="page-header">
        <div>
          <Link to="/marketing" className="link-btn aa-back"><ArrowLeft aria-hidden /> Ads</Link>
          <h1>Ads analysis</h1>
          <p className="muted">
            Meta and Google together, {a ? `${fmtDate(a.from)} – ${fmtDate(a.to)}` : '…'}, against the {days} days before
          </p>
        </div>
        <div className="header-actions no-print">
          <div className="seg" role="group" aria-label="Period">
            {PERIODS.map((p) => (
              <button key={p} aria-pressed={days === p} onClick={() => setDays(p)}>{p} days</button>
            ))}
          </div>
          <button className="btn" onClick={() => window.print()}><Printer aria-hidden /> Print / PDF</button>
        </div>
      </div>

      {q.isLoading && <div className="loading">Working out the numbers…</div>}
      {q.isError && <div className="empty">The analysis couldn't be loaded: {q.error.message}</div>}
      {a && (
        <>
          <Findings list={a.findings} />
          <div className="kpis aa-kpis">{a.kpis.map((k) => <KpiTile key={k.key} k={k} />)}</div>
          <Trend a={a} />
          <div className="grid-2">
            <Platforms a={a} />
            <Funnel a={a} />
          </div>
          <AdsBoard a={a} />
          <h2 className="aa-section">What buyers do</h2>
          <Buyers a={a} />
          {a.anomalies.length > 0 && (
            <div className="card">
              <div className="card-header"><h2>Unusual days</h2></div>
              <div className="card-body">
                <ul className="aa-list">
                  {a.anomalies.map((x) => (
                    <li key={x.date + x.what}>
                      <ToneIcon tone={x.tone} /> <strong>{fmtDate(x.date)}</strong>: {x.what}
                    </li>
                  ))}
                </ul>
                <p className="subtle">Days far outside the usual, measured against the median day (not thrown off by one big day).</p>
              </div>
            </div>
          )}
          <p className="subtle aa-foot">
            Sales from ads are store orders tied to an ad by its link tags or discount code ({a.tracked_share == null ? 'no website orders' : `${pct(a.tracked_share)} of website orders`} this period).
            Meta's and Google's own purchase counts are shown separately where used. Click-rate ranges are 90% ranges.
          </p>
        </>
      )}
    </div>
  );
}

function ToneIcon({ tone }: { tone: 'good' | 'bad' | 'info' }) {
  if (tone === 'good') return <CheckCircle2 aria-label="Good" className="aa-ic good" />;
  if (tone === 'bad') return <AlertTriangle aria-label="Needs attention" className="aa-ic bad" />;
  return <Info aria-label="Note" className="aa-ic info" />;
}

function Findings({ list }: { list: { tone: 'good' | 'bad' | 'info'; title: string; detail: string }[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? list : list.slice(0, 6);
  return (
    <div className="card aa-findings">
      <div className="card-header"><h2>What the numbers say</h2></div>
      <div className="card-body">
        <ul className="aa-list">
          {shown.map((f) => (
            <li key={f.title}>
              <ToneIcon tone={f.tone} />
              <div><strong>{f.title}</strong><div className="muted">{f.detail}</div></div>
            </li>
          ))}
        </ul>
        {list.length > 6 && <button className="link-btn no-print" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${list.length}`}</button>}
      </div>
    </div>
  );
}

function Spark({ values, color = GOOGLE }: { values: (number | null)[]; color?: string }) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] != null);
  if (pts.length < 2) return null;
  const max = Math.max(...pts.map((p) => p[1]));
  const min = Math.min(...pts.map((p) => p[1]));
  const w = 120;
  const h = 28;
  const x = (i: number) => (i / Math.max(1, values.length - 1)) * w;
  const y = (v: number) => h - 2 - ((v - min) / (max - min || 1)) * (h - 4);
  return (
    <svg className="aa-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      <polyline fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" points={pts.map(([i, v]) => `${x(i)},${y(v)}`).join(' ')} />
    </svg>
  );
}

function KpiTile({ k }: { k: AnalyticsKpi }) {
  const c = k.change;
  const good = c == null || k.better === 'none' ? null : (c > 0) === (k.better === 'up');
  return (
    <div className="kpi" title={k.hint}>
      <div className="kpi-label">{k.label}</div>
      <div className="kpi-value num">{fmt(k.value, k.format)}</div>
      <div className="kpi-sub">
        {c == null ? (
          'nothing to compare'
        ) : (
          <>
            <span className={good == null ? 'aa-flat' : good ? 'up' : 'down'}>
              {c >= 0 ? <ArrowUpRight aria-hidden className="aa-arrow" /> : <ArrowDownRight aria-hidden className="aa-arrow" />}
              {Math.abs(c) >= 10 ? '10×+' : `${Math.round(Math.abs(c) * 100)}%`}
            </span>{' '}
            {good == null ? (c >= 0 ? 'up' : 'down') : good ? 'better' : 'worse'} on before ({fmt(k.prev, k.format)})
          </>
        )}
      </div>
      <Spark values={k.spark} />
    </div>
  );
}

function Trend({ a }: { a: NonNullable<ReturnType<typeof useAdAnalytics>['data']> }) {
  const data = a.days.map((d) => ({ ...d, label: shortDate(d.date) }));
  const l = a.spend_link;
  return (
    <>
      <div className="grid-2">
        <ChartCard
          title="Ad spend a day"
          legend={<Legend2 items={[['Meta', META], ['Google', GOOGLE]]} />}
          table={{ head: ['Day', 'Meta', 'Google'], rows: a.days.map((d) => [fmtDate(d.date), fmtCurrency(d.meta_spend), fmtCurrency(d.google_spend)]) }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="15%">
              <CartesianGrid vertical={false} stroke={GRID} />
              <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={AXIS} minTickGap={24} />
              <YAxis tickLine={false} axisLine={false} tick={AXIS} width={56} tickFormatter={(v: number) => fmtCompactCurrency(v)} />
              <Tooltip
                cursor={{ fill: 'rgb(23 23 23 / 4%)' }}
                content={({ active, payload }) => {
                  const d = active && (payload?.[0]?.payload as (typeof data)[number] | undefined);
                  if (!d) return null;
                  return (
                    <div className="chart-tooltip sales-tt">
                      <div className="t-label">{fmtDate(d.date)}</div>
                      <div>Meta <span className="num">{fmtCurrency(d.meta_spend)}</span></div>
                      <div>Google <span className="num">{fmtCurrency(d.google_spend)}</span></div>
                      {d.spend_avg != null && <div className="t-label">7-day average {fmtCurrency(d.spend_avg)}</div>}
                    </div>
                  );
                }}
              />
              <Bar dataKey="meta_spend" stackId="s" fill={META} stroke="#fff" strokeWidth={1} maxBarSize={24} isAnimationActive={false} />
              <Bar dataKey="google_spend" stackId="s" fill={GOOGLE} stroke="#fff" strokeWidth={1} radius={[3, 3, 0, 0]} maxBarSize={24} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>
        <ChartCard
          title="Orders a day"
          legend={<Legend2 items={[['All orders', CONTEXT], ['From ads', GOOGLE], ['7-day average', '#171717']]} />}
          table={{ head: ['Day', 'All orders', 'From ads', '7-day average'], rows: a.days.map((d) => [fmtDate(d.date), String(d.all_orders), String(d.ad_orders), d.orders_avg == null ? '–' : String(d.orders_avg)]) }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="15%" barGap={2}>
              <CartesianGrid vertical={false} stroke={GRID} />
              <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={AXIS} minTickGap={24} />
              <YAxis tickLine={false} axisLine={false} tick={AXIS} width={40} allowDecimals={false} />
              <Tooltip
                cursor={{ fill: 'rgb(23 23 23 / 4%)' }}
                content={({ active, payload }) => {
                  const d = active && (payload?.[0]?.payload as (typeof data)[number] | undefined);
                  if (!d) return null;
                  return (
                    <div className="chart-tooltip sales-tt">
                      <div className="t-label">{fmtDate(d.date)}</div>
                      <div>All orders <span className="num">{d.all_orders}</span> ({fmtCurrency(d.all_revenue)})</div>
                      <div>From ads <span className="num">{d.ad_orders}</span> ({fmtCurrency(d.ad_revenue)})</div>
                    </div>
                  );
                }}
              />
              <Bar dataKey="all_orders" fill={CONTEXT} maxBarSize={14} isAnimationActive={false} />
              <Bar dataKey="ad_orders" fill={GOOGLE} radius={[3, 3, 0, 0]} maxBarSize={14} isAnimationActive={false} />
              <Line dataKey="orders_avg" stroke="#171717" strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
            </ComposedChart>
          </ResponsiveContainer>
        </ChartCard>
      </div>
      <div className="card aa-strip">
        <div><span className="kpi-label">Do sales follow spend?</span>
          <strong>{l ? (l.strength === 'none' ? 'No clear link' : `${l.strength[0].toUpperCase()}${l.strength.slice(1)} link`) : 'Not enough days yet'}</strong>
          <span className="subtle">{l ? `r = ${l.r.toFixed(2)} over ${l.days} days, best ${l.lag === 0 ? 'on the same day' : `${l.lag} day${l.lag > 1 ? 's' : ''} later`}` : 'Needs 10+ days with spend'}</span>
        </div>
        <div><span className="kpi-label">Order trend</span>
          <strong>{a.orders_trend_per_week == null ? 'Pick 14+ days' : Math.abs(a.orders_trend_per_week) < 0.5 ? 'Flat' : `${a.orders_trend_per_week > 0 ? '+' : ''}${a.orders_trend_per_week} orders a week`}</strong>
          <span className="subtle">Straight line through every day</span>
        </div>
        <div><span className="kpi-label">Cost-per-order goal</span>
          <strong>{fmtCurrency(a.target_cpa)}</strong>
          <span className="subtle">{a.break_even_cpa ? `Break-even ${fmtCurrency(a.break_even_cpa)}` : 'Set costs on the Ads page'}</span>
        </div>
      </div>
    </>
  );
}

function Legend2({ items }: { items: [string, string][] }) {
  return (
    <div className="aa-legend">
      {items.map(([label, color]) => <span key={label}><i style={{ background: color }} />{label}</span>)}
    </div>
  );
}

function Platforms({ a }: { a: NonNullable<ReturnType<typeof useAdAnalytics>['data']> }) {
  const rows: [string, (p: (typeof a.platforms)[number]) => string][] = [
    ['Spend', (p) => fmtCurrency(p.spend)],
    ['Click rate', (p) => fmt(p.impressions ? p.clicks / p.impressions : null, 'pct')],
    ['Cost per click', (p) => fmt(p.clicks ? p.spend / p.clicks : null, 'money')],
    ['Orders (store)', (p) => fmtNumber(p.store_orders)],
    ['Cost per order', (p) => fmt(p.store_orders ? p.spend / p.store_orders : null, 'money')],
    ['Return on spend', (p) => fmt(p.spend ? p.store_revenue / p.spend : null, 'x')],
    ['Purchases (their count)', (p) => fmtNumber(Math.round(p.platform_purchases))],
  ];
  return (
    <div className="card">
      <div className="card-header"><h2>Meta against Google</h2></div>
      <div className="card-body">
        <table className="table">
          <thead><tr><th /><th className="right"><i className="aa-key" style={{ background: META }} />Meta</th><th className="right"><i className="aa-key" style={{ background: GOOGLE }} />Google</th></tr></thead>
          <tbody>
            {rows.map(([label, f]) => (
              <tr key={label}><td>{label}</td>{a.platforms.map((p) => <td key={p.platform} className="right num">{p.connected || p.spend ? f(p) : 'Not connected'}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Funnel({ a }: { a: NonNullable<ReturnType<typeof useAdAnalytics>['data']> }) {
  return (
    <div className="card">
      <div className="card-header"><h2>From seeing to buying</h2></div>
      <div className="card-body">
        <div className="aa-funnel">
          {a.funnel.map((s, i) => {
            // Compare with the last step that has a number (Meta may not report checkouts).
            const before = (p: 'meta' | 'google') => [...a.funnel.slice(0, i)].reverse().find((x) => x[p] > 0)?.[p] ?? null;
            return (
              <div key={s.key} className="aa-step">
                <div className="aa-step-label">{s.label}</div>
                {(['meta', 'google'] as const).map((p) => {
                  const b = before(p);
                  const rate = i === 0 ? null : b ? s[p] / b : null;
                  return (
                    <div key={p} className="aa-step-row" title={`${p === 'meta' ? 'Meta' : 'Google'}: ${fmtNumber(s[p])}${rate != null ? `, ${(rate * 100).toFixed(1)}% of the step before` : ''}`}>
                      <span className="aa-bar"><i style={{ width: `${i === 0 ? (s[p] ? 100 : 0) : rate == null ? 0 : Math.max(2, Math.min(100, rate * 100))}%`, background: p === 'meta' ? META : GOOGLE }} /></span>
                      <span className="num">{fmtNumber(s[p])}</span>
                      <span className="subtle num">{rate == null ? '' : `${(rate * 100).toFixed(rate < 0.1 ? 1 : 0)}%`}</span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        <p className="subtle">Each bar is the share that made it from the step before (skipping a step with no count). Meta on top, Google below.</p>
      </div>
    </div>
  );
}

const DIAG_ORDER: Diagnosis[] = ['scale', 'keep', 'tired', 'fix_page', 'fix_creative', 'stop', 'too_early', 'untracked'];

function AdsBoard({ a }: { a: NonNullable<ReturnType<typeof useAdAnalytics>['data']> }) {
  const [level, setLevel] = useState<'ad' | 'campaign'>('ad');
  const [platform, setPlatform] = useState<'all' | 'meta' | 'google'>('all');
  const [diag, setDiag] = useState<Diagnosis | 'all'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const base = (level === 'ad' ? a.ads : a.campaigns).filter((x) => platform === 'all' || x.platform === platform);
  const counts = useMemo(() => Object.fromEntries(DIAG_ORDER.map((d) => [d, base.filter((x) => x.diagnosis === d).length])), [base]);
  const rows = base.filter((x) => diag === 'all' || x.diagnosis === diag);
  const scatter = base.filter((x) => x.spend > 0).map((x) => ({ ...x, roasv: x.roas ?? 0, size: Math.max(1, x.store_orders) }));
  const tones = (['good', 'watch', 'bad', 'neutral'] as const).map((t) => ({ t, data: scatter.filter((x) => DIAGNOSIS_TONE[x.diagnosis] === t) }));

  return (
    <>
      <div className="card">
        <div className="card-header aa-board-head">
          <h2>What's working</h2>
          <div className="seg" role="group" aria-label="Level">
            <button aria-pressed={level === 'ad'} onClick={() => setLevel('ad')}>Ads</button>
            <button aria-pressed={level === 'campaign'} onClick={() => setLevel('campaign')}>Campaigns</button>
          </div>
          <div className="seg" role="group" aria-label="Platform">
            {(['all', 'meta', 'google'] as const).map((p) => <button key={p} aria-pressed={platform === p} onClick={() => setPlatform(p)}>{p === 'all' ? 'Both' : p === 'meta' ? 'Meta' : 'Google'}</button>)}
          </div>
        </div>
        <div className="card-body">
          <div className="aa-chips" role="group" aria-label="Show">
            <button className={`aa-chip${diag === 'all' ? ' on' : ''}`} onClick={() => setDiag('all')}>All {base.length}</button>
            {DIAG_ORDER.filter((d) => counts[d]).map((d) => (
              <button key={d} className={`aa-chip tone-${DIAGNOSIS_TONE[d]}${diag === d ? ' on' : ''}`} onClick={() => setDiag(diag === d ? 'all' : d)}>
                {DIAGNOSIS_LABELS[d]} {counts[d]}
              </button>
            ))}
          </div>
          {rows.length === 0 ? (
            <div className="empty">Nothing spent in this period.</div>
          ) : (
            <div className="table-wrap">
              <table className="table aa-ads">
                <thead>
                  <tr>
                    <th>{level === 'ad' ? 'Ad' : 'Campaign'}</th>
                    <th>What to do</th>
                    <th className="right">Spend</th>
                    <th className="right" title="Clicks ÷ times shown, with its 90% range">Click rate</th>
                    <th className="right">Per click</th>
                    <th className="right">Orders</th>
                    <th className="right">Per order</th>
                    <th className="right" title="Sales from the ad ÷ its spend">Return</th>
                    <th>Spend a day</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((x) => <AdRowView key={x.platform + x.id} x={x} open={open === x.platform + x.id} toggle={() => setOpen(open === x.platform + x.id ? null : x.platform + x.id)} target={a.target_cpa} />)}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {scatter.length >= 2 && (
        <ChartCard
          title="Spend against return"
          legend={<Legend2 items={[['Working', TONE_COLOR.good], ['Fix', TONE_COLOR.watch], ['Stop', TONE_COLOR.bad], ['Too early / not tracked', TONE_COLOR.neutral]]} />}
          table={{ head: ['Name', 'Spend', 'Return', 'Orders', 'What to do'], rows: scatter.map((x) => [x.name, fmtCurrency(x.spend), fmt(x.roas, 'x'), String(x.store_orders), DIAGNOSIS_LABELS[x.diagnosis]]) }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ScatterChart margin={{ top: 12, right: 16, bottom: 8, left: 0 }}>
              <CartesianGrid stroke={GRID} />
              <XAxis type="number" dataKey="spend" name="Spend" tick={AXIS} tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tickFormatter={(v: number) => fmtCompactCurrency(v)} />
              <YAxis type="number" dataKey="roasv" name="Return" tick={AXIS} tickLine={false} axisLine={false} width={40} tickFormatter={(v: number) => `${v}×`} />
              <ZAxis type="number" dataKey="size" range={[64, 400]} />
              <Tooltip
                cursor={{ strokeDasharray: '3 3' }}
                content={({ active, payload }) => {
                  const d = active && (payload?.[0]?.payload as (typeof scatter)[number] | undefined);
                  if (!d) return null;
                  return (
                    <div className="chart-tooltip sales-tt">
                      <div><strong>{d.name}</strong></div>
                      <div className="t-label">{d.platform === 'meta' ? 'Meta' : 'Google'} · {DIAGNOSIS_LABELS[d.diagnosis]}</div>
                      <div>Spend <span className="num">{fmtCurrency(d.spend)}</span> · Return <span className="num">{fmt(d.roas, 'x')}</span> · {d.store_orders} orders</div>
                    </div>
                  );
                }}
              />
              {tones.map(({ t, data }) => <Scatter key={t} data={data} fill={TONE_COLOR[t]} fillOpacity={0.85} stroke="#fff" strokeWidth={2} isAnimationActive={false} />)}
            </ScatterChart>
          </ResponsiveContainer>
        </ChartCard>
      )}
    </>
  );
}

function AdRowView({ x, open, toggle, target }: { x: AdScore; open: boolean; toggle: () => void; target: number }) {
  const tone = DIAGNOSIS_TONE[x.diagnosis];
  return (
    <>
      <tr className="clickable" tabIndex={0} onClick={toggle} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle())} aria-expanded={open}>
        <td>
          <div className="aa-name">
            {x.thumbnail_url ? <img src={x.thumbnail_url} alt="" loading="lazy" /> : <span className="aa-thumb" />}
            <div>
              <div className="aa-title">{x.name}</div>
              <div className="subtle"><i className="aa-key" style={{ background: x.platform === 'meta' ? META : GOOGLE }} />{x.platform === 'meta' ? 'Meta' : 'Google'}{x.campaign ? ` · ${x.campaign}` : ''}</div>
            </div>
          </div>
        </td>
        <td><span className={`badge aa-badge tone-${tone}`}>{DIAGNOSIS_LABELS[x.diagnosis]}</span></td>
        <td className="right num">{fmtCurrency(x.spend)}</td>
        <td className="right num" title={x.ctr_low != null ? `90% range ${fmt(x.ctr_low, 'pct')} – ${fmt(x.ctr_high, 'pct')}` : undefined}>
          {fmt(x.ctr, 'pct')}
          {x.ctr_drift != null && Math.abs(x.ctr_drift) >= 0.2 && <div className={`subtle ${x.ctr_drift < 0 ? 'aa-neg' : 'aa-pos'}`}>{x.ctr_drift < 0 ? '↓' : '↑'} {Math.round(Math.abs(x.ctr_drift) * 100)}% lately</div>}
        </td>
        <td className="right num">{fmt(x.cpc, 'money')}</td>
        <td className="right num">{x.store_orders || '–'}</td>
        <td className={`right num${x.cpa != null ? (x.cpa <= target ? ' aa-pos' : ' aa-neg') : ''}`}>{fmt(x.cpa, 'money')}</td>
        <td className="right num">{fmt(x.roas, 'x')}</td>
        <td><Spark values={x.spark} color={x.platform === 'meta' ? META : GOOGLE} /></td>
      </tr>
      {open && (
        <tr className="aa-why">
          <td colSpan={9}>
            <strong>{DIAGNOSIS_LABELS[x.diagnosis]}.</strong> {x.why}
            <div className="subtle">
              {fmtNumber(x.impressions)} views · {fmtNumber(x.clicks)} clicks · {Math.round(x.add_to_cart)} add-to-cart · {Math.round(x.platform_purchases)} purchases by {x.platform === 'meta' ? "Meta's" : "Google's"} count
              {x.frequency ? ` · seen ${x.frequency.toFixed(1)} times per person` : ''}{x.cpm != null ? ` · ${fmtCurrency(x.cpm)} per 1,000 views` : ''}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function Buyers({ a }: { a: NonNullable<ReturnType<typeof useAdAnalytics>['data']> }) {
  const b = a.buyers;
  const heatMax = Math.max(1, ...b.heat.flat());
  const wd = b.weekdays.map((w) => ({ ...w, orders_pct: Math.round(w.orders_share * 100), spend_pct: Math.round(w.spend_share * 100) }));
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  return (
    <>
      <div className="kpis aa-kpis-3">
        <div className="kpi"><div className="kpi-label">Average order</div><div className="kpi-value num">{fmt(b.aov, 'money')}</div><div className="kpi-sub">before: {fmt(b.prev_aov, 'money')}</div></div>
        <div className="kpi"><div className="kpi-label">Orders from returning buyers</div><div className="kpi-value num">{pct(b.returning_share)}</div><div className="kpi-sub">before: {pct(b.prev_returning_share)}</div></div>
        <div className="kpi"><div className="kpi-label">Products sold</div><div className="kpi-value num">{b.products.length}</div><div className="kpi-sub">top {Math.min(8, b.products.length)} shown below</div></div>
      </div>
      <div className="grid-2">
        <ChartCard
          title="Days buyers order"
          legend={<Legend2 items={[['Share of orders', GOOGLE], ['Share of ad spend', CONTEXT]]} />}
          table={{ head: ['Day', 'Orders', 'Share of orders', 'Ad spend', 'Share of spend'], rows: b.weekdays.map((w) => [w.day, String(w.orders), pct(w.orders_share), fmtCurrency(w.spend), pct(w.spend_share)]) }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={wd} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barGap={2}>
              <CartesianGrid vertical={false} stroke={GRID} />
              <XAxis dataKey="day" tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={AXIS} />
              <YAxis tickLine={false} axisLine={false} tick={AXIS} width={40} tickFormatter={(v: number) => `${v}%`} />
              <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} formatter={(v, n) => [`${v}%`, n === 'orders_pct' ? 'Share of orders' : 'Share of ad spend']} />
              <Bar dataKey="orders_pct" fill={GOOGLE} radius={[3, 3, 0, 0]} maxBarSize={20} isAnimationActive={false} />
              <Bar dataKey="spend_pct" fill={CONTEXT} radius={[3, 3, 0, 0]} maxBarSize={20} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>
        <div className="card">
          <div className="card-header"><h2>When buyers order (India time)</h2></div>
          <div className="card-body">
            <div className="aa-heat" role="table" aria-label="Orders by weekday and hour">
              <div className="aa-heat-row" role="row">
                <span role="columnheader" />
                {Array.from({ length: 24 }, (_, h) => <span key={h} role="columnheader" className="aa-heat-h">{h % 3 === 0 ? (h === 0 ? '12a' : h < 12 ? `${h}a` : h === 12 ? '12p' : `${h - 12}p`) : ''}</span>)}
              </div>
              {b.heat.map((row, d) => (
                <div key={d} className="aa-heat-row" role="row">
                  <span role="rowheader" className="aa-heat-d">{DAYS[d]}</span>
                  {row.map((n, h) => (
                    <span key={h} role="cell" className="aa-cell" title={`${DAYS[d]} ${h}:00–${h + 1}:00 · ${n} order${n === 1 ? '' : 's'}`} style={{ background: n ? `rgb(185 18 27 / ${0.12 + 0.88 * (n / heatMax)})` : undefined }}>
                      <span className="sr-only">{n}</span>
                    </span>
                  ))}
                </div>
              ))}
            </div>
            <div className="aa-scale subtle">Fewer <i /> More orders (darkest: {heatMax})</div>
          </div>
        </div>
      </div>
      <div className="grid-2">
        <ShareTable title="Products: rising and falling" rows={b.products} />
        <ShareTable title="Where buyers are" rows={b.places} orders />
      </div>
      {b.audience.length > 0 && (
        <ChartCard
          title="Who buys from Meta ads (age and gender)"
          table={{ head: ['Group', 'Spend', 'Clicks', 'Purchases', 'Per purchase'], rows: b.audience.map((s) => [s.label, fmtCurrency(s.spend), fmtNumber(s.clicks), String(Math.round(s.purchases)), fmt(s.cost_per_purchase, 'money')]) }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={b.audience.filter((s) => s.cost_per_purchase != null)} layout="vertical" margin={{ top: 4, right: 24, bottom: 0, left: 8 }}>
              <CartesianGrid horizontal={false} stroke={GRID} />
              <XAxis type="number" tick={AXIS} tickLine={false} axisLine={false} tickFormatter={(v: number) => fmtCompactCurrency(v)} />
              <YAxis type="category" dataKey="label" tick={AXIS} tickLine={false} axisLine={false} width={110} />
              <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} formatter={(v) => [fmtCurrency(Number(v)), 'Cost per purchase']} />
              <Bar dataKey="cost_per_purchase" fill={META} radius={[0, 3, 3, 0]} maxBarSize={16} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>
      )}
    </>
  );
}

function ShareTable({ title, rows, orders = false }: { title: string; rows: { key: string; label: string; orders: number; revenue: number; prev_revenue: number; change: number | null }[]; orders?: boolean }) {
  const max = Math.max(1, ...rows.map((r) => (orders ? r.orders : r.revenue)));
  return (
    <div className="card">
      <div className="card-header"><h2>{title}</h2></div>
      <div className="card-body">
        {rows.length === 0 ? (
          <div className="empty">No orders in this period.</div>
        ) : (
          <table className="table">
            <thead><tr><th>{orders ? 'State' : 'Product'}</th><th className="right">{orders ? 'Orders' : 'Sales'}</th><th className="right">Against before</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td>
                    {r.label}
                    <span className="aa-bar aa-bar-thin"><i style={{ width: `${((orders ? r.orders : r.revenue) / max) * 100}%`, background: GOOGLE }} /></span>
                  </td>
                  <td className="right num">{orders ? r.orders : fmtCurrency(r.revenue)}</td>
                  <td className={`right num ${r.change == null ? '' : r.change >= 0 ? 'aa-pos' : 'aa-neg'}`}>
                    {r.change == null ? (r.prev_revenue ? '–' : 'new') : `${r.change >= 0 ? '+' : '−'}${Math.round(Math.abs(r.change) * 100)}%`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
