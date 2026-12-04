import { useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Download, HardDriveDownload, Snowflake, ShieldAlert } from 'lucide-react';
import {
  ITEM_CATEGORIES,
  ITEM_CATEGORY_LABELS,
  ITEM_STAGES,
  ITEM_STAGE_LABELS,
  type AdjustmentReason,
  type InventoryAlert,
  type Item,
  type ItemDetail,
  type ItemStage,
  type ItemSummary,
  type Supplier,
} from '../../shared/erp.ts';
import {
  ApiError,
  useAdjustStock,
  useBackupNow,
  useBackups,
  useItems,
  useSaveItem,
  useSaveSupplier,
  type ItemInput,
  type SupplierInput,
} from '../api.ts';
import { daysUntil, fmtDate, fmtNumber, fmtPrice, fmtQty, fmtRelative } from '../format.ts';
import { Modal } from './Modal.tsx';
import { useToast } from './Toast.tsx';

// ---------- small display pieces ----------

/** Cost per purchase unit, e.g. "₹800 / kg". */
export const costPerPurchaseUnit = (i: Pick<Item, 'unit_cost' | 'purchase_factor' | 'purchase_unit'>) =>
  i.unit_cost > 0 ? `${fmtPrice(i.unit_cost * i.purchase_factor)} / ${i.purchase_unit}` : '–';

export function StockBadge({ item }: { item: ItemSummary }) {
  if (item.is_bundle)
    return <span className={item.buildable ? 'badge won' : 'badge lost'}>{item.buildable ? `Can make ${fmtNumber(item.buildable)}` : 'Can’t make'}</span>;
  if (item.reorder_level != null && item.on_hand <= 0) return <span className="badge stock-out">Out of stock</span>;
  if (item.low) return <span className="badge stock-low">Low</span>;
  if (item.on_hand <= 0) return <span className="badge lost">None</span>;
  return <span className="badge won">In stock</span>;
}

export function ExpiryText({ iso }: { iso: string | null }) {
  if (!iso) return <span className="subtle">–</span>;
  const d = daysUntil(iso);
  const cls = d < 0 ? 'expiry-past' : d <= 14 ? 'expiry-soon' : undefined;
  return (
    <span className={cls} title={fmtDate(iso)}>
      {d < 0 ? `Expired ${fmtDate(iso)}` : d === 0 ? 'Today' : d <= 60 ? `${d} ${d === 1 ? 'day' : 'days'}` : fmtDate(iso)}
    </span>
  );
}

export function ItemFlags({ item }: { item: Pick<Item, 'regulated' | 'cold_storage'> }) {
  return (
    <>
      {item.regulated && (
        <span className="flag flag-reg" title="Regulated: dose exactly as the recipe states">
          <ShieldAlert aria-hidden /> Regulated
        </span>
      )}
      {item.cold_storage && (
        <span className="flag" title="Keep chilled or frozen">
          <Snowflake aria-hidden /> Cold storage
        </span>
      )}
    </>
  );
}

const ALERT_LABEL: Record<InventoryAlert['kind'], string> = {
  out_of_stock: 'Out of stock',
  expired: 'Expired',
  low_stock: 'Low stock',
  expiring: 'Expiring soon',
  short_for_orders: 'Short for orders',
  runs_out_soon: 'Runs out soon',
  count_gap: 'Count gap',
};

