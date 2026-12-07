import { useState } from 'react';
import { Paperclip, Plus, Trash2 } from 'lucide-react';
import { AGE_BUCKETS, toPaise, type Attachment, type Party, type PartyInput } from '../../shared/accounts.ts';
import { attachmentUrl, useCreateExpense, useDocAttachments, useExpenses, useUploadAttachment, useVoidExpense, useAccounts, useAddPayment, useAgeing, useCreateDoc, useDoc, useDocs, useParties, useSaveParty, useVoidDoc, useVoidPayment } from '../accounts-api.ts';
import { AccountSelect } from '../components/AccountSelect.tsx';
import { Modal } from '../components/Modal.tsx';
import { useToast } from '../components/Toast.tsx';
import { fmtDate } from '../format.ts';

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (p: number) => inr.format(p / 100);
const today = () => new Date().toISOString().slice(0, 10);
type Kind = 'invoice' | 'bill';
const VIEWS = [['invoice', 'Invoices'], ['bill', 'Bills'], ['expenses', 'Expenses'], ['parties', 'Customers & vendors'], ['ageing', 'Ageing']] as const;

export function DocsTab() {
  const [view, setView] = useState<(typeof VIEWS)[number][0]>('invoice');
  return (
    <>
      <div className="seg" role="group" aria-label="View" style={{ marginBottom: 12 }}>
        {VIEWS.map(([k, l]) => <button key={k} aria-pressed={view === k} onClick={() => setView(k)}>{l}</button>)}
      </div>
      {(view === 'invoice' || view === 'bill') && <DocList key={view} kind={view} />}
      {view === 'expenses' && <Expenses />}
      {view === 'parties' && <Parties />}
      {view === 'ageing' && <><Ageing kind="invoice" /><Ageing kind="bill" /></>}
    </>
  );
}

