import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { addMonths, quarterLabel, quarterMonths, SCOPE_LABELS, type OrderScope, type QuarterlySales } from '../../shared/orders.ts';
import { useQuarterSales } from '../api.ts';
import { fmtCompactCurrency, fmtCurrency, fmtMonth, fmtNumber } from '../format.ts';
import { ChartCard, Kpi } from '../components/Charts.tsx';
import { ACCENT, AXIS, GRID, INK, NEUTRAL, ProductsAndCustomers, SourcesCard } from './AnalyticsPage.tsx';

/** "+12% vs Q3 2026", or a plain line when there is nothing to compare with. */
function vs(now: number, before: number, what: string): ReactNode {
  if (!before) return now ? `Nothing in ${what}` : `Same as ${what}`;
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return `Same as ${what}`;
  return (
    <>
      <span className={pct > 0 ? 'up' : 'down'}>{pct > 0 ? '+' : '−'}{Math.abs(pct)}%</span> vs {what}
    </>
  );
}

export function Quarterly({ scope }: { scope: OrderScope }) {
  const [params, setParams] = useSearchParams();
  const asked = params.get('q') ?? undefined;
  const { data, isLoading, isError, isFetching } = useQuarterSales(asked);

  const go = (q: string | null) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (q && q !== data?.quarters[0]) next.set('q', q);
      else next.delete('q');
      return next;
    });

  if (isLoading) return <div className="loading">Loading the quarter…</div>;
  if (isError || !data) return <div className="empty">The quarter couldn't be loaded. Check your connection, then refresh</div>;

  const i = data.quarters.indexOf(data.quarter);
  const older = data.quarters[i + 1];
  const newer = i > 0 ? data.quarters[i - 1] : undefined;

  return (
    <div style={{ opacity: isFetching ? 0.6 : 1, transition: 'opacity 150ms' }}>
      <div className="quarter-bar">
        <button className="btn btn-ghost" onClick={() => go(older)} disabled={!older} aria-label="Earlier quarter">
          <ChevronLeft size={16} />
        </button>
        <select className="select" value={data.quarter} onChange={(e) => go(e.target.value)} aria-label="Quarter">
          {data.quarters.map((q) => (
            <option key={q} value={q}>
              {quarterLabel(q)} · {quarterMonths(q)}
            </option>
          ))}
        </select>
        <button className="btn btn-ghost" onClick={() => go(newer ?? null)} disabled={!newer} aria-label="Later quarter">
          <ChevronRight size={16} />
        </button>
        {data.in_progress && <span className="subtle">Still running: day {data.days_done} of {data.days_total}</span>}
      </div>
      <QuarterView data={data} scope={scope} />
    </div>
  );
}

