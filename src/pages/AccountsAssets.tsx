import { useState } from 'react';
import { financialYear, toPaise, WDV_RATES } from '../../shared/accounts.ts';
import { useAccounts, useAssets, useBudgetFromLastYear, useBudgets, useCreateAsset, useDepreciation, usePostDepreciation, useSetBudgets } from '../accounts-api.ts';
import { AccountSelect } from '../components/AccountSelect.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtDate } from '../format.ts';

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const r = (p: number) => inr.format(Math.round(p / 100));
const today = () => new Date().toISOString().slice(0, 10);
const MON = ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar'];

export function AssetsTab() {
  return <><Assets /><Budgets /></>;
}

function Assets() {
  const assets = useAssets().data ?? [];
  const accounts = useAccounts().data ?? [];
  const create = useCreateAsset();
  const toast = useToast();
  const [fy, setFy] = useState(financialYear(today()).from);
  const dep = useDepreciation(fy).data ?? [];
  const post = usePostDepreciation();
  const [f, setF] = useState({ name: '', account_id: '', purchase_date: today(), put_to_use: '', cost: '', method: 'wdv' as 'wdv' | 'slm', rate: '', paid_from_id: '' });
  const fixedAccounts = accounts.filter((a) => a.subtype === 'fixed_asset');
  const code = accounts.find((a) => String(a.id) === f.account_id)?.code ?? '';
  const submit = () =>
    create.mutate(
      { name: f.name, account_id: Number(f.account_id), purchase_date: f.purchase_date, put_to_use: f.put_to_use || null, cost: toPaise(Number(f.cost)), method: f.method, rate: Number(f.rate || WDV_RATES[code] || 0), paid_from_id: f.paid_from_id ? Number(f.paid_from_id) : null },
      { onSuccess: () => (toast('Asset added'), setF({ ...f, name: '', cost: '' })), onError: (e) => toast(e.message) },
    );
  const unposted = dep.filter((d) => !d.posted && d.amount > 0);
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header"><h2>Fixed assets</h2><span className="muted">Income-tax WDV rates by block; half rate when used under 180 days in the year. Confirm rates with your CA.</span></div>
      <div className="card-body form-grid">
        <label className="field"><span className="field-label">Asset</span><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Dehydrator" /></label>
        <label className="field"><span className="field-label">Block</span><AccountSelect value={f.account_id} onChange={(v) => setF({ ...f, account_id: v })} accounts={fixedAccounts} /></label>
        <label className="field"><span className="field-label">Bought on</span><input className="input" type="date" value={f.purchase_date} onChange={(e) => setF({ ...f, purchase_date: e.target.value })} /></label>
        <label className="field"><span className="field-label">Put to use (if later)</span><input className="input" type="date" value={f.put_to_use} onChange={(e) => setF({ ...f, put_to_use: e.target.value })} /></label>
        <label className="field"><span className="field-label">Cost ₹ (incl. GST)</span><input className="input num" inputMode="decimal" value={f.cost} onChange={(e) => setF({ ...f, cost: e.target.value })} /></label>
        <label className="field"><span className="field-label">Method</span>
          <select className="input" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value as 'wdv' | 'slm' })}><option value="wdv">Written-down value</option><option value="slm">Straight line</option></select></label>
        <label className="field"><span className="field-label">{f.method === 'wdv' ? 'Rate %' : 'Life (years)'}</span><input className="input num" value={f.rate} placeholder={f.method === 'wdv' ? String(WDV_RATES[code] ?? '') : '10'} onChange={(e) => setF({ ...f, rate: e.target.value })} /></label>
        <label className="field"><span className="field-label">Paid from (blank if already booked)</span><AccountSelect value={f.paid_from_id} onChange={(v) => setF({ ...f, paid_from_id: v })} accounts={accounts.filter((a) => ['bank', 'cash', 'payable', 'loan', 'equity'].includes(a.subtype))} placeholder="Already in the books" /></label>
        <button className="btn btn-primary" disabled={!f.name || !f.account_id || !f.cost || create.isPending} onClick={submit}>Add asset</button>
      </div>
      <table className="table">
        <thead><tr><th>Asset</th><th>Block</th><th>In use from</th><th className="num">Cost</th><th className="num">Depreciated</th><th className="num">Book value</th></tr></thead>
        <tbody>
          {assets.map((a) => (
            <tr key={a.id}><td>{a.name}</td><td>{a.account_name}</td><td>{fmtDate(a.put_to_use)}</td><td className="num">{r(a.cost)}</td><td className="num">{r(a.accumulated)}</td><td className="num">{r(a.book_value)}</td></tr>
          ))}
        </tbody>
      </table>
      <div className="card-body header-actions">
        <strong>Depreciation for</strong>
        <select className="input" value={fy} onChange={(e) => setFy(e.target.value)}>
          {[0, 1, 2].map((k) => { const y = financialYear(`${Number(financialYear(today()).from.slice(0, 4)) - k}-06-01`); return <option key={y.from} value={y.from}>{y.label}</option>; })}
        </select>
        <span className="muted">{dep.map((d) => `${d.name}: ₹${r(d.amount)}${d.half_year ? ' (half)' : ''}${d.posted ? ' ✓' : ''}`).join(' · ') || 'No assets'}</span>
        <button className="btn btn-sm btn-primary" disabled={!unposted.length} onClick={() => post.mutate(fy, { onSuccess: (x) => toast(`${x.posted} depreciation entries posted on 31 March`), onError: (e) => toast(e.message) })}>Post depreciation</button>
      </div>
    </div>
  );
}

