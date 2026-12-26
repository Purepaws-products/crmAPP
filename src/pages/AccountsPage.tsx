import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plus, RefreshCw, RotateCcw, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { ACCOUNT_SUBTYPES, ACCOUNT_TYPES, financialYear, toPaise, type AccountSubtype, type AccountType } from '../../shared/accounts.ts';
import {
  useAccounts,
  useAutopost,
  useAutopostFrom,
  useSetAutopostFrom,
  useAccSettings,
  useAudit,
  useCreateAccount,
  useJournals,
  useLedger,
  usePostJournal,
  useReverseJournal,
  useSetLock,
  useSetOpening,
  useTrialBalance,
  useUpdateAccount,
} from '../accounts-api.ts';
import { Modal } from '../components/Modal.tsx';
import { BankTab, ReconTab, RulesTab } from './AccountsBank.tsx';
import { ReportsTab } from './AccountsReports.tsx';
import { DocsTab } from './AccountsDocs.tsx';
import { ShopsTab } from '../components/BusinessCards.tsx';
import { AssetsTab } from './AccountsAssets.tsx';
import { TaxTab } from './AccountsTax.tsx';
import { StatementsTab } from './AccountsStatements.tsx';
import { InsightsTab } from './AccountsInsights.tsx';
import { AccountSelect } from '../components/AccountSelect.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtDate } from '../format.ts';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (paise: number) => inr.format(paise / 100);
const amt = (paise: number) => (paise ? money(paise) : '');
const today = () => new Date().toISOString().slice(0, 10);
const TYPE_LABEL: Record<AccountType, string> = { asset: 'Assets', liability: 'Liabilities', equity: 'Equity', income: 'Income', expense: 'Expenses' };
const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong');

const TABS = [
  ['statements', 'Monthly statement'],
  ['insights', 'Insights'],
  ['reports', 'Reports'],
  ['docs', 'Sales & bills'],
  ['shops', 'Shops (B2B)'],
  ['tax', 'GST & TDS'],
  ['assets', 'Assets & budgets'],
  ['tb', 'Trial balance'],
  ['bank', 'Bank'],
  ['recon', 'Reconcile'],
  ['rules', 'Rules'],
  ['journals', 'Journals'],
  ['chart', 'Chart of accounts'],
  ['setup', 'Opening & lock'],
  ['audit', 'Audit trail'],
] as const;

export function AccountsPage() {
  const settings = useAccSettings().data;
  const sync = useAutopost();
  const toast = useToast();
  const runSync = (quiet: boolean) =>
    sync.mutate(undefined, {
      onSuccess: (r) => !r.from ? !quiet && toast('Set the books start date first (Opening & lock tab)') : (!quiet || r.orders || r.purchases || r.errors.length) && toast(r.errors.length ? `Booked ${r.orders} orders, ${r.purchases} purchases; ${r.errors.length} problems: ${r.errors[0]}` : `Booked ${r.orders} orders and ${r.purchases} purchases${r.reversed ? `, updated ${r.reversed}` : ''}`),
      onError: (e) => toast(e.message),
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => runSync(true), []);
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') ?? 'statements';
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Accounts</h1>
          <p className="muted">
            Double-entry books · {financialYear(today()).label} · GST composition scheme
            {settings?.lock_date && <> · locked up to {fmtDate(settings.lock_date)}</>}
          </p>
        </div>
        <div className="header-actions">
          <button className="btn btn-sm" disabled={sync.isPending} onClick={() => runSync(false)} title="Book new orders and purchases"><RefreshCw aria-hidden /> {sync.isPending ? 'Syncing…' : 'Sync orders & purchases'}</button>
          <div className="seg" role="group" aria-label="Section" style={{ flexWrap: 'wrap', whiteSpace: 'nowrap' }}>
            {TABS.map(([k, label]) => (
              <button key={k} aria-pressed={tab === k} onClick={() => setParams({ tab: k })}>{label}</button>
            ))}
          </div>
        </div>
      </div>
      {tab === 'statements' && <StatementsTab />}
      {tab === 'insights' && <InsightsTab />}
      {tab === 'reports' && <ReportsTab />}
      {tab === 'docs' && <DocsTab />}
      {tab === 'shops' && <ShopsTab />}
      {tab === 'tax' && <TaxTab />}
      {tab === 'assets' && <AssetsTab />}
      {tab === 'tb' && <TrialBalanceTab />}
      {tab === 'bank' && <BankTab />}
      {tab === 'recon' && <ReconTab />}
      {tab === 'rules' && <RulesTab />}
      {tab === 'journals' && <JournalsTab />}
      {tab === 'chart' && <ChartTab />}
      {tab === 'setup' && <SetupTab />}
      {tab === 'audit' && <AuditTab />}
    </>
  );
}

