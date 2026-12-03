import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { PackagePlus, Plus, Search } from 'lucide-react';
import { ITEM_CATEGORY_LABELS, ITEM_STAGES, ITEM_STAGE_HINTS, ITEM_STAGE_LABELS, type ItemStage, type ItemSummary } from '../../shared/erp.ts';
import { useInventoryAlerts, useItems } from '../api.ts';
import { fmtCurrency, fmtNumber, fmtPrice, fmtQty } from '../format.ts';
import { AlertList, BackupsCard, costPerPurchaseUnit, ExpiryText, ItemFlags, ItemFormModal, StockBadge } from '../components/ErpParts.tsx';

export function InventoryPage() {
  const [params, setParams] = useSearchParams();
  const stage = (ITEM_STAGES as readonly string[]).includes(params.get('stage') ?? '') ? (params.get('stage') as ItemStage) : 'pre_production';
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const navigate = useNavigate();
  const { data: items, isLoading, isError } = useItems();
  const { data: alerts } = useInventoryAlerts();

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
                  <th className="right hide-sm">Avg cost</th>
                  <th className="right hide-sm">Value</th>
                  <th className="hide-sm">Next expiry</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((i) => <Row key={i.id} item={i} finished={stage === 'finished' && !q} onOpen={() => navigate(`/inventory/${i.id}`)} />)}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <BackupsCard />

      {adding && <ItemFormModal stage={stage} onClose={() => setAdding(false)} onSaved={(id) => navigate(`/inventory/${id}`)} />}
    </>
  );
}

function Row({ item: i, finished, onOpen }: { item: ItemSummary; finished: boolean; onOpen: () => void }) {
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
      <td className="right num hide-sm">{i.is_bundle ? '–' : costPerPurchaseUnit(i)}</td>
      <td className="right num hide-sm">{i.stock_value > 0 ? fmtCurrency(i.stock_value) : '–'}</td>
      <td className="hide-sm"><ExpiryText iso={i.next_expiry} /></td>
      <td><StockBadge item={i} /></td>
    </tr>
  );
}
