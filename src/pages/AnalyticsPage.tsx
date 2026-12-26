import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { MessageSquare } from 'lucide-react';
import { OPEN_STAGES, SOURCE_LABELS, STAGE_LABELS, type Analytics } from '../../shared/domain.ts';
import { ORDER_SCOPES, SALES_SOURCE_LABELS, SCOPE_LABELS, type OrderScope, type SalesAnalytics } from '../../shared/orders.ts';
import { useAnalytics, useSales } from '../api.ts';
import {
  fmtCompactCurrency,
  fmtCurrency,
  fmtMonth,
  fmtNumber,
  fmtPercent,
  fmtRelative,
} from '../format.ts';
import { Owner, StageBadge, stageColor } from '../components/StageBadge.tsx';
import { OrderText } from '../components/OrderText.tsx';
import { ChartCard, Kpi } from '../components/Charts.tsx';
import { ACTIVITY_ICONS, ACTIVITY_LABELS, useOpenLead } from '../components/LeadDrawer.tsx';
import { Quarterly } from './AnalyticsQuarter.tsx';
import { ProfitView } from '../components/BusinessCards.tsx';

export const ACCENT = '#b9121b'; // brand red: offline sales, or the latest month in a single series
export const INK = '#3f3f3f'; // online sales
export const NEUTRAL = '#a3a3a3'; // other months in a single series
export const AXIS = { fill: '#737373', fontSize: 12 };
export const GRID = 'rgb(23 23 23 / 6%)';

const isScope = (v: string | null): v is OrderScope => !!v && (ORDER_SCOPES as readonly string[]).includes(v);

export function AnalyticsPage() {
  const { data, isLoading, isError } = useAnalytics();
  const sales = useSales();
  const [params, setParams] = useSearchParams();
  const scope: OrderScope = isScope(params.get('scope')) ? (params.get('scope') as OrderScope) : 'all';
  const months = sales.data?.months;
  const byQuarter = params.get('view') === 'quarter';
  const byProfit = params.get('view') === 'profit';
  const setView = (quarter: boolean) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (quarter) next.set('view', 'quarter');
      else {
        next.delete('view');
        next.delete('q');
      }
      return next;
    });

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Analytics</h1>
          {byProfit && <p className="muted">What each paid order made after its costs and ads</p>}
          {!byQuarter && !byProfit && months && <p className="muted">{fmtMonth(months[0].month, true)} to {fmtMonth(months[11].month, true)}</p>}
          {byQuarter && <p className="muted">Calendar quarters: Q1 is January to March</p>}
        </div>
        <div className="seg" role="group" aria-label="Period">
          <button aria-pressed={!byQuarter && !byProfit} onClick={() => setView(false)}>Last 12 months</button>
          <button aria-pressed={byQuarter} onClick={() => setView(true)}>Quarterly</button>
          <button aria-pressed={byProfit} onClick={() => setParams((p) => { const next = new URLSearchParams(p); next.set('view', 'profit'); next.delete('q'); return next; })}>Profit per order</button>
        </div>
      </div>
      {byProfit ? <ProfitView /> : <>
      <div className="scope-bar">
        <nav className="scope-tabs" aria-label="Which sales">
          {ORDER_SCOPES.map((s) => (
            <button
              key={s}
              className="scope-tab"
              aria-current={scope === s ? 'page' : undefined}
              onClick={() =>
                setParams((p) => {
                  const next = new URLSearchParams(p);
                  if (s === 'all') next.delete('scope');
                  else next.set('scope', s);
                  return next;
                })
              }
            >
              {s === 'all' ? 'Online and offline' : SCOPE_LABELS[s]}
            </button>
          ))}
        </nav>
        <span className="scope-hint subtle hide-sm">
          {scope === 'online' ? 'Website store' : scope === 'offline' ? 'Zoho Books invoices, WhatsApp, B2B retail and direct' : 'Every paid or invoiced order'}
        </span>
      </div>

      {byQuarter ? (
        <Quarterly scope={scope} />
      ) : (
        <>
          {sales.isLoading && <div className="loading">Loading sales…</div>}
          {sales.isError && <div className="empty">Sales couldn't be loaded. Check your connection, then refresh</div>}
          {sales.data && <Sales data={sales.data} scope={scope} />}

          <h2 className="section-heading">Leads and pipeline</h2>
          {isLoading && <div className="loading">Loading analytics…</div>}
          {isError && <div className="empty">Analytics couldn't be loaded. Check your connection, then refresh</div>}
          {data && <Dashboard data={data} />}
        </>
      )}
      </>}
    </>
  );
}

