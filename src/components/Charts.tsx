import { useState, type ReactNode } from 'react';

// Shared by Analytics and Marketing.

export function Kpi({ label, value, sub }: { label: string; value: string; sub?: ReactNode }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value num">{value}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
    </div>
  );
}

/** Card with a Chart / Table toggle so every chart has an accessible data view. */
export function ChartCard({ title, children, table, legend }: { title: string; children: ReactNode; table: { head: string[]; rows: string[][] }; legend?: ReactNode }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <div className="card">
      <div className="card-header">
        <h2>{title}</h2>
        {legend}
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