function DocList({ kind }: { kind: Kind }) {
  const [open, setOpen] = useState('1');
  const docs = useDocs({ kind, open }).data ?? [];
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<number | null>(null);
  const total = docs.reduce((s, d) => s + d.outstanding, 0);
  return (
    <div className="card">
      <div className="card-header">
        <h2>{kind === 'invoice' ? 'Sales invoices (bills of supply)' : 'Supplier bills'}</h2>
        <div className="header-actions">
          <select className="input" value={open} onChange={(e) => setOpen(e.target.value)}>
            <option value="1">Unpaid</option><option value="0">All</option>
          </select>
          <button className="btn btn-primary btn-sm" onClick={() => setCreating(true)}><Plus aria-hidden /> New {kind}</button>
        </div>
      </div>
      {kind === 'invoice' && <div className="card-body muted" style={{ paddingTop: 0 }}>On the composition scheme you issue bills of supply with no GST charged. Website and Zoho sales are posted automatically.</div>}
      <table className="table table-click">
        <thead><tr><th>Date</th><th>Number</th><th>{kind === 'invoice' ? 'Customer' : 'Vendor'}</th><th>Due</th><th className="num">Total</th><th className="num">Outstanding</th></tr></thead>
        <tbody>
          {docs.map((d) => (
            <tr key={d.id} onClick={() => setViewing(d.id)} className={d.status === 'void' ? 'row-muted' : undefined}>
              <td className="nowrap">{fmtDate(d.date)}</td><td>{d.number}{d.status === 'void' && ' (void)'}</td><td>{d.party_name}</td>
              <td className={d.outstanding && d.due_date < today() ? 'field-error nowrap' : 'nowrap'}>{fmtDate(d.due_date)}</td>
              <td className="num">{money(d.total)}</td><td className="num">{d.outstanding ? money(d.outstanding) : '–'}</td>
            </tr>
          ))}
          {docs.length > 0 && <tr><td colSpan={5}><strong>Total outstanding</strong></td><td className="num"><strong>{money(total)}</strong></td></tr>}
        </tbody>
      </table>
      {creating && <DocForm kind={kind} onClose={() => setCreating(false)} />}
      {viewing != null && <DocView id={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

type Line = { description: string; hsn: string; qty: string; rate: string; gst_rate: string; account_id: string };

function DocForm({ kind, onClose }: { kind: Kind; onClose: () => void }) {
  const parties = (useParties().data ?? []).filter((p) => p.kind === 'both' || p.kind === (kind === 'invoice' ? 'customer' : 'vendor'));
  const accounts = useAccounts().data ?? [];
  const create = useCreateDoc();
  const toast = useToast();
  const defAcc = String(accounts.find((a) => a.code === (kind === 'invoice' ? '4010' : '5000'))?.id ?? '');
  const blank = (): Line => ({ description: '', hsn: '', qty: '1', rate: '', gst_rate: kind === 'bill' ? '5' : '0', account_id: defAcc });
  const [f, setF] = useState({ party_id: '', number: '', date: today(), due_date: '', notes: '' });
  const [lines, setLines] = useState<Line[]>([blank()]);
  const [error, setError] = useState('');
  const set = (i: number, p: Partial<Line>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...p } : l)));
  const lineTotal = (l: Line) => Math.round((Number(l.qty) || 0) * toPaise(Number(l.rate) || 0) * (1 + (kind === 'bill' ? Number(l.gst_rate) || 0 : 0) / 100));
  const submit = () =>
    create.mutate(
      {
        kind, party_id: Number(f.party_id), number: f.number || null, date: f.date, due_date: f.due_date || null, notes: f.notes || null,
        lines: lines.filter((l) => l.description).map((l) => ({ description: l.description, hsn: l.hsn || null, qty: Number(l.qty), rate: toPaise(Number(l.rate) || 0), gst_rate: kind === 'bill' ? Number(l.gst_rate) || 0 : 0, account_id: Number(l.account_id || defAcc) })),
      },
      { onSuccess: (d) => (toast(`${d.number} saved`), onClose()), onError: (e) => setError(e.message) },
    );
  return (
    <Modal title={kind === 'invoice' ? 'New bill of supply' : 'New supplier bill'} onClose={onClose}
      footer={<><span className="muted">Total {money(lines.reduce((s, l) => s + lineTotal(l), 0))}</span><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!f.party_id || create.isPending} onClick={submit}>Save</button></>}>
      <div className="form-grid">
        <label className="field"><span className="field-label">{kind === 'invoice' ? 'Customer' : 'Vendor'}</span>
          <select className="input" value={f.party_id} onChange={(e) => setF({ ...f, party_id: e.target.value })}>
            <option value="">Choose…</option>{parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">{kind === 'invoice' ? 'Number (blank = next)' : "Supplier's bill number"}</span><input className="input" value={f.number} onChange={(e) => setF({ ...f, number: e.target.value })} /></label>
        <label className="field"><span className="field-label">Date</span><input className="input" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
        <label className="field"><span className="field-label">Due date</span><input className="input" type="date" value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} /></label>
      </div>
      <table className="table" style={{ marginTop: 12 }}>
        <thead><tr><th>Item</th><th>HSN</th><th className="num">Qty</th><th className="num">Rate ₹</th>{kind === 'bill' && <th className="num">GST %</th>}<th>Account</th><th /></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td><input className="input" value={l.description} onChange={(e) => set(i, { description: e.target.value })} /></td>
              <td><input className="input" style={{ width: 90 }} value={l.hsn} onChange={(e) => set(i, { hsn: e.target.value })} /></td>
              <td><input className="input num" style={{ width: 70 }} inputMode="decimal" value={l.qty} onChange={(e) => set(i, { qty: e.target.value })} /></td>
              <td><input className="input num" style={{ width: 100 }} inputMode="decimal" value={l.rate} onChange={(e) => set(i, { rate: e.target.value })} /></td>
              {kind === 'bill' && <td><select className="input" value={l.gst_rate} onChange={(e) => set(i, { gst_rate: e.target.value })}>{['0', '5', '12', '18', '28'].map((g) => <option key={g}>{g}</option>)}</select></td>}
              <td><AccountSelect value={l.account_id} onChange={(v) => set(i, { account_id: v })} accounts={accounts} /></td>
              <td>{lines.length > 1 && <button className="icon-btn" title="Remove" onClick={() => setLines(lines.filter((_, k) => k !== i))}><Trash2 aria-hidden /></button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button className="btn btn-sm btn-ghost" onClick={() => setLines([...lines, blank()])}><Plus aria-hidden /> Add line</button>
      {error && <p className="form-error">{error}</p>}
    </Modal>
  );
}

function DocView({ id, onClose }: { id: number; onClose: () => void }) {
  const d = useDoc(id).data;
  const files = useDocAttachments(id).data ?? [];
  const accounts = (useAccounts().data ?? []).filter((a) => ['bank', 'cash', 'clearing'].includes(a.subtype));
  const pay = useAddPayment();
  const voidDoc = useVoidDoc();
  const voidPay = useVoidPayment();
  const toast = useToast();
  const [p, setP] = useState({ date: today(), amount: '', tds: '', tds_section: '', account_id: '', reference: '' });
  if (!d) return null;
  const onPay = () =>
    pay.mutate(
      { docId: d.id, date: p.date, amount: toPaise(Number(p.amount) || d.outstanding / 100), tds: toPaise(Number(p.tds) || 0), tds_section: p.tds_section || null, account_id: Number(p.account_id), reference: p.reference || null },
      { onSuccess: () => (toast('Payment recorded'), setP({ ...p, amount: '', tds: '', reference: '' })), onError: (e) => toast(e.message) },
    );
  return (
    <Modal title={`${d.kind === 'invoice' ? 'Invoice' : 'Bill'} ${d.number}`} onClose={onClose}
      footer={d.status === 'posted' ? <button className="btn btn-danger" onClick={() => window.confirm('Void this document? Its ledger entries are reversed.') && voidDoc.mutate({ id: d.id }, { onError: (e) => toast(e.message) })}>Void</button> : <span className="muted">Void</span>}>
      <p>{d.party_name} · {fmtDate(d.date)} · due {fmtDate(d.due_date)}{d.status === 'void' && ' · VOID'}</p>
      <Attachments entity="docs" id={d.id} files={files} />
      <table className="table">
        <thead><tr><th>Item</th><th>HSN</th><th className="num">Qty</th><th className="num">Taxable</th>{d.kind === 'bill' && <th className="num">GST</th>}</tr></thead>
        <tbody>
          {d.lines?.map((l) => <tr key={l.id}><td>{l.description}</td><td>{l.hsn}</td><td className="num">{l.qty}</td><td className="num">{money(l.taxable)}</td>{d.kind === 'bill' && <td className="num">{money(l.tax)} ({l.gst_rate}%)</td>}</tr>)}
          <tr><td colSpan={3}><strong>Total</strong></td><td className="num"><strong>{money(d.total)}</strong></td>{d.kind === 'bill' && <td />}</tr>
        </tbody>
      </table>
      <h3 className="field-label">Payments</h3>
      {d.payments?.map((x) => (
        <div key={x.id} className={x.void ? 'row-muted note-line' : 'note-line'}>
          {fmtDate(x.date)} · {money(x.amount)}{x.tds ? ` (TDS ${money(x.tds)} ${x.tds_section ?? ''})` : ''}{x.reference ? ` · ${x.reference}` : ''}{x.void ? ' · void' : ''}
          {!x.void && <> <button className="link-btn" onClick={() => voidPay.mutate(x.id, { onError: (e) => toast(e.message) })}>Undo</button></>}
        </div>
      ))}
      {d.outstanding > 0 && (
        <div className="form-grid" style={{ marginTop: 8 }}>
          <label className="field"><span className="field-label">Date</span><input className="input" type="date" value={p.date} onChange={(e) => setP({ ...p, date: e.target.value })} /></label>
          <label className="field"><span className="field-label">Amount ₹ (incl. TDS)</span><input className="input num" placeholder={String(d.outstanding / 100)} value={p.amount} onChange={(e) => setP({ ...p, amount: e.target.value })} /></label>
          <label className="field"><span className="field-label">TDS ₹</span><input className="input num" value={p.tds} onChange={(e) => setP({ ...p, tds: e.target.value })} /></label>
          <label className="field"><span className="field-label">TDS section</span><input className="input" placeholder="194C" value={p.tds_section} onChange={(e) => setP({ ...p, tds_section: e.target.value })} /></label>
          <label className="field"><span className="field-label">{d.kind === 'invoice' ? 'Received into' : 'Paid from'}</span>
            <AccountSelect value={p.account_id} onChange={(v) => setP({ ...p, account_id: v })} accounts={accounts} /></label>
          <label className="field"><span className="field-label">Reference</span><input className="input" value={p.reference} onChange={(e) => setP({ ...p, reference: e.target.value })} /></label>
          <button className="btn btn-primary" disabled={!p.account_id || pay.isPending} onClick={onPay}>Record {d.kind === 'invoice' ? 'receipt' : 'payment'}</button>
        </div>
      )}
    </Modal>
  );
}

const emptyParty: PartyInput = { kind: 'customer', name: '', gstin: null, pan: null, phone: null, email: null, state_code: null, tds_section: null, notes: null };

function Parties() {
  const parties = useParties().data ?? [];
  const [editing, setEditing] = useState<(PartyInput & { id?: number }) | null>(null);
  return (
    <div className="card">
      <div className="card-header"><h2>Customers & vendors</h2><button className="btn btn-sm btn-primary" onClick={() => setEditing(emptyParty)}><Plus aria-hidden /> New</button></div>
      <table className="table table-click">
        <thead><tr><th>Name</th><th>Type</th><th>GSTIN</th><th>TDS</th><th className="num">Receivable</th><th className="num">Payable</th></tr></thead>
        <tbody>
          {parties.map((p: Party) => (
            <tr key={p.id} onClick={() => setEditing(p)}>
              <td className="cell-strong">{p.name}</td><td>{p.kind}</td><td>{p.gstin ?? '–'}</td><td>{p.tds_section ?? ''}</td>
              <td className="num">{p.receivable ? money(p.receivable) : '–'}</td><td className="num">{p.payable ? money(p.payable) : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && <PartyForm initial={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function PartyForm({ initial, onClose }: { initial: PartyInput & { id?: number }; onClose: () => void }) {
  const save = useSaveParty();
  const [f, setF] = useState(initial);
  const [error, setError] = useState('');
  const field = (k: keyof PartyInput, label: string) => (
    <label className="field"><span className="field-label">{label}</span><input className="input" value={(f[k] as string) ?? ''} onChange={(e) => setF({ ...f, [k]: e.target.value || null })} /></label>
  );
  return (
    <Modal title={initial.id ? f.name : 'New customer or vendor'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!f.name} onClick={() => save.mutate(f, { onSuccess: onClose, onError: (e) => setError(e.message) })}>Save</button></>}>
      <div className="form-grid">
        {field('name', 'Name')}
        <label className="field"><span className="field-label">Type</span>
          <select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as PartyInput['kind'] })}>
            <option value="customer">Customer</option><option value="vendor">Vendor</option><option value="both">Both</option>
          </select></label>
        {field('gstin', 'GSTIN')}{field('pan', 'PAN')}{field('phone', 'Phone')}{field('email', 'Email')}
        {field('tds_section', 'TDS section (vendors, e.g. 194C)')}{field('notes', 'Notes')}
      </div>
      {error && <p className="form-error">{error}</p>}
    </Modal>
  );
}

function Ageing({ kind }: { kind: Kind }) {
  const rows = useAgeing(kind).data ?? [];
  const tot = AGE_BUCKETS.map((_, i) => rows.reduce((s, r) => s + r.buckets[i], 0));
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header"><h2>{kind === 'invoice' ? 'Receivables ageing (days overdue)' : 'Payables ageing (days overdue)'}</h2></div>
      {!rows.length ? <div className="card-body muted">Nothing outstanding.</div> : (
        <table className="table">
          <thead><tr><th>{kind === 'invoice' ? 'Customer' : 'Vendor'}</th>{AGE_BUCKETS.map((b) => <th key={b} className="num">{b}</th>)}<th className="num">Total</th></tr></thead>
          <tbody>
            {rows.map((r) => <tr key={r.party_id}><td>{r.party_name}</td>{r.buckets.map((v, i) => <td key={i} className="num">{v ? money(v) : '–'}</td>)}<td className="num"><strong>{money(r.total)}</strong></td></tr>)}
            <tr><td><strong>Total</strong></td>{tot.map((v, i) => <td key={i} className="num"><strong>{v ? money(v) : '–'}</strong></td>)}<td className="num"><strong>{money(tot.reduce((a, b) => a + b, 0))}</strong></td></tr>
          </tbody>
        </table>
      )}
    </div>
  );
}

export function Attachments({ entity, id, files }: { entity: 'expenses' | 'docs'; id: number; files: Attachment[] }) {
  const upload = useUploadAttachment();
  const toast = useToast();
  return (
    <div className="note-line">
      {files.map((f) => <a key={f.id} href={attachmentUrl(f.id)} target="_blank" rel="noreferrer" style={{ marginRight: 8 }}><Paperclip aria-hidden size={14} /> {f.original_name ?? 'file'}</a>)}
      <label className="link-btn" style={{ cursor: 'pointer' }}>
        {upload.isPending ? 'Uploading…' : '+ Receipt'}
        <input type="file" hidden accept="image/*,application/pdf" onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) upload.mutate({ entity, id, file }, { onError: (err) => toast(err.message) });
        }} />
      </label>
    </div>
  );
}

