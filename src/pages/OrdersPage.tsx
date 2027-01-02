import { useCallback, useEffect, useMemo, useState, type DragEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertTriangle, Ban, CheckCircle2, Copy, ExternalLink, KanbanSquare, List, Mail, Package, MessageCircle, Pencil, Plus, RefreshCw, ScanText, Search, Settings2, Truck, User, X } from 'lucide-react';
import {
  AUTO_DELIVER_HOURS,
  BOARD_STAGES,
  CHANNEL_LABELS,
  EXCEPTION_LABELS,
  ORDER_CHANNELS,
  ORDER_SCOPES,
  ORDER_STAGES,
  ORDER_STAGE_LABELS,
  PAYMENT_LABELS,
  SCOPE_LABELS,
  inScope,
  isUnshipped,
  isZoho,
  validAwb,
  type OrderScope,
  type OrderCard,
  type OrderChannel,
  type OrderDetail,
  type OrderEmailRecord,
  type OrderStage,
} from '../../shared/orders.ts';
import { safeLink } from '../../shared/shipping.ts';
import { WA_EVENT_LABELS, WA_STATUS_LABELS } from '../../shared/whatsapp.ts';
import { WaConsentRow } from '../components/WaConsent.tsx';
import {
  ApiError,
  trackingPhotoUrl,
  useOrder,
  useOrderAction,
  useOrderEmailsSwitch,
  useOrderList,
  useOrderSettings,
  useOrders,
  useShippingStatus,
  useShippingSync,
  useManualDispatch,
  useBulkOrders,
  useSetPacked,
  useStartPacking,
  useSyncOrders,
  useZohoSync,
} from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtQty, fmtRelative } from '../format.ts';
import { AwbReader } from '../components/ManualDispatch.tsx';
import { ChannelBadge, NewOrderModal, OrderCardView, OrderClock, PaymentBadge, ShipModal, TrackingFields, ZohoBadge, courierText, trackingValues } from '../components/OrderParts.tsx';
import { LabelButton } from '../components/LabelButton.tsx';
import { PackingListView } from './PackingList.tsx';
import { BulkBar, SelectAll, useSelection, type Selection } from '../components/BulkBar.tsx';
import { useOpenLead } from '../components/LeadDrawer.tsx';
import { Modal } from '../components/Modal.tsx';
import { useToast } from '../components/Toast.tsx';
import { Switch } from '../components/Switch.tsx';

/** Orders that need their payment confirmed before they can ship. */
const awaitingPayment = (o: { payment_status: string }) => o.payment_status === 'pending' || o.payment_status === 'unpaid';