export function AlertList({ alerts, limit = 8 }: { alerts: InventoryAlert[]; limit?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? alerts : alerts.slice(0, limit);
  return (
    <div className="card alert-card">
      <div className="card-header">
        <h2><AlertTriangle aria-hidden className="alert-icon" /> Needs attention</h2>
        <span className="subtle">{fmtNumber(alerts.length)} {alerts.length === 1 ? 'alert' : 'alerts'}</span>
      </div>
      <ul className="alert-list">
        {shown.map((a, i) => (
          <li key={`${a.kind}-${a.item_id}-${a.lot_id ?? i}`}>
            <span className={`alert-kind alert-${a.kind}`}>{ALERT_LABEL[a.kind]}</span>
            <Link to={`/inventory/${a.item_id}`} className="alert-item">{a.name}</Link>
            <span className="subtle alert-detail">
              {a.kind === 'low_stock' && a.unit && `${fmtQty(a.on_hand ?? 0, a.unit)} left, reorder at ${fmtQty(a.reorder_level ?? 0, a.unit)}`}
              {a.kind === 'out_of_stock' && (a.message === 'Out of stock' ? 'Record a purchase to restock' : a.message)}
              {(a.kind === 'short_for_orders' || a.kind === 'runs_out_soon' || a.kind === 'count_gap') && a.message}
              {(a.kind === 'expiring' || a.kind === 'expired') && a.unit && `${a.message} · ${fmtQty(a.on_hand ?? 0, a.unit)}`}
            </span>
          </li>
        ))}
      </ul>
      {alerts.length > limit && (
        <div className="card-foot">
          <button className="link-btn" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${alerts.length}`}</button>
        </div>
      )}
    </div>
  );
}

// ---------- form helpers ----------

function useFormErrors() {
  const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const fail = (err: unknown) => {
    if (err instanceof ApiError) {
      setErrors(err.fieldErrors ?? {});
      setFormError(err.message === 'Validation failed' ? 'Please fix the highlighted fields.' : err.message);
    } else setFormError('Something went wrong. Please try again.');
  };
  const reset = () => {
    setErrors({});
    setFormError(null);
  };
  return { errors, formError, fail, reset, setFormError };
}

function Field({ label, error, children, full, hint }: { label: string; error?: string[]; children: ReactNode; full?: boolean; hint?: ReactNode }) {
  return (
    <label className={`field${full ? ' full' : ''}`}>
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="subtle">{hint}</span>}
      {error && <span className="error">{error[0]}</span>}
    </label>
  );
}

const num = (v: string) => (v.trim() === '' ? null : Number(v));
const str = (v: number | null | undefined) => (v == null ? '' : String(v));

// ---------- item create / edit ----------

const STAGE_DEFAULTS: Record<ItemStage, Pick<Item, 'category' | 'unit' | 'purchase_unit' | 'purchase_factor'>> = {
  pre_production: { category: 'spice', unit: 'g', purchase_unit: 'kg', purchase_factor: 1000 },
  post_production: { category: 'pouch', unit: 'pcs', purchase_unit: 'pcs', purchase_factor: 1 },
  packing: { category: 'courier', unit: 'pcs', purchase_unit: 'pcs', purchase_factor: 1 },
  finished: { category: 'jerky', unit: 'pcs', purchase_unit: 'pcs', purchase_factor: 1 },
};

export function ItemFormModal({ item, stage, onClose, onSaved }: { item?: ItemDetail; stage?: ItemStage; onClose: () => void; onSaved?: (id: number) => void }) {
  const save = useSaveItem();
  const toast = useToast();
  const { data: finished } = useItems('finished');
  const { errors, formError, fail, reset } = useFormErrors();
  const start = item ?? { ...STAGE_DEFAULTS[stage ?? 'pre_production'], stage: stage ?? 'pre_production' };
  const [v, setV] = useState({
    sku: item?.sku ?? '',
    name: item?.name ?? '',
    stage: start.stage as ItemStage,
    category: start.category,
    unit: start.unit,
    purchase_unit: start.purchase_unit,
    purchase_factor: String(start.purchase_factor),
    reorder: item?.reorder_level != null ? String(item.reorder_level / item.purchase_factor) : '',
    regulated: item?.regulated ?? false,
    cold_storage: item?.cold_storage ?? false,
    shelf_life_days: str(item?.shelf_life_days ?? (stage === 'finished' ? 180 : null)),
    pack_grams: str(item?.pack_grams),
    sale_price: str(item?.sale_price),
    is_bundle: item?.is_bundle ?? false,
    notes: item?.notes ?? '',
    active: item?.active ?? true,
  });
  const [components, setComponents] = useState<Record<number, number>>(
    Object.fromEntries((item?.components ?? []).map((c) => [c.component_id, c.quantity])),
  );
  const set = <K extends keyof typeof v>(k: K, val: (typeof v)[K]) => setV((s) => ({ ...s, [k]: val }));
  const factor = Number(v.purchase_factor) || 1;
  const singles = (finished ?? []).filter((i) => !i.is_bundle && i.id !== item?.id);

  const changeStage = (s: ItemStage) => setV((cur) => ({ ...cur, stage: s, ...(item ? {} : { ...STAGE_DEFAULTS[s], purchase_factor: String(STAGE_DEFAULTS[s].purchase_factor) }) }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    reset();
    const reorder = num(v.reorder);
    const input: ItemInput = {
      sku: v.sku,
      name: v.name,
      stage: v.stage,
      category: v.is_bundle ? 'bundle' : v.category,
      unit: v.unit,
      purchase_unit: v.purchase_unit,
      purchase_factor: factor,
      reorder_level: reorder == null ? null : reorder * factor,
      regulated: v.regulated,
      cold_storage: v.cold_storage,
      shelf_life_days: v.stage === 'finished' ? num(v.shelf_life_days) : null,
      pack_grams: v.stage === 'finished' ? num(v.pack_grams) : null,
      sale_price: v.stage === 'finished' ? num(v.sale_price) : null,
      is_bundle: v.stage === 'finished' && v.is_bundle,
      notes: v.notes || null,
      active: v.active,
    };
    if (input.is_bundle)
      input.components = Object.entries(components)
        .filter(([, q]) => q > 0)
        .map(([id, q]) => ({ component_id: Number(id), quantity: q }));
    try {
      const saved = await save.mutateAsync({ id: item?.id ?? null, input });
      toast(item ? 'Item saved' : 'Item added');
      onSaved?.(saved.id);
      onClose();
    } catch (err) {
      fail(err);
    }
  };

  const hasStock = !!item && item.on_hand > 0;

  return (
    <Modal
      title={item ? `Edit ${item.name}` : 'New item'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="item-form" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : item ? 'Save' : 'Add item'}
          </button>
        </>
      }
    >
      <form id="item-form" onSubmit={submit} noValidate>
        {formError && <div className="form-error" role="alert">{formError}</div>}
        <div className="form-grid">
          <Field label="Name *" error={errors.name}>
            <input className="input" value={v.name} onChange={(e) => set('name', e.target.value)} autoFocus={!item} />
          </Field>
          <Field label="SKU *" error={errors.sku} hint="Short code, e.g. BLACK-PEPPER">
            <input className="input" value={v.sku} onChange={(e) => set('sku', e.target.value.toUpperCase())} />
          </Field>
          <Field label="Stage" error={errors.stage}>
            <select className="select" value={v.stage} onChange={(e) => changeStage(e.target.value as ItemStage)}>
              {ITEM_STAGES.map((s) => <option key={s} value={s}>{ITEM_STAGE_LABELS[s]}</option>)}
            </select>
          </Field>
          {!(v.stage === 'finished' && v.is_bundle) && (
            <Field label="Category" error={errors.category}>
              <select className="select" value={v.category} onChange={(e) => set('category', e.target.value as Item['category'])}>
                {ITEM_CATEGORIES.filter((c) => c !== 'bundle').map((c) => <option key={c} value={c}>{ITEM_CATEGORY_LABELS[c]}</option>)}
              </select>
            </Field>
          )}

          {!(v.stage === 'finished' && v.is_bundle) && (
            <>
              <Field label="Stock counted in" error={errors.unit} hint={hasStock ? 'Locked while the item has stock' : 'g, ml, pcs, cylinder, roll…'}>
                <input className="input" value={v.unit} disabled={hasStock} onChange={(e) => set('unit', e.target.value.trim())} />
              </Field>
              <Field label="Bought in" error={errors.purchase_unit} hint="kg, l, box of 100…">
                <input className="input" value={v.purchase_unit} onChange={(e) => set('purchase_unit', e.target.value)} />
              </Field>
              <Field label={`${v.unit || 'Units'} in one ${v.purchase_unit || 'purchase unit'}`} error={errors.purchase_factor}>
                <input className="input" type="number" min={0} step="any" inputMode="decimal" value={v.purchase_factor} onChange={(e) => set('purchase_factor', e.target.value)} />
              </Field>
              <Field label={`Reorder at (${v.purchase_unit || 'units'})`} error={errors.reorder_level} hint="Leave empty for no low-stock alert">
                <input className="input" type="number" min={0} step="any" inputMode="decimal" value={v.reorder} onChange={(e) => set('reorder', e.target.value)} />
              </Field>
            </>
          )}

          {v.stage === 'finished' && (
            <>
              <Field label="Sale price" error={errors.sale_price}>
                <input className="input" type="number" min={0} step="any" inputMode="decimal" value={v.sale_price} onChange={(e) => set('sale_price', e.target.value)} />
              </Field>
              {!v.is_bundle && (
                <>
                  <Field label="Net weight per pouch (g)" error={errors.pack_grams}>
                    <input className="input" type="number" min={0} step="any" inputMode="decimal" value={v.pack_grams} onChange={(e) => set('pack_grams', e.target.value)} />
                  </Field>
                  <Field label="Shelf life (days)" error={errors.shelf_life_days} hint="Sets the best-before date on new batches">
                    <input className="input" type="number" min={1} step={1} inputMode="numeric" value={v.shelf_life_days} onChange={(e) => set('shelf_life_days', e.target.value)} />
                  </Field>
                </>
              )}
              <label className="check full">
                <input type="checkbox" checked={v.is_bundle} disabled={!!item && item.on_hand > 0} onChange={(e) => set('is_bundle', e.target.checked)} />
                <span>Combo pack made up of other products</span>
              </label>
              {v.is_bundle && (
                <div className="field full">
                  <span className="field-label">What’s inside</span>
                  <div className="component-grid">
                    {singles.map((p) => (
                      <label key={p.id} className="component-row">
                        <span>{p.name} <span className="subtle">{p.sku}</span></span>
                        <input
                          className="input input-qty"
                          type="number"
                          min={0}
                          step={1}
                          inputMode="numeric"
                          aria-label={`${p.name} per combo`}
                          value={components[p.id] ?? ''}
                          onChange={(e) => setComponents((c) => ({ ...c, [p.id]: Number(e.target.value) || 0 }))}
                        />
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {v.stage !== 'finished' && (
            <div className="field full check-row">
              <label className="check">
                <input type="checkbox" checked={v.cold_storage} onChange={(e) => set('cold_storage', e.target.checked)} />
                <span>Needs cold storage</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={v.regulated} onChange={(e) => set('regulated', e.target.checked)} />
                <span>Regulated (exact dosing)</span>
              </label>
            </div>
          )}

          <Field label="Notes" error={errors.notes} full>
            <textarea className="textarea" value={v.notes} onChange={(e) => set('notes', e.target.value)} />
          </Field>
          {item && (
            <label className="check full">
              <input type="checkbox" checked={!v.active} onChange={(e) => set('active', !e.target.checked)} />
              <span>Archived (hide from lists and alerts)</span>
            </label>
          )}
        </div>
      </form>
    </Modal>
  );
}

// ---------- stock adjustment ----------

const REASONS: { value: AdjustmentReason; label: string; hint: string }[] = [
  { value: 'opening', label: 'Opening stock', hint: 'Stock you already had before using the app' },
  { value: 'adjustment', label: 'Count correction', hint: 'After a stock count, add or remove the difference' },
  { value: 'wastage', label: 'Wastage', hint: 'Spoiled, damaged or spilt' },
  { value: 'return', label: 'Return', hint: 'Unopened stock coming back' },
];

export function AdjustStockModal({ item, onClose }: { item: ItemDetail; onClose: () => void }) {
  const adjust = useAdjustStock();
  const toast = useToast();
  const { errors, formError, fail, reset, setFormError } = useFormErrors();
  const [reason, setReason] = useState<AdjustmentReason>(item.on_hand > 0 ? 'adjustment' : 'opening');
  const [direction, setDirection] = useState<'add' | 'remove'>('add');
  const canUseBig = item.purchase_factor !== 1;
  const [inPurchaseUnits, setInPurchaseUnits] = useState(canUseBig);
  const [qty, setQty] = useState('');
  const [lotCode, setLotCode] = useState('');
  const [expires, setExpires] = useState('');
  const [cost, setCost] = useState('');
  const [lotId, setLotId] = useState('');
  const [note, setNote] = useState('');

  const removing = reason === 'wastage' || (reason === 'adjustment' && direction === 'remove');
  const factor = inPurchaseUnits ? item.purchase_factor : 1;
  const unitLabel = inPurchaseUnits ? item.purchase_unit : item.unit;
  const openLots = item.lots.filter((l) => l.quantity_remaining > 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    reset();
    const q = Number(qty);
    if (!(q > 0)) return setFormError('Enter how much.');
    const base = q * factor;
    try {
      await adjust.mutateAsync({
        id: item.id,
        input: removing
          ? { change: -base, reason, note: note || null, lot_id: lotId ? Number(lotId) : null }
          : {
              change: base,
              reason,
              note: note || null,
              lot_code: lotCode || null,
              expires_at: expires || null,
              unit_cost: cost ? Number(cost) / item.purchase_factor : null,
            },
      });
      toast(removing ? `Removed ${fmtQty(base, item.unit)}` : `Added ${fmtQty(base, item.unit)}`);
      onClose();
    } catch (err) {
      fail(err);
    }
  };

  return (
    <Modal
      title={`Adjust stock: ${item.name}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="adjust-form" disabled={adjust.isPending}>
            {adjust.isPending ? 'Saving…' : removing ? 'Remove stock' : 'Add stock'}
          </button>
        </>
      }
    >
      <form id="adjust-form" onSubmit={submit} noValidate>
        {formError && <div className="form-error" role="alert">{formError}</div>}
        <p className="subtle" style={{ marginTop: 0 }}>On hand now: <strong>{fmtQty(item.on_hand, item.unit)}</strong>. To record stock you bought, use <Link to="/purchases/new">Record purchase</Link> instead.</p>
        <div className="form-grid">
          <Field label="Reason" full hint={REASONS.find((r) => r.value === reason)?.hint}>
            <select className="select" value={reason} onChange={(e) => setReason(e.target.value as AdjustmentReason)}>
              {REASONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </Field>
          {reason === 'adjustment' && (
            <div className="field full">
              <span className="field-label">Direction</span>
              <div className="seg" role="group" aria-label="Direction">
                <button type="button" aria-pressed={direction === 'add'} onClick={() => setDirection('add')}>Add</button>
                <button type="button" aria-pressed={direction === 'remove'} onClick={() => setDirection('remove')}>Remove</button>
              </div>
            </div>
          )}
          <Field label={`Quantity (${unitLabel})`} error={errors.change}>
            <input className="input" type="number" min={0} step="any" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} autoFocus />
          </Field>
          {canUseBig ? (
            <Field label="Counted in">
              <select className="select" value={inPurchaseUnits ? 'p' : 'b'} onChange={(e) => setInPurchaseUnits(e.target.value === 'p')}>
                <option value="p">{item.purchase_unit}</option>
                <option value="b">{item.unit}</option>
              </select>
            </Field>
          ) : <div className="hide-sm" />}

          {removing ? (
            <Field label="Take from" full hint="Default uses the lot that expires first">
              <select className="select" value={lotId} onChange={(e) => setLotId(e.target.value)}>
                <option value="">First to expire</option>
                {openLots.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.lot_code} · {fmtQty(l.quantity_remaining, item.unit)}{l.expires_at ? ` · expires ${fmtDate(l.expires_at)}` : ''}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <>
              <Field label="Lot / batch number" error={errors.lot_code} hint="Leave empty to generate one">
                <input className="input" value={lotCode} onChange={(e) => setLotCode(e.target.value)} />
              </Field>
              <Field label="Use by / expiry" error={errors.expires_at}>
                <input className="input" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
              </Field>
              <Field label={`Cost per ${item.purchase_unit}`} error={errors.unit_cost} hint={item.unit_cost > 0 ? `Empty uses the current average, ${costPerPurchaseUnit(item)}` : 'Optional'}>
                <input className="input" type="number" min={0} step="any" inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} />
              </Field>
            </>
          )}
          <Field label="Note" error={errors.note} full>
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={removing ? 'What happened?' : ''} />
          </Field>
        </div>
      </form>
    </Modal>
  );
}

// ---------- suppliers ----------

export function SupplierFormModal({ supplier, onClose, onSaved }: { supplier?: Supplier; onClose: () => void; onSaved?: (s: Supplier) => void }) {
  const save = useSaveSupplier();
  const toast = useToast();
  const { errors, formError, fail, reset } = useFormErrors();
  const [v, setV] = useState<SupplierInput>({
    name: supplier?.name ?? '',
    contact: supplier?.contact ?? '',
    phone: supplier?.phone ?? '',
    email: supplier?.email ?? '',
    gstin: supplier?.gstin ?? '',
    notes: supplier?.notes ?? '',
  });
  const set = (k: keyof SupplierInput, val: string) => setV((s) => ({ ...s, [k]: val }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    reset();
    try {
      const saved = await save.mutateAsync({ id: supplier?.id ?? null, input: v });
      toast(supplier ? 'Supplier saved' : 'Supplier added');
      onSaved?.(saved);
      onClose();
    } catch (err) {
      fail(err);
    }
  };
  const input = (k: keyof SupplierInput, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <Field label={label} error={errors[k]}>
      <input className="input" value={v[k] ?? ''} onChange={(e) => set(k, e.target.value)} {...props} />
    </Field>
  );
  return (
    <Modal
      title={supplier ? `Edit ${supplier.name}` : 'New supplier'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="supplier-form" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : supplier ? 'Save' : 'Add supplier'}
          </button>
        </>
      }
    >
      <form id="supplier-form" onSubmit={submit} noValidate>
        {formError && <div className="form-error" role="alert">{formError}</div>}
        <div className="form-grid">
          {input('name', 'Business name *', { autoFocus: true })}
          {input('contact', 'Contact person')}
          {input('phone', 'Phone', { type: 'tel' })}
          {input('email', 'Email', { type: 'email' })}
          {input('gstin', 'GSTIN')}
          <div className="hide-sm" />
          <Field label="Notes" error={errors.notes} full>
            <textarea className="textarea" value={v.notes ?? ''} onChange={(e) => set('notes', e.target.value)} placeholder="Payment terms, delivery days, what they supply…" />
          </Field>
        </div>
      </form>
    </Modal>
  );
}

// ---------- backups ----------

const fmtSize = (b: number) => (b > 1_000_000 ? `${(b / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1000))} KB`);

export function BackupsCard() {
  const { data: backups } = useBackups();
  const now = useBackupNow();
  const toast = useToast();
  return (
    <div className="card">
      <div className="card-header">
        <h2>Database backups</h2>
        <button
          className="btn btn-sm"
          disabled={now.isPending}
          onClick={() => now.mutate(undefined, { onSuccess: () => toast('Backup saved'), onError: (e) => toast(e.message) })}
        >
          <HardDriveDownload aria-hidden /> Back up now
        </button>
      </div>
      <div className="card-body">
        <p className="subtle" style={{ marginTop: 0 }}>
          A copy is saved on the server at every restart and once a day. The newest 14 are kept. Customer data is never stored on GitHub.
        </p>
        {!backups?.length ? (
          <p className="subtle">No backups yet.</p>
        ) : (
          <ul className="backup-list">
            {backups.slice(0, 5).map((b) => (
              <li key={b.name}>
                <span>{fmtRelative(b.created_at)} <span className="subtle">· {b.name.includes('startup') ? 'restart' : b.name.includes('manual') ? 'manual' : 'daily'} · {fmtSize(b.size)}</span></span>
                <a className="link-btn" href={`/api/erp/backups/${encodeURIComponent(b.name)}`} download>
                  <Download aria-hidden /> Download
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
