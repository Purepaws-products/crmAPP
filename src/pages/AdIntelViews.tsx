// Ads → Insights: the Audience and Income map views.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useAudienceIntel, useIncomeMap, useSortPincode } from '../intel-api.ts';
import { ChartCard } from '../components/Charts.tsx';
import { RankBars } from '../components/Bars.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtCompactCurrency, fmtCurrency, fmtDate, fmtNumber } from '../format.ts';
import { AUDIENCE_RANGES, type AudienceIntel, type IncomeMap, type PeopleRow, type SplitRow } from '../../shared/ad-intel.ts';
import { AREA_TIERS, AREA_TIER_LABELS, type AreaTier, type AreaTierOrUnset, type PlanPincode } from '../../shared/google-plan.ts';
import { INDIA_H, INDIA_STATES, INDIA_W, indiaPoint, mapState } from '../../shared/india-map.ts';

const AXIS = { fill: '#737373', fontSize: 12 };
const GRID = 'rgb(23 23 23 / 6%)';
const BASE_LINE = { stroke: 'rgb(23 23 23 / 14%)' };
/** Youngest to oldest, light to dark (an ordered scale, so one hue). */
const AGE_RAMP = ['#e8949a', '#dc6d74', '#cb424b', '#b9121b', '#8a0c13', '#57070b'];

const money = (v: number) => (v >= 100000 ? fmtCompactCurrency(v) : fmtCurrency(Math.round(v)));
const count = (v: number) => fmtNumber(Math.round(v));

interface Measure {
  label: string;
  of: (r: SplitRow) => number | null;
  show: (v: number) => string;
  /** A total can be split into shares; a rate can't. */
  total: boolean;
}
const MEASURES = {
  clicks: { label: 'Clicks', of: (r) => r.clicks, show: count, total: true },
  spend: { label: 'Spend', of: (r) => r.spend, show: money, total: true },
  ctr: { label: 'Click rate', of: (r) => (r.impressions ? r.clicks / r.impressions : null), show: (v) => `${(v * 100).toFixed(2)}%`, total: false },
  cpc: { label: 'Cost per click', of: (r) => (r.clicks ? r.spend / r.clicks : null), show: (v) => `₹${v.toFixed(1)}`, total: false },
  add_to_cart: { label: 'Add to carts', of: (r) => r.add_to_cart, show: count, total: true },
  purchases: { label: 'Purchases', of: (r) => r.purchases, show: count, total: true },
  cpa: { label: 'Cost per purchase', of: (r) => (r.purchases ? r.spend / r.purchases : null), show: money, total: false },
} satisfies Record<string, Measure>;
type MeasureKey = keyof typeof MEASURES;

const sumBy = <T extends SplitRow>(rows: T[], key: (r: T) => string): SplitRow[] => {
  const m = new Map<string, SplitRow>();
  for (const r of rows) {
    const k = key(r);
    const x = m.get(k) ?? { label: k, spend: 0, impressions: 0, clicks: 0, add_to_cart: 0, purchases: 0 };
    x.spend += r.spend;
    x.impressions += r.impressions;
    x.clicks += r.clicks;
    x.add_to_cart += r.add_to_cart;
    x.purchases += r.purchases;
    m.set(k, x);
  }
  return [...m.values()];
};

function Split({ title, rows, m, sort = true }: { title: string; rows: SplitRow[]; m: Measure; sort?: boolean }) {
  const bars = rows
    .map((r) => ({ r, v: m.of(r) }))
    .filter((x): x is { r: SplitRow; v: number } => x.v != null && x.v > 0);
  if (sort) bars.sort((a, b) => b.v - a.v);
  return (
    <div className="card">
      <div className="card-header"><h2>{title}</h2><span className="subtle">{m.label}</span></div>
      <div className="card-body">
        {bars.length === 0 ? (
          <div className="empty">Nothing recorded.</div>
        ) : (
          <RankBars bars={bars.slice(0, 12).map(({ r, v }) => ({ key: r.label, label: r.label, sub: `${money(r.spend)} spent`, value: v, shown: m.show(v) }))} />
        )}
      </div>
    </div>
  );
}

const HOUR = (h: number) => `${h % 12 || 12}${h < 12 ? 'a' : 'p'}`;

