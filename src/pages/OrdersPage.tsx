import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AlertTriangle, Ban, CheckCircle2, Copy, ExternalLink, MessageCircle, Pencil, Plus, RefreshCw, Search, Settings2, Truck, User, X } from 'lucide-react';
import {
  AUTO_DELIVER_HOURS,
  BOARD_STAGES,
  CHANNEL_LABELS,
  COURIERS,
  COURIER_LABELS,
  EXCEPTION_LABELS,
  ORDER_CHANNELS,
  ORDER_STAGE_LABELS,
  type Courier,
  type OrderCard,
  type OrderChannel,
  type OrderDetail,
  type OrderStage,
} from '../../shared/orders.ts';
import { ApiError, useOrder, useOrderAction, useOrderSettings, useOrders, useSyncOrders } from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtQty, fmtRelative } from '../format.ts';
import { ChannelBadge, NewOrderModal, OrderCardView, OrderClock, PaymentBadge, ShipModal, courierText } from '../components/OrderParts.tsx';
import { useOpenLead } from '../components/LeadDrawer.tsx';
import { Modal } from '../components/Modal.tsx';
import { useToast } from '../components/Toast.tsx';

const STAGE_COLORS: Record<OrderStage, string> = {
  new: 'var(--red)',
  shipped: 'var(--stage-negotiation)',
  delivered: 'var(--good)',
  cancelled: 'var(--stage-lost)',
};

function useOpenOrder() {
  const [, setParams] = useSearchParams();
  return useCallback(
    (id: number | null) =>
      setParams((p) => {
        const next = new URLSearchParams(p);
        if (id == null) next.delete('order');
        else next.set('order', String(id));
        return next;
      }),
    [setParams],
  );
}

