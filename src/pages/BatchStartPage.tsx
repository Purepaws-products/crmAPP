import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Plus, X } from 'lucide-react';
import { ApiError, useItems, useRecipe, useStartBatch } from '../api.ts';
import { fmtNumber, fmtPrice, fmtQty, todayISO } from '../format.ts';
import { ItemOptions } from '../components/ProductionParts.tsx';
import { useToast } from '../components/Toast.tsx';

interface Line {
  key: number;
  item_id: string;
  quantity: string;
  planned: number | null;
}
let nextKey = 1;

export function BatchStartPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { data: finished } = useItems('finished');
  const { data: pre } = useItems('pre_production');
  const products = (finished ?? []).filter((i) => !i.is_bundle && i.active);
  const productId = Number(params.get('product')) || null;
  const product = products.find((p) => p.id === productId);
  const { data: recipe, isFetched } = useRecipe(productId);
  const start = useStartBatch();

  const [rawKg, setRawKg] = useState('');
  const [date, setDate] = useState(todayISO());
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const byId = useMemo(() => new Map((pre ?? []).map((i) => [String(i.id), i])), [pre]);
  const kg = Number(rawKg) || 0;

  // Fill the list from the recipe, scaled to the raw meat weight, until someone edits a quantity.
  useEffect(() => {
    if (!recipe || touched) return;
    const ls: Line[] = [];
    if (recipe.meat_item_id) ls.push({ key: nextKey++, item_id: String(recipe.meat_item_id), quantity: kg ? String(kg * 1000) : '', planned: kg * 1000 });
    for (const l of recipe.lines.filter((x) => x.basis === 'per_kg_meat')) {
      const q = Math.round(l.quantity * kg * 100) / 100;
      ls.push({ key: nextKey++, item_id: String(l.item_id), quantity: kg ? String(q) : '', planned: q });
    }
    setLines(ls);
  }, [recipe, kg, touched]);

  useEffect(() => {
    if (isFetched && !recipe) setLines([]);
  }, [isFetched, recipe]);

  const setLine = (key: number, patch: Partial<Line>) => {
    setTouched(true);
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  };
  const cost = lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (byId.get(l.item_id)?.unit_cost ?? 0), 0);
  const short = lines.filter((l) => (Number(l.quantity) || 0) > (byId.get(l.item_id)?.on_hand ?? 0) + 1e-9);
  const expectedPouches = recipe?.yield_pct && product?.pack_grams && kg ? Math.floor((kg * 1000 * recipe.yield_pct) / 100 / product.pack_grams) : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!product) return setError('Choose the product.');
    if (!(kg > 0)) return setError('Enter the raw meat weight.');
    const used = lines.filter((l) => l.item_id && Number(l.quantity) > 0);
    if (!used.length) return setError('Add the meat and ingredients used.');
    try {
      const b = await start.mutateAsync({
        product_id: product.id,
        meat_item_id: recipe?.meat_item_id ?? null,
        raw_meat_g: kg * 1000,
        started_at: date,
        notes: notes || null,
        ingredients: used.map((l) => ({ item_id: Number(l.item_id), quantity: Number(l.quantity) })),
      });
      toast(`Batch ${b.code} started. Ingredients taken from stock.`);
      navigate(`/production/${b.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? (err.message === 'Validation failed' ? 'Check the quantities and date.' : err.message) : 'Something went wrong. Please try again.');
    }
  };

  return (
    <>
      <Link to="/production" className="back-link"><ArrowLeft aria-hidden /> Production</Link>
      <div className="page-header">
        <div>
          <h1>Start a batch</h1>
          <p className="muted page-sub">Starting takes the meat and ingredients out of stock, oldest expiry first. Packaging is taken when you finish packing.</p>
        </div>
      </div>

      <form onSubmit={submit} noValidate>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="card">
          <div className="card-body form-grid purchase-head">
            <label className="field">
              <span className="field-label">Product</span>
              <select
                className="select"
                value={productId ?? ''}
                onChange={(e) => {
                  setTouched(false);
                  setParams(e.target.value ? { product: e.target.value } : {}, { replace: true });
                }}
              >
                <option value="">Choose…</option>
                <ItemOptions items={products} />
              </select>
            </label>
            <label className="field">
              <span className="field-label">Raw meat (kg)</span>
              <input className="input" type="number" min={0} step="any" inputMode="decimal" value={rawKg} onChange={(e) => setRawKg(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Start date</span>
              <input className="input" type="date" value={date} max={todayISO()} onChange={(e) => setDate(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Notes</span>
              <input className="input" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" />
            </label>
          </div>
        </div>

        {product && isFetched && !recipe && (
          <p className="note-line">
            {product.name} has no recipe yet. <Link to={`/production/recipes/${product.id}`}>Set up the recipe</Link> to fill this in automatically, or add what you use below.
          </p>
        )}

        {product && (
          <div className="card">
            <div className="card-header">
              <h2>Meat and ingredients</h2>
              {touched && recipe && (
                <button type="button" className="link-btn" onClick={() => setTouched(false)}>Reset to recipe</button>
              )}
            </div>
            <div className="table-wrap" style={{ marginTop: 4 }}>
              <table className="table batch-lines">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th className="right">Use</th>
                    <th className="right hide-sm">In stock</th>
                    <th className="right hide-sm">Cost</th>
                    <th><span className="sr-only">Remove</span></th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => {
                    const item = byId.get(l.item_id);
                    const isShort = short.includes(l);
                    return (
                      <tr key={l.key}>
                        <td>
                          {l.planned != null && item ? (
                            <>
                              <span className="cell-primary">{item.name}</span>
                              {l.planned > 0 && Number(l.quantity) !== l.planned && <div className="cell-secondary">Recipe: {fmtQty(l.planned, item.unit)}</div>}
                            </>
                          ) : (
                            <select className="select" aria-label="Item" value={l.item_id} onChange={(e) => setLine(l.key, { item_id: e.target.value })}>
                              <option value="">Choose…</option>
                              <ItemOptions items={pre ?? []} />
                            </select>
                          )}
                        </td>
                        <td className="right">
                          <div className="qty-unit qty-right">
                            <input
                              className={`input${isShort ? ' invalid' : ''}`}
                              type="number"
                              min={0}
                              step="any"
                              inputMode="decimal"
                              aria-label={`${item?.name ?? 'Item'} quantity`}
                              value={l.quantity}
                              onChange={(e) => setLine(l.key, { quantity: e.target.value })}
                            />
                            <span className="unit">{item?.unit ?? ''}</span>
                          </div>
                          {isShort && item && <div className="field-error">Only {fmtQty(item.on_hand, item.unit)} in stock</div>}
                        </td>
                        <td className="right num hide-sm">{item ? fmtQty(item.on_hand, item.unit) : ''}</td>
                        <td className="right num hide-sm">{item && Number(l.quantity) > 0 && item.unit_cost > 0 ? fmtPrice(Math.round(Number(l.quantity) * item.unit_cost)) : '–'}</td>
                        <td className="right">
                          <button type="button" className="icon-btn" aria-label="Remove" onClick={() => { setTouched(true); setLines((ls) => ls.filter((x) => x.key !== l.key)); }}>
                            <X size={16} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="card-body">
              <button type="button" className="btn btn-sm" onClick={() => { setTouched(true); setLines((ls) => [...ls, { key: nextKey++, item_id: '', quantity: '', planned: null }]); }}>
                <Plus aria-hidden /> Add an ingredient
              </button>
            </div>
            <div className="purchase-foot batch-foot">
              {expectedPouches != null && <span className="muted">Expect about <strong className="num">{fmtNumber(expectedPouches)}</strong> pouches</span>}
              <span className="spacer" />
              <span className="muted">Ingredient cost</span>
              <span className="purchase-total num">{fmtPrice(Math.round(cost))}</span>
            </div>
          </div>
        )}

        <div className="form-actions">
          <Link className="btn" to="/production">Cancel</Link>
          <button className="btn btn-primary" type="submit" disabled={start.isPending || !product || short.length > 0}>
            {start.isPending ? 'Starting…' : 'Start batch'}
          </button>
        </div>
      </form>
    </>
  );
}
