import { useState, type DragEvent } from 'react';
import { Link } from 'react-router-dom';
import { FileText, Upload } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { BANKS, type ImportResult, type StatementCategory, type StatementPayee, type StatementView } from '../../shared/accounts.ts';
import { useAccounts, useBanks, useCreateBank, useImportStatement, useSortPayee, useStatementView } from '../accounts-api.ts';
import { AccountSelect } from '../components/AccountSelect.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtDate, fmtMonth } from '../format.ts';

const r = (p: number) => `${p < 0 ? '-' : ''}₹${Math.round(Math.abs(p) / 100).toLocaleString('en-IN')}`;
const tip = (v: unknown) => r(Number(v) * 100);
const axis = { fontSize: 12, fill: '#737373' };
const short = (v: number) => (Math.abs(v) >= 100000 ? `${Math.round(v / 10000) / 10}L` : `${Math.round(v / 1000)}k`);
const change = (a: number, b: number | null) => (b == null ? '' : !b ? 'new' : `${a >= b ? '+' : ''}${Math.round(((a - b) / b) * 100)}%`);

export function StatementsTab() {
  const banks = useBanks();
  const [bankId, setBankId] = useState<number | null>(null);
  const [month, setMonth] = useState<string | null>(null);
  const id = bankId ?? banks.data?.[0]?.id ?? null;
  const view = useStatementView(id, month).data;
  if (!banks.data) return <div className="loading">Loading…</div>;
  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-header">
          <h2>Upload a bank statement</h2>
          {banks.data.length > 1 && (
            <select className="input" style={{ width: 'auto' }} aria-label="Bank account" value={id ?? ''} onChange={(e) => (setBankId(Number(e.target.value)), setMonth(null))}>
              {banks.data.map((b) => <option key={b.id} value={b.id}>{b.name}{b.number_last4 ? ` ··${b.number_last4}` : ''}</option>)}
            </select>
          )}
        </div>
        <UploadBox bankId={id} onDone={(bank) => (setBankId(bank), setMonth(null))} />
        {view?.due && <div className="card-body" style={{ paddingTop: 0 }}><strong>{fmtMonth(view.due, true)} isn't complete yet.</strong> Upload that month's statement to finish it.</div>}
      </div>
      {id != null && view?.detail && <Analysis bankId={id} view={view} onMonth={setMonth} />}
    </>
  );
}

function UploadBox({ bankId, onDone }: { bankId: number | null; onDone: (bankId: number) => void }) {
  const createBank = useCreateBank();
  const imp = useImportStatement();
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [bank, setBank] = useState('hdfc');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState('');
  const busy = imp.isPending || createBank.isPending;
  const pick = (f: File | undefined) => f && (setFile(f), setError(''), setResult(null));

  const upload = async () => {
    if (!file) return;
    setError('');
    try {
      // First upload: set up the bank account from the file. HDFC names files "Acct Statement_1234_…".
      const target = bankId ?? (await createBank.mutateAsync({
        name: `${BANKS.find((b) => b.id === bank)?.name ?? 'Bank'} account`, bank, number_last4: file.name.match(/_(\d{4})_/)?.[1] ?? null,
      })).id;
      setResult(await imp.mutateAsync({ bankId: target, file, password: password || undefined }));
      setFile(null);
      setPassword('');
      onDone(target);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload failed');
    }
  };

  return (
    <div className="card-body" onDragOver={(e: DragEvent) => e.preventDefault()} onDrop={(e: DragEvent) => (e.preventDefault(), pick(e.dataTransfer.files[0]))}>
      <form style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }} onSubmit={(e) => (e.preventDefault(), void upload())}>
        <label className="btn" style={{ maxWidth: '100%' }}>
          <FileText aria-hidden /> <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{file ? file.name : 'Choose PDF or CSV'}</span>
          <input type="file" hidden accept=".pdf,.csv,.txt,application/pdf,text/csv" disabled={busy} onChange={(e) => (pick(e.target.files?.[0]), (e.target.value = ''))} />
        </label>
        {bankId == null && (
          <label className="field" style={{ margin: 0 }}>
            <span className="field-label">Bank</span>
            <select className="input" value={bank} onChange={(e) => setBank(e.target.value)}>{BANKS.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
          </label>
        )}
        <label className="field" style={{ margin: 0 }}>
          <span className="field-label">PDF password (if it has one)</span>
          <input className="input" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Used once, never saved" />
        </label>
        <button className="btn btn-primary" disabled={!file || busy}><Upload aria-hidden /> {busy ? 'Reading…' : 'Upload'}</button>
      </form>
      {error && <p className="form-error" role="alert" style={{ margin: '12px 0 0' }}>{error}</p>}
      {result && (
        <p style={{ margin: '12px 0 0' }}>
          Read {fmtDate(result.period_from)} to {fmtDate(result.period_to)}: {result.added} new transactions{result.duplicates ? `, ${result.duplicates} already here` : ''}.
          {result.balance_breaks > 0 && <span className="field-error"> {result.balance_breaks} lines don't follow the running balance. Check them against the statement.</span>}
        </p>
      )}
      {!result && !error && <p className="muted" style={{ margin: '12px 0 0' }}>Overlapping statements are fine: transactions already here are skipped.</p>}
    </div>
  );
}