export function OrdersPage() {
  const [channel, setChannel] = useState<OrderChannel | ''>('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const { data, isLoading, isError } = useOrders({ channel, search: query });
  const sync = useSyncOrders();
  const openOrder = useOpenOrder();
  const toast = useToast();
  const [params] = useSearchParams();
  const raw = params.get('order');
  const openId = raw && /^\d+$/.test(raw) ? Number(raw) : null;

  // Search on the server, a beat after typing stops.
  useEffect(() => {
    const t = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(t);
  }, [search]);

  const columns = useMemo(
    () =>
      BOARD_STAGES.map((stage) => {
        const items = (data?.orders ?? []).filter((o) => o.stage === stage);
        // New: oldest first, so the next to pack is on top. Others: most recent activity first.
        if (stage === 'new') items.sort((a, b) => a.placed_at.localeCompare(b.placed_at));
        if (stage === 'shipped') items.sort((a, b) => Number(!!b.exception) - Number(!!a.exception) || (a.shipped_at ?? '').localeCompare(b.shipped_at ?? ''));
        if (stage === 'delivered') items.sort((a, b) => (b.delivered_at ?? '').localeCompare(a.delivered_at ?? ''));
        return { stage, items, total: items.reduce((s, o) => s + o.total, 0) };
      }),
    [data],
  );
  const [newCol, shippedCol] = columns;
  const pending = newCol.items.filter((o) => o.payment_status === 'pending').length;
  const flagged = shippedCol.items.filter((o) => o.exception).length;

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Orders</h1>
          <div className="stat-group num">
            <div><span className="stat-value">{newCol.items.length}</span><span className="stat-label">To ship</span></div>
            <div><span className="stat-value">{shippedCol.items.length}</span><span className="stat-label">On the way</span></div>
            <div><span className="stat-value">{pending}</span><span className="stat-label">Payment pending</span></div>
            {flagged > 0 && <div><span className="stat-value" style={{ color: 'var(--red)' }}>{flagged}</span><span className="stat-label">Delivery problems</span></div>}
          </div>
        </div>
        <div className="header-actions" style={{ display: 'flex', gap: 8 }}>
          <button className="icon-btn" onClick={() => setShowSettings(true)} aria-label="Order settings" title="Order settings">
            <Settings2 size={18} />
          </button>
          <button
            className="btn"
            disabled={sync.isPending}
            onClick={() => sync.mutate(undefined, { onSuccess: () => toast('Orders checked with the store'), onError: () => toast("Couldn't reach the store. Try again shortly.") })}
          >
            <RefreshCw aria-hidden className={sync.isPending ? 'spin' : undefined} /> {sync.isPending ? 'Checking…' : 'Sync now'}
          </button>
          <button className="btn btn-primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden /> New order
          </button>
        </div>
      </div>

      <div className="toolbar">
        <div className="search">
          <Search size={15} aria-hidden />
          <input className="input" type="search" placeholder="Order #, name, phone, AWB or city…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search orders" />
        </div>
        <select className="select" value={channel} onChange={(e) => setChannel(e.target.value as OrderChannel | '')} aria-label="Filter by channel">
          <option value="">All channels</option>
          {ORDER_CHANNELS.map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}</option>)}
        </select>
        <span className="spacer" />
        {data && data.cancelled > 0 && <span className="subtle">{data.cancelled} cancelled in the last 30 days</span>}
        <span className="subtle show-sm">Swipe between stages.</span>
      </div>

      {isLoading && <div className="loading">Loading orders…</div>}
      {isError && <div className="empty">Orders couldn't be loaded. Check your connection, then refresh.</div>}

      {data && (
        <div className="board board-orders">
          {columns.map(({ stage, items, total }) => (
            <section key={stage} className="column" style={{ ['--stage-color' as string]: STAGE_COLORS[stage] }} aria-label={`${ORDER_STAGE_LABELS[stage]} column`}>
              <header className="column-header">
                <div className="column-title">
                  <span className="stage-swatch" aria-hidden />
                  <span>{ORDER_STAGE_LABELS[stage]}</span>
                  <span className="column-count num">{items.length}</span>
                </div>
                <div className="column-value num">{fmtCurrency(total)}{stage === 'delivered' ? ' · last 30 days' : ''}</div>
              </header>
              <div className="column-cards">
                {items.length === 0 && (
                  <div className="column-empty">{stage === 'new' ? 'Nothing waiting to ship' : stage === 'shipped' ? 'Nothing on the way' : 'Nothing delivered yet'}</div>
                )}
                {items.map((o) => <OrderCardView key={o.id} o={o} onOpen={() => openOrder(o.id)} />)}
              </div>
            </section>
          ))}
        </div>
      )}

      {adding && <NewOrderModal onClose={() => setAdding(false)} onCreated={(id) => openOrder(id)} />}
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}
      {openId != null && <OrderDrawer key={openId} id={openId} onClose={() => openOrder(null)} />}
    </>
  );
}

// ---------- drawer ----------

const EVENT_LABELS: Record<string, string> = {
  placed: 'Order placed',
  imported: 'Imported from the store',
  payment_confirmed: 'Payment confirmed',
  shipped: 'Shipped',
  tracking: 'Tracking updated',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  ndr: 'Delivery failed (NDR)',
  rto: 'Returning to us (RTO)',
  exception_cleared: 'Delivery problem cleared',
  cancelled: 'Cancelled',
  store_status: 'Store status changed',
};

const NOTIFICATION_LABELS: Record<string, string> = {
  order_confirmed: 'Order confirmed',
  order_shipped: 'Order shipped',
  out_for_delivery: 'Out for delivery',
  order_delivered: 'Order delivered',
  ndr_alert: 'Delivery failed alert',
};