// ---------- sales (orders) ----------

function change(now: number, before: number): ReactNode {
  if (!before) return now ? 'Nothing last month' : 'Same as last month';
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return 'Same as last month';
  return (
    <>
      <span className={pct > 0 ? 'up' : 'down'}>{pct > 0 ? '+' : '−'}{Math.abs(pct)}%</span> vs last month
    </>
  );
}

function Sales({ data, scope }: { data: SalesAnalytics; scope: OrderScope }) {
  const t = data.totals[scope];
  const year = t.year;
  const onlineYear = data.totals.online.year.revenue;
  const offlineYear = data.totals.offline.year.revenue;
  const sources = data.sources.filter((s) => scope === 'all' || (scope === 'online') === (s.source === 'website'));
  const products = data.products[scope];
  const customers = data.customers[scope];
  const chart = data.months.map((m) => ({ ...m, label: fmtMonth(m.month), total: m.online + m.offline }));
  const value = (m: (typeof chart)[number]) => (scope === 'online' ? m.online : scope === 'offline' ? m.offline : m.total);
  const accentMonth = [...chart].reverse().find((m) => value(m) > 0)?.month;

  return (
    <>
      <section className="hero" aria-label="Sales summary">
        <div className="hero-label">{scope === 'all' ? 'Sales, last 12 months' : `${SCOPE_LABELS[scope]} sales, last 12 months`}</div>
        <div className="hero-value num">{fmtCurrency(year.revenue)}</div>
        <div className="hero-sub">
          {scope === 'all' ? (
            <>
              <strong className="num">{fmtCurrency(onlineYear)}</strong> online and <strong className="num">{fmtCurrency(offlineYear)}</strong> offline, from{' '}
              <strong className="num">{fmtNumber(year.orders)}</strong> orders
            </>
          ) : (
            <>
              <strong className="num">{fmtNumber(year.orders)}</strong> orders from <strong className="num">{fmtNumber(year.customers)}</strong> customers
            </>
          )}
        </div>
      </section>

      <div className="kpis">
        <Kpi label="This month" value={fmtCurrency(t.this_month.revenue)} sub={change(t.this_month.revenue, t.last_month.revenue)} />
        <Kpi label="Orders this month" value={fmtNumber(t.this_month.orders)} sub={`${fmtNumber(t.last_month.orders)} last month`} />
        <Kpi label="Average order" value={year.aov == null ? '–' : fmtCurrency(Math.round(year.aov))} sub="Over 12 months" />
        <Kpi
          label="Customers"
          value={fmtNumber(year.customers)}
          sub={year.customers ? `${fmtNumber(year.repeat_customers)} ordered more than once` : 'Over 12 months'}
        />
      </div>

      <div className="grid-main">
        <ChartCard
          title="Sales per month"
          legend={
            scope === 'all' ? (
              <span className="legend">
                <span><i style={{ background: INK }} />Online</span>
                <span><i style={{ background: ACCENT }} />Offline</span>
              </span>
            ) : null
          }
          table={{
            head: scope === 'all' ? ['Month', 'Online', 'Offline', 'Total'] : ['Month', 'Orders', 'Sales'],
            rows: chart.map((m) =>
              scope === 'all'
                ? [fmtMonth(m.month, true), fmtCurrency(m.online), fmtCurrency(m.offline), fmtCurrency(m.total)]
                : [fmtMonth(m.month, true), fmtNumber(scope === 'online' ? m.online_orders : m.offline_orders), fmtCurrency(value(m))],
            ),
          }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chart} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="24%">
              <CartesianGrid vertical={false} stroke={GRID} />
              <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={AXIS} />
              <YAxis tickLine={false} axisLine={false} tick={AXIS} width={56} tickFormatter={(v: number) => fmtCompactCurrency(v)} allowDecimals={false} />
              <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} content={<SalesTooltip scope={scope} />} />
              {scope === 'all' ? (
                <>
                  <Bar dataKey="online" stackId="s" fill={INK} maxBarSize={40} isAnimationActive={false} />
                  <Bar dataKey="offline" stackId="s" fill={ACCENT} radius={[4, 4, 0, 0]} maxBarSize={40} isAnimationActive={false} />
                </>
              ) : (
                <Bar dataKey={scope} radius={[4, 4, 0, 0]} maxBarSize={40} isAnimationActive={false}>
                  {chart.map((d) => <Cell key={d.month} fill={d.month === accentMonth ? ACCENT : NEUTRAL} />)}
                </Bar>
              )}
            </BarChart>
          </ResponsiveContainer>
        </ChartCard>

        <SourcesCard sources={sources} total={year.revenue} empty="No sales in the last 12 months" />
      </div>

      <ProductsAndCustomers products={products} customers={customers} scope={scope} withoutItems={data.offline_without_items} />
    </>
  );
}

