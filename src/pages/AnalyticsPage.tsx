import { useState, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { MessageSquare } from 'lucide-react';
import { OPEN_STAGES, SOURCE_LABELS, STAGE_LABELS, type Analytics } from '../../shared/domain.ts';
import { useAnalytics } from '../api.ts';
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
import { ACTIVITY_ICONS, ACTIVITY_LABELS, useOpenLead } from '../components/LeadDrawer.tsx';

const ACCENT = '#b9121b'; // brand red: only the current month
const NEUTRAL = '#8f8f8f'; // every other month
const AXIS = { fill: '#737373', fontSize: 12 };
const GRID = 'rgb(23 23 23 / 6%)';

export function AnalyticsPage() {
  const { data, isLoading, isError } = useAnalytics();

  return (
    <>
      <div className="page-header">
        <h1>Analytics</h1>
      </div>
      {isLoading && <div className="loading">Loading analytics…</div>}
      {isError && <div className="empty">Analytics couldn't be loaded. Check that the server is running, then refresh.</div>}
      {data && <Dashboard data={data} />}
    </>
  );
}

function Dashboard({ data }: { data: Analytics }) {
  const { totals } = data;
  const openLead = useOpenLead();
  const delta = totals.newLast30Days - totals.newPrior30Days;
  const monthly = data.monthly.map((m) => ({ ...m, label: fmtMonth(m.month) }));
  const recentMonths = [...data.monthly].reverse();
  const maxNew = Math.max(1, ...recentMonths.map((m) => m.newLeads));
  const currentMonth = data.monthly.at(-1)?.month;
  // Accent the latest month with revenue, so early in a month the red bar is not empty.
  const accentMonth = [...data.monthly].reverse().find((m) => m.wonValue > 0)?.month;

  return (
    <>
      <section className="hero" aria-label="Revenue summary">
        <div className="hero-label">Revenue won to date</div>
        <div className="hero-value num">{fmtCurrency(totals.wonRevenue)}</div>
        <div className="hero-sub">
          From <strong className="num">{fmtNumber(totals.wonCount)}</strong> customers won out of{' '}
          <strong className="num">{fmtNumber(totals.leads)}</strong> leads in the book.
        </div>
      </section>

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
          label="Average deal"
          value={totals.avgDealSize == null ? '–' : fmtCurrency(Math.round(totals.avgDealSize))}
          sub={totals.avgDaysToClose == null ? 'Across won deals' : `Closes in ${Math.round(totals.avgDaysToClose)} days on average`}
        />
      </div>

      <div className="grid-main">
        <ChartCard
          title="Revenue won per month"
          table={{
            head: ['Month', 'Deals won', 'Revenue'],
            rows: data.monthly.map((m) => [fmtMonth(m.month, true), fmtNumber(m.wonCount), fmtCurrency(m.wonValue)]),
          }}
        >
          <MonthlyBar data={monthly} current={accentMonth} />
        </ChartCard>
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

      <div className="grid-2">
        <div className="card">
          <div className="card-header"><h2>Open pipeline by stage</h2></div>
          <div className="card-body"><Funnel data={data} /></div>
        </div>
        <div className="card">
          <div className="card-header"><h2>Lead sources</h2></div>
          <div className="table-wrap" style={{ marginTop: 4 }}>
            <SourcesTable data={data} />
          </div>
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

function Kpi({ label, value, sub }: { label: string; value: string; sub?: ReactNode }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value num">{value}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
    </div>
  );
}

/** Card with a Chart / Table toggle so every chart has an accessible data view. */
function ChartCard({ title, children, table }: { title: string; children: ReactNode; table: { head: string[]; rows: string[][] } }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <div className="card">
      <div className="card-header">
        <h2>{title}</h2>
        <div className="seg" role="group" aria-label={`${title} view`}>
          <button aria-pressed={view === 'chart'} onClick={() => setView('chart')}>Chart</button>
          <button aria-pressed={view === 'table'} onClick={() => setView('table')}>Table</button>
        </div>
      </div>
      <div className="card-body">
        {view === 'chart' ? (
          <div className="chart-box">{children}</div>
        ) : (
          <div className="chart-box" style={{ overflowY: 'auto' }}>
            <table className="table">
              <thead><tr>{table.head.map((h, i) => <th key={h} className={i ? 'right' : undefined}>{h}</th>)}</tr></thead>
              <tbody>
                {table.rows.map((r) => (
                  <tr key={r[0]}>{r.map((c, i) => <td key={i} className={i ? 'right num' : undefined}>{c}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

interface TooltipProps {
  active?: boolean;
  payload?: readonly { value?: unknown; payload?: { month?: string } }[];
  format: (n: number) => string;
}

function ChartTooltip({ active, payload, format }: TooltipProps) {
  if (!active || !payload?.length) return null;
  const p = payload[0];
  return (
    <div className="chart-tooltip">
      <div className="t-label">{p.payload?.month ? fmtMonth(p.payload.month, true) : ''}</div>
      <div className="num">{format(Number(p.value))}</div>
    </div>
  );
}

function MonthlyBar({
  data,
  current,
}: {
  data: (Analytics['monthly'][number] & { label: string })[];
  current?: string;
}) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="24%">
        <CartesianGrid vertical={false} stroke={GRID} />
        <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={AXIS} />
        <YAxis
          tickLine={false}
          axisLine={false}
          tick={AXIS}
          width={56}
          tickFormatter={(v: number) => fmtCompactCurrency(v)}
          allowDecimals={false}
        />
        <Tooltip cursor={{ fill: 'rgb(23 23 23 / 4%)' }} content={<ChartTooltip format={fmtCurrency} />} />
        <Bar dataKey="wonValue" radius={[4, 4, 0, 0]} maxBarSize={40} isAnimationActive={false}>
          {data.map((d) => (
            <Cell key={d.month} fill={d.month === current ? ACCENT : NEUTRAL} />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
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