const STAGE_COLORS: Record<OrderStage, string> = {
  new: 'var(--red)',
  packing: 'var(--warn)',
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

const isScope = (v: string | null): v is OrderScope => !!v && (ORDER_SCOPES as readonly string[]).includes(v);

export function OrdersPage() {
  const [params, setParams] = useSearchParams();
  const scope: OrderScope = isScope(params.get('scope')) ? (params.get('scope') as OrderScope) : 'all';
  const asked = params.get('view');
  const view = asked === 'list' || asked === 'packing' ? asked : 'board';
  const setParam = (key: string, value: string | null) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (value == null) next.delete(key);
      else next.set(key, value);
      return next;
    });

  const [channel, setChannel] = useState<OrderChannel | ''>('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const { data, isLoading, isError } = useOrders({ channel, search: query });
  const { data: settings } = useOrderSettings();
  const sync = useSyncOrders();
  const zohoSync = useZohoSync();
  const openOrder = useOpenOrder();
  const toast = useToast();
  const [dragId, setDragId] = useState<number | null>(null);
  const [overStage, setOverStage] = useState<OrderStage | null>(null);
  const [readingAwbs, setReadingAwbs] = useState(false);
  const move = useMoveOrder();
  const packAll = useStartPacking();
  const handOver = useManualDispatch();
  const bulk = useBulkOrders();
  const raw = params.get('order');
  const openId = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const sel = useSelection();
  // Never act on orders that are no longer on screen.
  useEffect(() => sel.clear(), [scope, view, channel, query, sel.clear]);
  useEffect(() => {
    if (openId != null || !sel.picked.size) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && sel.clear();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openId, sel.picked.size, sel.clear]);

  // Search on the server, a beat after typing stops.
  useEffect(() => {
    const t = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(t);
  }, [search]);

  const scoped = useMemo(() => (data?.orders ?? []).filter((o) => inScope(scope, o.channel)), [data, scope]);
  const openCounts = useMemo(() => {
    const open = (data?.orders ?? []).filter((o) => o.stage !== 'delivered');
    return Object.fromEntries(ORDER_SCOPES.map((s) => [s, open.filter((o) => inScope(s, o.channel)).length])) as Record<OrderScope, number>;
  }, [data]);

  const columns = useMemo(
    () =>
      BOARD_STAGES.map((stage) => {
        const items = scoped.filter((o) => o.stage === stage);
        // New: oldest first, so the next to pack is on top. Others: most recent activity first.
        if (stage === 'new') items.sort((a, b) => a.placed_at.localeCompare(b.placed_at));
        // Packing: what still has to be packed first, oldest on top.
        if (stage === 'packing') items.sort((a, b) => Number(a.packed) - Number(b.packed) || a.placed_at.localeCompare(b.placed_at));
        if (stage === 'shipped') items.sort((a, b) => Number(!!b.exception) - Number(!!a.exception) || (a.shipped_at ?? '').localeCompare(b.shipped_at ?? ''));
        if (stage === 'delivered') items.sort((a, b) => (b.delivered_at ?? '').localeCompare(a.delivered_at ?? ''));
        return { stage, items, total: items.reduce((s, o) => s + o.total, 0) };
      }),
    [scoped],
  );
  const [newCol, packingCol, shippedCol] = columns;
  useEffect(() => {
    if (view === 'board' && data) sel.keep(scoped.map((o) => o.id));
  }, [view, data, scoped, sel.keep]);
  const readyIds = newCol.items.filter((o) => !awaitingPayment(o) && !o.history_only).slice(0, 200).map((o) => o.id);
  const bookedIds = packingCol.items.filter((o) => validAwb(o.awb, o.phone) && !awaitingPayment(o)).slice(0, 200).map((o) => o.id);
  const labelIds = (items: OrderCard[]) => items.filter((o) => !awaitingPayment(o)).slice(0, 200).map((o) => o.id);
  const startAll = () => {
    if (!window.confirm(`Start packing ${readyIds.length === 1 ? 'this order' : `these ${readyIds.length} orders`}?\n\nEach customer is told their order is received and being packed.`)) return;
    packAll.mutate(readyIds, {
      onSuccess: (r) => toast(`${r.moved} moved to Packing${r.skipped ? `, ${r.skipped} left in New` : ''}`),
      onError: (e) => toast(e.message),
    });
  };
  const shipBooked = () => {
    if (!window.confirm(`Has the courier collected ${bookedIds.length === 1 ? 'the order' : `the ${bookedIds.length} orders`} with an AWB?\n\nYes moves ${bookedIds.length === 1 ? 'it' : 'them'} to Shipped, takes the stock and sends the tracking details.`)) return;
    handOver.mutate(bookedIds, {
      onSuccess: (r) => toast(`${r.shipped.length} moved to Shipped${r.skipped.length ? `. Not moved: ${r.skipped.map((x) => `#${x.number} (${x.reason})`).join('; ')}` : ''}`),
      onError: (e) => toast(e.message),
    });
  };
  const zoho = settings?.zoho;
  const channels = ORDER_CHANNELS.filter((c) => inScope(scope, c));

  const onDrop = (e: DragEvent, stage: OrderStage) => {
    e.preventDefault();
    const o = data?.orders.find((x) => x.id === Number(e.dataTransfer.getData('text/plain')));
    setDragId(null);
    setOverStage(null);
    if (!o || stage === 'cancelled') return;
    // Dragging one of several ticked cards moves them all.
    if (sel.picked.size > 1 && sel.picked.has(o.id)) dropMany(stage);
    else move.to(o, stage);
  };
  const dropMany = (stage: Exclude<OrderStage, 'cancelled'>) => {
    const ids = [...sel.picked.keys()];
    if (ids.length > 200) return toast('Select 200 orders or fewer');
    const extra =
      stage === 'shipped'
        ? '\n\nStock is taken. Customers get tracking details only where there is a valid AWB.'
        : stage === 'delivered'
          ? '\n\nCustomers with a valid AWB are told their order was delivered.'
          : stage === 'packing'
            ? '\n\nCustomers of new orders are told their order is being packed.'
            : '\n\nStock taken at shipping is returned, and the courier and AWB are cleared.';
    if (!window.confirm(`Move these ${ids.length} orders to ${ORDER_STAGE_LABELS[stage]}?${extra}`)) return;
    bulk.mutate(
      { ids, action: stage },
      {
        onSuccess: (r) => {
          sel.keep(r.skipped.map((s) => s.id));
          toast(`${r.done.length} moved to ${ORDER_STAGE_LABELS[stage]}${r.skipped.length ? `. Not moved: ${r.skipped.map((s) => `#${s.number} (${s.reason})`).join('; ')}` : ''}`);
        },
        onError: (e) => toast(e.message),
      },
    );
  };

  const runZoho = () =>
    zohoSync.mutate(undefined, {
      onSuccess: (r) =>
        toast(
          r.created || r.updated
            ? `Zoho Books: ${r.created} new, ${r.updated} updated${r.more ? '. More on the next sync' : ''}`
            : 'Zoho Books: nothing new',
        ),
      onError: (err) => toast(err instanceof ApiError ? err.message : "Couldn't reach Zoho Books. Try again shortly"),
    });
  const pending = newCol.items.filter((o) => awaitingPayment(o)).length;
  const flagged = shippedCol.items.filter((o) => o.exception).length;

  return (
    <>
      {readingAwbs && <AwbReader onClose={() => setReadingAwbs(false)} />}
      <div className="page-header">
        <div>
          <h1>Orders</h1>
          <div className="stat-group num">
            <div><span className="stat-value">{newCol.items.length}</span><span className="stat-label">New</span></div>
            <div><span className="stat-value">{packingCol.items.length}</span><span className="stat-label">Packing</span></div>
            <div><span className="stat-value">{shippedCol.items.length}</span><span className="stat-label">On the way</span></div>
            <div><span className="stat-value">{pending}</span><span className="stat-label">Payment pending</span></div>
            {flagged > 0 && <div><span className="stat-value" style={{ color: 'var(--red)' }}>{flagged}</span><span className="stat-label">Delivery problems</span></div>}
          </div>
        </div>
        <div className="header-actions">
          <button className="icon-btn" onClick={() => setShowSettings(true)} aria-label="Order settings" title="Order settings">
            <Settings2 size={18} />
          </button>
          <button
            className="btn"
            disabled={sync.isPending}
            onClick={() => sync.mutate(undefined, { onSuccess: () => toast('Orders checked with the store'), onError: () => toast("Couldn't reach the store. Try again shortly") })}
          >
            <RefreshCw aria-hidden className={sync.isPending ? 'spin' : undefined} /> {sync.isPending ? 'Checking…' : 'Sync website'}
          </button>
          <button
            className="btn"
            disabled={zohoSync.isPending}
            onClick={() => (zoho && !zoho.connected ? setShowSettings(true) : runZoho())}
            title={zoho && !zoho.connected ? 'Zoho Books is not connected yet' : undefined}
          >
            <RefreshCw aria-hidden className={zohoSync.isPending ? 'spin' : undefined} /> {zohoSync.isPending ? 'Syncing…' : 'Sync Zoho Books'}
          </button>
          <button className="btn btn-primary" onClick={() => setAdding(true)}>
            <Plus aria-hidden /> New order
          </button>
        </div>
      </div>

      <div className="scope-bar">
        <nav className="scope-tabs" aria-label="Which orders">
          {ORDER_SCOPES.map((s) => (
            <button
              key={s}
              className="scope-tab"
              aria-current={scope === s ? 'page' : undefined}
              onClick={() => {
                setParam('scope', s === 'all' ? null : s);
                if (channel && !inScope(s, channel)) setChannel('');
              }}
            >
              {SCOPE_LABELS[s]}
              {view === 'board' && data && <span className="scope-count num" title="Not yet delivered">{openCounts[s]}</span>}
            </button>
          ))}
        </nav>
        <span className="scope-hint subtle hide-sm">
          {scope === 'online' ? 'Website store' : scope === 'offline' ? 'Zoho Books invoices, WhatsApp, B2B retail and direct' : 'Website and offline together'}
        </span>
        <div className="seg" role="group" aria-label="View">
          <button aria-pressed={view === 'board'} onClick={() => setParam('view', null)}>
            <KanbanSquare aria-hidden size={14} /> Board
          </button>
          <button aria-pressed={view === 'list'} onClick={() => setParam('view', 'list')}>
            <List aria-hidden size={14} /> All orders
          </button>
          <button aria-pressed={view === 'packing'} onClick={() => setParam('view', 'packing')}>
            <Package aria-hidden size={14} /> Packing list
          </button>
        </div>
      </div>

      {view === 'list' ? (
        <OrderList scope={scope} onOpen={openOrder} sel={sel} />
      ) : view === 'packing' ? (
        <PackingListView scope={scope} onOpen={openOrder} />
      ) : (
        <>
          <div className="toolbar">
            <div className="search">
              <Search size={15} aria-hidden />
              <input className="input" type="search" placeholder="Search orders" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search orders" />
            </div>
            {channels.length > 1 && (
              <select className="select" value={channel} onChange={(e) => setChannel(e.target.value as OrderChannel | '')} aria-label="Filter by channel">
                <option value="">All channels</option>
                {channels.map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}</option>)}
              </select>
            )}
            <span className="spacer" />
            {zoho?.last && scope !== 'online' && (
              <span className={zoho.last.error ? 'field-error' : 'subtle'} title={zoho.last.error ?? undefined}>
                Zoho synced {fmtRelative(zoho.last.at)}: {zoho.last.error ? 'failed' : `${zoho.last.created} new, ${zoho.last.updated} updated`}
              </span>
            )}
            {data && data.cancelled > 0 && <span className="subtle">{data.cancelled} cancelled in 30 days</span>}
            <span className="subtle hide-sm">Drag a card to move it, or tick several</span>
            <span className="subtle show-sm">Swipe between stages. Open an order to move it</span>
          </div>

          {isLoading && <div className="loading">Loading orders…</div>}
          {isError && <div className="empty">Orders couldn't be loaded. Check your connection, then refresh</div>}

          {data && (
            <div className="board board-orders">
              {columns.map(({ stage, items, total }) => (
                <section
                  key={stage}
                  className={`column${overStage === stage && dragId != null ? ' drop-target' : ''}`}
                  style={{ ['--stage-color' as string]: STAGE_COLORS[stage] }}
                  aria-label={`${ORDER_STAGE_LABELS[stage]} column`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (overStage !== stage) setOverStage(stage);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) setOverStage(null);
                  }}
                  onDrop={(e) => onDrop(e, stage)}
                >
                  <header className="column-header">
                    <div className="column-title">
                      <SelectAll orders={items} sel={sel} label={`Select every order in ${ORDER_STAGE_LABELS[stage]}`} />
                      <span className="stage-swatch" aria-hidden />
                      <span>{ORDER_STAGE_LABELS[stage]}</span>
                      <span className="column-count num">{items.length}</span>
                      {stage === 'new' && readyIds.length > 0 && (
                        <button className="btn btn-sm column-labels" disabled={packAll.isPending} onClick={startAll} title="Move every paid order here to Packing">
                          <Package aria-hidden /> Pack all
                        </button>
                      )}
                      {stage === 'shipped' && (
                        <button className="btn btn-sm column-labels" onClick={() => setReadingAwbs(true)} title="Read AWBs from photos of courier receipts or the booking list">
                          <ScanText aria-hidden /> AWBs from receipts
                        </button>
                      )}
                    </div>
                    <div className="column-value num">{fmtCurrency(total)}{stage === 'delivered' ? ' · last 30 days' : ''}{stage === 'packing' && items.length > 0 ? ` · ${items.filter((o) => o.packed).length} of ${items.length} packed` : ''}</div>
                    {stage === 'packing' && items.length > 0 && (
                      <div className="column-tools">
                        <button className="btn btn-sm" onClick={() => setParam('view', 'packing')}>
                          <List aria-hidden /> Packing list
                        </button>
                        {labelIds(items).length > 0 && (
                          <LabelButton className="btn btn-sm" ids={labelIds(items)} askManual={labelIds(items)} text="Labels" title="Download shipping labels for every paid order being packed" />
                        )}
                        {bookedIds.length > 0 && (
                          <button className="btn btn-sm" disabled={handOver.isPending} onClick={shipBooked} title="Orders with an AWB that the courier has collected">
                            <Truck aria-hidden /> Shipped ({bookedIds.length})
                          </button>
                        )}
                      </div>
                    )}
                  </header>
                  <div className="column-cards">
                    {items.length === 0 && (
                      <div className="column-empty">{stage === 'new' ? 'No new orders' : stage === 'packing' ? 'Nothing being packed' : stage === 'shipped' ? 'Nothing on the way' : 'Nothing delivered in 30 days'}</div>
                    )}
                    {items.map((o) => (
                      <OrderCardView
                        key={o.id}
                        o={o}
                        onOpen={() => openOrder(o.id)}
                        dragging={dragId === o.id}
                        selected={sel.picked.has(o.id)}
                        onSelect={() => sel.toggle(o)}
                        onDragStart={() => setDragId(o.id)}
                        onDragEnd={() => {
                          setDragId(null);
                          setOverStage(null);
                        }}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {view !== 'packing' && <BulkBar sel={sel} />}
      {adding && <NewOrderModal onClose={() => setAdding(false)} onCreated={(id) => openOrder(id)} />}
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}
      {openId != null && <OrderDrawer key={openId} id={openId} onClose={() => openOrder(null)} move={move} />}
      {move.modal}
    </>
  );
}

// ---------- every order, as a list ----------

const thisYear = new Date().getFullYear();
/** "24 Nov", with the year only for other years. */
const shortDate = (iso: string) => {
  const d = new Date(iso);
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', ...(d.getFullYear() === thisYear ? {} : { year: 'numeric' }) }).format(d);
};

function StageText({ stage }: { stage: OrderStage }) {
  return (
    <span className="stage-text">
      <span className="dot" style={{ background: STAGE_COLORS[stage] }} aria-hidden />
      {ORDER_STAGE_LABELS[stage]}
    </span>
  );
}

function OrderList({ scope, onOpen, sel }: { scope: OrderScope; onOpen: (id: number) => void; sel: Selection }) {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [stage, setStage] = useState<OrderStage | ''>('');
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(search);
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => setPage(1), [scope, stage]);
  // A new search or filter starts a new selection; turning the page keeps it.
  useEffect(() => sel.clear(), [query, stage, sel.clear]);
  const { data, isLoading, isError, isFetching } = useOrderList({ scope, search: query, stage, page });
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;
  const from = data && data.total ? (data.page - 1) * data.page_size + 1 : 0;
  const to = data ? Math.min(data.total, data.page * data.page_size) : 0;

  return (
    <>
      <div className="toolbar">
        <div className="search">
          <Search size={15} aria-hidden />
          <input className="input" type="search" placeholder="Search all orders" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search all orders" />
        </div>
        <select className="select" value={stage} onChange={(e) => setStage(e.target.value as OrderStage | '')} aria-label="Filter by stage">
          <option value="">Every stage</option>
          {ORDER_STAGES.map((s) => <option key={s} value={s}>{ORDER_STAGE_LABELS[s]}</option>)}
        </select>
        <span className="spacer" />
        {data && <span className="subtle num">{data.total ? `${fmtNumber(from)}–${fmtNumber(to)} of ${fmtNumber(data.total)}` : 'No orders'}</span>}
      </div>
      {isLoading && <div className="loading">Loading orders…</div>}
      {isError && <div className="empty">Orders couldn't be loaded. Check your connection, then refresh</div>}
      {data && (
        <div className="card">
          <div className="table-wrap">
            <table className={`table order-table${isFetching ? ' is-fetching' : ''}`}>
              <thead>
                <tr>
                  <th className="pick-cell"><SelectAll orders={data.rows} sel={sel} label="Select every order on this page" /></th>
                  <th>Order</th>
                  <th>Customer</th>
                  <th className="hide-sm">Channel</th>
                  <th className="hide-sm">Items</th>
                  <th>Stage</th>
                  <th className="hide-sm">Payment</th>
                  <th className="right">Total</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.length === 0 && (
                  <tr><td colSpan={8} className="subtle" style={{ textAlign: 'center', height: 96 }}>No orders match</td></tr>
                )}
                {data.rows.map((r) => (
                  <tr key={r.id} className="clickable" tabIndex={0} onClick={() => onOpen(r.id)} onKeyDown={(e) => e.key === 'Enter' && onOpen(r.id)}>
                    <td className="pick-cell" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" className="pick" checked={sel.picked.has(r.id)} onChange={() => sel.toggle(r)} aria-label={`Select order #${r.number}`} />
                    </td>
                    <td>
                      <span className="ticket">#{r.number}</span>
                      <div className="subtle num nowrap">{shortDate(r.placed_at)}</div>
                    </td>
                    <td>
                      <div className="cell-strong">{r.customer_name}</div>
                      {r.city && <div className="subtle">{r.city}</div>}
                    </td>
                    <td className="hide-sm">
                      <span className="badge-row">
                        <ChannelBadge channel={r.channel} />
                        {isZoho(r) && <ZohoBadge />}
                      </span>
                    </td>
                    <td className="hide-sm order-items-cell">{r.items || <span className="subtle">{r.history_only ? 'Not imported' : '–'}</span>}</td>
                    <td><StageText stage={r.stage} /></td>
                    <td className={`hide-sm pay-text pay-${r.payment_status}`}>{PAYMENT_LABELS[r.payment_status]}</td>
                    <td className="right num cell-strong">{fmtCurrency(r.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <div className="pager">
              <button className="btn btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
              <span className="subtle num">Page {page} of {pages}</span>
              <button className="btn btn-sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// ---------- moving between stages ----------

type BoardStage = 'new' | 'packing' | 'shipped' | 'delivered';

/**
 * Moving an order by hand. New → Packing tells the customer; shipping needs the ship form (courier, stock), so it
 * opens that; Shipped → Delivered marks it delivered; moving back asks first, since it returns stock or stops auto-delivery.
 */
function useMoveOrder() {
  const act = useOrderAction();
  const toast = useToast();
  const [ship, setShip] = useState<{ order: OrderCard; deliver: boolean } | null>(null);
  const to = (o: OrderCard, target: BoardStage) => {
    if (o.stage === target || o.stage === 'cancelled') return;
    if (isUnshipped(o.stage) && (target === 'shipped' || target === 'delivered')) {
      if (awaitingPayment(o)) return toast(`#${o.number}: confirm the payment before shipping`);
      return setShip({ order: o, deliver: target === 'delivered' });
    }
    if (o.stage === 'new' && awaitingPayment(o)) return toast(`#${o.number}: confirm the payment before packing`);
    const question = isUnshipped(o.stage)
      ? null
      : target === 'new'
        ? `Move #${o.number} back to New?\n\nStock taken at shipping goes back to its lots, and the courier and AWB are cleared.`
        : target === 'packing'
          ? `Move #${o.number} back to Packing?\n\nStock taken at shipping goes back to its lots. The customer isn’t messaged.`
          : o.stage === 'delivered' && target === 'shipped'
            ? `Move #${o.number} back to Shipped?\n\nAutomatic delivery is switched off for this order; mark it delivered by hand later.`
            : null;
    if (question && !window.confirm(question)) return;
    act.mutate(
      { id: o.id, action: 'move', body: { stage: target } },
      {
        onSuccess: () => toast(`#${o.number} moved to ${ORDER_STAGE_LABELS[target]}`),
        onError: (err) => toast(err instanceof ApiError ? err.message : "Couldn't move the order. Try again."),
      },
    );
  };
  return {
    to,
    busy: act.isPending,
    open: !!ship,
    ship: (o: OrderCard) => setShip({ order: o, deliver: false }),
    modal: ship && <ShipModal order={ship.order} thenDeliver={ship.deliver} onClose={() => setShip(null)} />,
  };
}
type MoveApi = ReturnType<typeof useMoveOrder>;

// ---------- drawer ----------

const EVENT_LABELS: Record<string, string> = {
  placed: 'Order placed',
  imported: 'Imported from the store',
  store_created: 'Added to the website',
  payment_confirmed: 'Payment confirmed',
  packing: 'Packing started',
  shipped: 'Shipped',
  tracking: 'Tracking updated',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  ndr: 'Delivery failed (NDR)',
  rto: 'Returning to us (RTO)',
  exception_cleared: 'Delivery problem cleared',
  cancelled: 'Cancelled',
  store_status: 'Store status changed',
  moved_back: 'Moved back',
  packed: 'Packed',
  unpacked: 'Taken off the packed list',
  payment_received: 'Invoice paid',
  payment_reopened: 'Invoice unpaid again',
  source_updated: 'Updated from Zoho Books',
};

const SOURCE_TEXT: Record<string, string> = {
  app: 'in the app',
  woocommerce: 'from the store',
  courier: 'from the courier',
  auto: 'automatic',
  zoho: 'from Zoho Books',
};


function OrderDrawer({ id, onClose, move }: { id: number; onClose: () => void; move: MoveApi }) {
  const { data: o, isLoading, isError } = useOrder(id);
  const act = useOrderAction();
  const toast = useToast();
  const openLead = useOpenLead();
  const shipping = move.open;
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
                  <span className="ticket ticket-lg">#{o.number}</span> <span className="muted drawer-stage">{ORDER_STAGE_LABELS[o.stage]}</span>
                </h2>
                <p className="muted">{o.customer_name}</p>
                <div className="order-badges">
                  <ChannelBadge channel={o.channel} />
                  {isZoho(o) && <ZohoBadge />}
                  <PaymentBadge status={o.payment_status} />
                  {o.exception && <span className="badge stock-out"><AlertTriangle aria-hidden /> {EXCEPTION_LABELS[o.exception]}</span>}
                  {o.stock_status === 'short' && <span className="badge stock-out">Shipped short</span>}
                  <span className="num" style={{ fontWeight: 600 }}>{fmtCurrency(o.total)}</span>
                </div>
                {!o.exception && <div style={{ marginTop: 8 }}><OrderClock o={o} /></div>}
              </div>
              <button className="icon-btn" onClick={onClose} aria-label="Close"><X size={18} /></button>
            </div>

            <div className="drawer-body">
              {o.history_only && (
                <p className="note-line" style={{ margin: 0 }}>
                  Imported as history{isZoho(o) ? ' from Zoho Books' : ' from the store'}. Stock and customer messages were not applied to it{isZoho(o) ? '' : ", and the store isn't updated from here"}.
                </p>
              )}

              <section>
                <div className="section-title">Actions</div>
                {o.stage !== 'cancelled' && (
                  <div className="stage-picker" role="group" aria-label="Move to stage" style={{ marginBottom: 12 }}>
                    <span className="subtle" style={{ alignSelf: 'center', marginRight: 4 }}>Move to</span>
                    {BOARD_STAGES.map((st) => (
                      <button
                        key={st}
                        aria-pressed={o.stage === st}
                        disabled={move.busy}
                        onClick={() => move.to(o, st as BoardStage)}
                      >
                        <span style={{ width: 8, height: 8, borderRadius: '50%', background: STAGE_COLORS[st] }} aria-hidden />
                        {ORDER_STAGE_LABELS[st]}
                      </button>
                    ))}
                  </div>
                )}
                <OrderActions o={o} busy={act.isPending} onShip={() => move.ship(o)} onTracking={() => setEditingTracking(true)} run={run} />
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
                    <span className="num" style={{ fontWeight: 600 }}>{fmtCurrency(o.total)}</span>
                  </div>
                </div>
                {isUnshipped(o.stage) && o.batches.length > 0 && (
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
                  <WaConsentRow phone={o.phone} name={o.customer_name} />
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
                          <a href={safeLink(o.tracking_url) ?? undefined} target="_blank" rel="noreferrer noopener">Track <ExternalLink size={12} aria-hidden /></a>
                        </>
                      )}
                    </dd>
                  </div>
                  {o.carrier_status && !isUnshipped(o.stage) && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <dt>Courier says</dt>
                      <dd>{o.carrier_status}{o.carrier_status_at ? <span className="subtle"> · {fmtRelative(o.carrier_status_at)}</span> : null}</dd>
                    </div>
                  )}
                  {o.tracking_page && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <dt>Customer’s tracking page</dt>
                      <dd className="copy-row">
                        <a href={o.tracking_page} target="_blank" rel="noreferrer noopener" className="truncate">{o.tracking_page.replace(/^https?:\/\//, '')}</a>
                        <button
                          className="icon-btn"
                          aria-label="Copy tracking page link"
                          onClick={() => navigator.clipboard.writeText(o.tracking_page!).then(() => toast('Link copied'), () => toast('Copy failed'))}
                        >
                          <Copy size={16} />
                        </button>
                      </dd>
                    </div>
                  )}
                  {o.has_slip && (
                    <div style={{ gridColumn: '1 / -1' }}>
                      <dt>Slip</dt>
                      <dd>
                        <a href={trackingPhotoUrl(o.id, o.id)} target="_blank" rel="noreferrer" className="slip-thumb">
                          <img src={trackingPhotoUrl(o.id, o.id)} alt="Courier slip" loading="lazy" />
                        </a>
                      </dd>
                    </div>
                  )}
                  <div><dt>Placed</dt><dd>{fmtDate(o.placed_at)}</dd></div>
                  {o.shipped_at && <div><dt>Shipped</dt><dd>{fmtDate(o.shipped_at)}</dd></div>}
                  {o.delivered_at && <div><dt>Delivered</dt><dd>{fmtDate(o.delivered_at)}{o.delivered_by === 'auto' ? ' (automatic)' : ''}</dd></div>}
                  {isZoho(o) && <div><dt>Zoho Books invoice</dt><dd className="num">{o.number}{o.external_ref ? ` · Ref ${o.external_ref}` : ''}</dd></div>}
                  {o.payment_method && !isZoho(o) && <div><dt>{o.payment_status === 'unpaid' || o.payment_status === 'pending' ? 'Payment method' : 'Paid with'}</dt><dd>{o.payment_method}</dd></div>}
                  {o.payment_ref && (
                    <div>
                      <dt>Payment proof</dt>
                      <dd className="num">
                        {o.payment_ref}
                        {o.payment_ref.startsWith('UPI') && <div className="subtle">Entered by the customer. Match it with your bank or UPI app.</div>}
                      </dd>
                    </div>
                  )}
                  {o.woo_status && <div><dt>Store status</dt><dd>{o.woo_status}{o.woo_pending > 0 ? ' · update pending' : ''}</dd></div>}
                </dl>
                {o.stage === 'shipped' && !o.awb && !o.history_only && (
                  <p className="note-line" style={{ marginTop: 14 }}>
                    Waiting for the tracking number. Nothing is sent about the parcel, and it isn’t marked delivered by itself, until a valid AWB is added.{' '}
                    <button className="link-btn" onClick={() => setEditingTracking(true)}>Add tracking</button>
                  </p>
                )}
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
                          {fmtRelative(e.created_at)} · {SOURCE_TEXT[e.source] ?? e.source}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>

              <section>
                <div className="section-title">WhatsApp messages</div>
                {o.notifications.length === 0 ? (
                  <p className="subtle">None yet. A message is prepared when the order is confirmed, being packed, shipped, delivered, or a delivery fails.</p>
                ) : (
                  <ul className="timeline">
                    {o.notifications.map((n) => (
                      <li key={n.id} style={{ flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                          <span className="feed-icon"><MessageCircle size={14} aria-hidden /></span>
                          <div style={{ flex: 1 }}>
                            <div className="feed-text">{WA_EVENT_LABELS[n.event] ?? n.event}</div>
                            <div className="t-time">
                              {n.status === 'logged' ? 'Prepared, not sent (switch is off)' : n.error && (n.status === 'skipped' || n.status === 'failed') ? `${WA_STATUS_LABELS[n.status]}: ${n.error}` : WA_STATUS_LABELS[n.status]} · {fmtRelative(n.created_at)}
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

              {(o.emails.length > 0 || o.stage !== 'new') && !o.history_only && (
                <section>
                  <div className="section-title">Emails</div>
                  {o.emails.length === 0 ? (
                    <p className="subtle">None yet. Emails are prepared when packing starts and once the order has shipped with a tracking number.</p>
                  ) : (
                    <ul className="timeline">
                      {o.emails.map((e) => (
                        <li key={e.id}>
                          <span className="feed-icon"><Mail size={14} aria-hidden /></span>
                          <div>
                            <div className="feed-text">{ORDER_EMAIL_TEXT[e.event]}{e.to_email && <span className="subtle"> · {e.to_email}</span>}</div>
                            <div className="t-time">
                              {EMAIL_STATUS_TEXT[e.status]}{e.error && (e.status === 'skipped' || e.status === 'failed') ? `: ${e.error}` : ''} · {fmtRelative(e.sent_at ?? e.created_at)}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}
            </div>
          </>
        )}
      </aside>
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
  const act = useOrderAction();
  const packed = useSetPacked();
  const toast = useToast();
  const startPacking = () =>
    act.mutate(
      { id: o.id, action: 'move', body: { stage: 'packing' } },
      { onSuccess: () => toast(`#${o.number} is in Packing`), onError: (e) => toast(e.message) },
    );
  const cancel = () => {
    const note = window.prompt(
      o.stage === 'shipped'
        ? `Cancel #${o.number}? Stock taken at shipping stays out; record a return in Inventory if it comes back.\n\nReason (optional):`
        : `Cancel #${o.number}?\n\nReason (optional):`,
    );
    if (note !== null) run('cancel', { note }, `#${o.number} cancelled`);
  };

  if (o.stage === 'cancelled') return <p className="subtle">{`Cancelled ${o.cancelled_at ? fmtRelative(o.cancelled_at) : ''}.`}</p>;
  const label = (
    <LabelButton ids={[o.id]} askManual={isUnshipped(o.stage) && !awaitingPayment(o) ? [o.id] : undefined} text="Shipping label" title="Download a 150 × 100 mm label (PDF)" />
  );
  if (o.stage === 'delivered')
    return (
      <div className="order-actions">
        {label}
        <p className="subtle" style={{ flexBasis: '100%' }}>Delivered. Nothing left to do.</p>
      </div>
    );

  return (
    <div className="order-actions">
      {o.stage === 'new' && awaitingPayment(o) && (
        <button className="btn" disabled={busy} onClick={() => run('confirm-payment', {}, 'Payment confirmed')}>
          <CheckCircle2 aria-hidden /> Confirm payment
        </button>
      )}
      {o.stage === 'new' && (
        <button className="btn btn-primary" disabled={busy || act.isPending || awaitingPayment(o)} onClick={startPacking} title={awaitingPayment(o) ? 'Confirm payment first' : 'The customer is told their order is being packed'}>
          <Package aria-hidden /> Start packing
        </button>
      )}
      {o.stage === 'packing' && (
        <button
          className="btn"
          disabled={busy || packed.isPending}
          onClick={() => packed.mutate({ ids: [o.id], packed: !o.packed }, { onSuccess: () => toast(o.packed ? `#${o.number} is back on the packing list` : `#${o.number} packed`), onError: (e) => toast(e.message) })}
        >
          <CheckCircle2 aria-hidden /> {o.packed ? 'Not packed' : 'Mark packed'}
        </button>
      )}
      {isUnshipped(o.stage) && (
        <>
          <button className={`btn${o.stage === 'packing' ? ' btn-primary' : ''}`} disabled={busy || awaitingPayment(o)} onClick={onShip} title={awaitingPayment(o) ? 'Confirm payment first' : undefined}>
            <Truck aria-hidden /> Ship
          </button>
          <button className="btn" disabled={busy} onClick={onTracking}>
            <Pencil aria-hidden /> {o.awb ? 'Edit AWB' : 'Add AWB'}
          </button>
        </>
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
      {label}
      <button className="btn btn-danger" disabled={busy} onClick={cancel}>
        <Ban aria-hidden /> Cancel order
      </button>
      {o.stage === 'new' && awaitingPayment(o) && <p className="subtle" style={{ flexBasis: '100%' }}>Confirm the payment before packing or shipping.</p>}
      {o.stage === 'shipped' && !o.exception && (
        <p className="subtle" style={{ flexBasis: '100%' }}>Flag NDR or RTO to stop the automatic delivery after {AUTO_DELIVER_HOURS} hours.</p>
      )}
    </div>
  );
}

const ORDER_EMAIL_TEXT: Record<OrderEmailRecord['event'], string> = {
  order_packing: 'Being packed',
  order_shipped: 'Shipping details',
  out_for_delivery: 'Out for delivery',
  ndr_alert: 'Delivery failed',
};

const EMAIL_STATUS_TEXT: Record<OrderEmailRecord['status'], string> = {
  logged: 'Prepared, not sent (switch is off)',
  queued: 'Sending',
  skipped: 'Not sent',
  sent: 'Sent',
  failed: 'Failed',
};

function TrackingModal({ order, onClose }: { order: OrderCard; onClose: () => void }) {
  const act = useOrderAction();
  const toast = useToast();
  const [v, setV] = useState(() => trackingValues(order));
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setError(null);
    if (v.courier === 'other' && !v.courierName.trim()) return setError('Enter the courier name.');
    try {
      await act.mutateAsync({
        id: order.id,
        action: 'tracking',
        body: { courier: v.courier, courier_name: v.courierName.trim() || null, awb: v.awb.trim() || null, tracking_url: v.url.trim() || null },
      });
      toast(!order.awb && v.awb.trim() && order.stage === 'shipped' ? 'Tracking saved. Sending it to the customer' : 'Tracking updated');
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
      <TrackingFields order={order} v={v} set={(p) => setV((x) => ({ ...x, ...p }))} />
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
          <ShippingSettings />
          <div>
            <div className="field-label">Courier tracking webhook</div>
            <p className="subtle">
              Paste this into Nimbuspost’s webhook settings (and any other courier panel that offers webhooks). New AWBs, out-for-delivery, delivered and
              failed-delivery updates then reach the app within seconds, and the customer is told. Keep it private: anyone with the link can post tracking updates.
            </p>
            <WebhookLast />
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
            <div className="field-label">Zoho Books invoices</div>
            {s.zoho.connected ? (
              <p className="subtle">
                Connected. New and changed invoices come in every 30 minutes and from the Sync Zoho Books button, as B2B retail orders with a Zoho badge.
                {s.zoho.last &&
                  ` Last sync ${fmtRelative(s.zoho.last.at)}: ${s.zoho.last.error ? s.zoho.last.error : `${s.zoho.last.created} new, ${s.zoho.last.updated} updated${s.zoho.last.more ? ', more waiting' : ''}`}.`}
                {s.zoho.blocked ? ` ${s.zoho.blocked}` : ''}
              </p>
            ) : (
              <p className="subtle">
                Not connected. In the Zoho API Console (api-console.zoho.com, or .in for Indian accounts) create a Self Client, generate a code with scope
                <code> ZohoBooks.invoices.READ,ZohoBooks.contacts.READ</code>, exchange it for a refresh token, then set {s.zoho.missing.join(', ')} on the server
                (ZOHO_DC=in for zoho.in accounts).
              </p>
            )}
          </div>
          <div>
            <div className="field-label">WhatsApp messages</div>
            <p className="subtle">
              {s.whatsapp_enabled ? 'On: order updates go out on WhatsApp.' : 'Off: messages are prepared and shown on each order but not sent.'}{' '}
              <Link to="/whatsapp">WhatsApp settings</Link>
            </p>
          </div>
          <div>
            <div className="field-label">Automatic delivery</div>
            <p className="subtle">
              Shipped orders with an AWB move to Delivered {s.auto_deliver_hours} hours after shipping, unless the courier is still reporting or the order is flagged NDR or RTO.
              The customer isn’t told then: “delivered” is only sent when the courier reports it or you mark it.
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

function ShippingSettings() {
  const { data: s } = useShippingStatus();
  const sync = useShippingSync();
  const emails = useOrderEmailsSwitch();
  const toast = useToast();
  if (!s) return null;
  const connected = s.providers.filter((p) => p.connected);
  return (
    <>
      <div>
        <div className="field-label">Tracking from the store</div>
        <p className="subtle">
          AWBs, courier names and delivery updates come from the store’s Shipment Tracker plugin, checked every 10 minutes. When an AWB arrives the customer gets the
          shipping details; out for delivery, delivered and failed delivery move the order on.{' '}
          {s.store_last_awb_at ? `Last AWB from the store ${fmtRelative(s.store_last_awb_at)}.` : 'No AWB has come from the store since the app started.'}
          {s.awaiting_awb > 0 && ` ${s.awaiting_awb} shipped order${s.awaiting_awb === 1 ? ' is' : 's are'} waiting for an AWB: add it with Edit tracking, or check the plugin’s Nimbuspost settings.`}
        </p>
      </div>
      {connected.length > 0 && (
        <div>
          <div className="field-label">Direct connections</div>
          <ul className="provider-list">
            {connected.map((p) => (
              <li key={p.key}>
                <span className={`dot ${p.error ? 'dot-warn' : 'dot-ok'}`} aria-hidden />
                <span className="provider-name">{p.name}</span>
                <span className="subtle">{p.error ?? 'Connected'}</span>
              </li>
            ))}
          </ul>
          <button
            className="btn btn-sm"
            disabled={sync.isPending}
            onClick={() =>
              sync.mutate(undefined, {
                onSuccess: (r) => toast(r.errors.length ? r.errors[0] : `Checked: ${r.updated} order${r.updated === 1 ? '' : 's'} updated`),
                onError: (e) => toast(e.message),
              })
            }
          >
            <RefreshCw aria-hidden className={sync.isPending ? 'spin' : undefined} /> {sync.isPending ? 'Checking…' : 'Check now'}
          </button>
        </div>
      )}
      <div className="setting-switch">
        <div>
          <div className="field-label">Shipping emails to customers</div>
          <p className="subtle">
            {s.emails.configured
              ? `Courier, tracking number, tracking link and slip photo when an order ships, plus out-for-delivery and failed-delivery emails. ${s.emails.sent_today} of ${s.emails.daily_cap} emails used in the last 24 hours (shared with workflow emails).`
              : 'Connect Resend on the server to send shipping emails.'}
          </p>
        </div>
        <Switch
          on={s.emails.on}
          label="Shipping emails to customers"
          disabled={emails.isPending || (!s.emails.on && !s.emails.configured)}
          onChange={(on) => emails.mutate(on, { onSuccess: () => toast(`Shipping emails ${on ? 'on' : 'off'}`), onError: (e) => toast(e.message) })}
        />
      </div>
    </>
  );
}

function WebhookLast() {
  const { data: s } = useShippingStatus();
  if (!s) return null;
  return (
    <p className="subtle" style={{ marginTop: 8 }}>
      {s.last_webhook
        ? `Last update received ${fmtRelative(s.last_webhook.at)}: ${s.last_webhook.matched ? s.last_webhook.result : 'no matching order'}.`
        : 'No updates received yet.'}
    </p>
  );
}
