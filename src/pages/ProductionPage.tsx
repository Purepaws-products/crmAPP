import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useBatches, useRecipes } from '../api.ts';
import { fmtDate, fmtNumber, fmtPrice, fmtQty } from '../format.ts';
import { BatchStatusBadge, CostAndMargin } from '../components/ProductionParts.tsx';

export function ProductionPage() {
  const { pathname } = useLocation();
  const recipes = pathname.startsWith('/production/recipes');
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Production</h1>
          <p className="muted page-sub">Recipes and batches, from raw meat to sealed pouches.</p>
        </div>
        <div className="header-actions">
          <Link className="btn btn-primary" to="/production/new"><Plus aria-hidden /> Start batch</Link>
        </div>
      </div>
      <div className="toolbar">
        <div className="seg" role="tablist" aria-label="View">
          <Link role="tab" aria-selected={!recipes} className="seg-link" aria-current={!recipes ? 'page' : undefined} to="/production">Batches</Link>
          <Link role="tab" aria-selected={recipes} className="seg-link" aria-current={recipes ? 'page' : undefined} to="/production/recipes">Recipes</Link>
        </div>
      </div>
      {recipes ? <RecipeList /> : <BatchList />}
    </>
  );
}

function BatchList() {
  const [params, setParams] = useSearchParams();
  const finished = params.get('show') === 'finished';
  const navigate = useNavigate();
  const { data: open } = useBatches(true);
  const { data: done } = useBatches(false);
  const list = finished ? done : open;
  const month = new Date().toISOString().slice(0, 7);
  const pouchesThisMonth = (done ?? []).filter((b) => b.status === 'ready' && b.packed_at?.startsWith(month)).reduce((s, b) => s + (b.pouches ?? 0), 0);

  return (
    <>
      <div className="stat-group" style={{ marginBottom: 24 }}>
        <div><span className="stat-value num">{fmtNumber(open?.length ?? 0)}</span><span className="stat-label">In progress</span></div>
        <div><span className="stat-value num">{fmtNumber(pouchesThisMonth)}</span><span className="stat-label">Pouches packed this month</span></div>
      </div>
      <div className="card">
        <div className="card-header">
          <div className="seg" role="group" aria-label="Show">
            <button aria-pressed={!finished} onClick={() => setParams({}, { replace: true })}>In progress</button>
            <button aria-pressed={finished} onClick={() => setParams({ show: 'finished' }, { replace: true })}>Finished</button>
          </div>
        </div>
        {!list && <div className="loading">Loading batches…</div>}
        {list?.length === 0 && (
          <div className="card-body">
            <p className="subtle" style={{ margin: 0 }}>
              {finished ? 'No finished batches yet.' : 'Nothing in production.'} {!finished && <Link to="/production/new">Start a batch</Link>}
            </p>
          </div>
        )}
        {!!list?.length && (
          <div className="table-wrap" style={{ marginTop: 4 }}>
            <table className="table table-click">
              <thead>
                <tr>
                  <th>Batch</th>
                  <th>Status</th>
                  <th className="right hide-sm">Raw meat</th>
                  <th className="right">{finished ? 'Pouches' : 'Started'}</th>
                  {finished && <th className="hide-sm">Best before</th>}
                  {finished && <th className="right hide-sm">Cost per pouch</th>}
                </tr>
              </thead>
              <tbody>
                {list.map((b) => (
                  <tr key={b.id} onClick={() => navigate(`/production/${b.id}`)}>
                    <td>
                      <Link to={`/production/${b.id}`} className="cell-primary num" onClick={(e) => e.stopPropagation()}>{b.code}</Link>
                      <div className="cell-secondary">{b.product_name}</div>
                    </td>
                    <td><BatchStatusBadge status={b.status} /></td>
                    <td className="right num hide-sm">{fmtQty(b.raw_meat_g, 'g')}</td>
                    <td className="right num">{finished ? (b.pouches != null ? fmtNumber(b.pouches) : '–') : fmtDate(b.started_at)}</td>
                    {finished && <td className="hide-sm">{fmtDate(b.best_before)}</td>}
                    {finished && <td className="right num hide-sm"><CostAndMargin cost={b.cost_per_pouch} price={b.sale_price} /></td>}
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

function RecipeList() {
  const { data: recipes } = useRecipes();
  const navigate = useNavigate();
  return (
    <div className="card">
      {!recipes && <div className="loading">Loading recipes…</div>}
      {!!recipes && (
        <div className="table-wrap">
          <table className="table table-click">
            <thead>
              <tr>
                <th>Product</th>
                <th>Recipe</th>
                <th className="right hide-sm">Price</th>
                <th className="right">Est. cost per pouch</th>
                <th className="right hide-sm">Last batch</th>
              </tr>
            </thead>
            <tbody>
              {recipes.map((r) => (
                <tr key={r.product_id} onClick={() => navigate(`/production/recipes/${r.product_id}`)}>
                  <td>
                    <Link to={`/production/recipes/${r.product_id}`} className="cell-primary" onClick={(e) => e.stopPropagation()}>{r.product_name}</Link>
                    <div className="cell-secondary">{r.product_sku}{r.pack_grams ? ` · ${r.pack_grams} g` : ''}</div>
                  </td>
                  <td>
                    {r.recipe_id ? (
                      <span className="badge won">{r.line_count} {r.line_count === 1 ? 'item' : 'items'}{r.yield_pct ? ` · ${r.yield_pct}% yield` : ''}</span>
                    ) : (
                      <span className="badge stock-low">Not set</span>
                    )}
                  </td>
                  <td className="right num hide-sm">{r.sale_price != null ? fmtPrice(r.sale_price) : '–'}</td>
                  <td className="right num"><CostAndMargin cost={r.est_cost_per_pouch} price={r.sale_price} /></td>
                  <td className="right num hide-sm"><CostAndMargin cost={r.last_batch_cost_per_pouch} price={r.sale_price} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
