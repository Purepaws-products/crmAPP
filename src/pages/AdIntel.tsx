// Ads → Insights: performance by period, who responds, buyers by income on a map, and what to test
// next. Chart rules are those of the Analysis screen: one y-axis a chart, blue Meta and brand red
// Google, a table behind the charts.
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ArrowDownRight, ArrowLeft, ArrowUpRight, Sparkles } from 'lucide-react';
import { useAdIdeaList, useClaudeIdeas, usePerformance } from '../intel-api.ts';
import { AudienceTab, MapTab } from './AdIntelViews.tsx';
import { ChartCard } from '../components/Charts.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtCompactCurrency, fmtCurrency, fmtDate, fmtNumber } from '../format.ts';
import { GRAINS, GRAIN_LABELS, IDEA_CONFIDENCE_LABELS, type Grain, type PerfNumbers, type PerfPeriod, type Performance, type TestIdea } from '../../shared/ad-intel.ts';
import { AD_GENDER_LABELS } from '../../shared/audience.ts';
import '../intel.css';

export const META = '#257de0';
export const GOOGLE = '#b9121b';
export const AXIS = { fill: '#737373', fontSize: 12 };
export const GRID = 'rgb(23 23 23 / 6%)';
export const BASE_LINE = { stroke: 'rgb(23 23 23 / 14%)' };

const TABS = { performance: 'Performance', audience: 'Audience', map: 'Income map', tests: 'What to test' } as const;
type Tab = keyof typeof TABS;

export function AdIntelPage() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = (params.get('tab') as Tab) in TABS ? (params.get('tab') as Tab) : 'performance';
  return (
    <div className="page ai">
      <div className="page-header">
        <div>
          <Link to="/marketing" className="back-link"><ArrowLeft aria-hidden /> Ads</Link>
          <h1>Ad insights</h1>
          <p className="muted">How the ads do over time, who responds, where the money is and what to try next.</p>
        </div>
        <div className="seg ai-tabs" role="group" aria-label="View">
          {(Object.keys(TABS) as Tab[]).map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => setParams({ tab: t }, { replace: true })}>{TABS[t]}</button>
          ))}
        </div>
      </div>
      {tab === 'performance' && <PerformanceTab />}
      {tab === 'audience' && <AudienceTab />}
      {tab === 'map' && <MapTab />}
      {tab === 'tests' && <IdeasTab />}
    </div>
  );
}

// ---------- performance ----------

type Which = 'both' | 'meta' | 'google';
const KEYS = ['spend', 'impressions', 'clicks', 'landing_views', 'video_views', 'engagements', 'add_to_cart', 'checkouts', 'purchases', 'orders', 'revenue'] as const;
const pick = (p: PerfPeriod, w: Which): PerfNumbers =>
  w === 'both' ? (Object.fromEntries(KEYS.map((k) => [k, p.meta[k] + p.google[k]])) as unknown as PerfNumbers) : p[w];
const div = (a: number, b: number) => (b > 0 ? a / b : null);

interface Metric {
  key: string;
  label: string;
  /** Totals stack as bars; rates are lines. */
  bars: boolean;
  better: 'up' | 'down' | 'none';
  of: (n: PerfNumbers) => number | null;
  show: (v: number) => string;
}
const money = (v: number) => (v >= 100000 ? fmtCompactCurrency(v) : fmtCurrency(v));
const paise = (v: number) => (v < 100 ? `₹${v.toFixed(1)}` : money(v));
const count = (v: number) => fmtNumber(Math.round(v));
const METRICS: Metric[] = [
  { key: 'spend', label: 'Ad spend', bars: true, better: 'none', of: (n) => n.spend, show: money },
  { key: 'revenue', label: 'Sales from ads', bars: true, better: 'up', of: (n) => n.revenue, show: money },
  { key: 'orders', label: 'Orders from ads', bars: true, better: 'up', of: (n) => n.orders, show: count },
  { key: 'roas', label: 'Return on ad spend', bars: false, better: 'up', of: (n) => div(n.revenue, n.spend), show: (v) => `${v.toFixed(1)}×` },
  { key: 'cpa', label: 'Cost per order', bars: false, better: 'down', of: (n) => div(n.spend, n.orders), show: money },
  { key: 'ctr', label: 'Click rate', bars: false, better: 'up', of: (n) => div(n.clicks, n.impressions), show: (v) => `${(v * 100).toFixed(2)}%` },
  { key: 'cpc', label: 'Cost per click', bars: false, better: 'down', of: (n) => div(n.spend, n.clicks), show: paise },
  { key: 'cpm', label: 'Cost per 1,000 views', bars: false, better: 'down', of: (n) => (n.impressions > 0 ? (n.spend / n.impressions) * 1000 : null), show: paise },
];
const NOUN: Record<Grain, string> = { day: 'day', week: 'week', month: 'month', quarter: 'quarter', year: 'year' };

