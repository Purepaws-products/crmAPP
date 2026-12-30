// Insights → Overview: the last 30 days, who is buying, and what is worth doing next.
import { Link } from 'react-router-dom';
import { Bar as ReBar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useGoogleAdsStatus, useGooglePlan, useOverview } from '../api.ts';
import { BuyerMapCard } from '../pages/BuyerMap.tsx';
import { fmtCurrency } from '../format.ts';
import { ChartCard, Kpi } from './Charts.tsx';
import { RankBars } from './Bars.tsx';

const money = (n: number) => fmtCurrency(Math.round(n));
const monthLabel = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });

function change(now: number, before: number) {
  if (!before) return 'nothing to compare with';
  const pct = Math.round(((now - before) / before) * 100);
  return `${pct > 0 ? '▲' : pct < 0 ? '▼' : ''} ${Math.abs(pct)}% on the 30 days before`;
}

export function OverviewTab() {
  const { data: r, error } = useOverview();
  const google = useGoogleAdsStatus();
  const buyers = useGooglePlan(google.data?.last_sync_at ?? null).data?.buyers;
  if (error) return <div className="empty">{error.message}</div>;
  if (!r) return <div className="loading">Loading…</div>;
  const months = r.months.map((m) => ({ ...m, label: monthLabel(m.month) }));
  const axis = { tickLine: false, axisLine: false, tick: { fontSize: 11 } };
  return (
    <>
      <div className="kpis">
        <Kpi label="Sales, last 30 days" value={money(r.now.sales)} sub={change(r.now.sales, r.before.sales)} />
        <Kpi label="Orders" value={String(r.now.orders)} sub={change(r.now.orders, r.before.orders)} />
        <Kpi label="Margin before ads" value={money(r.now.margin)} sub={r.now.sales ? `${Math.round((r.now.margin / r.now.sales) * 100)}% of sales` : undefined} />
        <Kpi label="New customers" value={String(r.now.new_buyers)} sub={change(r.now.new_buyers, r.before.new_buyers)} />
      </div>

      {r.actions.length > 0 && (
        <section className="card biz-card">
          <div className="card-header">
            <h2>Worth doing next</h2>
          </div>
          <div className="card-body">
            <ul className="actions">
              {r.actions.map((a) => (
                <li key={a.text}>
                  <Link to={`/insights?tab=${a.tab}`}>{a.text}</Link>
                  <span className="subtle">{a.why}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}

      {months.length > 0 && (
        <div className="chart-pair">
          <ChartCard
            title="Who bought"
            legend={
              <span className="legend subtle">
                <span className="dot new" /> New <span className="dot back" /> Came back
              </span>
            }
            table={{ head: ['Month', 'New', 'Came back'], rows: months.map((m) => [m.label, String(m.new_buyers), String(m.returning)]) }}
          >
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={months}>
                <CartesianGrid vertical={false} stroke="var(--line)" />
                <XAxis dataKey="label" {...axis} />
                <YAxis {...axis} width={32} allowDecimals={false} />
                <Tooltip cursor={{ fill: 'var(--line)' }} />
                <ReBar dataKey="returning" name="Came back" stackId="a" fill="#404040" stroke="var(--sheet)" maxBarSize={24} isAnimationActive={false} />
                <ReBar dataKey="new_buyers" name="New" stackId="a" fill="#b9121b" stroke="var(--sheet)" maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </ChartCard>
          <ChartCard title="Margin by month" table={{ head: ['Month', 'Sales', 'Margin'], rows: months.map((m) => [m.label, money(m.sales), money(m.margin)]) }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={months}>
                <CartesianGrid vertical={false} stroke="var(--line)" />
                <XAxis dataKey="label" {...axis} />
                <YAxis {...axis} width={44} tickFormatter={(v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : String(v))} />
                <Tooltip cursor={{ fill: 'var(--line)' }} formatter={(v) => money(Number(v))} />
                <ReBar dataKey="margin" name="Margin before ads" fill="#404040" maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </ChartCard>
        </div>
      )}

      {!!buyers?.orders && <BuyerMapCard b={buyers} />}

      <section className="card biz-card">
        <div className="card-header">
          <h2>How often customers order</h2>
        </div>
        <div className="card-body">
          <RankBars bars={r.frequency.map((f) => ({ key: f.orders, label: f.orders === '1' ? 'Once' : `${f.orders} times`, value: f.customers, shown: String(f.customers) }))} />
        </div>
      </section>
    </>
  );
}
