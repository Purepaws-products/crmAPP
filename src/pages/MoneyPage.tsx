// Money at a glance: what can be spent, quick expense entry, this month's plan, profit rules and 30 days ahead.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Camera, Plus, TriangleAlert } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { toPaise } from '../../shared/accounts.ts';
import type { MoneyOverview, MoneyRules } from '../../shared/money.ts';
import { useAccounts, useCreateExpense, useUploadAttachment } from '../accounts-api.ts';
import { similarPayments, useMoney, useSaveRules, useSuggestRules } from '../money-api.ts';
import { Modal } from '../components/Modal.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtDate, todayISO } from '../format.ts';

const r = (p: number) => `${p < 0 ? '−' : ''}₹${Math.abs(Math.round(p / 100)).toLocaleString('en-IN')}`;

export function MoneyPage() {
  const q = useMoney();
  const [adding, setAdding] = useState(false);
  const m = q.data;
  if (!m) return <div className={q.isError ? 'empty' : 'loading'}>{q.isError ? q.error.message : 'Loading…'}</div>;
  return (
    <div className="money">
      <div className="page-header">
        <div>
          <h1>Money</h1>
          <p className="muted">As on {fmtDate(m.as_of)}, from your <Link to="/accounts">books</Link></p>
        </div>
        <button className="btn btn-primary money-add" onClick={() => setAdding(true)}><Plus aria-hidden /> Add expense</button>
      </div>

      {!!m.gaps.length && (
        <div className="card money-block money-gaps">
          <div className="card-body">
            <strong><TriangleAlert aria-hidden size={16} /> These figures may be wrong until you fix this</strong>
            <ul>{m.gaps.map((g) => <li key={g}>{g}</li>)}</ul>
          </div>
        </div>
      )}

      <Safe m={m} />

      <div className="kpis">
        <Kpi label="Cash and bank" value={r(m.cash)} sub={m.on_the_way ? `${r(m.on_the_way)} more on the way` : m.accounts.map((a) => `${a.name} ${r(a.balance)}`).join(' · ') || 'No balances yet'} />
        <Kpi label="This month" value={r(m.month.money_in - m.month.money_out)} sub={`${r(m.month.money_in)} in, ${r(m.month.money_out)} out`} />
        <Kpi label="To collect" value={r(m.to_collect.total)} sub={m.to_collect.overdue ? `${r(m.to_collect.overdue)} overdue` : 'Nothing overdue'} />
        <Kpi label="To pay" value={r(m.to_pay.total)} sub={`${r(m.to_pay.due_30)} due within 30 days`} />
      </div>

      {!!m.warnings.length && (
        <div className="card money-block">
          <div className="card-header"><h2>Needs attention</h2></div>
          <div className="card-body"><ul className="money-list">{m.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>
        </div>
      )}

      <div className="grid-2">
        <Plan m={m} />
        <Rules m={m} />
      </div>
      <Forecast m={m} />
      {adding && <QuickExpense onClose={() => setAdding(false)} />}
    </div>
  );
}

const Kpi = ({ label, value, sub }: { label: string; value: string; sub: string }) => (
  <div className="kpi"><div className="kpi-label">{label}</div><div className="kpi-value num">{value}</div><div className="kpi-sub">{sub}</div></div>
);

function Safe({ m }: { m: MoneyOverview }) {
  const s = m.safe;
  const parts: [string, number][] = [
    ['Cash and bank', m.cash], ['On the way from gateway and couriers', m.on_the_way], ['Bills due in 30 days', -s.bills],
    ['GST and TDS owed', -s.tax], ['Regular payments in 30 days', -s.regular], ['Reserve held back', -s.cushion],
  ];
  return (
    <div className="card money-block">
      <div className="card-body">
        <div className="hero-label">{s.amount >= 0 ? 'You can spend' : 'You are short by'}</div>
        <div className="money-safe num">{r(Math.abs(s.amount))}</div>
        <div className="muted">{s.amount >= 0 ? `About ${r(s.per_week)} a week for the next 30 days. New sales are not counted.` : 'Bills, tax, regular payments and the reserve add up to more than you have. New sales are not counted.'}</div>
        <details className="money-how">
          <summary>How this is worked out</summary>
          <dl>{parts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="num">{r(v)}</dd></div>)}</dl>
          {!!s.regular_items.length && <p className="muted">Regular: {s.regular_items.map((x) => `${x.name} ${r(x.amount)} on ${fmtDate(x.date)}`).join(', ')}</p>}
        </details>
      </div>
    </div>
  );
}