function QuarterView({ data, scope }: { data: QuarterlySales; scope: OrderScope }) {
  const t = data.totals[scope];
  const now = t.now;
  const prevName = quarterLabel(addMonths(data.quarter, -3));
  const yearName = quarterLabel(addMonths(data.quarter, -12));
  const pace = data.in_progress && data.days_done > 0 ? Math.round((now.revenue / data.days_done) * data.days_total) : null;
  const sources = data.sources.filter((s) => scope === 'all' || (scope === 'online') === (s.source === 'website'));

  const trend = data.trend.map((q) => ({ ...q, label: quarterLabel(q.quarter).replace(/ \d{2}(\d{2})$/, " '$1"), total: q.online + q.offline }));
  const value = (q: { online: number; offline: number }) => (scope === 'online' ? q.online : scope === 'offline' ? q.offline : q.online + q.offline);
  const orders = (q: { online_orders: number; offline_orders: number }) =>
    scope === 'online' ? q.online_orders : scope === 'offline' ? q.offline_orders : q.online_orders + q.offline_orders;
  const maxMonth = Math.max(1, ...data.months.map(value));

  return (
    <>
      <section className="hero" aria-label="Quarter summary">
        <div className="hero-label">
          {scope === 'all' ? 'Sales' : `${SCOPE_LABELS[scope]} sales`}, {quarterLabel(data.quarter)} ({quarterMonths(data.quarter)}){data.in_progress ? ' so far' : ''}
        </div>
        <div className="hero-value num">{fmtCurrency(now.revenue)}</div>
        <div className="hero-sub">
          {vs(now.revenue, t.prev.revenue, `${prevName} (${fmtCurrency(t.prev.revenue)})`)}
          {pace != null && now.revenue > 0 && (
            <>
              {' · '}on pace for <strong className="num">{fmtCurrency(pace)}</strong>
            </>
          )}
        </div>
      </section>

      <div className="kpis">
        <Kpi label={`Same quarter last year`} value={fmtCurrency(t.year_ago.revenue)} sub={vs(now.revenue, t.year_ago.revenue, yearName)} />
        <Kpi label="Orders" value={fmtNumber(now.orders)} sub={vs(now.orders, t.prev.orders, prevName)} />
        <Kpi
          label="Average order"
          value={now.aov == null ? '–' : fmtCurrency(Math.round(now.aov))}
          sub={now.aov != null && t.prev.aov != null ? vs(now.aov, t.prev.aov, prevName) : 'In the quarter'}
        />
        <Kpi
          label="Customers"
          value={fmtNumber(now.customers)}
          sub={now.customers ? `${fmtNumber(now.new_customers)} new · ${fmtNumber(now.repeat_customers)} ordered more than once` : 'In the quarter'}
        />
      </div>

      <div className="grid-main">
        <ChartCard
          title="Sales per quarter"
          legend={
            scope === 'all' ? (
              <span className="legend">
                <span><i style={{ background: INK }} />Online</span>
                <span><i style={{ background: ACCENT }} />Offline</span>
              </span>
            ) : null
          }
          table={{
            head: scope === 'all' ? ['Quarter', 'Online', 'Offline', 'Total'] : ['Quarter', 'Orders', 'Sales'],
            rows: trend.map((q) =>
              scope === 'all'
                ? [`${quarterLabel(q.quarter)} · ${quarterMonths(q.quarter)}`, fmtCurrency(q.online), fmtCurrency(q.offline), fmtCurrency(q.total)]
                : [`${quarterLabel(q.quarter)} · ${quarterMonths(q.quarter)}`, fmtNumber(orders(q)), fmtCurrency(value(q))],
            ),
          }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={trend} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="24%">
              <CartesianGrid vertical={false} stroke={GRID} />
              <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={AXIS} />
              <YAxis tickLine={false} axisLine={false} tick={AXIS} width={56} tickFormatter={(v: number) => fmtCompactCurrency(v)} allowDecimals={false} />
              <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} content={<QuarterTooltip scope={scope} />} />
              {scope === 'all' ? (
                <>
                  <Bar dataKey="online" stackId="s" fill={INK} maxBarSize={48} isAnimationActive={false} />
                  <Bar dataKey="offline" stackId="s" fill={ACCENT} radius={[4, 4, 0, 0]} maxBarSize={48} isAnimationActive={false} />
                </>
              ) : (
                <Bar dataKey={scope} radius={[4, 4, 0, 0]} maxBarSize={48} isAnimationActive={false}>
                  {trend.map((d) => <Cell key={d.quarter} fill={d.quarter === data.quarter ? ACCENT : NEUTRAL} />)}
                </Bar>
              )}
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>

        <div className="card">
          <div className="card-header"><h2>Month by month</h2></div>
          <div className="card-body">
            <ul className="share-list">
              {data.months.map((m) => (
                <li key={m.month}>
                  <div className="share-top">
                    <span>{fmtMonth(m.month, true)}</span>
                    <span className="num">{fmtCurrency(value(m))}</span>
                  </div>
                  <div className="bar-track"><span className="bar-inline" style={{ display: 'block', width: `${(value(m) / maxMonth) * 100}%` }} /></div>
                  <div className="subtle num">
                    {fmtNumber(orders(m))} {orders(m) === 1 ? 'order' : 'orders'}
                    {scope === 'all' && ` · ${fmtCurrency(m.online)} online, ${fmtCurrency(m.offline)} offline`}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      <div className="grid-2">
        <SourcesCard sources={sources} total={now.revenue} empty="No sales in this quarter" />
        <ComparisonCard data={data} scope={scope} />
      </div>

      <ProductsAndCustomers products={data.products[scope]} customers={data.customers[scope]} scope={scope} withoutItems={data.offline_without_items} />
    </>
  );
}

/** This quarter beside the one before and the same one last year. */
function ComparisonCard({ data, scope }: { data: QuarterlySales; scope: OrderScope }) {
  const t = data.totals[scope];
  const cols = [
    { name: quarterLabel(data.quarter) + (data.in_progress ? ' (so far)' : ''), v: t.now },
    { name: quarterLabel(addMonths(data.quarter, -3)), v: t.prev },
    { name: quarterLabel(addMonths(data.quarter, -12)), v: t.year_ago },
  ];
  const rows: [string, (v: (typeof cols)[number]['v']) => string][] = [
    ['Sales', (v) => fmtCurrency(v.revenue)],
    ['Orders', (v) => fmtNumber(v.orders)],
    ['Average order', (v) => (v.aov == null ? '–' : fmtCurrency(Math.round(v.aov)))],
    ['Customers', (v) => fmtNumber(v.customers)],
    ['New customers', (v) => fmtNumber(v.new_customers)],
    ['Ordered more than once', (v) => fmtNumber(v.repeat_customers)],
  ];
  return (
    <div className="card">
      <div className="card-header"><h2>Side by side</h2></div>
      <div className="table-wrap" style={{ marginTop: 4 }}>
        <table className="table">
          <thead>
            <tr>
              <th><span className="sr-only">Measure</span></th>
              {cols.map((c) => <th key={c.name} className="right">{c.name}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, f]) => (
              <tr key={label}>
                <td>{label}</td>
                {cols.map((c) => <td key={c.name} className="right num">{f(c.v)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function QuarterTooltip({ active, payload, scope }: { active?: boolean; payload?: readonly { payload?: QuarterlySales['trend'][number] }[]; scope: OrderScope }) {
  const q = payload?.[0]?.payload;
  if (!active || !q) return null;
  return (
    <div className="chart-tooltip sales-tt">
      <div className="t-label">{quarterLabel(q.quarter)} · {quarterMonths(q.quarter)}</div>
      {scope !== 'offline' && <div className="num">Online {fmtCurrency(q.online)} · {q.online_orders} orders</div>}
      {scope !== 'online' && <div className="num">Offline {fmtCurrency(q.offline)} · {q.offline_orders} orders</div>}
      {scope === 'all' && <div className="num t-total">Total {fmtCurrency(q.online + q.offline)}</div>}
    </div>
  );
}
