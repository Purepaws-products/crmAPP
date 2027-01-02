import { useState, type FormEvent, type InputHTMLAttributes } from 'react';
import { AlertTriangle, Clock, Plus, Truck, X } from 'lucide-react';
import {
  AUTO_DELIVER_HOURS,
  CHANNEL_LABELS,
  COURIERS,
  COURIER_LABELS,
  EXCEPTION_LABELS,
  OFFLINE_CHANNELS,
  PAYMENT_LABELS,
  isUnshipped,
  isZoho,
  normalizeIndianPhone,
  validAwb,
  type OfflineChannel,
  type OrderCard,
  type OrderChannel,
  type PaymentStatus,
  type Courier,
} from '../../shared/orders.ts';
import { ApiError, useCreateOrder, useItems, useOrderAction, useShipPlan } from '../api.ts';
import { fmtCurrency, fmtNumber, fmtQty, fmtRelative } from '../format.ts';
import { Modal } from './Modal.tsx';
import { SlipPhoto, type SlipReading } from './SlipPhoto.tsx';
import { COURIER_COMPANIES } from '../../shared/shipping.ts';
import { useToast } from './Toast.tsx';

export function ChannelBadge({ channel }: { channel: OrderChannel }) {
  return <span className={`chip chip-${channel}`}>{CHANNEL_LABELS[channel]}</span>;
}

export function ZohoBadge() {
  return <span className="chip chip-zoho" title="From a Zoho Books invoice">Zoho</span>;
}

export function PaymentBadge({ status }: { status: PaymentStatus }) {
  const cls = status === 'pending' ? 'badge stock-low' : status === 'paid' ? 'badge won' : status === 'refunded' || status === 'unpaid' ? 'badge lost' : 'badge';
  return <span className={cls}>{PAYMENT_LABELS[status]}</span>;
}

export const courierText = (o: Pick<OrderCard, 'courier' | 'courier_name'>) =>
  o.courier === 'other' ? o.courier_name || 'Other courier' : o.courier ? COURIER_LABELS[o.courier] + (o.courier_name ? ` · ${o.courier_name}` : '') : null;

const itemSummary = (o: OrderCard) => o.items.map((i) => `${fmtNumber(i.quantity)}× ${i.sku || i.name}`).join(' · ');

/** "Placed 3h ago", or for shipped orders the 96-hour auto-delivery countdown. */
export function OrderClock({ o }: { o: OrderCard }) {
  if (o.stage === 'shipped' && o.shipped_at) {
    if (o.exception) return <span className="order-clock bad"><AlertTriangle aria-hidden /> {EXCEPTION_LABELS[o.exception]}</span>;
    if (!validAwb(o.awb, o.phone))
      return <span className="order-clock" title="Without an AWB it is never marked delivered by itself"><Clock aria-hidden /> Shipped {fmtRelative(o.shipped_at)}</span>;
    if (o.auto_deliver_off) return <span className="order-clock" title="Moved back from Delivered"><Clock aria-hidden /> Auto-delivery off</span>;
    const due = new Date(o.shipped_at).getTime() + AUTO_DELIVER_HOURS * 3_600_000;
    const hours = Math.ceil((due - Date.now()) / 3_600_000);
    return (
      <span className="order-clock" title={`Counts as delivered ${AUTO_DELIVER_HOURS} hours after shipping unless the courier reports a problem`}>
        <Clock aria-hidden /> {hours > 0 ? `Auto-delivers in ${hours < 48 ? `${hours}h` : `${Math.ceil(hours / 24)}d`}` : 'Delivering on next check'}
      </span>
    );
  }
  if (o.stage === 'delivered' && o.delivered_at)
    return <span className="order-clock"><Clock aria-hidden /> Delivered {fmtRelative(o.delivered_at)}{o.delivered_by === 'auto' ? ' (auto)' : ''}</span>;
  const old = Date.now() - new Date(o.placed_at).getTime() > 48 * 3_600_000;
  return <span className={`order-clock${old && isUnshipped(o.stage) ? ' warn' : ''}`}><Clock aria-hidden /> Placed {fmtRelative(o.placed_at)}</span>;
}

