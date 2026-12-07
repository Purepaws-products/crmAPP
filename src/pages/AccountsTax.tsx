import { useState } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { financialYear } from '../../shared/accounts.ts';
import { useBookGst, useCompRate, useGst, useSetCompRate, useTds } from '../accounts-api.ts';
import { useToast } from '../components/Toast.tsx';
import { fmtDate } from '../format.ts';

const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const m = (p: number) => `₹${inr.format(p / 100)}`;
const today = () => new Date().toISOString().slice(0, 10);

export function TaxTab() {
  const [fy, setFy] = useState(financialYear(today()).from);
  return (
    <>
      <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid var(--accent, #b9121b)' }}>
        <div className="card-body header-actions" style={{ justifyContent: 'space-between' }}>
          <span><Info aria-hidden size={16} /> <strong>Preparation figures for your CA, not filings.</strong> Nothing here is sent to the GST or income-tax portals. Your CA reviews these figures and files the returns.</span>
          <select className="input" value={fy} onChange={(e) => setFy(e.target.value)}>
            {[0, 1, 2].map((k) => { const y = financialYear(`${Number(financialYear(today()).from.slice(0, 4)) - k}-06-01`); return <option key={y.from} value={y.from}>{y.label}</option>; })}
          </select>
        </div>
      </div>
      <Gst fy={fy} />
      <Tds fy={fy} />
    </>
  );
}

function Warnings({ list }: { list: string[] }) {
  if (!list.length) return null;
  return <div className="card-body">{list.map((w) => <p key={w} className="field-error" style={{ margin: '4px 0' }}><AlertTriangle aria-hidden size={14} /> {w}</p>)}</div>;
}

function Gst({ fy }: { fy: string }) {
  const g = useGst(fy).data;
  const rate = useCompRate().data?.rate;
  const setRate = useSetCompRate();
  const book = useBookGst();
  const toast = useToast();
  if (!g) return null;
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header">
        <h2>GST: composition scheme · {g.fy}</h2>
        <span className="muted">
          Rate {rate}% of turnover{' '}
          <button className="link-btn" onClick={() => { const v = window.prompt('Composition rate % (1 for manufacturers and traders, 5 for restaurants, 6 for services)', String(rate ?? 1)); if (v) setRate.mutate(Number(v), { onError: (e) => toast(e.message) }); }}>change</button>
        </span>
      </div>
      <Warnings list={g.warnings} />
      <h3 className="field-label" style={{ padding: '0 16px' }}>CMP-08: quarterly statement</h3>
      <table className="table">
        <thead><tr><th>Quarter</th><th className="num">Turnover</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">Tax payable</th><th>Due</th><th>Out-of-state orders</th><th /></tr></thead>
        <tbody>
          {g.quarters.map((q) => (
            <tr key={q.from}>
              <td>{q.label}</td><td className="num">{m(q.turnover)}</td><td className="num">{m(q.cgst)}</td><td className="num">{m(q.sgst)}</td><td className="num"><strong>{m(q.total)}</strong></td>
              <td className="nowrap">{fmtDate(q.due)}</td>
              <td className={q.out_of_state.count ? 'field-error' : 'muted'}>{q.out_of_state.count ? `${q.out_of_state.count} (${m(q.out_of_state.value)})` : '–'}</td>
              <td>{q.booked ? <span className="muted">Booked</span> : q.total > 0 && q.to < today() ? (
                <button className="link-btn" title="Dr GST on turnover / Cr GST payable" onClick={() => book.mutate(q.from, { onSuccess: () => toast('Tax booked to the ledger'), onError: (e) => toast(e.message) })}>Book tax</button>
              ) : null}</td>
            </tr>
          ))}
          <tr><td><strong>Year</strong></td><td className="num"><strong>{m(g.turnover)}</strong></td><td colSpan={2} /><td className="num"><strong>{m(g.quarters.reduce((s, q) => s + q.total, 0))}</strong></td><td colSpan={3} className="muted">Limit ₹1.5 crore · used {Math.round((g.turnover / g.limit) * 100)}%</td></tr>
        </tbody>
      </table>
      <h3 className="field-label" style={{ padding: '16px 16px 0' }}>GSTR-4: inward supplies from registered suppliers</h3>
      <table className="table">
        <thead><tr><th>Supplier</th><th>GSTIN</th><th className="num">Bills</th><th className="num">Taxable value</th><th className="num">IGST</th><th className="num">CGST</th><th className="num">SGST</th></tr></thead>
        <tbody>
          {g.inward_registered.map((s) => (
            <tr key={s.gstin}><td>{s.name}</td><td>{s.gstin}{s.inter_state ? ' (inter-state)' : ''}</td><td className="num">{s.bills}</td><td className="num">{m(s.taxable)}</td><td className="num">{m(s.igst)}</td><td className="num">{m(s.cgst)}</td><td className="num">{m(s.sgst)}</td></tr>
          ))}
          <tr className="row-muted"><td colSpan={2}>Unregistered suppliers</td><td className="num">{g.inward_unregistered.bills}</td><td className="num">{m(g.inward_unregistered.taxable)}</td><td colSpan={3} className="num">{m(g.inward_unregistered.tax)} tax</td></tr>
        </tbody>
      </table>
      <div className="grid-2">
        {([['HSN summary: sales (bills of supply)', g.hsn_outward], ['HSN summary: purchases', g.hsn_inward]] as const).map(([title, rows]) => (
          <div key={title}>
            <h3 className="field-label" style={{ padding: '16px 16px 0' }}>{title}</h3>
            <table className="table">
              <thead><tr><th>HSN</th><th>Description</th><th className="num">Qty</th><th className="num">Value</th><th className="num">Tax</th></tr></thead>
              <tbody>{rows.map((h) => <tr key={h.hsn}><td>{h.hsn}</td><td>{h.description}</td><td className="num">{h.qty}</td><td className="num">{m(h.taxable)}</td><td className="num">{m(h.tax)}</td></tr>)}</tbody>
            </table>
          </div>
        ))}
      </div>
      <div className="card-body muted">Website and WhatsApp sales are booked from orders with no HSN. Add your product HSN (jerky is usually 1602) on the CA's GSTR-4 sheet.</div>
    </div>
  );
}