function Plan({ m }: { m: MoneyOverview }) {
  const p = m.plan;
  return (
    <div className="card">
      <div className="card-header"><h2>This month’s money plan</h2></div>
      <div className="card-body">
        <p className="muted">Expected sales {r(p.expected_sales)}: {p.basis}.</p>
        {p.buckets.map((b) => (
          <div key={b.key} className="money-bucket">
            <div><span>{b.label} <span className="muted">{Math.round(b.pct)}%</span></span><span className="num">{r(b.spent)} of {r(b.planned)}</span></div>
            <div className="bar-track"><div className="bar-inline" style={{ width: `${b.planned ? Math.min(100, (b.spent / b.planned) * 100) : b.spent ? 100 : 0}%`, background: b.spent > b.planned ? 'var(--red)' : undefined }} /></div>
          </div>
        ))}
        <dl className="money-keep">
          <div><dt>Left to keep</dt><dd className="num">{r(p.keep)}</dd></div>
          <div><dt>First, into the reserve</dt><dd className="num">{r(p.to_reserve)}</dd></div>
          <div><dt>Then, free for growth</dt><dd className="num">{r(p.to_growth)}</dd></div>
        </dl>
      </div>
    </div>
  );
}

const FIELDS: [keyof MoneyRules, string, string][] = [
  ['materials_pct', 'Materials and packaging, most', '% of sales'],
  ['delivery_pct', 'Delivery and payment fees, most', '% of sales'],
  ['ads_pct', 'Ads, most', '% of sales'],
  ['running_pct', 'Running costs, most', '% of sales'],
  ['profit_pct', 'Profit, at least', '% of sales'],
  ['growth_pct', 'Sales growth wanted', '% a month'],
  ['cushion_months', 'Reserve to hold', 'months of running costs'],
];
const MARK = { ok: 'On track', broken: 'Broken', unknown: 'No data' } as const;

function Rules({ m }: { m: MoneyOverview }) {
  const [edit, setEdit] = useState<Record<keyof MoneyRules, string> | null>(null);
  const [why, setWhy] = useState<string[]>([]);
  const suggest = useSuggestRules();
  const save = useSaveRules();
  const toast = useToast();
  const open = (rules: MoneyRules, reasons: string[]) => {
    setWhy(reasons);
    setEdit(Object.fromEntries(FIELDS.map(([k]) => [k, String(rules[k])])) as Record<keyof MoneyRules, string>);
  };
  const submit = () =>
    edit && save.mutate(Object.fromEntries(FIELDS.map(([k]) => [k, Number(edit[k])])) as unknown as MoneyRules, { onSuccess: () => (setEdit(null), toast('Rules saved')), onError: (e) => toast(e.message) });
  return (
    <div className="card">
      <div className="card-header"><h2>Rules for profit and growth</h2></div>
      <div className="card-body">
        <ul className="money-rules">
          {m.results.map((x) => (
            <li key={x.key}>
              <span className={`badge ${x.status === 'ok' ? 'won' : x.status === 'broken' ? 'money-bad' : 'lost'}`}>{MARK[x.status]}</span>
              <div><strong>{x.title}</strong><div className="muted">{x.detail}</div>{x.action && <div>{x.action}</div>}</div>
            </li>
          ))}
        </ul>
        <div className="toolbar">
          <button className="btn" disabled={suggest.isPending} onClick={() => suggest.mutate(undefined, { onSuccess: (s) => open(s.rules, s.reasons), onError: (e) => toast(e.message) })}>Set from my numbers</button>
          <button className="btn btn-ghost" onClick={() => open(m.rules, [])}>Edit</button>
        </div>
      </div>
      {edit && (
        <Modal title="Your rules" onClose={() => setEdit(null)} footer={<button className="btn btn-primary" disabled={save.isPending} onClick={submit}>Save rules</button>}>
          {!!why.length && <ul className="money-list muted">{why.map((w) => <li key={w}>{w}</li>)}</ul>}
          {FIELDS.map(([k, label, unit]) => (
            <label key={k} className="money-field">
              <span>{label} <span className="muted">({unit})</span></span>
              <input className="input" type="number" min="0" inputMode="decimal" value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />
            </label>
          ))}
        </Modal>
      )}
    </div>
  );
}