function Hours({ title, values, show, color }: { title: string; values: number[]; show: (v: number) => string; color: string }) {
  const data = values.map((v, h) => ({ h: HOUR(h), v }));
  return (
    <ChartCard title={title} table={{ head: ['Hour', title], rows: data.map((d) => [d.h, show(d.v)]) }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="15%">
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="h" tickLine={false} axisLine={BASE_LINE} tick={AXIS} interval={2} />
          <YAxis tickLine={false} axisLine={false} tick={AXIS} width={56} tickFormatter={(v: number) => show(v)} />
          <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} formatter={(v) => [show(Number(v)), title]} />
          <Bar dataKey="v" fill={color} radius={[3, 3, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </ChartCard>
  );
}

/** Age down the side, gender across: darker cells have more of the chosen measure. */
function AgeGender({ people, m }: { people: PeopleRow[]; m: Measure }) {
  const ages = [...new Set(people.map((p) => p.age))].sort();
  const genders = ['Men', 'Women', 'Not said'].filter((g) => people.some((p) => p.gender === g));
  const cells = new Map(sumBy(people, (p) => `${p.gender} ${p.age}`).map((r) => [r.label, r]));
  const max = Math.max(...[...cells.values()].map((r) => m.of(r) ?? 0), 1e-9);
  return (
    <div className="card">
      <div className="card-header"><h2>Age and gender together</h2><span className="subtle">{m.label}</span></div>
      <div className="card-body table-wrap">
        <table className="ai-grid">
          <thead><tr><th>Age</th>{genders.map((g) => <th key={g}>{g}</th>)}</tr></thead>
          <tbody>
            {ages.map((age) => (
              <tr key={age}>
                <th>{age}</th>
                {genders.map((g) => {
                  const r = cells.get(`${g} ${age}`);
                  const v = r ? m.of(r) : null;
                  const t = v ? v / max : 0;
                  return (
                    <td key={g} className="num" style={t ? { background: `rgb(185 18 27 / ${0.08 + 0.87 * t})`, color: t > 0.5 ? '#fff' : undefined } : undefined} title={r ? `${money(r.spend)} spent, ${count(r.clicks)} clicks, ${count(r.purchases)} purchases` : 'No data'}>
                      {v == null ? '–' : m.show(v)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Each month's share by age: is the audience getting older or younger? */
function AgeTrend({ people, m }: { people: PeopleRow[]; m: Measure }) {
  // A share only makes sense for totals; rates fall back to clicks.
  const use: Measure = m.total ? m : MEASURES.clicks;
  const ages = [...new Set(people.map((p) => p.age))].sort();
  const months = [...new Set(people.map((p) => p.month))].sort();
  const data = months.map((month) => {
    const rows = sumBy(people.filter((p) => p.month === month), (p) => (p as PeopleRow).age);
    const total = rows.reduce((s, r) => s + (use.of(r) ?? 0), 0);
    const label = new Date(`${month}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
    return { label, ...Object.fromEntries(rows.map((r) => [r.label, total ? Math.round(((use.of(r) ?? 0) / total) * 1000) / 10 : 0])) } as Record<string, number | string>;
  });
  return (
    <ChartCard
      title={`Who responded each month: share of ${use.label.toLowerCase()} by age`}
      legend={<div className="ai-legend">{ages.map((a, i) => <span key={a}><i style={{ background: AGE_RAMP[i % 6] }} />{a}</span>)}</div>}
      table={{ head: ['Month', ...ages], rows: data.map((d) => [String(d.label), ...ages.map((a) => `${d[a] ?? 0}%`)]) }}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="20%">
          <CartesianGrid vertical={false} stroke={GRID} />
          <XAxis dataKey="label" tickLine={false} axisLine={BASE_LINE} tick={AXIS} minTickGap={16} />
          <YAxis domain={[0, 100]} tickLine={false} axisLine={false} tick={AXIS} width={44} tickFormatter={(v: number) => `${Math.round(v)}%`} allowDataOverflow />
          <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} formatter={(v, n) => [`${v}%`, n]} />
          {ages.map((a, i) => <Bar key={a} dataKey={a} stackId="a" fill={AGE_RAMP[i % 6]} stroke="#fff" strokeWidth={1} maxBarSize={32} isAnimationActive={false} />)}
        </BarChart>
      </ResponsiveContainer>
    </ChartCard>
  );
}

export function AudienceTab() {
  const [months, setMonths] = useState<number>(12);
  const [platform, setPlatform] = useState<'meta' | 'google'>('meta');
  const [measure, setMeasure] = useState<MeasureKey>('clicks');
  const q = useAudienceIntel(months);
  const a = q.data;
  // Google reports no add-to-carts; its conversions sit under purchases.
  const keys = (Object.keys(MEASURES) as MeasureKey[]).filter((k) => platform === 'meta' || k !== 'add_to_cart');
  const m: Measure = MEASURES[keys.includes(measure) ? measure : 'clicks'];
  return (
    <>
      <div className="ai-controls">
        <div className="seg" role="group" aria-label="Platform">
          <button aria-pressed={platform === 'meta'} onClick={() => setPlatform('meta')}>Meta</button>
          <button aria-pressed={platform === 'google'} onClick={() => setPlatform('google')}>Google</button>
        </div>
        <div className="seg" role="group" aria-label="Measure">
          {keys.map((k) => <button key={k} aria-pressed={m === MEASURES[k]} onClick={() => setMeasure(k)}>{MEASURES[k].label}</button>)}
        </div>
        {platform === 'meta' && (
          <div className="seg" role="group" aria-label="How far back">
            {AUDIENCE_RANGES.map((n) => <button key={n} aria-pressed={months === n} onClick={() => setMonths(n)}>{n ? `${n} months` : 'All'}</button>)}
          </div>
        )}
      </div>
      {q.isLoading && <div className="loading">Loading the audience…</div>}
      {q.isError && <div className="empty">Couldn't load: {q.error.message}</div>}
      {a && (
        <>
          {a.patterns.length > 0 && (
            <div className="card ai-block">
              <div className="card-header"><h2>Patterns</h2></div>
              <div className="card-body"><ul className="ai-patterns">{a.patterns.map((p) => <li key={p}>{p}</li>)}</ul></div>
            </div>
          )}
          {platform === 'meta' ? <MetaAudience a={a} m={m} /> : <GoogleAudience a={a} m={m} />}
          {a.store_hours.some((n) => n > 0) && <Hours title="Store orders by hour (India)" values={a.store_hours} show={count} color="#525252" />}
        </>
      )}
    </>
  );
}

function MetaAudience({ a, m }: { a: AudienceIntel; m: Measure }) {
  const t = a.meta;
  if (!t.people.length && !t.placement.length)
    return <div className="empty">{t.error ? `Meta's audience figures couldn't be read: ${t.error}` : 'No Meta audience figures for this period yet. They arrive with the next Meta sync.'}</div>;
  return (
    <>
      <div className="grid-2">
        <Split title="By age" rows={sumBy(t.people, (r) => (r as PeopleRow).age).sort((x, y) => x.label.localeCompare(y.label))} m={m} sort={false} />
        <Split title="By gender" rows={sumBy(t.people, (r) => (r as PeopleRow).gender)} m={m} />
      </div>
      <AgeGender people={t.people} m={m} />
      <div className="ai-block"><AgeTrend people={t.people} m={m} /></div>
      <div className="grid-2">
        <Split title="Where on Meta" rows={t.placement} m={m} />
        <Split title="Device" rows={t.device} m={m} />
        <Split title="Area" rows={t.region} m={m} />
        {t.hour.length > 0 && <Hours title={`${m.label} by hour`} values={Array.from({ length: 24 }, (_, h) => { const r = t.hour.find((x) => Number(x.label) === h); return (r && m.of(r)) || 0; })} show={m.show} color="#257de0" />}
      </div>
    </>
  );
}

function GoogleAudience({ a, m }: { a: AudienceIntel; m: Measure }) {
  const g = a.google;
  const sets: [string, SplitRow[]][] = [['Household income (Google’s estimate)', g.income], ['By age', g.age], ['By gender', g.gender], ['Device', g.device], ['Area', g.region], ['Day of the week', g.weekday], ['Hour', g.hour]];
  if (sets.every(([, rows]) => !rows.length)) return <div className="empty">Google has no results to split yet. Figures appear here once Google ads have run (last 90 days).</div>;
  return (
    <>
      <p className="subtle ai-note">Google, last 90 days. “Purchases” are conversions as Google counts them.</p>
      <div className="grid-2">{sets.filter(([, rows]) => rows.length).map(([title, rows]) => <Split key={title} title={title} rows={rows} m={m} />)}</div>
    </>
  );
}

// ---------- income map ----------

const HEAT = ['#f7d4d6', '#eb9ca0', '#d75a61', '#b9121b', '#720b11'];
const METRICS = { orders: 'Orders', revenue: 'Sales', aov: 'Order size', customers: 'Buyers' } as const;
type MapMetric = keyof typeof METRICS;
const FILTERS = ['all', ...AREA_TIERS, 'unset'] as const;
type Filter = (typeof FILTERS)[number];

interface StateSum {
  orders: number;
  revenue: number;
  customers: number;
  aov: number;
  pins: PlanPincode[];
}

/** With a level picked, a state is the sum of its pincodes at that level. */
function byState(d: IncomeMap, filter: Filter) {
  const out = new Map<string, StateSum>();
  const at = (name: string) => {
    let s = out.get(name);
    if (!s) out.set(name, (s = { orders: 0, revenue: 0, customers: 0, aov: 0, pins: [] }));
    return s;
  };
  if (filter === 'all') for (const s of d.states) Object.assign(at(s.name), { orders: s.orders, revenue: s.revenue, customers: s.customers, aov: s.aov });
  for (const p of d.pincodes) {
    if (!p.state || (filter !== 'all' && p.tier !== filter)) continue;
    const s = at(mapState(p.state));
    s.pins.push(p);
    if (filter !== 'all') {
      s.orders += p.orders;
      s.revenue += p.revenue;
      s.customers += p.customers;
      s.aov = s.revenue / s.orders;
    }
  }
  return out;
}

export function MapTab() {
  const q = useIncomeMap();
  const [filter, setFilter] = useState<Filter>('all');
  const [metric, setMetric] = useState<MapMetric>('orders');
  const [picked, setPicked] = useState<string | null>(null);
  const d = q.data;
  if (q.isLoading) return <div className="loading">Drawing the map…</div>;
  if (!d) return <div className="empty">Couldn't load: {q.error?.message}</div>;
  if (!d.orders) return <div className="empty">No orders yet to map.</div>;

  const states = byState(d, filter);
  const ranked = [...states].filter(([, s]) => s.orders > 0).sort((a, b) => b[1][metric] - a[1][metric]);
  const max = Math.max(...ranked.map(([, s]) => s[metric]), 1);
  const heat = (name: string) => {
    const v = states.get(name)?.[metric] ?? 0;
    return v > 0 ? HEAT[Math.min(4, Math.floor(Math.sqrt(v / max) * 5))] : '#ececee';
  };
  const show = (v: number) => (metric === 'revenue' || metric === 'aov' ? money(v) : count(v));
  const sel = picked ? states.get(picked) : null;
  const pins = (picked ? (sel?.pins ?? []) : [...states.values()].flatMap((s) => s.pins)).sort((a, b) => b.orders - a.orders);
  const sortedShare = d.tiers.reduce((s, t) => s + t.orders, 0);
  const unsorted = d.tiers.find((t) => t.tier === 'unset')!.orders;

  return (
    <>
      <div className="kpis">
        {d.tiers.map((t) => (
          <button key={t.tier} type="button" className={`kpi ai-tier${filter === t.tier ? ' on' : ''}`} aria-pressed={filter === t.tier} onClick={() => setFilter(filter === t.tier ? 'all' : t.tier)}>
            <div className="kpi-label">{AREA_TIER_LABELS[t.tier]}</div>
            <div className="kpi-value num">{count(t.orders)}</div>
            <div className="kpi-sub">{t.orders ? `orders, ${money(t.aov)} each, ${t.customers ? Math.round((t.repeat_customers / t.customers) * 100) : 0}% buy again` : 'no orders'}</div>
          </button>
        ))}
      </div>
      <p className="subtle ai-note">
        Orders since {fmtDate(d.since)}. {count(d.with_pincode)} of {count(d.orders)} carry a pincode. India publishes no income figure per pincode: levels are your own marks, plus estimates for well-known city areas.
        {sortedShare > 0 && unsorted > 0 && ` ${Math.round((unsorted / sortedShare) * 100)}% of orders are still in unsorted pincodes; mark them below.`}
      </p>
      <div className="ai-controls">
        <div className="seg" role="group" aria-label="Income level">
          {FILTERS.map((f) => <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === 'all' ? 'All incomes' : AREA_TIER_LABELS[f as AreaTierOrUnset]}</button>)}
        </div>
        <div className="seg" role="group" aria-label="Map shows">
          {(Object.keys(METRICS) as MapMetric[]).map((k) => <button key={k} aria-pressed={metric === k} onClick={() => setMetric(k)}>{METRICS[k]}</button>)}
        </div>
        <Link to="/marketing/buyers-map" className="btn btn-sm">Full-screen buyers map</Link>
      </div>
      <div className="grid-2">
        <div className="card">
          <div className="card-header"><h2>{METRICS[metric]} by state</h2>{picked && <button className="btn btn-sm" onClick={() => setPicked(null)}>All India</button>}</div>
          <div className="card-body">
            <svg className="ai-map" viewBox={`0 0 ${INDIA_W} ${INDIA_H}`} role="group" aria-label={`${METRICS[metric]} by state`}>
              {INDIA_STATES.map((s) => (
                <path
                  key={s.name}
                  d={s.d}
                  fill={heat(s.name)}
                  className={picked === s.name ? 'on' : ''}
                  tabIndex={states.get(s.name)?.orders ? 0 : -1}
                  role="button"
                  aria-label={`${s.name}: ${show(states.get(s.name)?.[metric] ?? 0)}`}
                  onClick={() => setPicked(picked === s.name ? null : s.name)}
                  onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setPicked(picked === s.name ? null : s.name))}
                >
                  <title>{`${s.name}: ${show(states.get(s.name)?.[metric] ?? 0)}`}</title>
                </path>
              ))}
              {picked && pins.filter((p) => p.lat != null).map((p) => {
                const [x, y] = indiaPoint(p.lat!, p.lng!);
                return <circle key={p.pincode} cx={x} cy={y} r={2 + Math.sqrt(p.orders)}><title>{`${p.area ?? p.pincode}: ${p.orders} orders`}</title></circle>;
              })}
            </svg>
            <div className="ai-scale subtle">Less {HEAT.map((c) => <i key={c} style={{ background: c }} />)} More (up to {show(max)})</div>
          </div>
        </div>
        <div className="card">
          <div className="card-header"><h2>Top states</h2></div>
          <div className="card-body">
            {ranked.length === 0 ? (
              <div className="empty">No orders at this income level.</div>
            ) : (
              <RankBars bars={ranked.slice(0, 12).map(([name, s]) => ({ key: name, label: name, sub: `${count(s.orders)} orders, ${money(s.aov)} each`, value: s[metric], shown: show(s[metric]), you: name === picked }))} />
            )}
          </div>
        </div>
      </div>
      <Pincodes title={picked ? `Pincodes in ${picked}` : 'Busiest pincodes'} pins={pins.slice(0, 40)} />
    </>
  );
}

function Pincodes({ title, pins }: { title: string; pins: PlanPincode[] }) {
  const sort = useSortPincode();
  const toast = useToast();
  return (
    <div className="card">
      <div className="card-header"><h2>{title}</h2><span className="subtle">Mark each area’s income level</span></div>
      <div className="card-body table-wrap">
        {pins.length === 0 ? (
          <div className="empty">No pincodes here.</div>
        ) : (
          <table className="table">
            <thead><tr><th>Area</th><th>Pincode</th><th className="right">Orders</th><th className="right">Buyers</th><th className="right">Order size</th><th>Income level</th></tr></thead>
            <tbody>
              {pins.map((p) => (
                <tr key={p.pincode}>
                  <td>{p.area ?? '–'}{p.state ? <span className="subtle">, {p.state}</span> : null}</td>
                  <td className="num">{p.pincode}</td>
                  <td className="right num">{p.orders}</td>
                  <td className="right num">{p.customers}</td>
                  <td className="right num">{money(p.aov)}</td>
                  <td>
                    <div className="seg" role="group" aria-label={`Income level of ${p.pincode}`}>
                      {AREA_TIERS.map((t: AreaTier) => (
                        <button key={t} aria-pressed={p.tier === t} disabled={sort.isPending} title={AREA_TIER_LABELS[t]} onClick={() => sort.mutate({ pincode: p.pincode, tier: p.tier === t && p.tier_by === 'you' ? null : t }, { onError: (e) => toast(e.message) })}>
                          {t === 'high' ? 'High' : t === 'mid' ? 'Mid' : 'Low'}
                        </button>
                      ))}
                    </div>
                    {p.tier_by === 'estimate' && <span className="subtle"> estimate</span>}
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
