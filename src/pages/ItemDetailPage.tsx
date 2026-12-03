import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, PackagePlus, Pencil, SlidersHorizontal } from 'lucide-react';
import { ITEM_CATEGORY_LABELS, ITEM_STAGE_LABELS, MOVEMENT_LABELS, type ItemDetail } from '../../shared/erp.ts';
import { useItem, usePurchases } from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtPrice, fmtQty, fmtRelative } from '../format.ts';
import { AdjustStockModal, costPerPurchaseUnit, ExpiryText, ItemFlags, ItemFormModal, StockBadge } from '../components/ErpParts.tsx';

export function ItemDetailPage() {
  const { id: raw } = useParams();
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const { data: item, isLoading, isError } = useItem(id);

  if (isLoading) return <div className="loading">Loading item…</div>;
  if (isError || !item)
    return (
      <div className="empty">
        <p>This item could not be found.</p>
        <Link className="btn" to="/inventory" style={{ marginTop: 12 }}>Back to inventory</Link>
      </div>
    );
  return <Detail item={item} />;
}

function Detail({ item }: { item: ItemDetail }) {
  const [editing, setEditing] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const [showEmpty, setShowEmpty] = useState(false);
  const { data: purchases } = usePurchases({ itemId: item.id });
  const lots = showEmpty ? item.lots : item.lots.filter((l) => l.quantity_remaining > 0);
  const emptyLots = item.lots.length - item.lots.filter((l) => l.quantity_remaining > 0).length;

  return (
    <>
      <Link to={`/inventory?stage=${item.stage}`} className="back-link"><ArrowLeft aria-hidden /> {ITEM_STAGE_LABELS[item.stage]}</Link>
      <div className="page-header">
        <div>
          <div className="title-row">
            <h1>{item.name}</h1>
            <StockBadge item={item} />
            {!item.active && <span className="badge lost">Archived</span>}
          </div>
          <p className="muted page-sub item-meta">
            <span className="num">{item.sku}</span>
            <span>{ITEM_CATEGORY_LABELS[item.category]}</span>
            <ItemFlags item={item} />
          </p>
        </div>
        <div className="header-actions">
          <button className="btn" onClick={() => setEditing(true)}><Pencil aria-hidden /> Edit</button>
          {!item.is_bundle && (
            <>
              <button className="btn" onClick={() => setAdjusting(true)}><SlidersHorizontal aria-hidden /> Adjust stock</button>
              <Link className="btn btn-primary" to={`/purchases/new?item=${item.id}`}><PackagePlus aria-hidden /> Record purchase</Link>
            </>
          )}
        </div>
      </div>

      {item.is_bundle ? (
        <BundleView item={item} />
      ) : (
        <>
          <div className="stat-group" style={{ marginBottom: 24 }}>
            <div><span className="stat-value num">{fmtQty(item.on_hand, item.unit)}</span><span className="stat-label">On hand</span></div>
            <div><span className="stat-value num">{costPerPurchaseUnit(item)}</span><span className="stat-label">Average cost</span></div>
            <div><span className="stat-value num">{item.stock_value > 0 ? fmtCurrency(item.stock_value) : '–'}</span><span className="stat-label">Value at cost</span></div>
            <div>
              <span className="stat-value num">{item.reorder_level != null ? fmtQty(item.reorder_level, item.unit) : '–'}</span>
              <span className="stat-label">Reorder at</span>
            </div>
            {item.stage === 'finished' && (
              <>
                <div><span className="stat-value num">{item.sale_price != null ? fmtPrice(item.sale_price) : '–'}</span><span className="stat-label">Sale price</span></div>
                <div><span className="stat-value num">{item.shelf_life_days ?? '–'}</span><span className="stat-label">Shelf life (days)</span></div>
              </>
            )}
          </div>

          {item.reorder_level == null && item.stage !== 'finished' && (
            <p className="note-line">No reorder level set, so this item never shows a low-stock alert. <button className="link-btn" onClick={() => setEditing(true)}>Set one</button></p>
          )}
          {item.notes && <p className="note-line">{item.notes}</p>}
          {item.stage === 'finished' && (
            <p className="note-line">
              <Link to={`/production/recipes/${item.id}`}>Recipe and cost per pouch</Link> · <Link to={`/production/new?product=${item.id}`}>Start a batch</Link>
            </p>
          )}

          <div className="card">
            <div className="card-header">
              <h2>Lots</h2>
              <span className="subtle">Used first-expiry-first-out</span>
            </div>
            {lots.length === 0 ? (
              <div className="card-body">
                <p className="subtle" style={{ margin: 0 }}>
                  No stock. <Link to={`/purchases/new?item=${item.id}`}>Record a purchase</Link> or{' '}
                  <button className="link-btn" onClick={() => setAdjusting(true)}>add opening stock</button>.
                </p>
              </div>
            ) : (
              <div className="table-wrap" style={{ marginTop: 4 }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Lot</th>
                      <th className="right">Remaining</th>
                      <th className="right hide-sm">Received</th>
                      <th className="right hide-sm">Cost / {item.purchase_unit}</th>
                      <th>Expiry</th>
                      <th className="hide-sm">Received on</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lots.map((l) => (
                      <tr key={l.id} className={l.quantity_remaining <= 0 ? 'row-done' : undefined}>
                        <td className="num">
                          {l.batch_id ? <Link to={`/production/${l.batch_id}`}>{l.lot_code}</Link> : l.lot_code}
                          <div className="cell-secondary">
                            {l.source === 'purchase' ? 'Purchase' : l.source === 'opening' ? 'Opening stock' : l.source === 'production' ? `Batch ${l.batch_code ?? ''}` : l.source === 'return' ? 'Return' : 'Adjustment'}
                            {!!l.used_in?.length && (
                              <> · used in {l.used_in.map((u, i) => <span key={u.batch_id}>{i > 0 && ', '}<Link to={`/production/${u.batch_id}`}>{u.code}</Link></span>)}</>
                            )}
                          </div>
                        </td>
                        <td className="right num">{fmtQty(l.quantity_remaining, item.unit)}</td>
                        <td className="right num hide-sm">{fmtQty(l.quantity_received, item.unit)}</td>
                        <td className="right num hide-sm">{l.unit_cost > 0 ? fmtPrice(l.unit_cost * item.purchase_factor) : '–'}</td>
                        <td><ExpiryText iso={l.expires_at} /></td>
                        <td className="hide-sm">{fmtDate(l.received_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {emptyLots > 0 && (
              <div className="card-foot">
                <button className="link-btn" onClick={() => setShowEmpty(!showEmpty)}>
                  {showEmpty ? 'Hide used-up lots' : `Show ${emptyLots} used-up ${emptyLots === 1 ? 'lot' : 'lots'}`}
                </button>
              </div>
            )}
          </div>

          <div className="grid-main">
            <div className="card">
              <div className="card-header"><h2>Stock history</h2></div>
              {item.movements.length === 0 ? (
                <div className="card-body"><p className="subtle" style={{ margin: 0 }}>Nothing yet.</p></div>
              ) : (
                <div className="table-wrap" style={{ marginTop: 4 }}>
                  <table className="table">
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>What</th>
                        <th className="right">Change</th>
                        <th className="hide-sm">Lot</th>
                      </tr>
                    </thead>
                    <tbody>
                      {item.movements.map((m) => (
                        <tr key={m.id}>
                          <td title={new Date(m.created_at).toLocaleString()}>{fmtRelative(m.created_at)}</td>
                          <td>
                            {MOVEMENT_LABELS[m.reason] ?? m.reason}
                            {m.note && <div className="cell-secondary">{m.note}</div>}
                          </td>
                          <td className={`right num ${m.change > 0 ? 'good' : ''}`}>{m.change > 0 ? '+' : '−'}{fmtQty(Math.abs(m.change), item.unit)}</td>
                          <td className="hide-sm num">{m.lot_code ?? '–'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="card">
              <div className="card-header"><h2>Purchases</h2></div>
              <div className="card-body" style={{ paddingTop: 4 }}>
                {!purchases?.length ? (
                  <p className="subtle" style={{ paddingTop: 12 }}>No purchases recorded.</p>
                ) : (
                  <ul className="feed">
                    {purchases.slice(0, 10).map((p) => (
                      <li key={p.id}>
                        <div style={{ minWidth: 0 }}>
                          <div className="feed-text">
                            <Link to={`/purchases?open=${p.id}`}>{p.supplier_name ?? 'No supplier'}</Link>
                            {p.invoice_ref && <span className="muted"> · {p.invoice_ref}</span>}
                          </div>
                          <div className="subtle">{fmtDate(p.purchased_at)} · {fmtCurrency(p.total)} total</div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {item.used_in_bundles.length > 0 && (
            <p className="note-line">
              Part of {item.used_in_bundles.map((b, i) => (
                <span key={b.id}>{i > 0 && ', '}<Link to={`/inventory/${b.id}`}>{b.name}</Link></span>
              ))}.
            </p>
          )}
        </>
      )}

      {editing && <ItemFormModal item={item} onClose={() => setEditing(false)} />}
      {adjusting && <AdjustStockModal item={item} onClose={() => setAdjusting(false)} />}
    </>
  );
}

function BundleView({ item }: { item: ItemDetail }) {
  return (
    <>
      <div className="stat-group" style={{ marginBottom: 24 }}>
        <div><span className="stat-value num">{fmtNumber(item.buildable ?? 0)}</span><span className="stat-label">Can make from stock</span></div>
        <div><span className="stat-value num">{item.sale_price != null ? fmtPrice(item.sale_price) : '–'}</span><span className="stat-label">Sale price</span></div>
      </div>
      <div className="card">
        <div className="card-header">
          <h2>What’s inside</h2>
          <span className="subtle">Combo packs hold no stock of their own. Selling one uses these.</span>
        </div>
        {item.components.length === 0 ? (
          <div className="card-body"><p className="subtle" style={{ margin: 0 }}>No contents set. Use Edit to choose them.</p></div>
        ) : (
          <div className="table-wrap" style={{ marginTop: 4 }}>
            <table className="table">
              <thead><tr><th>Product</th><th className="right">Per combo</th></tr></thead>
              <tbody>
                {item.components.map((c) => (
                  <tr key={c.component_id}>
                    <td><Link to={`/inventory/${c.component_id}`} className="cell-primary">{c.name}</Link><div className="cell-secondary">{c.sku}</div></td>
                    <td className="right num">{fmtNumber(c.quantity)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