function Tds({ fy }: { fy: string }) {
  const t = useTds(fy).data;
  if (!t) return null;
  return (
    <div className="card">
      <div className="card-header"><h2>TDS · {t.fy}</h2><span className="muted">Deducted {m(t.deducted.reduce((s, d) => s + d.tds, 0))} · deposited {m(t.deposited)} · balance payable {m(t.payable_balance)}</span></div>
      <Warnings list={t.warnings} />
      <div className="card-body muted" style={{ paddingTop: 0 }}>As a company you must deduct TDS whenever a payment crosses the section threshold (e.g. 194C contractors, 194J professional fees, 194I rent). Record TDS on supplier payments; deposit it with challan 281 by the 7th of the next month (30 April for March).</div>
      <h3 className="field-label" style={{ padding: '0 16px' }}>TDS we deducted (for 26Q)</h3>
      <table className="table">
        <thead><tr><th>Month</th><th>Section</th><th className="num">Payments</th><th className="num">Amount paid</th><th className="num">TDS</th><th>Deposit by</th></tr></thead>
        <tbody>{t.deducted.map((d) => <tr key={`${d.month}${d.section}`}><td>{d.month}</td><td>{d.section}</td><td className="num">{d.payments}</td><td className="num">{m(d.paid)}</td><td className="num">{m(d.tds)}</td><td className="nowrap">{fmtDate(d.due)}</td></tr>)}</tbody>
      </table>
      <table className="table">
        <thead><tr><th>Deductee</th><th>PAN</th><th>Section</th><th>Date</th><th>Quarter</th><th className="num">Paid</th><th className="num">TDS</th></tr></thead>
        <tbody>{t.deductees.map((d, i) => <tr key={i}><td>{d.party}</td><td className={d.pan ? undefined : 'field-error'}>{d.pan ?? 'missing'}</td><td>{d.section}</td><td className="nowrap">{fmtDate(d.date)}</td><td>{d.quarter}</td><td className="num">{m(d.paid)}</td><td className="num">{m(d.tds)}</td></tr>)}</tbody>
      </table>
      <h3 className="field-label" style={{ padding: '16px 16px 0' }}>TDS customers deducted from us (tick against Form 26AS)</h3>
      <table className="table">
        <thead><tr><th>Customer</th><th>PAN</th><th>Section</th><th>Quarter</th><th className="num">Amount</th><th className="num">TDS</th></tr></thead>
        <tbody>{t.received.map((d, i) => <tr key={i}><td>{d.party}</td><td>{d.pan ?? '–'}</td><td>{d.section}</td><td>{d.quarter}</td><td className="num">{m(d.amount)}</td><td className="num">{m(d.tds)}</td></tr>)}</tbody>
      </table>
    </div>
  );
}