// ---------- trial balance ----------

function TrialBalanceTab() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState(today());
  const [ledgerId, setLedgerId] = useState<number | null>(null);
  const tb = useTrialBalance(from || null, to || null);
  const rows = tb.data ?? [];
  const dr = rows.reduce((s, r) => s + Math.max(r.balance, 0), 0);
  const cr = rows.reduce((s, r) => s + Math.max(-r.balance, 0), 0);
  return (
    <div className="card">
      <div className="card-header">
        <h2>Trial balance</h2>
        <div className="header-actions">
          <label className="muted">From <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="muted">To <input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
      </div>
      {!rows.length ? (
        <div className="card-body"><p className="muted">No entries yet. Set opening balances or post a journal to begin.</p></div>
      ) : (
        <table className="table table-click">
          <thead><tr><th>Code</th><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
          <tbody>
            {ACCOUNT_TYPES.map((t) => {
              const group = rows.filter((r) => r.type === t && r.balance !== 0);
              if (!group.length) return null;
              return [
                <tr key={t} className="row-muted"><td colSpan={4}><strong>{TYPE_LABEL[t]}</strong></td></tr>,
                ...group.map((r) => (
                  <tr key={r.account_id} onClick={() => setLedgerId(r.account_id)}>
                    <td>{r.code}</td><td>{r.name}</td>
                    <td className="num">{amt(Math.max(r.balance, 0))}</td><td className="num">{amt(Math.max(-r.balance, 0))}</td>
                  </tr>
                )),
              ];
            })}
            <tr><td /><td><strong>Total</strong></td><td className="num"><strong>{money(dr)}</strong></td><td className="num"><strong>{money(cr)}</strong></td></tr>
          </tbody>
        </table>
      )}
      {ledgerId != null && <LedgerModal id={ledgerId} to={to || today()} onClose={() => setLedgerId(null)} />}
    </div>
  );
}

function LedgerModal({ id, to, onClose }: { id: number; to: string; onClose: () => void }) {
  const [from, setFrom] = useState(financialYear(to).from);
  const l = useLedger(id, from, to).data;
  return (
    <Modal title={l ? `${l.account.code} ${l.account.name}` : 'Ledger'} onClose={onClose}>
      <label className="muted">From <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      {l && (
        <table className="table" style={{ marginTop: 12 }}>
          <thead><tr><th>Date</th><th>Narration</th><th className="num">Debit</th><th className="num">Credit</th><th className="num">Balance</th></tr></thead>
          <tbody>
            <tr className="row-muted"><td>{fmtDate(from)}</td><td>Opening balance</td><td /><td /><td className="num">{drcr(l.opening)}</td></tr>
            {l.entries.map((e, i) => (
              <tr key={i}>
                <td className="nowrap">{fmtDate(e.date)}</td><td>#{e.journal_id} {e.narration}{e.memo ? ` · ${e.memo}` : ''}</td>
                <td className="num">{amt(e.debit)}</td><td className="num">{amt(e.credit)}</td><td className="num">{drcr(e.running)}</td>
              </tr>
            ))}
            <tr><td /><td><strong>Closing balance</strong></td><td /><td /><td className="num"><strong>{drcr(l.closing)}</strong></td></tr>
          </tbody>
        </table>
      )}
    </Modal>
  );
}
const drcr = (b: number) => (b === 0 ? money(0) : `${money(Math.abs(b))} ${b > 0 ? 'Dr' : 'Cr'}`);