function PerformanceTab() {
  const [grain, setGrain] = useState<Grain>('week');
  const [which, setWhich] = useState<Which>('both');
  const q = usePerformance(grain);
  const p = q.data;
  return (
    <>
      <div className="ai-controls">
        <div className="seg" role="group" aria-label="Period length">
          {GRAINS.map((g) => <button key={g} aria-pressed={grain === g} onClick={() => setGrain(g)}>{GRAIN_LABELS[g]}</button>)}
        </div>
        <div className="seg" role="group" aria-label="Platform">
          {(['both', 'meta', 'google'] as const).map((w) => <button key={w} aria-pressed={which === w} onClick={() => setWhich(w)}>{w === 'both' ? 'Both' : w === 'meta' ? 'Meta' : 'Google'}</button>)}
        </div>
      </div>
      {q.isLoading && <div className="loading">Adding up the periods…</div>}
      {q.isError && <div className="empty">Couldn't load: {q.error.message}</div>}
      {p && (p.first_ad_day == null ? <div className="empty">No ad spend has been synced yet. Sync Meta or Google on the Ads page.</div> : <Periods p={p} which={which} />)}
    </>
  );
}

function Periods({ p, which }: { p: Performance; which: Which }) {
  const done = p.periods.filter((x) => !x.partial);
  const [last, before] = [done.at(-1), done.at(-2)];
  const now = p.periods.at(-1)!;
  const noun = NOUN[p.grain];
  const series = which === 'both' ? (['meta', 'google'] as const) : [which];
  // Leading periods from before the first ad would only be empty space.
  const from = p.periods.findIndex((x) => x.end >= p.first_ad_day!);
  const periods = p.periods.slice(Math.max(0, Math.min(from, p.periods.length - 2)));
  return (
    <>
      {last && (
        <div className="kpis">
          {METRICS.slice(0, 5).concat(METRICS.slice(5, 8)).map((m) => {
            const v = m.of(pick(last, which));
            const b = before ? m.of(pick(before, which)) : null;
            const ch = v != null && b != null && b > 0 ? v / b - 1 : null;
            const good = ch == null || m.better === 'none' ? null : ch > 0 === (m.better === 'up');
            const soFar = m.of(pick(now, which));
            return (
              <div className="kpi" key={m.key}>
                <div className="kpi-label">{m.label}</div>
                <div className="kpi-value num">{v == null ? '–' : m.show(v)}</div>
                <div className="kpi-sub">
                  {ch == null ? `nothing the ${noun} before` : (
                    <>
                      <span className={good == null ? '' : good ? 'up' : 'down'}>{ch >= 0 ? <ArrowUpRight aria-hidden className="ai-arrow" /> : <ArrowDownRight aria-hidden className="ai-arrow" />}{Math.abs(ch) >= 10 ? '10×+' : `${Math.round(Math.abs(ch) * 100)}%`}</span> on the {noun} before
                    </>
                  )}
                  <br />This {noun} so far: {soFar == null ? '–' : m.show(soFar)}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {last && <p className="subtle ai-note">Big numbers are the last full {noun} ({p.grain === 'day' ? fmtDate(last.start) : `${fmtDate(last.start)} to ${fmtDate(last.end)}`}). The last bar in each chart is still filling.</p>}

      <div className="grid-2">
        {METRICS.map((m) => {
          const data = periods.map((x) => ({ label: x.label, partial: x.partial, meta: m.of(x.meta), google: m.of(x.google) }));
          const props = { data, margin: { top: 8, right: 4, bottom: 0, left: 0 } };
          const axes = [
            <CartesianGrid key="g" vertical={false} stroke={GRID} />,
            <XAxis key="x" dataKey="label" tickLine={false} axisLine={BASE_LINE} tick={AXIS} minTickGap={16} />,
            <YAxis key="y" tickLine={false} axisLine={false} tick={AXIS} width={64} tickFormatter={(v: number) => m.show(v)} />,
            <Tooltip key="t" cursor={{ fill: 'rgb(23 23 23 / 4%)' }} formatter={(v, n) => [v == null ? '–' : m.show(Number(v)), n === 'meta' ? 'Meta' : 'Google']} />,
          ];
          return (
            <ChartCard
              key={m.key}
              title={m.label}
              legend={which === 'both' ? <Legend /> : undefined}
              table={{ head: ['Period', ...series.map((s) => (s === 'meta' ? 'Meta' : 'Google'))], rows: data.map((d) => [d.label, ...series.map((s) => (d[s] == null ? '–' : m.show(d[s]!)))]) }}
            >
              <ResponsiveContainer width="100%" height="100%">
                {m.bars ? (
                  <BarChart {...props} barCategoryGap="20%">
                    {axes}
                    {series.map((s, i) => <Bar key={s} dataKey={s} stackId="a" fill={s === 'meta' ? META : GOOGLE} stroke="#fff" strokeWidth={1} radius={i === series.length - 1 ? [3, 3, 0, 0] : 0} maxBarSize={28} isAnimationActive={false} />)}
                  </BarChart>
                ) : (
                  <LineChart {...props}>
                    {axes}
                    {series.map((s) => <Line key={s} dataKey={s} stroke={s === 'meta' ? META : GOOGLE} strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />)}
                  </LineChart>
                )}
              </ResponsiveContainer>
            </ChartCard>
          );
        })}
      </div>

      <Calendar p={p} />

      <div className="card">
        <div className="card-header"><h2>Every number, {GRAIN_LABELS[p.grain].toLowerCase()}</h2></div>
        <div className="card-body table-wrap">
          <table className="table ai-wide">
            <thead>
              <tr>{['Period', 'Spend', 'Views', 'Clicks', 'Reached site', 'Video views', 'Likes & shares', 'Add to cart', 'Checkouts', 'Platform purchases', 'Store orders', 'Store sales', 'Cost per order', 'Return', 'All orders'].map((h, i) => <th key={h} className={i ? 'right' : undefined}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {[...periods].reverse().map((x) => {
                const n = pick(x, which);
                return (
                  <tr key={x.start}>
                    <td className="nowrap">{x.label}{x.partial ? ' (so far)' : ''}</td>
                    {[money(n.spend), count(n.impressions), count(n.clicks), count(n.landing_views), count(n.video_views), count(n.engagements), count(n.add_to_cart), count(n.checkouts), count(n.purchases), count(n.orders), money(n.revenue), n.orders ? money(n.spend / n.orders) : '–', n.spend ? `${(n.revenue / n.spend).toFixed(1)}×` : '–', count(x.all_orders)].map((v, i) => <td key={i} className="right num">{v}</td>)}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

const Legend = () => (
  <div className="ai-legend">
    <span><i style={{ background: META }} />Meta</span>
    <span><i style={{ background: GOOGLE }} />Google</span>
  </div>
);

/** A year of days, one square each. */
function Calendar({ p }: { p: Performance }) {
  const [metric, setMetric] = useState<'spend' | 'orders' | 'ad_orders'>('orders');
  const names = { spend: 'Ad spend', orders: 'All orders', ad_orders: 'Orders from ads' };
  const max = Math.max(1, ...p.calendar.map((d) => d[metric]));
  const lead = (new Date(`${p.calendar[0].date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return (
    <div className="card ai-block">
      <div className="card-header">
        <h2>The last year, day by day</h2>
        <div className="seg" role="group" aria-label="Calendar shows">
          {(Object.keys(names) as (keyof typeof names)[]).map((k) => <button key={k} aria-pressed={metric === k} onClick={() => setMetric(k)}>{names[k]}</button>)}
        </div>
      </div>
      <div className="card-body">
        <div className="ai-cal-scroll">
          <div className="ai-cal" role="img" aria-label={`${names[metric]} for each day of the last year; the most in a day was ${metric === 'spend' ? money(max) : count(max)}`}>
            {Array.from({ length: lead }, (_, i) => <span key={`l${i}`} />)}
            {p.calendar.map((d) => (
              <i key={d.date} title={`${fmtDate(d.date)}: ${metric === 'spend' ? money(d.spend) : count(d[metric])}`} style={d[metric] ? { background: `rgb(185 18 27 / ${0.18 + 0.82 * Math.sqrt(d[metric] / max)})` } : undefined} />
            ))}
          </div>
        </div>
        <p className="subtle">Rows run Monday to Sunday. Darker means more; the darkest is {metric === 'spend' ? money(max) : count(max)}.</p>
      </div>
    </div>
  );
}

// ---------- what to test ----------

function IdeasTab() {
  const q = useAdIdeaList();
  const claude = useClaudeIdeas();
  const toast = useToast();
  const d = q.data;
  if (q.isLoading) return <div className="loading">Reading your numbers for ideas…</div>;
  if (!d) return <div className="empty">Couldn't load: {q.error?.message}</div>;
  return (
    <>
      <p className="subtle ai-note">
        Worked out from your orders and ad results, most useful first. Budgets assume {d.cpc_measured ? `your recent ₹${d.cpc} a click` : `about ₹${d.cpc} a click (too few clicks yet to measure yours)`}, enough for about 100 clicks per creative. Nothing spends until you press Start on a test.
      </p>
      <div className="ai-ideas">{d.ideas.map((i) => <Idea key={i.id} i={i} />)}</div>
      <div className="ai-claude-head">
        <h2>Ideas from Claude</h2>
        <button className="btn" disabled={!d.claude_ready || claude.isPending} onClick={() => claude.mutate(undefined, { onError: (e) => toast(e.message) })}>
          <Sparkles aria-hidden /> {claude.isPending ? 'Thinking…' : d.claude ? 'Ask again' : 'Ask Claude'}
        </button>
      </div>
      <p className="subtle ai-note">{!d.claude_ready ? 'Needs the Claude API key on the server.' : d.claude ? `Written ${fmtDate(d.claude.at)}. Check the reasoning against your own sense before spending.` : 'Claude looks for patterns across products, places, hours and income. It is sent totals only, no names or contacts.'}</p>
      {d.claude && <div className="ai-ideas">{d.claude.ideas.map((i) => <Idea key={i.id} i={i} />)}</div>}
    </>
  );
}

function Idea({ i }: { i: TestIdea }) {
  const a = i.audience;
  const narrowed = a.age_min > 18 || a.age_max < 65 || a.gender !== 'all' || a.states.length > 0;
  const to = i.link ?? `/marketing/tests?idea=${i.id}`;
  return (
    <article className="card ai-idea">
      <div className="ai-idea-top">
        <span className={`badge ai-conf-${i.confidence}`}>{IDEA_CONFIDENCE_LABELS[i.confidence]}</span>
        <span className="subtle"><i className="ai-key" style={{ background: i.platform === 'meta' ? META : GOOGLE }} />{i.platform === 'meta' ? 'Meta' : 'Google'}</span>
      </div>
      <h3>{i.title}</h3>
      <p>{i.why}</p>
      <dl>
        <dt>Run</dt><dd>{i.plan}</dd>
        {narrowed && (<><dt>Show to</dt><dd>{AD_GENDER_LABELS[a.gender]}, {a.age_min} to {a.age_max === 65 ? '65+' : a.age_max}, {a.states.join(', ') || 'all India'}</dd></>)}
        {i.angles.length > 1 && (<><dt>Against</dt><dd>{i.angles.join(' / ')}</dd></>)}
        <dt>Judge</dt><dd>{i.success}</dd>
        {i.total > 0 && (<><dt>Budget</dt><dd>{fmtCurrency(i.daily_budget)} a day each for {i.days} days, {fmtCurrency(i.total)} in all</dd></>)}
      </dl>
      <Link className="btn btn-sm ai-go" to={to}>{i.link ? 'Open' : 'Set up this test'}</Link>
    </article>
  );
}
