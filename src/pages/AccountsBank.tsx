import { useState } from 'react';
import { Download, Plus, Upload } from 'lucide-react';
import { BANKS, type ImportResult } from '../../shared/accounts.ts';
import { statementUrl, useAccounts, useAutoCategorize, useBankLines, useBanks, useCreateBank, useIgnoreLines, useImportStatement, usePostLines, useRecon, useAutoMatch, useMatchLine, useUnmatchLine, useRules, useSaveRule, useSetCategory, useStatements, useUnpostLine } from '../accounts-api.ts';
import { AccountSelect } from '../components/AccountSelect.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtDate } from '../format.ts';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (p: number) => inr.format(p / 100);
const amt = (p: number) => (p ? money(p) : '');
const STATUS_LABEL: Record<string, string> = { new: 'To categorise', categorized: 'Categorised', posted: 'Posted', matched: 'Matched', ignored: 'Ignored' };

export function BankTab() {
  const banks = useBanks().data ?? [];
  const [bankId, setBankId] = useState<number | null>(null);
  const current = banks.find((b) => b.id === bankId) ?? banks[0] ?? null;
  return (
    <>
      <div className="card">
        <div className="card-header">
          <h2>Bank accounts</h2>
          <NewBank />
        </div>
        {!banks.length ? (
          <div className="card-body"><p className="muted">Add your HDFC current account, then import its statements.</p></div>
        ) : (
          <table className="table table-click">
            <thead><tr><th>Account</th><th>Bank</th><th className="num">Books balance</th><th className="num">Statement balance</th><th>Statement up to</th><th className="num">Unposted lines</th></tr></thead>
            <tbody>
              {banks.map((b) => (
                <tr key={b.id} onClick={() => setBankId(b.id)} aria-selected={current?.id === b.id} className={current?.id === b.id ? 'row-selected' : undefined}>
                  <td className="cell-strong">{b.code} {b.name}{b.number_last4 ? ` ··${b.number_last4}` : ''}</td>
                  <td>{BANKS.find((x) => x.id === b.bank)?.name ?? b.bank}</td>
                  <td className="num">{money(b.ledger_balance)}</td>
                  <td className="num">{b.statement_balance == null ? '–' : money(b.statement_balance)}</td>
                  <td>{fmtDate(b.last_line_date)}</td>
                  <td className="num">{b.unposted}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {current && <BankDetail key={current.id} bankId={current.id} />}
    </>
  );
}

function NewBank() {
  const create = useCreateBank();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ name: 'HDFC Current A/c', bank: 'hdfc', number_last4: '' });
  if (!open) return <button className="btn btn-sm" onClick={() => setOpen(true)}><Plus aria-hidden /> Add bank account</button>;
  return (
    <div className="header-actions">
      <input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Name" />
      <select className="input" value={f.bank} onChange={(e) => setF({ ...f, bank: e.target.value })}>
        {BANKS.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
      <input className="input" style={{ width: 90 }} value={f.number_last4} onChange={(e) => setF({ ...f, number_last4: e.target.value })} placeholder="Last 4" inputMode="numeric" maxLength={4} />
      <button className="btn btn-primary btn-sm" disabled={!f.name}
        onClick={() => create.mutate({ ...f, number_last4: f.number_last4 || null }, { onSuccess: () => (setOpen(false), toast('Bank account added')), onError: (e) => toast(e.message) })}>
        Save
      </button>
    </div>
  );
}

function BankDetail({ bankId }: { bankId: number }) {
  const statements = useStatements(bankId).data ?? [];
  const imp = useImportStatement();
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const lines = useBankLines({ bank_account_id: bankId, status: status || undefined, q: q || undefined, offset }).data;
  const accounts = useAccounts().data ?? [];
  const bankAccountId = useBanks().data?.find((b) => b.id === bankId)?.account_id;
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkAcc, setBulkAcc] = useState('');
  const [learn, setLearn] = useState(true);
  const setCat = useSetCategory();
  const auto = useAutoCategorize();
  const post = usePostLines();
  const unpost = useUnpostLine();
  const unmatch = useUnmatchLine();
  const ignore = useIgnoreLines();
  const toggle = (id: number) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const categorize = (ids: number[], account_id: number) =>
    setCat.mutate({ ids, account_id, learn }, {
      onSuccess: (r) => {
        setSelected(new Set());
        if (r.similar_updated) toast(`Also categorised ${r.similar_updated} similar line${r.similar_updated === 1 ? '' : 's'}`);
      },
      onError: (e) => toast(e.message),
    });
  const postDone = (r: { posted: number; matched: number; errors: { error: string }[] }) => {
    setSelected(new Set());
    const m = r.matched ? ` · ${r.matched} matched to expenses you had already added` : '';
    toast(r.errors.length ? `${r.posted} posted; ${r.errors.length} failed: ${r.errors[0].error}${m}` : `${r.posted} lines posted to the books${m}`);
  };

  const onFile = (file: File | undefined) => {
    if (!file) return;
    setError('');
    setResult(null);
    imp.mutate({ bankId, file, password: password || undefined }, {
      onSuccess: (r) => (setResult(r), setPassword(''), toast(`${r.added} new lines imported, ${r.categorized ?? 0} categorised by rules`)),
      onError: (e) => setError(e.message),
    });
  };

  return (
    <div className="grid-3-1" style={{ marginTop: 16 }}>
      <div className="card">
        <div className="card-header">
          <h2>Statement lines</h2>
          <div className="header-actions">
            <input className="input" placeholder="Search" value={q} onChange={(e) => (setQ(e.target.value), setOffset(0))} />
            <select className="input" value={status} onChange={(e) => (setStatus(e.target.value), setOffset(0))}>
              <option value="">All</option>
              {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
        </div>
        <div className="card-body header-actions" style={{ flexWrap: 'wrap' }}>
          {selected.size > 0 ? (
            <>
              <span className="cell-strong">{selected.size} selected</span>
              <AccountSelect value={bulkAcc} onChange={setBulkAcc} accounts={accounts} placeholder="Set category…" exclude={bankAccountId} />
              <label className="check"><input type="checkbox" checked={learn} onChange={(e) => setLearn(e.target.checked)} /> Remember for similar lines</label>
              <button className="btn btn-sm btn-primary" disabled={!bulkAcc} onClick={() => categorize([...selected], Number(bulkAcc))}>Apply</button>
              <button className="btn btn-sm" onClick={() => post.mutate({ ids: [...selected] }, { onSuccess: postDone })}>Post</button>
              <button className="btn btn-sm" onClick={() => ignore.mutate({ ids: [...selected], ignore: true }, { onSuccess: () => setSelected(new Set()) })}>Ignore</button>
              <button className="btn btn-sm btn-ghost" onClick={() => setSelected(new Set())}>Clear</button>
            </>
          ) : (
            <>
              <button className="btn btn-sm" onClick={() => auto.mutate(undefined, { onSuccess: (r) => toast(`${r.updated} lines categorised by rules`) })}>Apply rules</button>
              <button className="btn btn-sm btn-primary" onClick={() => post.mutate({ bank_account_id: bankId }, { onSuccess: postDone })}>Post all categorised</button>
              <span className="muted">Tick lines to set a category in bulk. A correction teaches a rule.</span>
            </>
          )}
        </div>
        <table className="table">
          <thead><tr>
            <th><input type="checkbox" aria-label="Select all" checked={!!lines?.lines.length && lines.lines.every((l) => selected.has(l.id))}
              onChange={(e) => setSelected(e.target.checked ? new Set(lines?.lines.filter((l) => l.status !== 'posted' && l.status !== 'matched').map((l) => l.id)) : new Set())} /></th>
            <th>Date</th><th>Description</th><th className="num">Withdrawal</th><th className="num">Deposit</th><th className="num">Balance</th><th>Category</th>
          </tr></thead>
          <tbody>
            {lines?.lines.map((l) => (
              <tr key={l.id} className={l.status === 'ignored' ? 'row-muted' : undefined}>
                <td>{l.status !== 'posted' && l.status !== 'matched' && <input type="checkbox" aria-label="Select line" checked={selected.has(l.id)} onChange={() => toggle(l.id)} />}</td>
                <td className="nowrap">{fmtDate(l.date)}</td>
                <td>{l.description}{l.ref && <div className="muted">Ref {l.ref}</div>}</td>
                <td className="num">{amt(l.debit)}</td>
                <td className="num">{amt(l.credit)}</td>
                <td className="num">{l.balance == null ? '' : money(l.balance)}</td>
                <td>
                  {l.status === 'matched' ? (
                    <>Matched to #{l.journal_id} <button className="link-btn" onClick={() => unmatch.mutate(l.id, { onError: (e) => toast(e.message) })}>Undo</button></>
                  ) : l.status === 'posted' ? (
                    <>{l.category_name} <span className="muted">· posted #{l.journal_id}</span>{' '}
                      <button className="link-btn" onClick={() => unpost.mutate(l.id, { onError: (e) => toast(e.message) })}>Undo</button></>
                  ) : l.status === 'ignored' ? (
                    <>Ignored <button className="link-btn" onClick={() => ignore.mutate({ ids: [l.id], ignore: false })}>Restore</button></>
                  ) : (
                    <>
                      <AccountSelect value={l.category_id ? String(l.category_id) : ''} onChange={(v) => v && categorize([l.id], Number(v))} accounts={accounts} placeholder="To categorise…" exclude={bankAccountId} />
                      {l.rule_id && <div className="muted">by rule</div>}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {lines && lines.total > 100 && (
          <div className="card-foot pager">
            <button className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 100))}>Newer</button>
            <span className="muted">{offset + 1}–{Math.min(offset + 100, lines.total)} of {lines.total}</span>
            <button className="btn btn-sm" disabled={offset + 100 >= lines.total} onClick={() => setOffset(offset + 100)}>Older</button>
          </div>
        )}
      </div>
      <div className="card">
        <div className="card-header"><h2>Import statement</h2></div>
        <div className="card-body">
          <p className="muted">CSV/TXT from net banking (HDFC: Download → Delimited), or the PDF statement. Lines already imported are skipped.</p>
          <label className="field">
            <span className="field-label">PDF password (if any)</span>
            <input className="input" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Used once, never saved" />
          </label>
          <label className={`btn btn-primary${imp.isPending ? ' disabled' : ''}`}>
            <Upload aria-hidden /> {imp.isPending ? 'Reading…' : 'Choose file'}
            <input type="file" hidden accept=".csv,.txt,.pdf,text/csv,application/pdf" disabled={imp.isPending} onChange={(e) => (onFile(e.target.files?.[0]), (e.target.value = ''))} />
          </label>
          {error && <p className="form-error">{error}</p>}
          {result && (
            <p>
              {fmtDate(result.period_from)} – {fmtDate(result.period_to)}: {result.added} new, {result.duplicates} already imported.
              {result.balance_breaks > 0 && <span className="field-error"> {result.balance_breaks} lines don't follow the running balance. Check them against the statement.</span>}
              {result.warnings.map((w) => <span key={w} className="muted"><br />{w}</span>)}
            </p>
          )}
          <h3 className="field-label" style={{ marginTop: 16 }}>Imported files</h3>
          {statements.map((s) => (
            <div key={s.id} className="note-line">
              <a href={statementUrl(s.id)}><Download aria-hidden /> {s.original_name ?? `Statement ${s.id}`}</a>
              <div className="muted">{fmtDate(s.period_from)} – {fmtDate(s.period_to)} · {s.lines_new}/{s.lines_total} new · {s.parser}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function RulesTab() {
  const rules = useRules().data ?? [];
  const accounts = useAccounts().data ?? [];
  const save = useSaveRule();
  const toast = useToast();
  const [f, setF] = useState({ pattern: '', direction: 'debit' as 'any' | 'debit' | 'credit', account_id: '' });
  return (
    <div className="card">
      <div className="card-header">
        <h2>Categorisation rules</h2>
        <div className="header-actions">
          <input className="input" placeholder="Words in the narration, e.g. ABC SPICES" value={f.pattern} onChange={(e) => setF({ ...f, pattern: e.target.value })} />
          <select className="input" value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value as typeof f.direction })}>
            <option value="debit">Withdrawals</option><option value="credit">Deposits</option><option value="any">Both</option>
          </select>
          <AccountSelect value={f.account_id} onChange={(v) => setF({ ...f, account_id: v })} accounts={accounts} />
          <button className="btn btn-primary btn-sm" disabled={!f.pattern || !f.account_id}
            onClick={() => save.mutate({ pattern: f.pattern, direction: f.direction, account_id: Number(f.account_id) }, { onSuccess: () => (setF({ ...f, pattern: '' }), toast('Rule saved')), onError: (e) => toast(e.message) })}>
            Add rule
          </button>
        </div>
      </div>
      <table className="table">
        <thead><tr><th>Narration contains</th><th>Applies to</th><th>Category</th><th>Source</th><th className="num">Used</th><th /></tr></thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r.id} className={r.active ? undefined : 'row-muted'}>
              <td className="cell-strong">{r.pattern}</td>
              <td>{r.direction === 'debit' ? 'Withdrawals' : r.direction === 'credit' ? 'Deposits' : 'Both'}</td>
              <td>{r.account_code} {r.account_name}</td>
              <td className="muted">{r.origin === 'builtin' ? 'Built-in' : r.origin === 'learned' ? 'Learned' : 'Yours'}</td>
              <td className="num">{r.hits}</td>
              <td><button className="link-btn" onClick={() => save.mutate({ id: r.id, pattern: r.pattern, direction: r.direction, account_id: r.account_id, active: !r.active })}>{r.active ? 'Turn off' : 'Turn on'}</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReconTab() {
  const banks = useBanks().data ?? [];
  const [bankId, setBankId] = useState<number | null>(null);
  const id = bankId ?? banks[0]?.id ?? null;
  const [asOf, setAsOf] = useState(new Date().toISOString().slice(0, 10));
  const recon = useRecon(id, asOf).data;
  const lines = useBankLines({ bank_account_id: id, status: 'new', offset: 0 }).data?.lines ?? [];
  const catLines = useBankLines({ bank_account_id: id, status: 'categorized', offset: 0 }).data?.lines ?? [];
  const auto = useAutoMatch();
  const match = useMatchLine();
  const toast = useToast();
  if (!banks.length) return <div className="card"><div className="card-body"><p className="muted">Add a bank account and import a statement first (Bank tab).</p></div></div>;
  const s = recon?.summary;
  const byId = new Map([...lines, ...catLines].map((l) => [l.id, l]));
  return (
    <>
      <div className="card">
        <div className="card-header">
          <h2>Reconcile</h2>
          <div className="header-actions">
            <select className="input" value={id ?? ''} onChange={(e) => setBankId(Number(e.target.value))}>
              {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <label className="muted">As on <input className="input" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></label>
            <button className="btn btn-primary btn-sm" disabled={!id} onClick={() => id && auto.mutate(id, { onSuccess: (r) => toast(`${r.matched} lines matched`) })}>Auto-match</button>
          </div>
        </div>
        {s && (
          <table className="table">
            <tbody>
              <tr><td>Balance as per bank statement</td><td className="num">{s.statement_balance == null ? 'No statement yet' : money(s.statement_balance)}</td></tr>
              <tr><td>Less: in the statement, not yet in the books ({s.bank_only.count} lines)</td><td className="num">{money(-s.bank_only.net)}</td></tr>
              <tr><td>Add: in the books, not yet on the statement ({s.books_only.length} entries)</td><td className="num">{money(s.books_only_net)}</td></tr>
              <tr><td><strong>Balance as per books</strong></td><td className="num"><strong>{money(s.books_balance)}</strong></td></tr>
              <tr className={s.unexplained ? undefined : 'row-muted'}>
                <td>{s.unexplained ? <span className="field-error">Unexplained difference: check for a missing statement or a wrong entry</span> : 'Unexplained difference'}</td>
                <td className="num">{s.unexplained == null ? '–' : money(s.unexplained)}</td>
              </tr>
            </tbody>
          </table>
        )}
      </div>
      {!!recon?.suggestions.length && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-header"><h2>Possible matches</h2><span className="muted">Statement lines that look like entries already in the books</span></div>
          <table className="table">
            <thead><tr><th>Statement line</th><th className="num">Amount</th><th>Book entry</th><th /></tr></thead>
            <tbody>
              {recon.suggestions.map((sg) => {
                const l = byId.get(sg.bank_line_id);
                return (
                  <tr key={sg.bank_line_id}>
                    <td>{l ? <>{fmtDate(l.date)} · {l.description}</> : `Line ${sg.bank_line_id}`}</td>
                    <td className="num">{l ? money(l.debit ? -l.debit : l.credit) : ''}</td>
                    <td>{sg.candidates.map((c) => (
                      <div key={c.ledger_line_id}>
                        {fmtDate(c.date)} · #{c.journal_id} {c.narration} <span className="muted">({c.days_apart} days apart)</span>{' '}
                        <button className="link-btn" onClick={() => match.mutate({ bankLineId: sg.bank_line_id, ledger_line_id: c.ledger_line_id }, { onError: (e) => toast(e.message) })}>Match</button>
                      </div>
                    ))}</td>
                    <td />
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!!s?.books_only.length && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-header"><h2>In the books, not on the statement</h2></div>
          <table className="table">
            <thead><tr><th>Date</th><th>Entry</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {s.books_only.map((b) => (
                <tr key={b.ledger_line_id}><td className="nowrap">{fmtDate(b.date)}</td><td>#{b.journal_id} {b.narration}</td><td className="num">{money(b.amount)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
