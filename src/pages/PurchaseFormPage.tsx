import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Plus, X } from 'lucide-react';
import { ITEM_STAGES, ITEM_STAGE_LABELS, type ItemSummary, type PurchaseBill } from '../../shared/erp.ts';
import { ApiError, useDeleteBill, useItems, useRecordPurchase, useSuppliers } from '../api.ts';
import { BillPicker } from '../components/BillPicker.tsx';
import { fmtCurrency, fmtQty, todayISO } from '../format.ts';
import { SupplierFormModal } from '../components/ErpParts.tsx';
import { useToast } from '../components/Toast.tsx';

interface Line {
  key: number;
  item_id: string;
  quantity: string;
  unit_price: string;
  lot_code: string;
  expires_at: string;
}

let nextKey = 1;
const blankLine = (item_id = ''): Line => ({ key: nextKey++, item_id, quantity: '', unit_price: '', lot_code: '', expires_at: '' });

export function PurchaseFormPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { data: items } = useItems();
  const { data: suppliers } = useSuppliers();
  const record = useRecordPurchase();

  const [supplierId, setSupplierId] = useState('');
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [invoice, setInvoice] = useState('');
  const [date, setDate] = useState(todayISO());
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<Line[]>(() => [blankLine(params.get('item') ?? '')]);
  const [error, setError] = useState<string | null>(null);
  const [bills, setBills] = useState<PurchaseBill[]>([]);
  const deleteBill = useDeleteBill();

  const stockable = (items ?? []).filter((i) => !i.is_bundle && i.active);
  const byId = new Map(stockable.map((i) => [String(i.id), i]));
  const setLine = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const total = lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const filled = lines.filter((l) => l.item_id);
    if (!filled.length) return setError('Choose at least one item.');
    const bad = filled.find((l) => !(Number(l.quantity) > 0) || l.unit_price === '' || Number(l.unit_price) < 0);
    if (bad) return setError(`Enter a quantity and price for ${byId.get(bad.item_id)?.name ?? 'every item'}.`);
    try {
      await record.mutateAsync({
        supplier_id: supplierId ? Number(supplierId) : null,
        invoice_ref: invoice || null,
        purchased_at: date,
        notes: notes || null,
        bill_ids: bills.map((b) => b.id),
        lines: filled.map((l) => ({
          item_id: Number(l.item_id),
          quantity: Number(l.quantity),
          unit_price: Number(l.unit_price),
          lot_code: l.lot_code || null,
          expires_at: l.expires_at || null,
        })),
      });
      toast('Purchase recorded. Stock updated.');
      navigate('/purchases');
    } catch (err) {
      setError(err instanceof ApiError ? (err.message === 'Validation failed' ? 'Some details need fixing. Check dates and amounts.' : err.message) : 'Something went wrong. Please try again.');
    }
  };

  return (
    <>
      <Link to="/purchases" className="back-link"><ArrowLeft aria-hidden /> Purchases</Link>
      <div className="page-header">
        <div>
          <h1>Record purchase</h1>
          <p className="muted page-sub">Enter what arrived, as it appears on the bill. Each line becomes a stock lot.</p>
        </div>
      </div>

      <form onSubmit={submit} noValidate>
        {error && <div className="form-error" role="alert">{error}</div>}

        <div className="card">
          <div className="card-header">
            <h2>Bill</h2>
            <span className="subtle">Optional. Keeps a copy with the purchase.</span>
          </div>
          <div className="card-body">
            <BillPicker
              bills={bills}
              onAdd={(b) => setBills((s) => [...s, b])}
              onRemove={(b) => {
                setBills((s) => s.filter((x) => x.id !== b.id));
                deleteBill.mutate(b.id);
              }}
            />
          </div>
        </div>

        <div className="card">
          <div className="card-body form-grid purchase-head">
            <label className="field">
              <span className="field-label">Supplier</span>
              <select
                className="select"
                value={supplierId}
                onChange={(e) => (e.target.value === 'new' ? setAddingSupplier(true) : setSupplierId(e.target.value))}
              >
                <option value="">No supplier</option>
                {suppliers?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                <option value="new">+ Add a new supplier…</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Invoice / bill number</span>
              <input className="input" value={invoice} onChange={(e) => setInvoice(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Date received</span>
              <input className="input" type="date" value={date} max={todayISO()} onChange={(e) => setDate(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Notes</span>
              <input className="input" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" />
            </label>
          </div>
        </div>

        <div className="card">
          <div className="card-header"><h2>Items</h2></div>
          <div className="card-body purchase-lines">
            {lines.map((l, idx) => {
              const item = byId.get(l.item_id);
              return (
                <div className="purchase-line" key={l.key}>
                  <label className="field pl-item">
                    <span className="field-label">Item {lines.length > 1 ? idx + 1 : ''}</span>
                    <ItemSelect items={stockable} value={l.item_id} onChange={(v) => setLine(l.key, { item_id: v })} />
                  </label>
                  <label className="field pl-qty">
                    <span className="field-label">Quantity{item ? ` (${item.purchase_unit})` : ''}</span>
                    <input className="input" type="number" min={0} step="any" inputMode="decimal" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
                  </label>
                  <label className="field pl-price">
                    <span className="field-label">Price per {item?.purchase_unit ?? 'unit'}</span>
                    <input className="input" type="number" min={0} step="any" inputMode="decimal" value={l.unit_price} onChange={(e) => setLine(l.key, { unit_price: e.target.value })} />
                  </label>
                  <label className="field pl-lot">
                    <span className="field-label">Lot / batch no.</span>
                    <input className="input" value={l.lot_code} onChange={(e) => setLine(l.key, { lot_code: e.target.value })} placeholder="From the pack" />
                  </label>
                  <label className="field pl-exp">
                    <span className="field-label">Use by</span>
                    <input className="input" type="date" value={l.expires_at} onChange={(e) => setLine(l.key, { expires_at: e.target.value })} />
                  </label>
                  <div className="pl-total">
                    <span className="num">{fmtCurrency((Number(l.quantity) || 0) * (Number(l.unit_price) || 0))}</span>
                    {item && Number(l.quantity) > 0 && item.purchase_factor !== 1 && (
                      <span className="subtle">{fmtQty(Number(l.quantity) * item.purchase_factor, item.unit)}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="icon-btn pl-remove"
                    aria-label="Remove line"
                    disabled={lines.length === 1}
                    onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                  >
                    <X size={16} />
                  </button>
                  {item?.cold_storage && !l.expires_at && <p className="pl-hint">Meat: add the use-by date so the oldest is used first.</p>}
                </div>
              );
            })}
            <button type="button" className="btn btn-sm" onClick={() => setLines((ls) => [...ls, blankLine()])}>
              <Plus aria-hidden /> Add another item
            </button>
          </div>
          <div className="purchase-foot">
            <span className="muted">Total</span>
            <span className="purchase-total num">{fmtCurrency(total)}</span>
          </div>
        </div>

        <div className="form-actions">
          <Link className="btn" to="/purchases">Cancel</Link>
          <button className="btn btn-primary" type="submit" disabled={record.isPending}>
            {record.isPending ? 'Saving…' : 'Record purchase'}
          </button>
        </div>
      </form>

      {addingSupplier && (
        <SupplierFormModal onClose={() => setAddingSupplier(false)} onSaved={(s) => setSupplierId(String(s.id))} />
      )}
    </>
  );
}

function ItemSelect({ items, value, onChange }: { items: ItemSummary[]; value: string; onChange: (v: string) => void }) {
  return (
    <select className="select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose an item…</option>
      {ITEM_STAGES.map((stage) => {
        const group = items.filter((i) => i.stage === stage);
        if (!group.length) return null;
        return (
          <optgroup key={stage} label={ITEM_STAGE_LABELS[stage]}>
            {group.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
          </optgroup>
        );
      })}
    </select>
  );
}
