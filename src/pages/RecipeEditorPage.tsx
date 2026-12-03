import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, ShieldAlert, X } from 'lucide-react';
import type { Recipe, RecipeBasis } from '../../shared/erp.ts';
import { ApiError, useItem, useItems, useRecipe, useSaveRecipe } from '../api.ts';
import { fmtNumber, fmtPrice } from '../format.ts';
import { CostAndMargin, ItemOptions } from '../components/ProductionParts.tsx';
import { useToast } from '../components/Toast.tsx';

interface Line {
  key: number;
  item_id: string;
  quantity: string;
}
let nextKey = 1;
const line = (item_id = '', quantity = ''): Line => ({ key: nextKey++, item_id, quantity });

export function RecipeEditorPage() {
  const { productId: raw } = useParams();
  const productId = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const { data: product } = useItem(productId);
  const { data: recipe, isLoading } = useRecipe(productId);
  if (isLoading || !product) return <div className="loading">Loading recipe…</div>;
  return <Editor key={recipe?.updated_at ?? 'new'} productId={productId!} productName={product.name} packGrams={product.pack_grams} price={product.sale_price} recipe={recipe ?? null} />;
}

function Editor({ productId, productName, packGrams, price, recipe }: { productId: number; productName: string; packGrams: number | null; price: number | null; recipe: Recipe | null }) {
  const navigate = useNavigate();
  const toast = useToast();
  const save = useSaveRecipe();
  const { data: pre } = useItems('pre_production');
  const { data: post } = useItems('post_production');
  const [meat, setMeat] = useState(recipe?.meat_item_id ? String(recipe.meat_item_id) : '');
  const [yieldPct, setYieldPct] = useState(recipe?.yield_pct != null ? String(recipe.yield_pct) : '');
  const [notes, setNotes] = useState(recipe?.notes ?? '');
  const toLines = (basis: RecipeBasis) => {
    const ls = (recipe?.lines ?? []).filter((l) => l.basis === basis).map((l) => line(String(l.item_id), String(l.quantity)));
    return ls.length ? ls : [line()];
  };
  const [ingredients, setIngredients] = useState<Line[]>(() => toLines('per_kg_meat'));
  const [packaging, setPackaging] = useState<Line[]>(() => toLines('per_pouch'));
  const [error, setError] = useState<string | null>(null);

  // A new recipe: default the meat from the product name.
  useEffect(() => {
    if (recipe || meat || !pre) return;
    const guess = pre.find((i) => i.category === 'meat' && productName.toLowerCase().includes(i.name.toLowerCase()));
    if (guess) setMeat(String(guess.id));
  }, [pre, recipe, meat, productName]);

  const meats = (pre ?? []).filter((i) => i.category === 'meat');
  const others = (pre ?? []).filter((i) => i.category !== 'meat');
  const byId = new Map([...(pre ?? []), ...(post ?? [])].map((i) => [String(i.id), i]));

  const sum = (ls: Line[]) => ls.reduce((s, l) => s + (Number(l.quantity) || 0) * (byId.get(l.item_id)?.unit_cost ?? 0), 0);
  const meatCost = (byId.get(meat)?.unit_cost ?? 0) * 1000;
  const perKg = meatCost + sum(ingredients);
  const perPouch = sum(packaging);
  const y = Number(yieldPct);
  const pouchesPerKg = y > 0 && packGrams ? (1000 * y) / 100 / packGrams : null;
  const estPouch = pouchesPerKg ? perKg / pouchesPerKg + perPouch : null;
  const missingCosts = [...ingredients, ...packaging, { item_id: meat, quantity: '1', key: 0 }]
    .filter((l) => l.item_id && (byId.get(l.item_id)?.unit_cost ?? 0) === 0)
    .map((l) => byId.get(l.item_id)?.name)
    .filter(Boolean);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const pick = (ls: Line[], basis: RecipeBasis) =>
      ls.filter((l) => l.item_id).map((l) => ({ item_id: Number(l.item_id), basis, quantity: Number(l.quantity) }));
    const lines = [...pick(ingredients, 'per_kg_meat'), ...pick(packaging, 'per_pouch')];
    const bad = lines.find((l) => !(l.quantity > 0));
    if (bad) return setError(`Enter a quantity for ${byId.get(String(bad.item_id))?.name}.`);
    try {
      await save.mutateAsync({
        productId,
        input: { meat_item_id: meat ? Number(meat) : null, yield_pct: yieldPct === '' ? null : y, notes: notes || null, lines },
      });
      toast('Recipe saved');
      navigate('/production/recipes');
    } catch (err) {
      setError(err instanceof ApiError ? (err.message === 'Validation failed' ? 'Check the yield and quantities.' : err.message) : 'Something went wrong. Please try again.');
    }
  };

  const lineEditor = (ls: Line[], set: (f: (ls: Line[]) => Line[]) => void, options: typeof others, per: string) => (
    <div className="recipe-lines">
      {ls.map((l) => {
        const item = byId.get(l.item_id);
        return (
          <div className="recipe-line" key={l.key}>
            <select className="select" aria-label="Item" value={l.item_id} onChange={(e) => set((s) => s.map((x) => (x.key === l.key ? { ...x, item_id: e.target.value } : x)))}>
              <option value="">Choose…</option>
              <ItemOptions items={options} />
            </select>
            <div className="qty-unit">
              <input
                className="input"
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                aria-label={`Quantity ${per}`}
                value={l.quantity}
                onChange={(e) => set((s) => s.map((x) => (x.key === l.key ? { ...x, quantity: e.target.value } : x)))}
              />
              <span className="unit">{item?.unit ?? ''}</span>
            </div>
            <span className="recipe-cost num subtle">{item && Number(l.quantity) > 0 && item.unit_cost > 0 ? fmtPrice(Math.round(Number(l.quantity) * item.unit_cost * 100) / 100) : ''}</span>
            <button type="button" className="icon-btn" aria-label="Remove" onClick={() => set((s) => (s.length > 1 ? s.filter((x) => x.key !== l.key) : [line()]))}>
              <X size={16} />
            </button>
            {item?.regulated && (
              <p className="recipe-warn">
                <ShieldAlert aria-hidden /> {item.name} is regulated. Enter the exact dose per kg and keep it within the supplier and FSSAI limits.
              </p>
            )}
          </div>
        );
      })}
      <button type="button" className="btn btn-sm" onClick={() => set((s) => [...s, line()])}>
        <Plus aria-hidden /> Add
      </button>
    </div>
  );

  return (
    <>
      <Link to="/production/recipes" className="back-link"><ArrowLeft aria-hidden /> Recipes</Link>
      <div className="page-header">
        <div>
          <h1>{productName}</h1>
          <p className="muted page-sub">Recipe. Changes apply to batches started from now on; past batches keep what they actually used.</p>
        </div>
      </div>

      <form onSubmit={submit} noValidate className="recipe-layout">
        <div>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="card">
            <div className="card-header"><h2>Meat and yield</h2></div>
            <div className="card-body form-grid">
              <label className="field">
                <span className="field-label">Meat</span>
                <select className="select" value={meat} onChange={(e) => setMeat(e.target.value)}>
                  <option value="">Choose…</option>
                  <ItemOptions items={meats} />
                </select>
              </label>
              <label className="field">
                <span className="field-label">Yield (dried weight as % of raw)</span>
                <input className="input" type="number" min={1} max={100} step="any" inputMode="decimal" value={yieldPct} onChange={(e) => setYieldPct(e.target.value)} />
                <span className="subtle">{pouchesPerKg ? `About ${fmtNumber(Math.floor(pouchesPerKg * 10) / 10)} pouches of ${packGrams} g per kg of raw meat` : 'Used to plan pouches and cost per pouch'}</span>
              </label>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h2>Ingredients per kg of raw meat</h2>
            </div>
            <div className="card-body">{lineEditor(ingredients, setIngredients, others.filter((i) => String(i.id) !== meat), 'per kg')}</div>
          </div>

          <div className="card">
            <div className="card-header">
              <h2>Packaging per pouch</h2>
              <span className="subtle">Used when the batch is packed</span>
            </div>
            <div className="card-body">{lineEditor(packaging, setPackaging, post ?? [], 'per pouch')}</div>
          </div>

          <div className="card">
            <div className="card-body">
              <label className="field">
                <span className="field-label">Method notes</span>
                <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Marination time, drying temperature and hours…" />
              </label>
            </div>
          </div>
        </div>

        <aside className="card recipe-summary">
          <div className="card-header"><h2>Cost at today’s prices</h2></div>
          <div className="card-body">
            <dl className="cost-list">
              <div><dt>Meat per kg</dt><dd className="num">{meatCost ? fmtPrice(meatCost) : '–'}</dd></div>
              <div><dt>Ingredients per kg</dt><dd className="num">{fmtPrice(Math.round(sum(ingredients) * 100) / 100)}</dd></div>
              <div><dt>Packaging per pouch</dt><dd className="num">{fmtPrice(Math.round(perPouch * 100) / 100)}</dd></div>
              <div className="cost-total"><dt>Cost per pouch</dt><dd className="num"><CostAndMargin cost={estPouch} price={price} /></dd></div>
            </dl>
            {!pouchesPerKg && <p className="subtle">Set the yield to see the cost per pouch.</p>}
            {missingCosts.length > 0 && (
              <p className="subtle">No cost yet for {missingCosts.slice(0, 3).join(', ')}{missingCosts.length > 3 ? ` and ${missingCosts.length - 3} more` : ''}. Costs come from recorded purchases.</p>
            )}
            <button className="btn btn-primary" type="submit" disabled={save.isPending} style={{ width: '100%', marginTop: 8 }}>
              {save.isPending ? 'Saving…' : 'Save recipe'}
            </button>
          </div>
        </aside>
      </form>
    </>
  );
}