export function OrderCardView({
  o,
  onOpen,
  onDragStart,
  onDragEnd,
  dragging,
  selected,
  onSelect,
}: {
  o: OrderCard;
  onOpen: () => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  dragging?: boolean;
  selected?: boolean;
  /** Given, the card has a tick box; Ctrl or ⌘ click ticks it too. */
  onSelect?: () => void;
}) {
  const courier = courierText(o);
  const movable = !!onDragStart && o.stage !== 'cancelled';
  const card = (
    <button
      className={`order-card${o.exception ? ' has-exception' : ''}${dragging ? ' dragging' : ''}${movable ? ' movable' : ''}${selected ? ' selected' : ''}`}
      onClick={(e) => (onSelect && (e.ctrlKey || e.metaKey) ? onSelect() : onOpen())}
      draggable={movable}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', String(o.id));
        e.dataTransfer.effectAllowed = 'move';
        onDragStart?.();
      }}
      onDragEnd={onDragEnd}
    >
      <div className="oc-top">
        <span className="ticket">#{o.number}</span>
        <ChannelBadge channel={o.channel} />
        {isZoho(o) && <ZohoBadge />}
        <span className="oc-total num">{fmtCurrency(o.total)}</span>
      </div>
      <div className="oc-name">{o.customer_name}</div>
      {o.external_ref && <div className="oc-meta">Ref {o.external_ref}</div>}
      <div className="oc-meta">{[o.phone, o.city].filter(Boolean).join(' · ') || <span className="subtle">No phone</span>}</div>
      <div className="oc-items">{itemSummary(o) || <span className="subtle">No items</span>}</div>
      {o.batches.length > 0 && (
        <div className="oc-batches num">{isUnshipped(o.stage) ? 'From ' : 'Batches '}{o.batches.join(', ')}</div>
      )}
      {courier && (
        <div className="oc-courier"><Truck aria-hidden /> {courier}{o.awb ? <span className="num"> · {o.awb}</span> : null}</div>
      )}
      <div className="oc-foot">
        <PaymentBadge status={o.payment_status} />
        {o.stage === 'packing' && o.packed && <span className="badge won">Packed</span>}
        {o.stage === 'packing' && validAwb(o.awb, o.phone) && <span className="badge" title="Booked with the courier. Mark it shipped when it is collected">AWB ready</span>}
        {isUnshipped(o.stage) && !o.history_only && o.stock_ready != null && (
          <span className={o.stock_ready ? 'badge won' : 'badge stock-out'}>{o.stock_ready ? 'Stock ready' : 'Stock short'}</span>
        )}
        {o.stock_status === 'short' && <span className="badge stock-out">Shipped short</span>}
        {o.history_only && <span className="badge lost">Imported</span>}
        {o.stage === 'shipped' && !o.awb && !o.history_only && (
          <span className="badge stock-low" title={o.manual_dispatch ? 'Handed in by hand: add the AWB with AWBs from receipts in the Shipped column' : 'The customer gets shipping details once the AWB is added'}>
            {o.manual_dispatch ? 'Manual · needs AWB' : 'Needs AWB'}
          </span>
        )}
        <OrderClock o={o} />
      </div>
    </button>
  );
  if (!onSelect) return card;
  return (
    <div className="card-pick">
      <input type="checkbox" className="pick" checked={!!selected} onChange={onSelect} aria-label={`Select order #${o.number}`} />
      {card}
    </div>
  );
}

// ---------- tracking fields ----------

export interface TrackingValues {
  courier: Courier;
  courierName: string;
  awb: string;
  url: string;
}

export const trackingValues = (o: OrderCard): TrackingValues => ({
  courier: o.courier ?? 'shiprocket',
  courierName: o.courier_name ?? '',
  awb: o.awb ?? '',
  url: o.tracking_url ?? '',
});

