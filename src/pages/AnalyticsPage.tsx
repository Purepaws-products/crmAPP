import { useState, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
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
import { Owner, stageColor } from '../components/StageBadge.tsx';
import { ACTIVITY_ICONS, useOpenLead } from '../components/LeadDrawer.tsx';

const SERIES_1 = '#257de0'; // categorical slot 1 (blue)
const AXIS = { fill: '#5c6370', fontSize: 12 };

export function AnalyticsPage() {
  const { data, isLoading, isError } = useAnalytics();

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Analytics</h1>
          <p>How the whole pipeline is performing, across every lead and rep.</p>
        </div>
      </div>
      {isLoading && <div className="loading">Crunching numbers…</div>}
      {isError && <div className="empty">Could not load analytics. Is the API server running?</div>}
      {data && <Dashboard data={data} />}
    </>
  );
}

function Dashboard({ data }: { data: Analytics }) {
  const { totals } = data;
  const openLead = useOpenLead();
  const delta = totals.newLast30Days - totals.newPrior30Days;
  const monthly = data.monthly.map((m) => ({ ...m, label: fmtMonth(m.month) }));

  return (
    <>
      <div className="kpis">
        <Kpi
          label="Total leads"
          value={fmtNumber(totals.leads)}
          sub={
            <>
              {fmtNumber(totals.newLast30Days)} new in last 30 days{' '}
              {delta !== 0 && (
                <span className={delta > 0 ? 'up' : 'down'}>
                  ({delta > 0 ? '+' : ''}{delta} vs prior 30)
                </span>
              )}
            </>
          }
        />
        <Kpi
          label="Open pipeline"
          value={fmtCompactCurrency(totals.openPipelineValue)}
          sub={`${totals.openLeads} open deals · ${fmtCompactCurrency(totals.weightedPipelineValue)} weighted`}
        />
        <Kpi label="Revenue won" value={fmtCompactCurrency(totals.wonRevenue)} sub={`${totals.wonCount} deals closed won`} />
        <Kpi label="Win rate" value={fmtPercent(totals.winRate)} sub={`${totals.wonCount} won · ${totals.lostCount} lost`} />
        <Kpi label="Avg. deal size" value={totals.avgDealSize == null ? '–' : fmtCompactCurrency(totals.avgDealSize)} sub="Closed-won deals" />
        <Kpi
          label="Avg. time to close"
          value={totals.avgDaysToClose == null ? '–' : `${Math.round(totals.avgDaysToClose)} days`}
          sub="Created → won"
        />
      </div>

      <div className="grid-2">
        <ChartCard
          title="New leads per month"
          table={{
            head: ['Month', 'New leads'],
            rows: data.monthly.map((m) => [fmtMonth(m.month, true), fmtNumber(m.newLeads)]),
          }}
        >
          <MonthlyBar data={monthly} dataKey="newLeads" format={fmtNumber} />
        </ChartCard>
        <ChartCard
          title="Revenue won per month"
          table={{
            head: ['Month', 'Deals won', 'Revenue'],
            rows: data.monthly.map((m) => [fmtMonth(m.month, true), fmtNumber(m.wonCount), fmtCurrency(m.wonValue)]),
          }}
        >
          <MonthlyBar data={monthly} dataKey="wonValue" format={fmtCurrency} axisFormat={fmtCompactCurrency} />
        </ChartCard>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-header"><h2>Open pipeline by stage</h2></div>
          <div className="card-body"><Funnel data={data} /></div>
        </div>
        <div className="card">
          <div className="card-header"><h2>Lead sources</h2></div>
          <div className="table-wrap" style={{ marginTop: 6 }}>
            <SourcesTable data={data} />
          </div>
        </div>
      </div>

      <div className="grid-3-1">
        <div className="card">
          <div className="card-header"><h2>Team performance</h2></div>
          <div className="table-wrap" style={{ marginTop: 6 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Owner</th>
                  <th className="right">Leads</th>
                  <th className="right">Open</th>
                  <th className="right">Open value</th>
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
                    <td className="right num">{o.open}</td>
                    <td className="right num">{fmtCurrency(o.openValue)}</td>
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
                    <span className="feed-icon" aria-hidden><Icon size={14} /></span>
                    <div style={{ minWidth: 0 }}>
                      <div className="feed-text">
                        <a href={`?lead=${a.lead_id}`} onClick={(e) => { e.preventDefault(); openLead(a.lead_id); }}>
                          {a.lead_name}
                        </a>{' '}
                        <span className="muted">· {a.company}</span>
                      </div>
                      <div className="feed-text muted">{a.description}</div>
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
    <div className="card kpi">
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
  dataKey,
  format,
  axisFormat = format,
}: {
  data: (Analytics['monthly'][number] & { label: string })[];
  dataKey: 'newLeads' | 'wonValue';
  format: (n: number) => string;
  axisFormat?: (n: number) => string;
}) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="22%">
        <CartesianGrid vertical={false} stroke="#eceef2" />
        <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: '#cfd4dc' }} tick={AXIS} />
        <YAxis
          tickLine={false}
          axisLine={false}
          tick={AXIS}
          width={dataKey === 'wonValue' ? 56 : 32}
          tickFormatter={(v: number) => axisFormat(v)}
          allowDecimals={false}
        />
        <Tooltip cursor={{ fill: 'rgb(37 125 224 / 8%)' }} content={<ChartTooltip format={format} />} />
        <Bar dataKey={dataKey} fill={SERIES_1} radius={[4, 4, 0, 0]} maxBarSize={36} isAnimationActive={false} />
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
          <span className="funnel-val num">
            <strong style={{ color: 'var(--text)' }}>{fmtCompactCurrency(r.value)}</strong> · {r.count} deals
          </span>
        </div>
      ))}
      <p className="subtle" style={{ marginTop: 4 }}>
        Won: {data.byStage.find((s) => s.stage === 'won')?.count ?? 0} deals ·
        Lost: {data.byStage.find((s) => s.stage === 'lost')?.count ?? 0} deals
      </p>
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
          <th style={{ width: '28%' }}><span className="sr-only">Share</span></th>
          <th className="right">Won</th>
          <th className="right">Win rate</th>
          <th className="right">Revenue</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.source}>
            <td>{SOURCE_LABELS[r.source]}</td>
            <td className="right num">{r.leads}</td>
            <td>
              <div className="bar-track">
                <div className="bar-inline" style={{ width: `${(r.leads / max) * 100}%` }} />
              </div>
            </td>
            <td className="right num">{r.won}</td>
            <td className="right num">{fmtPercent(r.winRate)}</td>
            <td className="right num">{fmtCompactCurrency(r.wonValue)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