export function SourcesCard({ sources, total, empty }: { sources: SalesAnalytics['sources']; total: number; empty: string }) {
  const max = Math.max(1, ...sources.map((s) => s.revenue));
  return (
    <div className="card">
      <div className="card-header"><h2>Where sales come from</h2></div>
      <div className="card-body">
        {sources.length === 0 ? (
          <p className="subtle">{empty}</p>
        ) : (
          <ul className="share-list">
            {sources.map((s) => (
              <li key={s.source}>
                <div className="share-top">
                  <span>{SALES_SOURCE_LABELS[s.source]}</span>
                  <span className="num">{fmtCurrency(s.revenue)}</span>
                </div>
                <div className="bar-track"><span className="bar-inline" style={{ display: 'block', width: `${(s.revenue / max) * 100}%` }} /></div>
                <div className="subtle num">{fmtNumber(s.orders)} {s.orders === 1 ? 'order' : 'orders'} · {total ? Math.round((s.revenue / total) * 100) : 0}% of sales</div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function ProductsAndCustomers({
  products,
  customers,
  scope,
  withoutItems,
}: {
  products: SalesAnalytics['products'][OrderScope];
  customers: SalesAnalytics['customers'][OrderScope];
  scope: OrderScope;
  withoutItems: number;
}) {
  const maxProduct = Math.max(1, ...products.map((p) => p.revenue));
  return (
    <div className="grid-2">
      <div className="card">
        <div className="card-header"><h2>Best-selling products</h2></div>
        <div className="table-wrap" style={{ marginTop: 4 }}>
          <table className="table">
            <thead>
              <tr>
                <th>Product</th>
                <th className="hide-sm" style={{ width: '28%' }}><span className="sr-only">Share</span></th>
                <th className="right">Sold</th>
                <th className="right">Sales</th>
              </tr>
            </thead>
            <tbody>
              {products.length === 0 && <tr><td colSpan={4} className="subtle">No line items yet</td></tr>}
              {products.map((p) => (
                <tr key={p.sku || p.name}>
                  <td>{p.name}</td>
                  <td className="hide-sm"><div className="bar-track"><div className="bar-inline" style={{ width: `${(p.revenue / maxProduct) * 100}%` }} /></div></td>
                  <td className="right num">{fmtNumber(p.quantity)}</td>
                  <td className="right num">{fmtCurrency(p.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {scope !== 'online' && withoutItems > 0 && (
          <div className="card-foot subtle">
            {fmtNumber(withoutItems)} offline {withoutItems === 1 ? 'order has' : 'orders have'} no line items (Zoho invoices imported as history), so they count in sales but not here
          </div>
        )}
      </div>
      <div className="card">
        <div className="card-header"><h2>Top customers</h2></div>
        <div className="table-wrap" style={{ marginTop: 4 }}>
          <table className="table">
            <thead>
              <tr>
                <th>Customer</th>
                {scope === 'all' && <th className="hide-sm">Channel</th>}
                <th className="right">Orders</th>
                <th className="right">Sales</th>
              </tr>
            </thead>
            <tbody>
              {customers.length === 0 && <tr><td colSpan={4} className="subtle">No customers yet</td></tr>}
              {customers.map((c, i) => (
                <tr key={`${c.name}-${i}`}>
                  <td>{c.name}</td>
                  {scope === 'all' && <td className="hide-sm subtle">{c.online ? 'Online' : 'Offline'}</td>}
                  <td className="right num">{fmtNumber(c.orders)}</td>
                  <td className="right num">{fmtCurrency(c.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function SalesTooltip({ active, payload, scope }: { active?: boolean; payload?: readonly { payload?: SalesAnalytics['months'][number] }[]; scope: OrderScope }) {
  const m = payload?.[0]?.payload;
  if (!active || !m) return null;
  return (
    <div className="chart-tooltip sales-tt">
      <div className="t-label">{fmtMonth(m.month, true)}</div>
      {scope !== 'offline' && <div className="num">Online {fmtCurrency(m.online)} · {m.online_orders} orders</div>}
      {scope !== 'online' && <div className="num">Offline {fmtCurrency(m.offline)} · {m.offline_orders} orders</div>}
      {scope === 'all' && <div className="num t-total">Total {fmtCurrency(m.online + m.offline)}</div>}
    </div>
  );
}

// ---------- leads and pipeline ----------

function Dashboard({ data }: { data: Analytics }) {
  const { totals } = data;
  const openLead = useOpenLead();
  const delta = totals.newLast30Days - totals.newPrior30Days;
  const recentMonths = [...data.monthly].reverse();
  const maxNew = Math.max(1, ...recentMonths.map((m) => m.newLeads));
  const currentMonth = data.monthly.at(-1)?.month;

  return (
    <>
      <div className="kpis">
        <Kpi
          label="Open pipeline"
          value={fmtCurrency(totals.openPipelineValue)}
          sub={`${fmtCurrency(totals.weightedPipelineValue)} weighted · ${totals.openLeads} open`}
        />
        <Kpi
          label="New leads, last 30 days"
          value={fmtNumber(totals.newLast30Days)}
          sub={
            delta === 0 ? 'Same as the 30 days before' : (
              <>
                <span className={delta > 0 ? 'up' : 'down'}>{delta > 0 ? '+' : '−'}{Math.abs(delta)}</span> vs the 30 days before
              </>
            )
          }
        />
        <Kpi
          label="Win rate"
          value={fmtPercent(totals.winRate)}
          sub={`${totals.wonCount} won · ${totals.lostCount} lost`}
        />
        <Kpi
          label="Customers in the book"
          value={fmtNumber(totals.wonCount)}
          sub={`Out of ${fmtNumber(totals.leads)} leads`}
        />
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header"><h2>Open pipeline by stage</h2></div>
          <div className="card-body"><Funnel data={data} /></div>
        </div>
        <div className="card">
          <div className="card-header"><h2>New leads per month</h2></div>
          <div className="card-body">
            <ul className="month-list" aria-label="New leads, last 12 months">
              {recentMonths.map((m) => (
                <li key={m.month} className={m.month === currentMonth ? 'current' : undefined}>
                  <span className="m">{fmtMonth(m.month)}</span>
                  <span className="bar-track">
                    <span className="bar-inline" style={{ display: 'block', width: `${(m.newLeads / maxNew) * 100}%` }} />
                  </span>
                  <span className="n">{m.newLeads}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-header"><h2>Lead sources</h2></div>
        <div className="table-wrap" style={{ marginTop: 4 }}>
          <SourcesTable data={data} />
        </div>
      </div>

      <div className="grid-3-1">
        <div className="card">
          <div className="card-header"><h2>Team performance</h2></div>
          <div className="table-wrap" style={{ marginTop: 4 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Owner</th>
                  <th className="right">Leads</th>
                  <th className="right hide-sm">Open</th>
                  <th className="right hide-sm">Open value</th>
                  <th className="right">Won</th>
                  <th className="right">Revenue won</th>
                  <th className="right">Win rate</th>
                </tr>
              </thead>
              <tbody>
                {data.owners.map((o) => (
                  <tr key={o.owner}>
                    <td><Owner name={o.owner} /></td>
                    <td className="right num">{o.leads}</td>
                    <td className="right num hide-sm">{o.open}</td>
                    <td className="right num hide-sm">{fmtCurrency(o.openValue)}</td>
                    <td className="right num">{o.won}</td>
                    <td className="right num" style={{ fontWeight: 600 }}>{fmtCurrency(o.wonValue)}</td>
                    <td className="right num">{fmtPercent(o.winRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="card-header"><h2>Recent activity</h2></div>
          <div className="card-body" style={{ paddingTop: 4 }}>
            <ul className="feed">
              {data.recentActivity.map((a) => {
                const Icon = ACTIVITY_ICONS[a.type] ?? MessageSquare;
                return (
                  <li key={a.id}>
                    <span className="feed-icon" title={ACTIVITY_LABELS[a.type]}>
                      <Icon size={14} aria-hidden />
                      <span className="sr-only">{ACTIVITY_LABELS[a.type]}</span>
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div className="feed-text">
                        <a href={`?lead=${a.lead_id}`} onClick={(e) => { e.preventDefault(); openLead(a.lead_id); }}>
                          {a.lead_name}
                        </a>
                        <span className="muted">, {a.company}</span>
                      </div>
                      <div className="feed-text muted"><OrderText text={a.description} /></div>
                      <div className="subtle">{fmtRelative(a.created_at)}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </div>
    </>
  );
}

function Funnel({ data }: { data: Analytics }) {
  const rows = data.byStage.filter((s) => OPEN_STAGES.includes(s.stage));
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="funnel">
      {rows.map((r) => (
        <div key={r.stage} className="funnel-row" title={`${STAGE_LABELS[r.stage]}: ${r.count} deals, ${fmtCurrency(r.value)}`}>
          <span className="funnel-label">{STAGE_LABELS[r.stage]}</span>
          <div className="bar-track" style={{ borderRadius: 4 }}>
            <div className="funnel-bar" style={{ width: `${(r.value / max) * 100}%`, background: stageColor(r.stage) }} />
          </div>
          <span className="funnel-val num">{fmtCompactCurrency(r.value)}</span>
          <span className="funnel-count num">{r.count} {r.count === 1 ? 'deal' : 'deals'}</span>
        </div>
      ))}
      <div className="funnel-foot num">
        <span><StageBadge stage="won" /> {data.byStage.find((s) => s.stage === 'won')?.count ?? 0} deals</span>
        <span><StageBadge stage="lost" /> {data.byStage.find((s) => s.stage === 'lost')?.count ?? 0} deals</span>
      </div>
    </div>
  );
}

function SourcesTable({ data }: { data: Analytics }) {
  const rows = [...data.bySource].sort((a, b) => b.leads - a.leads);
  const max = Math.max(1, ...rows.map((r) => r.leads));
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Source</th>
          <th className="right">Leads</th>
          <th className="hide-sm" style={{ width: '28%' }}><span className="sr-only">Share</span></th>
          <th className="right hide-sm">Won</th>
          <th className="right">Win rate</th>
          <th className="right">Revenue</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.source}>
            <td>{SOURCE_LABELS[r.source]}</td>
            <td className="right num">{r.leads}</td>
            <td className="hide-sm">
              <div className="bar-track">
                <div className="bar-inline" style={{ width: `${(r.leads / max) * 100}%` }} />
              </div>
            </td>
            <td className="right num hide-sm">{r.won}</td>
            <td className="right num">{fmtPercent(r.winRate)}</td>
            <td className="right num">{fmtCompactCurrency(r.wonValue)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