function Forecast({ m }: { m: MoneyOverview }) {
  const data = m.forecast.map((f) => ({ date: fmtDate(f.date).split(',')[0], usual: f.usual == null ? null : f.usual / 100, none: f.no_sales / 100 }));
  const usual = m.forecast.some((f) => f.usual != null);
  const end = m.forecast[m.forecast.length - 1];
  return (
    <div className="card money-block">
      <div className="card-header"><h2>Next 30 days</h2></div>
      <div className="card-body">
        <p>
          {end.usual != null && <>At your usual pace you would have <strong>{r(end.usual)}</strong>. </>}
          With no new sales: <strong>{r(end.no_sales)}</strong>.
          {!usual && <span className="muted"> The usual-pace line needs two weeks of cash entries.</span>}
        </p>
        <div style={{ height: 220 }}>
          <ResponsiveContainer>
            <LineChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid vertical={false} stroke="rgb(23 23 23 / 6%)" />
              <XAxis dataKey="date" tick={{ fontSize: 12, fill: '#737373' }} />
              <YAxis width={48} tick={{ fontSize: 12, fill: '#737373' }} tickFormatter={(v: number) => (Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v))} />
              <Tooltip formatter={(v) => `₹${Math.round(Number(v)).toLocaleString('en-IN')}`} />
              <ReferenceLine y={0} stroke="#b9121b" strokeDasharray="4 4" />
              {usual && <Line dataKey="usual" name="Usual pace" stroke="#b9121b" strokeWidth={2} dot={false} isAnimationActive={false} />}
              <Line dataKey="none" name="No new sales" stroke="#3f3f3f" strokeWidth={2} dot={false} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div className="chart-legend">{usual && <span><i style={{ background: '#b9121b' }} />Usual pace</span>}<span><i style={{ background: '#3f3f3f' }} />No new sales</span></div>
      </div>
    </div>
  );
}

function QuickExpense({ onClose }: { onClose: () => void }) {
  const accounts = useAccounts().data ?? [];
  const categories = accounts.filter((a) => a.type === 'expense' && !a.archived && a.subtype !== 'depreciation');
  const sources = accounts.filter((a) => !a.archived && (a.subtype === 'cash' || a.subtype === 'bank' || a.subtype === 'credit_card' || a.system_key === 'director_loan'));
  const [f, setF] = useState({ amount: '', account_id: '', paid_from_id: '', date: todayISO(), description: '' });
  const [file, setFile] = useState<File | null>(null);
  const [double, setDouble] = useState<string | null>(null);
  const create = useCreateExpense();
  const upload = useUploadAttachment();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f, v: string) => (setDouble(null), setF({ ...f, [k]: v }));
  const ready = Number(f.amount) > 0 && f.account_id && f.paid_from_id && f.date;

  const save = async () => {
    setBusy(true);
    try {
      const amount = toPaise(Number(f.amount));
      if (!double) {
        const [same] = await similarPayments(amount, f.date);
        if (same) return setDouble(`${fmtDate(same.date)}: ${same.narration}`);
      }
      const category = categories.find((a) => a.id === Number(f.account_id));
      const e = await create.mutateAsync({ date: f.date, account_id: Number(f.account_id), paid_from_id: Number(f.paid_from_id), amount, description: f.description.trim() || category?.name || 'Expense' });
      if (file) {
        // The expense is already saved: a failed photo must not make anyone enter it again.
        try {
          await upload.mutateAsync({ entity: 'expenses', id: e.id, file });
        } catch (err) {
          toast(`Expense saved, but the photo failed: ${(err as Error).message}`);
          return onClose();
        }
      }
      toast('Expense saved');
      onClose();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Add expense" onClose={onClose} footer={<button className="btn btn-primary" disabled={!ready || busy} onClick={save}>{busy ? 'Saving…' : double ? 'Save anyway' : 'Save expense'}</button>}>
      <div className="money-form">
        <label>Amount (₹)<input className="input money-amount" type="number" min="0" step="0.01" inputMode="decimal" autoFocus value={f.amount} onChange={(e) => set('amount', e.target.value)} /></label>
        <label>What for
          <select className="input" value={f.account_id} onChange={(e) => set('account_id', e.target.value)}>
            <option value="">Pick a category</option>
            {categories.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label>Paid from
          <select className="input" value={f.paid_from_id} onChange={(e) => set('paid_from_id', e.target.value)}>
            <option value="">Pick one</option>
            {sources.map((a) => <option key={a.id} value={a.id}>{a.system_key === 'director_loan' ? 'My own pocket (director’s loan)' : a.name}</option>)}
          </select>
        </label>
        <label>Date<input className="input" type="date" value={f.date} max={todayISO()} onChange={(e) => set('date', e.target.value)} /></label>
        <label>Note (optional)<input className="input" maxLength={200} value={f.description} onChange={(e) => set('description', e.target.value)} /></label>
        <label className="btn money-file"><Camera aria-hidden /> {file ? file.name : 'Add receipt photo or PDF'}<input type="file" accept="image/*,application/pdf" hidden onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
        {double && <p className="money-double" role="alert">The books already have this amount around that date ({double}). Save only if this is a second payment.</p>}
      </div>
    </Modal>
  );
}