function Budgets() {
  const [fy, setFy] = useState(financialYear(today()).from);
  const rows = useBudgets(fy).data ?? [];
  const save = useSetBudgets();
  const fill = useBudgetFromLastYear();
  const toast = useToast();
  const [edits, setEdits] = useState<Record<string, string>>({});
  const key = (a: number, m: string) => `${a}|${m}`;
  const saveAll = () =>
    save.mutate(Object.entries(edits).map(([k, v]) => { const [a, m] = k.split('|'); return { account_id: Number(a), month: m, amount: toPaise(Number(v) || 0) }; }), {
      onSuccess: () => (setEdits({}), toast('Budget saved')),
    });
  return (
    <div className="card">
      <div className="card-header">
        <h2>Budget vs actual</h2>
        <div className="header-actions">
          <select className="input" value={fy} onChange={(e) => (setFy(e.target.value), setEdits({}))}>
            {[1, 0, -1].map((k) => { const y = financialYear(`${Number(financialYear(today()).from.slice(0, 4)) + k}-06-01`); return <option key={y.from} value={y.from}>{y.label}</option>; })}
          </select>
          <button className="btn btn-sm" onClick={() => { const u = window.prompt('Fill from last year with what % increase?', '10'); if (u != null) fill.mutate({ fy, uplift: Number(u) || 0 }, { onSuccess: () => toast('Filled from last year') }); }}>Fill from last year</button>
          <button className="btn btn-sm btn-primary" disabled={!Object.keys(edits).length} onClick={saveAll}>Save</button>
        </div>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="table">
          <thead><tr><th>Account</th>{MON.map((m) => <th key={m} className="num">{m}</th>)}<th className="num">Budget</th><th className="num">Actual</th><th className="num">Variance</th></tr></thead>
          <tbody>
            {rows.map((row) => {
              const b = row.budget.reduce((s, v) => s + v, 0);
              const a = row.actual.reduce((s, v) => s + v, 0);
              const bad = row.type === 'expense' ? a > b : a < b;
              return (
                <tr key={row.account_id}>
                  <td className="nowrap">{row.code} {row.name}</td>
                  {row.months.map((m, i) => (
                    <td key={m} className="num" title={`Actual ₹${r(row.actual[i])}`}>
                      <input className="input num" style={{ width: 80 }} value={edits[key(row.account_id, m)] ?? (row.budget[i] ? String(row.budget[i] / 100) : '')}
                        placeholder={row.actual[i] ? r(row.actual[i]) : ''} onChange={(e) => setEdits({ ...edits, [key(row.account_id, m)]: e.target.value })} />
                    </td>
                  ))}
                  <td className="num">{r(b)}</td><td className="num">{r(a)}</td>
                  <td className={`num${b && bad ? ' field-error' : ''}`}>{b ? r(a - b) : '–'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="card-body muted">Grey figures in empty cells are actuals. Accounts show here once they have a budget or any activity.</div>
    </div>
  );
}