function Expenses() {
  const list = useExpenses().data ?? [];
  const accounts = useAccounts().data ?? [];
  const parties = useParties().data ?? [];
  const create = useCreateExpense();
  const voidExp = useVoidExpense();
  const toast = useToast();
  const payFrom = accounts.filter((a) => (['bank', 'cash', 'credit_card'].includes(a.subtype) || a.system_key === 'director_loan'));
  const [f, setF] = useState({ date: today(), description: '', amount: '', tax: '', account_id: '', paid_from_id: '', party_id: '', reference: '' });
  const submit = () =>
    create.mutate(
      { date: f.date, description: f.description, amount: toPaise(Number(f.amount)), tax: toPaise(Number(f.tax) || 0), account_id: Number(f.account_id), paid_from_id: Number(f.paid_from_id), party_id: f.party_id ? Number(f.party_id) : null, reference: f.reference || null },
      { onSuccess: () => (toast('Expense saved. Attach the receipt below.'), setF({ ...f, description: '', amount: '', tax: '', reference: '' })), onError: (e) => toast(e.message) },
    );
  return (
    <div className="card">
      <div className="card-header"><h2>Expenses</h2><span className="muted">Paid straight away, without a supplier bill. Paid by the director personally? Choose Director's loan account.</span></div>
      <div className="card-body form-grid">
        <label className="field"><span className="field-label">Date</span><input className="input" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></label>
        <label className="field"><span className="field-label">What for</span><input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
        <label className="field"><span className="field-label">Amount ₹ (incl. GST)</span><input className="input num" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
        <label className="field"><span className="field-label">GST in it ₹</span><input className="input num" inputMode="decimal" value={f.tax} onChange={(e) => setF({ ...f, tax: e.target.value })} /></label>
        <label className="field"><span className="field-label">Category</span><AccountSelect value={f.account_id} onChange={(v) => setF({ ...f, account_id: v })} accounts={accounts.filter((a) => a.type === 'expense' || a.subtype === 'fixed_asset')} /></label>
        <label className="field"><span className="field-label">Paid from</span><AccountSelect value={f.paid_from_id} onChange={(v) => setF({ ...f, paid_from_id: v })} accounts={payFrom} /></label>
        <label className="field"><span className="field-label">Vendor (optional)</span>
          <select className="input" value={f.party_id} onChange={(e) => setF({ ...f, party_id: e.target.value })}><option value="">–</option>{parties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label className="field"><span className="field-label">Reference</span><input className="input" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} /></label>
        <button className="btn btn-primary" disabled={!f.description || !f.amount || !f.account_id || !f.paid_from_id || create.isPending} onClick={submit}>Save expense</button>
      </div>
      <table className="table">
        <thead><tr><th>Date</th><th>What for</th><th>Category</th><th>Paid from</th><th className="num">Amount</th><th>Receipts</th><th /></tr></thead>
        <tbody>
          {list.map((e) => (
            <tr key={e.id} className={e.void ? 'row-muted' : undefined}>
              <td className="nowrap">{fmtDate(e.date)}</td><td>{e.description}{e.party_name ? <div className="muted">{e.party_name}</div> : null}</td>
              <td>{e.account_name}</td><td>{e.paid_from_name}</td><td className="num">{money(e.amount)}</td>
              <td>{!e.void && <Attachments entity="expenses" id={e.id} files={e.attachments} />}</td>
              <td>{e.void ? 'void' : <button className="link-btn" onClick={() => window.confirm('Void this expense?') && voidExp.mutate(e.id)}>Void</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
