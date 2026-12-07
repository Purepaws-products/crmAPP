import { useState } from 'react';
import { CheckCircle2, AlertTriangle } from 'lucide-react';
import { financialYear, type Report } from '../../shared/accounts.ts';
import { caPacketUrl, exportUrl, useReport } from '../accounts-api.ts';
import { Download } from 'lucide-react';

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
/** Whole rupees, negatives in brackets (accounting style). */
const fmt = (p: number) => (p === 0 ? '–' : p < 0 ? `(${inr.format(Math.round(-p / 100))})` : inr.format(Math.round(p / 100)));
const iso = (d: Date) => d.toISOString().slice(0, 10);

function presets() {
  const t = new Date();
  const today = iso(t);
  const fy = financialYear(today);
  const lastFy = financialYear(`${Number(fy.from.slice(0, 4)) - 1}-06-01`);
  const m0 = iso(new Date(Date.UTC(t.getFullYear(), t.getMonth(), 1)));
  const lm0 = iso(new Date(Date.UTC(t.getFullYear(), t.getMonth() - 1, 1)));
  const lm1 = iso(new Date(Date.UTC(t.getFullYear(), t.getMonth(), 0)));
  return {
    this_month: { label: 'This month', from: m0, to: today },
    last_month: { label: 'Last month', from: lm0, to: lm1 },
    this_fy: { label: fy.label, from: fy.from, to: fy.to },
    last_fy: { label: lastFy.label, from: lastFy.from, to: lastFy.to },
  } as Record<string, { label: string; from: string; to: string }>;
}

const KINDS = [['pl', 'Profit & loss'], ['bs', 'Balance sheet'], ['cf', 'Cash flow'], ['tb', 'Trial balance']] as const;
const GRAIN_LABEL: Record<string, string> = { total: 'Total', week: 'Weekly', month: 'Monthly', quarter: 'Quarterly', year: 'Yearly' };

export function ReportsTab() {
  const p = presets();
  const [kind, setKind] = useState<'pl' | 'bs' | 'cf' | 'tb'>('pl');
  const [preset, setPreset] = useState('this_fy');
  const [range, setRange] = useState(p.this_fy);
  const [grain, setGrain] = useState('month');
  const report = useReport(kind, range.from, range.to, grain);
  return (
    <div className="card">
      <div className="card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="seg" role="group" aria-label="Report">
          {KINDS.map(([k, l]) => <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{l}</button>)}
        </div>
        <div className="header-actions">
          <select className="input" value={preset} onChange={(e) => { setPreset(e.target.value); if (p[e.target.value]) setRange(p[e.target.value]); }}>
            {Object.entries(p).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
            <option value="custom">Custom dates</option>
          </select>
          {preset === 'custom' && (
            <>
              <input className="input" type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
              <input className="input" type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} />
            </>
          )}
          <a className="btn btn-sm" href={exportUrl(kind, 'xlsx', range.from, range.to, grain)}><Download aria-hidden /> XLSX</a>
          <a className="btn btn-sm" href={exportUrl(kind, 'pdf', range.from, range.to, grain)}><Download aria-hidden /> PDF</a>
          <a className="btn btn-sm btn-primary" href={caPacketUrl(range.from)} title="Workbook of every schedule, PDF statements, bank statements and receipts for the financial year"><Download aria-hidden /> CA year-end packet</a>
          <select className="input" value={grain} onChange={(e) => setGrain(e.target.value)}>
            {Object.entries(GRAIN_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </div>
      </div>
      {report.error && <div className="card-body"><p className="form-error">{report.error.message}</p></div>}
      {report.data && <ReportTable r={report.data} />}
    </div>
  );
}

export function ReportTable({ r }: { r: Report }) {
  const multi = r.columns.length > 1;
  const isBs = r.title === 'Balance sheet';
  return (
    <>
      <div className="card-body">
        <h2 style={{ margin: 0 }}>{r.title}</h2>
        <p className="muted" style={{ margin: 0 }}>{r.subtitle} · amounts in ₹</p>
        {r.checks.map((c) => (
          <p key={c.message} className={c.ok ? 'muted' : 'field-error'} style={{ margin: '4px 0 0' }}>
            {c.ok ? <CheckCircle2 aria-hidden size={14} /> : <AlertTriangle aria-hidden size={14} />} {c.message}
          </p>
        ))}
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th />
              {r.columns.map((c) => <th key={c.key} className="num nowrap">{c.label}</th>)}
              {multi && !isBs && <th className="num">Total</th>}
            </tr>
          </thead>
          <tbody>
            {r.rows.map((row, i) =>
              row.kind === 'heading' ? (
                <tr key={i} className="row-muted"><td colSpan={r.columns.length + 2}><strong>{row.label}</strong></td></tr>
              ) : (
                <tr key={i} style={row.kind === 'total' ? { borderTop: '2px solid var(--line)' } : undefined}>
                  <td style={{ paddingLeft: row.kind === 'account' ? 24 : undefined }}>
                    {row.kind === 'account' ? row.label : <strong>{row.label}</strong>}
                  </td>
                  {row.values.map((v, k) => <td key={k} className="num">{row.kind === 'account' ? fmt(v) : <strong>{fmt(v)}</strong>}</td>)}
                  {multi && !isBs && <td className="num"><strong>{fmt(row.total)}</strong></td>}
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