/** Courier, AWB, link and the slip photo, shared by the ship form and Edit tracking. */
export function TrackingFields({ order, v, set }: { order: OrderCard; v: TrackingValues; set: (patch: Partial<TrackingValues>) => void }) {
  const onRead = (r: SlipReading) => {
    const patch: Partial<TrackingValues> = {};
    if (!v.awb.trim() && r.awbs[0]) patch.awb = r.awbs[0];
    if (r.aggregator) patch.courier = r.aggregator;
    else if (r.courier) patch.courier = 'other';
    if (r.courier && !v.courierName.trim()) patch.courierName = r.courier;
    set(patch);
  };
  return (
    <div className="form-grid">
      <div className="field full">
        <span className="field-label">Sent with</span>
        <div className="seg seg-wide" role="group" aria-label="Courier">
          {COURIERS.map((c) => (
            <button key={c} type="button" aria-pressed={v.courier === c} onClick={() => set({ courier: c })}>{COURIER_LABELS[c]}</button>
          ))}
        </div>
      </div>
      <label className="field full">
        <span className="field-label">{v.courier === 'other' ? 'Courier name' : 'Delivery partner (optional)'}</span>
        <input
          className="input"
          value={v.courierName}
          onChange={(e) => set({ courierName: e.target.value })}
          list="courier-companies"
          placeholder="DTDC, Delhivery, India Post…"
        />
        <datalist id="courier-companies">
          {COURIER_COMPANIES.map((c) => <option key={c.key} value={c.name} />)}
        </datalist>
      </label>
      <label className="field">
        <span className="field-label">AWB / tracking number</span>
        <input className="input num" value={v.awb} onChange={(e) => set({ awb: e.target.value.toUpperCase() })} autoCapitalize="characters" />
      </label>
      <label className="field">
        <span className="field-label">Tracking link (optional)</span>
        <input className="input" type="url" value={v.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://" />
      </label>
      <div className="field full">
        <span className="field-label">Photo of the slip (optional)</span>
        <SlipPhoto orderId={order.id} hasSlip={order.has_slip} onRead={onRead} onPickAwb={(awb) => set({ awb })} />
        <p className="subtle" style={{ margin: 0 }}>
          {v.awb.trim()
            ? 'The customer gets the courier, tracking number and link on WhatsApp and email when you save.'
            : 'Without a tracking number the customer isn’t told yet. They get the details as soon as you add it.'}
        </p>
      </div>
    </div>
  );
}

// ---------- ship ----------

export function ShipModal({ order, onClose, thenDeliver = false }: { order: OrderCard; onClose: () => void; thenDeliver?: boolean }) {
  const toast = useToast();
  const act = useOrderAction();
  const { data: plan } = useShipPlan(order.id);
  const [v, setV] = useState(() => trackingValues(order));
  const [packing, setPacking] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (v.courier === 'other' && !v.courierName.trim()) return setError('Enter the courier name.');
    try {
      await act.mutateAsync({
        id: order.id,
        action: 'ship',
        body: {
          courier: v.courier,
          courier_name: v.courierName.trim() || null,
          awb: v.awb.trim() || null,
          tracking_url: v.url.trim() || null,
          packing: plan?.packing.map((p) => ({ item_id: p.item_id, quantity: Number(packing[p.item_id] ?? p.quantity) || 0 })),
        },
      });
      if (thenDeliver) await act.mutateAsync({ id: order.id, action: 'deliver' });
      toast(`#${order.number} ${thenDeliver ? 'shipped and delivered' : 'shipped'}`);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? (err.fieldErrors.tracking_url?.[0] ?? err.message) : 'Something went wrong. Please try again.');
    }
  };

  const short = plan?.goods.filter((g) => g.on_hand < g.quantity) ?? [];
  return (
    <Modal
      title={thenDeliver ? `Ship and deliver #${order.number}` : `Ship #${order.number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="ship-form" disabled={act.isPending}>
            <Truck aria-hidden /> {act.isPending ? 'Saving…' : thenDeliver ? 'Ship and mark delivered' : 'Mark shipped'}
          </button>
        </>
      }
    >
      <form id="ship-form" onSubmit={submit} noValidate>
        {error && <div className="form-error" role="alert">{error}</div>}
        <TrackingFields order={order} v={v} set={(p) => setV((x) => ({ ...x, ...p }))} />

        <h3 className="field-label" style={{ margin: '20px 0 8px' }}>Taken from stock</h3>
        {!plan ? (
          <div className="subtle">Working it out…</div>
        ) : (
          <div className="component-grid">
            {plan.goods.map((g) => (
              <div key={g.item_id} className="component-row">
                <span>
                  {g.name}
                  <span className={g.on_hand < g.quantity ? 'field-error' : 'subtle'}>
                    {' '}· {g.on_hand < g.quantity ? `only ${fmtQty(g.on_hand, g.unit)} on record` : g.lots.length ? `from ${g.lots.join(', ')}` : ''}
                  </span>
                </span>
                <span className="num">{fmtQty(g.quantity, g.unit)}</span>
              </div>
            ))}
            {plan.packing.map((p) => (
              <label key={p.item_id} className="component-row">
                <span>{p.name} <span className="subtle">· {fmtQty(p.on_hand, p.unit)} in stock</span></span>
                <input
                  className="input input-qty"
                  type="number"
                  min={0}
                  step={1}
                  inputMode="numeric"
                  aria-label={`${p.name} used`}
                  value={packing[p.item_id] ?? String(p.quantity)}
                  onChange={(e) => setPacking((s) => ({ ...s, [p.item_id]: e.target.value }))}
                />
              </label>
            ))}
          </div>
        )}
        {short.length > 0 && <p className="note-line" style={{ marginTop: 12 }}>Stock on record is short. The order still ships and is flagged so the counts can be corrected.</p>}
        {!!plan?.untracked.length && <p className="subtle">Not stock-tracked: {plan.untracked.join(', ')}</p>}
      </form>
    </Modal>
  );
}

// ---------- new offline order ----------

interface Line {
  key: number;
  item_id: string;
  quantity: string;
  unit_price: string;
}
let nextKey = 1;

export function NewOrderModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const toast = useToast();
  const create = useCreateOrder();
  const { data: finished } = useItems('finished');
  const products = (finished ?? []).filter((p) => p.active);
  const [channel, setChannel] = useState<OfflineChannel>('whatsapp');
  const [v, setV] = useState({ customer_name: '', phone: '', email: '', address_1: '', address_2: '', city: '', state: 'Kerala', postcode: '', notes: '' });
  const [payment, setPayment] = useState<PaymentStatus>('paid');
  const [lines, setLines] = useState<Line[]>([{ key: nextKey++, item_id: '', quantity: '1', unit_price: '' }]);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
  const set = (k: keyof typeof v, val: string) => setV((s) => ({ ...s, [k]: val }));
  const total = lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0);
  const phoneOk = !v.phone.trim() || !!normalizeIndianPhone(v.phone);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setErrors({});
    const items = lines.filter((l) => l.item_id).map((l) => ({ item_id: Number(l.item_id), quantity: Number(l.quantity), unit_price: Number(l.unit_price) || 0 }));
    if (!items.length) return setError('Add at least one product.');
    try {
      const o = await create.mutateAsync({
        channel,
        customer_name: v.customer_name,
        phone: v.phone || null,
        email: v.email || null,
        address_1: v.address_1 || null,
        address_2: v.address_2 || null,
        city: v.city || null,
        state: v.state || null,
        postcode: v.postcode || null,
        payment_status: payment,
        notes: v.notes || null,
        lead_id: null,
        items,
      });
      toast(`Order #${o.number} added to New`);
      onCreated(o.id);
      onClose();
    } catch (err) {
      if (err instanceof ApiError) {
        setErrors(err.fieldErrors ?? {});
        setError(err.message === 'Validation failed' ? 'Please fix the highlighted fields.' : err.message);
      } else setError('Something went wrong. Please try again.');
    }
  };

  const field = (k: keyof typeof v, label: string, props: InputHTMLAttributes<HTMLInputElement> = {}, full = false) => (
    <label className={`field${full ? ' full' : ''}`}>
      <span className="field-label">{label}</span>
      <input className={`input${errors[k] ? ' invalid' : ''}`} value={v[k]} onChange={(e) => set(k, e.target.value)} {...props} />
      {errors[k] && <span className="error">{errors[k]![0]}</span>}
    </label>
  );

  return (
    <Modal
      title="New order"
      onClose={onClose}
      footer={
        <>
          <span className="modal-total num">{fmtCurrency(total)}</span>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="order-form" disabled={create.isPending}>
            {create.isPending ? 'Saving…' : 'Add order'}
          </button>
        </>
      }
    >
      <form id="order-form" onSubmit={submit} noValidate>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="form-grid">
          <div className="field full">
            <span className="field-label">Channel</span>
            <div className="seg seg-wide" role="group" aria-label="Channel">
              {OFFLINE_CHANNELS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={channel === c}
                  onClick={() => {
                    setChannel(c);
                    if (c === 'offline_retail' && payment === 'paid') setPayment('credit');
                  }}
                >
                  {CHANNEL_LABELS[c]}
                </button>
              ))}
            </div>
          </div>
          {field('customer_name', channel === 'offline_retail' ? 'Store name *' : 'Customer name *', { autoFocus: true })}
          <label className="field">
            <span className="field-label">Phone</span>
            <input className={`input${!phoneOk || errors.phone ? ' invalid' : ''}`} type="tel" inputMode="tel" value={v.phone} onChange={(e) => set('phone', e.target.value)} placeholder="98xxxxxxxx" />
            <span className={phoneOk ? 'subtle' : 'error'}>{!v.phone.trim() ? 'Used for WhatsApp updates' : phoneOk ? normalizeIndianPhone(v.phone) : 'Not a valid Indian mobile; no WhatsApp updates'}</span>
          </label>
          {field('address_1', 'Address', {}, true)}
          {field('address_2', 'Address line 2', {}, true)}
          {field('city', 'City')}
          {field('postcode', 'PIN code', { inputMode: 'numeric' })}
          {field('email', 'Email', { type: 'email' })}
          <label className="field">
            <span className="field-label">Payment</span>
            <select className="select" value={payment} onChange={(e) => setPayment(e.target.value as PaymentStatus)}>
              {(['paid', 'pending', 'cod', 'credit'] as const).map((p) => <option key={p} value={p}>{PAYMENT_LABELS[p]}</option>)}
            </select>
          </label>

          <div className="field full">
            <span className="field-label">Products</span>
            <div className="order-lines">
              {lines.map((l) => (
                <div key={l.key} className="order-line">
                  <select
                    className="select"
                    aria-label="Product"
                    value={l.item_id}
                    onChange={(e) => {
                      const p = products.find((x) => String(x.id) === e.target.value);
                      setLines((ls) => ls.map((x) => (x.key === l.key ? { ...x, item_id: e.target.value, unit_price: p?.sale_price != null ? String(p.sale_price) : x.unit_price } : x)));
                    }}
                  >
                    <option value="">Choose…</option>
                    {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <input className="input" type="number" min={1} step={1} inputMode="numeric" aria-label="Quantity" value={l.quantity} onChange={(e) => setLines((ls) => ls.map((x) => (x.key === l.key ? { ...x, quantity: e.target.value } : x)))} />
                  <input className="input" type="number" min={0} step="any" inputMode="decimal" aria-label="Price each" placeholder="Price" value={l.unit_price} onChange={(e) => setLines((ls) => ls.map((x) => (x.key === l.key ? { ...x, unit_price: e.target.value } : x)))} />
                  <button type="button" className="icon-btn" aria-label="Remove" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((x) => x.key !== l.key) : ls))}>
                    <X size={16} />
                  </button>
                </div>
              ))}
              <button type="button" className="btn btn-sm" onClick={() => setLines((ls) => [...ls, { key: nextKey++, item_id: '', quantity: '1', unit_price: '' }])}>
                <Plus aria-hidden /> Add product
              </button>
            </div>
          </div>
          <label className="field full">
            <span className="field-label">Notes</span>
            <textarea className="textarea" value={v.notes} onChange={(e) => set('notes', e.target.value)} placeholder={channel === 'offline_retail' ? 'Credit terms, delivery instructions…' : ''} />
          </label>
        </div>
      </form>
    </Modal>
  );
}