// ---------- journals ----------

function JournalsTab() {
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [creating, setCreating] = useState(false);
  const list = useJournals({ q, offset }).data;
  const reverse = useReverseJournal();
  const toast = useToast();
  const onReverse = (id: number) => {
    const reason = window.prompt('Reason for reversing this journal?');
    if (reason == null) return;
    reverse.mutate({ id, reason, date: today() }, { onSuccess: () => toast('Reversal posted'), onError: (e) => toast(errText(e)) });
  };
  return (
    <div className="card">
      <div className="card-header">
        <h2>Journals</h2>
        <div className="header-actions">
          <input className="input" placeholder="Search narration" value={q} onChange={(e) => (setQ(e.target.value), setOffset(0))} />
          <button className="btn btn-primary btn-sm" onClick={() => setCreating(true)}><Plus aria-hidden /> New journal</button>
        </div>
      </div>
      <table className="table">
        <thead><tr><th>#</th><th>Date</th><th>Narration</th><th>Lines</th><th className="num">Amount</th><th /></tr></thead>
        <tbody>
          {list?.journals.map((j) => (
            <tr key={j.id} className={j.reversed_by_id || j.reverses_id ? 'row-muted' : undefined}>
              <td>{j.id}</td>
              <td className="nowrap">{fmtDate(j.date)}</td>
              <td>{j.narration}<div className="muted">{j.source}{j.reversed_by_id ? ` · reversed by #${j.reversed_by_id}` : ''}</div></td>
              <td>{j.lines.map((l) => <div key={l.id}>{l.debit ? 'Dr' : 'Cr'} {l.account_name} {money(l.debit || l.credit)}</div>)}</td>
              <td className="num">{money(j.total)}</td>
              <td>{!j.reversed_by_id && !j.reverses_id && <button className="icon-btn" title="Reverse" onClick={() => onReverse(j.id)}><RotateCcw aria-hidden /></button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {list && list.total > 50 && (
        <div className="card-foot pager">
          <button className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Newer</button>
          <span className="muted">{offset + 1}–{Math.min(offset + 50, list.total)} of {list.total}</span>
          <button className="btn btn-sm" disabled={offset + 50 >= list.total} onClick={() => setOffset(offset + 50)}>Older</button>
        </div>
      )}
      {creating && <JournalForm onClose={() => setCreating(false)} />}
    </div>
  );
}

type DraftLine = { account_id: string; debit: string; credit: string; memo: string };
const blank = (): DraftLine => ({ account_id: '', debit: '', credit: '', memo: '' });


function JournalForm({ onClose }: { onClose: () => void }) {
  const accounts = useAccounts().data ?? [];
  const post = usePostJournal();
  const toast = useToast();
  const [date, setDate] = useState(today());
  const [narration, setNarration] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([blank(), blank()]);
  const [error, setError] = useState('');
  const set = (i: number, patch: Partial<DraftLine>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const dr = lines.reduce((s, l) => s + toPaise(Number(l.debit) || 0), 0);
  const cr = lines.reduce((s, l) => s + toPaise(Number(l.credit) || 0), 0);
  const submit = () => {
    setError('');
    post.mutate(
      {
        date,
        narration,
        lines: lines.filter((l) => l.account_id).map((l) => ({ account_id: Number(l.account_id), debit: toPaise(Number(l.debit) || 0), credit: toPaise(Number(l.credit) || 0), memo: l.memo || null })),
      },
      { onSuccess: () => (toast('Journal posted'), onClose()), onError: (e) => setError(errText(e)) },
    );
  };
  return (
    <Modal
      title="New journal"
      onClose={onClose}
      footer={<>
        <span className={dr === cr ? 'muted' : 'field-error'}>Dr {money(dr)} · Cr {money(cr)}</span>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={dr !== cr || dr === 0 || post.isPending} onClick={submit}>Post</button>
      </>}
    >
      <div className="form-grid">
        <label className="field"><span className="field-label">Date</span><input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label className="field"><span className="field-label">Narration</span><input className="input" value={narration} onChange={(e) => setNarration(e.target.value)} /></label>
      </div>
      <table className="table" style={{ marginTop: 12 }}>
        <thead><tr><th>Account</th><th className="num">Debit ₹</th><th className="num">Credit ₹</th><th>Memo</th><th /></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td><AccountSelect value={l.account_id} onChange={(v) => set(i, { account_id: v })} accounts={accounts} /></td>
              <td><input className="input num" inputMode="decimal" value={l.debit} onChange={(e) => set(i, { debit: e.target.value, credit: '' })} /></td>
              <td><input className="input num" inputMode="decimal" value={l.credit} onChange={(e) => set(i, { credit: e.target.value, debit: '' })} /></td>
              <td><input className="input" value={l.memo} onChange={(e) => set(i, { memo: e.target.value })} /></td>
              <td>{lines.length > 2 && <button className="icon-btn" title="Remove line" onClick={() => setLines(lines.filter((_, k) => k !== i))}><Trash2 aria-hidden /></button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button className="btn btn-sm btn-ghost" onClick={() => setLines([...lines, blank()])}><Plus aria-hidden /> Add line</button>
      {error && <p className="form-error">{error}</p>}
    </Modal>
  );
}

// ---------- chart of accounts ----------

function ChartTab() {
  const accounts = useAccounts().data ?? [];
  const create = useCreateAccount();
  const update = useUpdateAccount();
  const toast = useToast();
  const [form, setForm] = useState({ code: '', name: '', type: 'expense' as AccountType, subtype: 'expense' as AccountSubtype });
  const add = () =>
    create.mutate(form, { onSuccess: () => (toast('Account added'), setForm({ ...form, code: '', name: '' })), onError: (e) => toast(errText(e)) });
  return (
    <div className="card">
      <div className="card-header">
        <h2>Chart of accounts</h2>
        <div className="header-actions">
          <input className="input" style={{ width: 80 }} placeholder="Code" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          <input className="input" placeholder="Name, e.g. HDFC Current A/c" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <select className="input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as AccountType })}>
            {ACCOUNT_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </select>
          <select className="input" value={form.subtype} onChange={(e) => setForm({ ...form, subtype: e.target.value as AccountSubtype })}>
            {ACCOUNT_SUBTYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, ' ')}</option>)}
          </select>
          <button className="btn btn-primary btn-sm" disabled={!form.code || !form.name} onClick={add}><Plus aria-hidden /> Add</button>
        </div>
      </div>
      <table className="table">
        <thead><tr><th>Code</th><th>Name</th><th>Group</th><th>Kind</th><th /></tr></thead>
        <tbody>
          {accounts.map((a) => (
            <tr key={a.id} className={a.archived ? 'row-muted' : undefined}>
              <td>{a.code}</td><td>{a.name}</td><td>{TYPE_LABEL[a.type]}</td><td className="muted">{a.subtype.replace(/_/g, ' ')}{a.system_key ? ' · built-in' : ''}</td>
              <td>{!a.system_key && (
                <button className="link-btn" onClick={() => update.mutate({ id: a.id, archived: !a.archived }, { onError: (e) => toast(errText(e)) })}>
                  {a.archived ? 'Restore' : 'Archive'}
                </button>
              )}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- opening balances, period lock ----------

function SetupTab() {
  const settings = useAccSettings().data;
  const accounts = useAccounts().data ?? [];
  const tb = useTrialBalance(null, null).data;
  const setLock = useSetLock();
  const setOpening = useSetOpening();
  const toast = useToast();
  const [lock, setLockInput] = useState('');
  const apFrom = useAutopostFrom().data?.from;
  const setApFrom = useSetAutopostFrom();
  const [apInput, setApInput] = useState('');
  const [date, setDate] = useState(`${financialYear(today()).from.slice(0, 4)}-03-31`);
  const [vals, setVals] = useState<Record<number, string>>({});
  const balanceSheet = useMemo(() => accounts.filter((a) => ['asset', 'liability', 'equity'].includes(a.type) && a.subtype !== 'opening' && !a.archived), [accounts]);
  // Positive = debit (assets), negative = credit (liabilities, equity).
  const lines = balanceSheet
    .map((a) => {
      const v = toPaise(Number(vals[a.id]) || 0);
      const debitNormal = a.type === 'asset';
      return { account_id: a.id, debit: debitNormal === v > 0 ? Math.abs(v) : 0, credit: debitNormal === v > 0 ? 0 : Math.abs(v) };
    })
    .filter((l) => l.debit || l.credit);
  const diff = lines.reduce((s, l) => s + l.debit - l.credit, 0);
  return (
    <div className="grid-2">
      <div className="card">
        <div className="card-header"><h2>Opening balances</h2></div>
        <div className="card-body">
          <p className="muted">Enter balances as on the day before your books start. Assets as positive amounts, and loans, payables and capital as positive amounts too. Any difference goes to Opening balance equity. Saving again replaces the earlier opening entry.</p>
          <label className="field"><span className="field-label">As on</span><input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
          <table className="table">
            <tbody>
              {balanceSheet.map((a) => (
                <tr key={a.id}>
                  <td>{a.code} {a.name}</td>
                  <td><input className="input num" inputMode="decimal" placeholder="0.00" value={vals[a.id] ?? ''} onChange={(e) => setVals({ ...vals, [a.id]: e.target.value })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">Difference to Opening balance equity: {drcr(-diff)}</p>
          <button className="btn btn-primary" disabled={!lines.length || setOpening.isPending}
            onClick={() => setOpening.mutate({ date, lines }, { onSuccess: () => toast('Opening balances saved'), onError: (e) => toast(errText(e)) })}>
            Save opening balances
          </button>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><h2>Period lock</h2></div>
        <div className="card-body">
          <p className="muted">Website, WhatsApp and Zoho orders and Purchases are booked automatically {apFrom ? <>from <strong>{fmtDate(apFrom)}</strong></> : <strong>once you set a start date (not set yet)</strong>}. Set this to the day your books start, the day after your opening balances.</p>
          <div className="header-actions" style={{ marginBottom: 16 }}>
            <input className="input" type="date" value={apInput} onChange={(e) => setApInput(e.target.value)} />
            <button className="btn btn-sm" disabled={!apInput} onClick={() => setApFrom.mutate(apInput, { onSuccess: () => toast('Saved. Use Sync to book from the new date.') })}>Set start date</button>
          </div>
          <p className="muted">
            Nothing can be posted on or before the lock date. Lock each month once it has been reconciled, and lock the year once your CA has filed.
            {settings?.lock_date ? ` Currently locked up to ${fmtDate(settings.lock_date)}.` : ' Nothing is locked.'}
          </p>
          <div className="header-actions">
            <input className="input" type="date" value={lock} onChange={(e) => setLockInput(e.target.value)} />
            <button className="btn btn-primary btn-sm" disabled={!lock} onClick={() => setLock.mutate(lock, { onSuccess: () => toast('Period locked'), onError: (e) => toast(errText(e)) })}>Lock</button>
            {settings?.lock_date && (
              <button className="btn btn-sm" onClick={() => window.confirm('Unlock all periods? This is recorded in the audit trail.') && setLock.mutate(null)}>Unlock</button>
            )}
          </div>
          <p style={{ marginTop: 16 }}>
            {settings?.audit_ok
              ? <><ShieldCheck aria-hidden /> Audit trail intact</>
              : <><ShieldAlert aria-hidden /> Audit trail check failed: a record was changed outside the app</>}
          </p>
          <p className="muted">{tb?.length ?? 0} accounts have entries.</p>
        </div>
      </div>
    </div>
  );
}

function AuditTab() {
  const rows = useAudit().data ?? [];
  return (
    <div className="card">
      <div className="card-header"><h2>Audit trail</h2><span className="muted">Append-only. Every change to the books is recorded here.</span></div>
      <table className="table">
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="nowrap">{new Date(r.at).toLocaleString('en-IN')}</td>
              <td>{r.actor}</td>
              <td>{r.action} {r.entity}{r.entity_id ? ` #${r.entity_id}` : ''}</td>
              <td className="muted"><span className="clip">{r.detail.slice(0, 160)}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