function OrderDrawer({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: o, isLoading, isError } = useOrder(id);
  const act = useOrderAction();
  const toast = useToast();
  const openLead = useOpenLead();
  const [shipping, setShipping] = useState(false);
  const [editingTracking, setEditingTracking] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !shipping && !editingTracking && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, shipping, editingTracking]);

  const run = (action: 'deliver' | 'exception' | 'confirm-payment' | 'cancel', body: unknown, done: string) =>
    act.mutate(
      { id, action, body },
      {
        onSuccess: () => toast(done),
        onError: (err) => toast(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.'),
      },
    );

  return (
    <>
      <div className="overlay" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Order details">
        {isLoading && <div className="loading">Loading…</div>}
        {(isError || (!isLoading && !o)) && (
          <div className="empty">
            <p>This order could not be found.</p>
            <button className="btn" style={{ marginTop: 12 }} onClick={onClose}>Close</button>
          </div>
        )}
        {o && (
          <>
            <div className="drawer-header">
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>
                  <span className="num">#{o.number}</span> <span className="muted" style={{ fontSize: 20 }}>· {ORDER_STAGE_LABELS[o.stage]}</span>
                </h2>
                <p className="muted">{o.customer_name}</p>
                <div className="order-badges">
                  <ChannelBadge channel={o.channel} />
                  <PaymentBadge status={o.payment_status} />
                  {o.exception && <span className="badge stock-out"><AlertTriangle aria-hidden /> {EXCEPTION_LABELS[o.exception]}</span>}
                  {o.stock_status === 'short' && <span className="badge stock-out">Shipped short</span>}
                  <span className="num" style={{ fontWeight: 650 }}>{fmtCurrency(o.total)}</span>
                </div>
                {!o.exception && <div style={{ marginTop: 8 }}><OrderClock o={o} /></div>}
              </div>
              <button className="icon-btn" onClick={onClose} aria-label="Close"><X size={18} /></button>
            </div>

            <div className="drawer-body">
              {o.history_only && (
                <p className="note-line" style={{ margin: 0 }}>
                  Imported from store history. Stock and customer messages were not applied to it, and the store isn't updated from here.
                </p>
              )}

              <section>
                <div className="section-title">Actions</div>
                <OrderActions o={o} busy={act.isPending} onShip={() => setShipping(true)} onTracking={() => setEditingTracking(true)} run={run} />
              </section>

              <section>
                <div className="section-title">Items</div>
                <div className="component-grid">
                  {o.items.map((i) => (
                    <div key={i.id} className="component-row order-item-row">
                      <span>
                        {i.name}
                        <span className="subtle num"> · {i.sku || 'no SKU'}</span>
                      </span>
                      <span className="num">{fmtNumber(i.quantity)} × {fmtCurrency(i.unit_price)}</span>
                      <span className="num" style={{ fontWeight: 600 }}>{fmtCurrency(i.line_total)}</span>
                    </div>
                  ))}
                  <div className="component-row order-item-row">
                    <span style={{ fontWeight: 600 }}>Total</span>
                    <span />
                    <span className="num" style={{ fontWeight: 650 }}>{fmtCurrency(o.total)}</span>
                  </div>
                </div>
                {o.stage === 'new' && o.batches.length > 0 && (
                  <p className="subtle" style={{ marginTop: 8 }}>
                    Pack from batch {o.batches.join(', ')} (earliest expiry first).{o.stock_ready === false ? ' Stock on record doesn’t cover this order yet.' : ''}
                  </p>
                )}
                {o.allocations.length > 0 && (
                  <>
                    <div className="field-label" style={{ margin: '16px 0 8px' }}>Taken from stock</div>
                    <div className="component-grid">
                      {o.allocations.map((a, i) => (
                        <div key={i} className="component-row">
                          <span>{a.name}{a.lot_code && <span className="subtle num"> · {a.lot_code}</span>}</span>
                          <span className="num">{fmtQty(a.quantity, a.unit)}</span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </section>

              <section>
                <div className="section-title">Delivery</div>
                <dl className="detail-grid">
                  <div>
                    <dt>Phone</dt>
                    <dd>
                      {o.phone ? <a href={`tel:${o.phone}`}>{o.phone}</a> : o.phone_raw ? <span title="Not a valid Indian mobile">{o.phone_raw} (invalid)</span> : '–'}
                    </dd>
                  </div>
                  <div><dt>Email</dt><dd>{o.email ? <a href={`mailto:${o.email}`}>{o.email}</a> : '–'}</dd></div>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <dt>Address</dt>
                    <dd style={{ whiteSpace: 'pre-line' }}>
                      {[o.address_1, o.address_2, [o.city, o.state].filter(Boolean).join(', '), o.postcode].filter(Boolean).join('\n') || '–'}
                    </dd>
                  </div>
                  <div><dt>Courier</dt><dd>{courierText(o) ?? '–'}</dd></div>
                  <div>
                    <dt>AWB</dt>
                    <dd className="num">
                      {o.awb ?? '–'}
                      {o.tracking_url && (
                        <>
                          {' '}
                          <a href={o.tracking_url} target="_blank" rel="noreferrer noopener">Track <ExternalLink size={12} aria-hidden /></a>
                        </>
                      )}
                    </dd>
                  </div>
                  <div><dt>Placed</dt><dd>{fmtDate(o.placed_at)}</dd></div>
                  {o.shipped_at && <div><dt>Shipped</dt><dd>{fmtDate(o.shipped_at)}</dd></div>}
                  {o.delivered_at && <div><dt>Delivered</dt><dd>{fmtDate(o.delivered_at)}{o.delivered_by === 'auto' ? ' (automatic)' : ''}</dd></div>}
                  {o.payment_method && <div><dt>Paid with</dt><dd>{o.payment_method}</dd></div>}
                  {o.woo_status && <div><dt>Store status</dt><dd>{o.woo_status}{o.woo_pending > 0 ? ' · update pending' : ''}</dd></div>}
                </dl>
                {o.notes && <p style={{ whiteSpace: 'pre-wrap', marginTop: 14 }}>{o.notes}</p>}
                {o.lead_id && (
                  <button className="btn btn-sm" style={{ marginTop: 14 }} onClick={() => openLead(o.lead_id)}>
                    <User aria-hidden /> Open customer
                  </button>
                )}
              </section>

              <section>
                <div className="section-title">History</div>
                <ul className="timeline">
                  {o.events.map((e) => (
                    <li key={e.id}>
                      <span className="feed-icon"><CheckCircle2 size={14} aria-hidden /></span>
                      <div>
                        <div className="feed-text">
                          {EVENT_LABELS[e.kind] ?? e.kind}
                          {e.note && <span className="subtle"> · {e.note}</span>}
                        </div>
                        <div className="t-time" title={new Date(e.created_at).toLocaleString()}>
                          {fmtRelative(e.created_at)} · {e.source === 'app' ? 'in the app' : e.source === 'woocommerce' ? 'from the store' : e.source === 'courier' ? 'from the courier' : e.source === 'auto' ? 'automatic' : e.source}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>

              <section>
                <div className="section-title">WhatsApp messages</div>
                {o.notifications.length === 0 ? (
                  <p className="subtle">None yet. A message is prepared when the order is confirmed, shipped, delivered, or a delivery fails.</p>
                ) : (
                  <ul className="timeline">
                    {o.notifications.map((n) => (
                      <li key={n.id} style={{ flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                          <span className="feed-icon"><MessageCircle size={14} aria-hidden /></span>
                          <div style={{ flex: 1 }}>
                            <div className="feed-text">{NOTIFICATION_LABELS[n.event] ?? n.event}</div>
                            <div className="t-time">
                              {n.status === 'logged' ? 'Prepared, not sent (automation is off)' : n.status === 'skipped' ? `Skipped: ${n.error ?? 'no number'}` : n.status} · {fmtRelative(n.created_at)}
                            </div>
                          </div>
                          <button className="link-btn" onClick={() => setPreview(preview === n.id ? null : n.id)}>{preview === n.id ? 'Hide' : 'Preview'}</button>
                        </div>
                        {preview === n.id && <pre className="payload">{JSON.stringify(n.payload, null, 2)}</pre>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </>
        )}
      </aside>
      {o && shipping && <ShipModal order={o} onClose={() => setShipping(false)} />}
      {o && editingTracking && <TrackingModal order={o} onClose={() => setEditingTracking(false)} />}
    </>
  );
}

function OrderActions({
  o,
  busy,
  onShip,
  onTracking,
  run,
}: {
  o: OrderDetail;
  busy: boolean;
  onShip: () => void;
  onTracking: () => void;
  run: (action: 'deliver' | 'exception' | 'confirm-payment' | 'cancel', body: unknown, done: string) => void;
}) {
  const cancel = () => {
    const note = window.prompt(
      o.stage === 'shipped'
        ? `Cancel #${o.number}? Stock taken at shipping stays out; record a return in Inventory if it comes back.\n\nReason (optional):`
        : `Cancel #${o.number}?\n\nReason (optional):`,
    );
    if (note !== null) run('cancel', { note }, `#${o.number} cancelled`);
  };

  if (o.stage === 'delivered' || o.stage === 'cancelled')
    return <p className="subtle">{o.stage === 'delivered' ? 'Delivered. Nothing left to do.' : `Cancelled ${o.cancelled_at ? fmtRelative(o.cancelled_at) : ''}.`}</p>;

  return (
    <div className="order-actions">
      {o.stage === 'new' && o.payment_status === 'pending' && (
        <button className="btn" disabled={busy} onClick={() => run('confirm-payment', {}, 'Payment confirmed')}>
          <CheckCircle2 aria-hidden /> Confirm payment
        </button>
      )}
      {o.stage === 'new' && (
        <button className="btn btn-primary" disabled={busy || o.payment_status === 'pending'} onClick={onShip} title={o.payment_status === 'pending' ? 'Confirm payment first' : undefined}>
          <Truck aria-hidden /> Ship
        </button>
      )}
      {o.stage === 'shipped' && (
        <>
          <button className="btn btn-primary" disabled={busy} onClick={() => run('deliver', {}, `#${o.number} delivered`)}>
            <CheckCircle2 aria-hidden /> Mark delivered
          </button>
          <button className="btn" disabled={busy} onClick={onTracking}>
            <Pencil aria-hidden /> Edit tracking
          </button>
          {o.exception ? (
            <button className="btn" disabled={busy} onClick={() => run('exception', { exception: null }, 'Delivery problem cleared')}>Clear flag</button>
          ) : (
            <>
              <button className="btn" disabled={busy} onClick={() => run('exception', { exception: 'ndr' }, 'Flagged: delivery failed')}>NDR</button>
              <button className="btn" disabled={busy} onClick={() => run('exception', { exception: 'rto' }, 'Flagged: returning to us')}>RTO</button>
            </>
          )}
        </>
      )}
      <button className="btn btn-danger" disabled={busy} onClick={cancel}>
        <Ban aria-hidden /> Cancel order
      </button>
      {o.stage === 'new' && o.payment_status === 'pending' && <p className="subtle" style={{ flexBasis: '100%' }}>Confirm the payment before shipping.</p>}
      {o.stage === 'shipped' && !o.exception && (
        <p className="subtle" style={{ flexBasis: '100%' }}>Flag NDR or RTO to stop the automatic delivery after {AUTO_DELIVER_HOURS} hours.</p>
      )}
    </div>
  );
}

function TrackingModal({ order, onClose }: { order: OrderCard; onClose: () => void }) {
  const act = useOrderAction();
  const toast = useToast();
  const [courier, setCourier] = useState<Courier>(order.courier ?? 'shiprocket');
  const [courierName, setCourierName] = useState(order.courier_name ?? '');
  const [awb, setAwb] = useState(order.awb ?? '');
  const [url, setUrl] = useState(order.tracking_url ?? '');
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setError(null);
    if (courier === 'other' && !courierName.trim()) return setError('Enter the courier name.');
    try {
      await act.mutateAsync({ id: order.id, action: 'tracking', body: { courier, courier_name: courierName || null, awb: awb || null, tracking_url: url || null } });
      toast('Tracking updated');
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? (err.fieldErrors.tracking_url?.[0] ?? err.message) : 'Something went wrong. Please try again.');
    }
  };
  return (
    <Modal
      title={`Tracking for #${order.number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={act.isPending}>{act.isPending ? 'Saving…' : 'Save'}</button>
        </>
      }
    >
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="form-grid">
        <div className="field full">
          <span className="field-label">Courier</span>
          <div className="seg seg-wide" role="group" aria-label="Courier">
            {COURIERS.map((c) => <button key={c} type="button" aria-pressed={courier === c} onClick={() => setCourier(c)}>{COURIER_LABELS[c]}</button>)}
          </div>
        </div>
        {courier === 'other' && (
          <label className="field full">
            <span className="field-label">Courier name</span>
            <input className="input" value={courierName} onChange={(e) => setCourierName(e.target.value)} />
          </label>
        )}
        <label className="field">
          <span className="field-label">AWB / tracking number</span>
          <input className="input" value={awb} onChange={(e) => setAwb(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Tracking link</span>
          <input className="input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
        </label>
      </div>
    </Modal>
  );
}

// ---------- settings ----------

function SettingsModal({ onClose }: { onClose: () => void }) {
  const { data: s } = useOrderSettings();
  const toast = useToast();
  return (
    <Modal title="Order automation" onClose={onClose} footer={<button className="btn" onClick={onClose}>Done</button>}>
      {!s ? (
        <div className="loading">Loading…</div>
      ) : (
        <div className="settings-list">
          <div>
            <div className="field-label">Courier tracking webhook</div>
            <p className="subtle">
              Paste this into the webhook settings of Shiprocket, Nimbuspost or another courier panel. Shipped, out-for-delivery, delivered and failed-delivery updates then move orders here
              automatically. Keep it private: anyone with the link can post tracking updates.
            </p>
            {s.webhook_url ? (
              <div className="copy-row">
                <code className="num">{s.webhook_url}</code>
                <button
                  className="icon-btn"
                  aria-label="Copy webhook link"
                  onClick={() => navigator.clipboard.writeText(s.webhook_url!).then(() => toast('Webhook link copied'), () => toast('Copy failed; select the link instead'))}
                >
                  <Copy size={16} />
                </button>
              </div>
            ) : (
              <p className="field-error">Set PUBLIC_URL on the server to show the webhook link.</p>
            )}
          </div>
          <div>
            <div className="field-label">Website store updates</div>
            <p className="subtle">
              {!s.woo_connected
                ? 'The store is not connected on this server.'
                : s.woo_write === 'denied'
                  ? 'The store refused an update. The WooCommerce key needs Read/Write permission.'
                  : s.woo_write === 'ok'
                    ? 'Shipped, completed and cancelled statuses are being written back to the store.'
                    : 'Not checked yet. The first ship, deliver or cancel will test it.'}
              {s.woo_pending > 0 ? ` ${s.woo_pending} update${s.woo_pending === 1 ? '' : 's'} waiting to send.` : ''}
            </p>
          </div>
          <div>
            <div className="field-label">WhatsApp messages</div>
            <p className="subtle">
              {s.whatsapp_enabled
                ? 'On: messages are queued for sending.'
                : 'Off: messages are prepared and shown on each order but not sent. Turn on with WHATSAPP_AUTOMATION_ENABLED once a WhatsApp Business sender is set up.'}
            </p>
          </div>
          <div>
            <div className="field-label">Automatic delivery</div>
            <p className="subtle">
              Shipped orders count as delivered {s.auto_deliver_hours} hours after shipping unless the courier reports a delivery, or the order is flagged NDR or RTO.
            </p>
          </div>
          {s.go_live && (
            <div>
              <div className="field-label">Started</div>
              <p className="subtle">Orders pipeline went live {fmtDate(s.go_live)}. Older store orders were imported as history only.</p>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