function Analysis({ bankId, view, onMonth }: { bankId: number; view: StatementView; onMonth: (m: string) => void }) {
  const d = view.detail!;
  const years = new Set(view.months.map((m) => m.month.slice(0, 4))).size > 1;
  const bars = view.months.map((m) => ({ month: `${fmtMonth(m.month)}${years ? ` ${m.month.slice(2, 4)}` : ''}`, 'Money in': Math.round(m.money_in / 100), 'Money out': Math.round(m.money_out / 100) }));
  const title = view.month === 'all' ? `${fmtDate(d.from)} to ${fmtDate(d.to)}` : fmtMonth(view.month!, true);
  const vs = (a: number, b: number | undefined) => (b ? `${change(a, b)} vs ${d.previous_label}` : `${d.count} transactions in all`);
  const gaps = view.months.filter((m) => m.gap);
  return (
    <>
      {gaps.length > 0 && (
        <p className="form-error">Some transactions before {gaps.map((m) => fmtMonth(m.month, true)).join(', ')} are missing: the balance doesn't carry over from the month before. Upload the statement for that gap.</p>
      )}
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card">
          <div className="card-header"><h2>Money in and out</h2></div>
          <div style={{ height: Math.max(300, view.months.length * 37 + 40), padding: 8 }}>
            <ResponsiveContainer>
              <BarChart data={bars}>
                <CartesianGrid vertical={false} stroke="rgb(23 23 23 / 6%)" />
                <XAxis dataKey="month" tick={axis} />
                <YAxis tick={axis} tickFormatter={short} />
                <Tooltip formatter={tip} />
                <Legend />
                <Bar isAnimationActive={false} dataKey="Money in" fill="#3f3f3f" />
                <Bar isAnimationActive={false} dataKey="Money out" fill="#b9121b" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
        <div className="card">
          <div className="card-header">
            <h2>Pick a month</h2>
            <div className="seg"><button aria-pressed={view.month === 'all'} onClick={() => onMonth('all')}>All months</button></div>
          </div>
          <table className="table table-click">
            <thead><tr><th>Month</th><th className="num">In</th><th className="num">Out</th><th className="num">Closing balance</th></tr></thead>
            <tbody>
              {[...view.months].reverse().map((m) => (
                <tr key={m.month} className={view.month === m.month ? 'row-selected' : undefined} onClick={() => onMonth(m.month)}>
                  <td><button className="link-btn" aria-pressed={view.month === m.month}>{fmtMonth(m.month, true)}</button>{!m.complete && <span className="muted"> so far</span>}</td>
                  <td className="num">{r(m.money_in)}</td><td className="num">{r(m.money_out)}</td><td className="num">{m.closing == null ? '–' : r(m.closing)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <h2 style={{ margin: '24px 0 12px' }}>{title}</h2>
      <div className="kpis">
        <Kpi label="Money in" value={r(d.money_in)} sub={vs(d.money_in, d.previous?.money_in)} />
        <Kpi label="Money out" value={r(d.money_out)} sub={vs(d.money_out, d.previous?.money_out)} />
        <Kpi label="Closing balance" value={d.closing == null ? '–' : r(d.closing)} sub={d.opening == null ? '' : `Opened at ${r(d.opening)}`} />
        <Kpi label="Lowest balance" value={d.lowest ? r(d.lowest.balance) : '–'} sub={d.lowest ? fmtDate(d.lowest.date) : ''} />
      </div>
      <div className="grid-2">
        <div className="card">
          <div className="card-header"><h2>In short</h2></div>
          <div className="card-body">
            {d.summary.map((s) => <p key={s} style={{ margin: '0 0 8px' }}>{s}</p>)}
            <p className="muted" style={{ margin: 0 }}>Money in is everything the bank received, including your own transfers. It isn't the same as sales.</p>
          </div>
        </div>
        <div className="card">
          <div className="card-header"><h2>Balance by day</h2></div>
          <div style={{ height: 220, padding: 8 }}>
            <ResponsiveContainer>
              <LineChart data={d.daily.map((x) => ({ date: fmtDate(x.date), Balance: Math.round(x.balance / 100) }))}>
                <CartesianGrid vertical={false} stroke="rgb(23 23 23 / 6%)" />
                <XAxis dataKey="date" tick={axis} minTickGap={40} />
                <YAxis tick={axis} tickFormatter={short} />
                <Tooltip formatter={tip} />
                <Line isAnimationActive={false} dataKey="Balance" stroke="#b9121b" strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
      {d.unsorted.length > 0 && <Unsorted bankId={bankId} list={d.unsorted} />}
      <div className="grid-2">
        <Categories title="Where money went" rows={d.out_categories} total={d.money_out} prev={d.previous_label} />
        <Categories title="Where money came from" rows={d.in_categories} total={d.money_in} prev={d.previous_label} />
      </div>
      <div className="grid-2">
        <Payees title="Most paid to" rows={d.paid} />
        <Payees title="Most received from" rows={d.received} />
      </div>
      <div className="card">
        <div className="card-header"><h2>Largest transactions</h2><Link to="/accounts?tab=bank">See every transaction</Link></div>
        <table className="table">
          <thead><tr><th>Date</th><th>Name</th><th>Category</th><th className="num">Out</th><th className="num">In</th></tr></thead>
          <tbody>{d.largest.map((l) => (
            <tr key={l.id}>
              <td className="nowrap">{fmtDate(l.date)}</td><td>{l.name}</td><td className={l.category ? undefined : 'muted'}>{l.category ?? 'Not sorted yet'}</td>
              <td className="num">{l.debit ? r(l.debit) : ''}</td><td className="num">{l.credit ? r(l.credit) : ''}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </>
  );
}

const Kpi = ({ label, value, sub }: { label: string; value: string; sub: string }) => (
  <div className="kpi"><div className="kpi-label">{label}</div><div className="kpi-value num">{value}</div><div className="kpi-sub">{sub}</div></div>
);

function Unsorted({ bankId, list }: { bankId: number; list: StatementPayee[] }) {
  const accounts = useAccounts().data ?? [];
  const own = useBanks().data?.find((b) => b.id === bankId)?.account_id;
  const sort = useSortPayee();
  const toast = useToast();
  const [show, setShow] = useState(8);
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header"><h2>Sort these names</h2><span className="muted">Pick a category once. It applies to every month and to future statements.</span></div>
      <table className="table">
        <thead><tr><th>Name</th><th className="num">Amount</th><th className="num">Times</th><th>Category</th></tr></thead>
        <tbody>
          {list.slice(0, show).map((p) => (
            <tr key={p.direction + p.name}>
              <td className="cell-strong">{p.name}<div className="muted">{p.direction === 'debit' ? 'Paid to' : 'Received from'}</div></td>
              <td className="num">{r(p.amount)}</td><td className="num">{p.count}</td>
              <td>
                <AccountSelect value="" accounts={accounts} exclude={own} placeholder="Choose…" onChange={(v) => v && sort.mutate(
                  { bankId, name: p.name, direction: p.direction, account_id: Number(v) },
                  { onSuccess: (x) => toast(`${p.name}: ${x.updated} transaction${x.updated === 1 ? '' : 's'} sorted`), onError: (e) => toast(e.message) },
                )} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.length > show && <div className="card-foot"><button className="link-btn" onClick={() => setShow(show + 25)}>Show more ({list.length - show} left)</button></div>}
    </div>
  );
}

function Categories({ title, rows, total, prev }: { title: string; rows: StatementCategory[]; total: number; prev: string | null }) {
  return (
    <div className="card">
      <div className="card-header"><h2>{title}</h2></div>
      <table className="table">
        <thead><tr><th>Category</th><th className="num">Amount</th><th className="num">Share</th>{prev && <th className="num" title={`Against ${prev}`}>Change</th>}</tr></thead>
        <tbody>{rows.map((c) => (
          <tr key={c.account_id ?? 0}>
            <td className={c.account_id == null ? 'muted' : undefined}>{c.name}</td><td className="num">{r(c.amount)}</td><td className="num">{Math.round((c.amount / total) * 100)}%</td>
            {prev && <td className="num">{change(c.amount, c.previous)}</td>}
          </tr>
        ))}</tbody>
      </table>
      {!rows.length && <div className="card-body muted">Nothing in this period.</div>}
    </div>
  );
}

function Payees({ title, rows }: { title: string; rows: StatementPayee[] }) {
  return (
    <div className="card">
      <div className="card-header"><h2>{title}</h2></div>
      <table className="table">
        <thead><tr><th>Name</th><th>Category</th><th className="num">Times</th><th className="num">Amount</th></tr></thead>
        <tbody>{rows.map((p) => <tr key={p.name}><td>{p.name}</td><td className="muted">{p.category ?? 'Not sorted yet'}</td><td className="num">{p.count}</td><td className="num">{r(p.amount)}</td></tr>)}</tbody>
      </table>
      {!rows.length && <div className="card-body muted">Nothing in this period.</div>}
    </div>
  );
}
