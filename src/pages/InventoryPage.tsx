import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { PackagePlus, Plus, Search, Smartphone } from 'lucide-react';
import { ITEM_CATEGORY_LABELS, ITEM_STAGES, ITEM_STAGE_HINTS, ITEM_STAGE_LABELS, STOCK_REASON_LABELS, type AddReason, type ItemStage, type ItemSummary, type StockEntry, type StockRow } from '../../shared/erp.ts';
import { useInventoryAlerts, useItems, useReviewStockEntry, useStockOverview } from '../api.ts';
import { fmtCurrency, fmtNumber, fmtPrice, fmtQty, fmtRelative } from '../format.ts';
import { MaterialsCard } from '../components/BusinessCards.tsx';
import { AlertList, BackupsCard, costPerPurchaseUnit, ExpiryText, ItemFlags, ItemFormModal, StockBadge } from '../components/ErpParts.tsx';

export function InventoryPage() {
  const [params, setParams] = useSearchParams();
  const stage = (ITEM_STAGES as readonly string[]).includes(params.get('stage') ?? '') ? (params.get('stage') as ItemStage) : 'pre_production';
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const navigate = useNavigate();
  const { data: items, isLoading, isError } = useItems();
  const { data: alerts } = useInventoryAlerts();
  const { data: stock } = useStockOverview();
  const live = useMemo(() => new Map((stock?.items ?? []).map((r) => [r.id, r])), [stock]);

  const counts = useMemo(() => {
    const c = Object.fromEntries(ITEM_STAGES.map((s) => [s, 0])) as Record<ItemStage, number>;
    for (const i of items ?? []) c[i.stage]++;
    return c;
  }, [items]);
  const value = (items ?? []).reduce((s, i) => s + i.stock_value, 0);
  const q = search.trim().toLowerCase();
  const shown = (items ?? []).filter(
    (i) => (q ? `${i.name} ${i.sku}`.toLowerCase().includes(q) : i.stage === stage),
  );

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Inventory</h1>
          <p className="muted page-sub">Raw materials, packaging and finished jerky, tracked by lot and expiry.</p>
        </div>
        <div className="header-actions">
          <a className="btn" href="/stock" target="_blank" rel="noreferrer" title="The staff stock app. Open it on a phone and add it to the home screen.">
            <Smartphone aria-hidden /> Stock app
          </a>
          <button className="btn" onClick={() => setAdding(true)}>
            <Plus aria-hidden /> New item
          </button>
          <Link className="btn btn-primary" to="/purchases/new">
            <PackagePlus aria-hidden /> Record purchase
          </Link>
        </div>
      </div>

      <div className="stat-group" style={{ marginBottom: 24 }}>
        <div><span className="stat-value num">{fmtCurrency(value)}</span><span className="stat-label">Stock value at cost</span></div>
        <div><span className="stat-value num">{fmtNumber(items?.length ?? 0)}</span><span className="stat-label">Items</span></div>
        <div>
          <span className={`stat-value num${alerts?.length ? ' warn' : ''}`}>{fmtNumber(alerts?.length ?? 0)}</span>
          <span className="stat-label">Alerts</span>
        </div>
      </div>

      {!!alerts?.length && <AlertList alerts={alerts} />}

      <MaterialsCard />

      <div className="toolbar">
        <div className="seg stage-tabs" role="tablist" aria-label="Stage">
          {ITEM_STAGES.map((s) => (
            <button
              key={s}
              role="tab"
              aria-selected={!q && s === stage}
              aria-pressed={!q && s === stage}
              onClick={() => {
                setSearch('');
                setParams({ stage: s }, { replace: true });
              }}
            >
              {ITEM_STAGE_LABELS[s]} <span className="subtle num">{counts[s]}</span>
            </button>
          ))}
        </div>
        <span className="spacer" />
        <label className="search">
          <Search aria-hidden />
          <input className="input" type="search" placeholder="Search all items" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search items" />
        </label>
      </div>

      {!q && <p className="subtle stage-hint">{ITEM_STAGE_HINTS[stage]}</p>}

      <div className="card">
        {isLoading && <div className="loading">Loading inventory…</div>}
        {isError && <div className="empty">Inventory couldn't be loaded. Refresh to try again.</div>}
        {items && shown.length === 0 && <div className="empty">{q ? 'No items match that search.' : 'No items in this stage yet.'}</div>}
        {shown.length > 0 && (
          <div className="table-wrap">
            <table className="table table-click">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="hide-sm">{stage === 'finished' && !q ? 'Price' : 'Category'}</th>
                  <th className="right">On hand</th>
                  <th className="right hide-sm" title="On hand less what New orders need">Free</th>
                  <th className="right hide-sm" title="At the last 30 days' rate of use">Days left</th>
                  <th className="right hide-sm">Avg cost</th>
                  <th className="right hide-sm">Value</th>
                  <th className="hide-sm">Next expiry</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((i) => <Row key={i.id} item={i} live={live.get(i.id)} finished={stage === 'finished' && !q} onOpen={() => navigate(`/inventory/${i.id}`)} />)}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {stock && <StaffEntriesCard entries={stock.recent} toReview={stock.to_review} />}

      <BackupsCard />

      {adding && <ItemFormModal stage={stage} onClose={() => setAdding(false)} onSaved={(id) => navigate(`/inventory/${id}`)} />}
    </>
  );
}

function Row({ item: i, live, finished, onOpen }: { item: ItemSummary; live?: StockRow; finished: boolean; onOpen: () => void }) {
  return (
    <tr onClick={onOpen}>
      <td>
        <Link to={`/inventory/${i.id}`} className="cell-primary" onClick={(e) => e.stopPropagation()}>{i.name}</Link>
        <div className="cell-secondary">
          {i.sku}
          <ItemFlags item={i} />
        </div>
      </td>
      <td className="hide-sm">{finished ? (i.sale_price != null ? fmtPrice(i.sale_price) : '–') : ITEM_CATEGORY_LABELS[i.category]}</td>
      <td className="right num">{i.is_bundle ? <span className="subtle">{i.buildable ? `${fmtNumber(i.buildable)} makeable` : '–'}</span> : fmtQty(i.on_hand, i.unit)}</td>
      <td className="right num hide-sm">
        {live ? (
          <>
            <span className={live.available < 0 ? 'expiry-past' : undefined}>{fmtQty(live.available, i.unit)}</span>
            {live.reserved > 0 && <div className="cell-secondary">{fmtQty(live.reserved, i.unit)} for orders</div>}
          </>
        ) : '–'}
      </td>
      <td className={`right num hide-sm${live?.days_left != null && live.days_left < 7 ? ' warn' : ''}`}>{live?.days_left != null ? fmtNumber(live.days_left) : '–'}</td>
      <td className="right num hide-sm">{i.is_bundle ? '–' : costPerPurchaseUnit(i)}</td>
      <td className="right num hide-sm">{i.stock_value > 0 ? fmtCurrency(i.stock_value) : '–'}</td>
      <td className="hide-sm"><ExpiryText iso={i.next_expiry} /></td>
      <td><StockBadge item={i} /></td>
    </tr>
  );
}

const MODE_WORD = { add: 'Added', remove: 'Removed', count: 'Counted' } as const;

/** Recent entries from the staff stock app, with counts far from the app's figure flagged for a look. */
function StaffEntriesCard({ entries, toReview }: { entries: StockEntry[]; toReview: number }) {
  const review = useReviewStockEntry();
  return (
    <div className="card">
      <div className="card-header">
        <h2>Stock app entries</h2>
        <span className="subtle">{toReview > 0 ? `${fmtNumber(toReview)} to check` : 'Latest from the staff stock app'}</span>
      </div>
      {!entries.length ? (
        <div className="empty">
          Nothing entered yet. Staff open <a href="/stock" target="_blank" rel="noreferrer">/stock</a> on their phone, sign in with the app password and add it to the home screen.
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Item</th>
                <th>Entry</th>
                <th className="right">Change</th>
                <th className="hide-sm">By</th>
                <th className="hide-sm">When</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id} className={e.undone_at ? 'row-muted' : undefined}>
                  <td>
                    <Link to={`/inventory/${e.item_id}`} className="cell-primary">{e.item_name}</Link>
                    {e.note && <div className="cell-secondary">{e.note}</div>}
                  </td>
                  <td>
                    {MODE_WORD[e.mode]}
                    {e.mode === 'count' && ` ${fmtQty(e.quantity, e.unit)}`}
                    {e.mode !== 'count' && e.reason && <span className="subtle"> · {STOCK_REASON_LABELS[e.reason as AddReason] ?? e.reason}</span>}
                    {e.mode === 'count' && e.expected != null && e.change !== 0 && <div className="cell-secondary">App had {fmtQty(e.expected, e.unit)}</div>}
                    {e.undone_at && <div className="cell-secondary">Undone{e.undone_by ? ` by ${e.undone_by}` : ''}</div>}
                  </td>
                  <td className={`right num${e.flagged && !e.reviewed_at && !e.undone_at ? ' warn' : ''}`}>
                    {e.change === 0 ? '–' : `${e.change > 0 ? '+' : '−'}${fmtQty(Math.abs(e.change), e.unit)}`}
                  </td>
                  <td className="hide-sm">{e.entered_by ?? '–'}</td>
                  <td className="hide-sm subtle">{fmtRelative(e.created_at)}</td>
                  <td className="right">
                    {e.flagged && !e.reviewed_at && !e.undone_at && (
                      <button className="btn btn-sm" disabled={review.isPending} onClick={() => review.mutate(e.id)} title="The count is right: clear the flag">
                        Checked
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
