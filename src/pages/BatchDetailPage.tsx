import { useMemo, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Ban, PackageCheck } from 'lucide-react';
import { BATCH_FLOW, BATCH_STATUS_LABELS, type BatchDetail, type BatchInputLine } from '../../shared/erp.ts';
import { ApiError, useBatch, useBatchStatus, useCompleteBatch, useItems, useRecipe } from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtPercent, fmtPrice, fmtQty, fmtRelative, todayISO } from '../format.ts';
import { Modal } from '../components/Modal.tsx';
import { BatchStatusBadge, BatchStepper } from '../components/ProductionParts.tsx';
import { useToast } from '../components/Toast.tsx';

export function BatchDetailPage() {
  const { id: raw } = useParams();
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const { data: batch, isLoading, isError } = useBatch(id);
  if (isLoading) return <div className="loading">Loading batch…</div>;
  if (isError || !batch)
    return (
      <div className="empty">
        <p>This batch could not be found.</p>
        <Link className="btn" to="/production" style={{ marginTop: 12 }}>Back to production</Link>
      </div>
    );
  return <Detail b={batch} />;
}

function Detail({ b }: { b: BatchDetail }) {
  const toast = useToast();
  const setStatus = useBatchStatus();
  const [finishing, setFinishing] = useState(false);
  const open = b.status !== 'ready' && b.status !== 'cancelled';
  const next = open ? BATCH_FLOW[BATCH_FLOW.indexOf(b.status) + 1] : null;
  const total = b.ingredient_cost + b.packaging_cost;
  const actualYield = b.dried_g && b.raw_meat_g ? b.dried_g / b.raw_meat_g : null;

  const move = () => {
    if (!next) return;
    if (next === 'ready') return setFinishing(true);
    setStatus.mutate({ id: b.id, status: next }, { onSuccess: () => toast(`${b.code} moved to ${BATCH_STATUS_LABELS[next]}`), onError: (e) => toast(e.message) });
  };

  return (
    <>
      <Link to="/production" className="back-link"><ArrowLeft aria-hidden /> Production</Link>
      <div className="page-header">
        <div>
          <div className="title-row">
            <h1 className="num">{b.code}</h1>
            <BatchStatusBadge status={b.status} />
          </div>
          <p className="muted page-sub">
            <Link to={`/inventory/${b.product_id}`}>{b.product_name}</Link> · started {fmtDate(b.started_at)}
          </p>
        </div>
        {open && (
          <div className="header-actions">
            <button
              className="btn btn-ghost btn-danger"
              onClick={() => {
                const note = prompt(`Cancel batch ${b.code}? The ingredients already used stay used.\n\nWhat happened?`);
                if (note !== null) setStatus.mutate({ id: b.id, status: 'cancelled', note: note || null }, { onSuccess: () => toast('Batch cancelled') });
              }}
            >
              <Ban aria-hidden /> Cancel batch
            </button>
            {next && (
              <button className="btn btn-primary" disabled={setStatus.isPending} onClick={move}>
                {next === 'ready' ? <><PackageCheck aria-hidden /> Finish packing</> : <>Move to {BATCH_STATUS_LABELS[next]} <ArrowRight aria-hidden /></>}
              </button>
            )}
          </div>
        )}
      </div>

      <BatchStepper status={b.status} />

      <div className="stat-group" style={{ margin: '24px 0' }}>
        <div><span className="stat-value num">{fmtQty(b.raw_meat_g, 'g')}</span><span className="stat-label">Raw meat</span></div>
        {b.dried_g != null && <div><span className="stat-value num">{fmtQty(b.dried_g, 'g')}</span><span className="stat-label">Dried{actualYield ? ` · ${fmtPercent(actualYield)} yield` : ''}</span></div>}
        <div><span className="stat-value num">{b.pouches != null ? fmtNumber(b.pouches) : '–'}</span><span className="stat-label">Pouches</span></div>
        <div><span className="stat-value num">{fmtDate(b.best_before)}</span><span className="stat-label">Best before</span></div>
        <div><span className="stat-value num">{fmtCurrency(total)}</span><span className="stat-label">Cost so far</span></div>
        {b.cost_per_pouch != null && (
          <div><span className="stat-value num">{fmtPrice(Math.round(b.cost_per_pouch * 100) / 100)}</span><span className="stat-label">Cost per pouch{b.sale_price ? ` · ${fmtPercent((b.sale_price - b.cost_per_pouch) / b.sale_price)} margin` : ''}</span></div>
        )}
      </div>

      {b.notes && <p className="note-line">{b.notes}</p>}

      {b.output_lot && (
        <p className="note-line">
          Added {fmtNumber(b.output_lot.quantity_received)} pouches to <Link to={`/inventory/${b.product_id}`}>{b.product_name}</Link> as lot <strong className="num">{b.output_lot.lot_code}</strong>, best before {fmtDate(b.output_lot.expires_at)}.
          {b.output_lot.quantity_remaining < b.output_lot.quantity_received && ` ${fmtNumber(b.output_lot.quantity_remaining)} left.`}
        </p>
      )}

      <div className="grid-main">
        <div>
          <InputsCard title="Meat and ingredients used" lines={b.ingredients} cost={b.ingredient_cost} />
          {(b.packaging.length > 0 || b.status === 'ready') && <InputsCard title="Packaging used" lines={b.packaging} cost={b.packaging_cost} />}
        </div>
        <div className="card">
          <div className="card-header"><h2>History</h2></div>
          <div className="card-body" style={{ paddingTop: 4 }}>
            <ul className="feed">
              {b.events.map((e) => (
                <li key={e.id}>
                  <div>
                    <div className="feed-text">{BATCH_STATUS_LABELS[e.status]}</div>
                    {e.note && <div className="feed-text muted">{e.note}</div>}
                    <div className="subtle" title={new Date(e.created_at).toLocaleString()}>{fmtRelative(e.created_at)}</div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      {finishing && <FinishModal b={b} onClose={() => setFinishing(false)} />}
    </>
  );
}

function InputsCard({ title, lines, cost }: { title: string; lines: BatchInputLine[]; cost: number }) {
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header">
        <h2>{title}</h2>
        <span className="subtle num">{fmtCurrency(cost)}</span>
      </div>
      {lines.length === 0 ? (
        <div className="card-body"><p className="subtle" style={{ margin: 0 }}>None.</p></div>
      ) : (
        <div className="table-wrap" style={{ marginTop: 4 }}>
          <table className="table">
            <thead>
              <tr>
                <th>Item</th>
                <th>Lot</th>
                <th className="right">Used</th>
                <th className="right hide-sm">Cost</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={`${l.lot_id}-${i}`}>
                  <td><Link to={`/inventory/${l.item_id}`} className="cell-primary">{l.name}</Link></td>
                  <td className="num">
                    {l.lot_code ?? '–'}
                    {l.expires_at && <div className="cell-secondary">use by {fmtDate(l.expires_at)}</div>}
                  </td>
                  <td className="right num">{fmtQty(l.quantity, l.unit)}</td>
                  <td className="right num hide-sm">{l.unit_cost > 0 ? fmtPrice(Math.round(l.quantity * l.unit_cost * 100) / 100) : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

function FinishModal({ b, onClose }: { b: BatchDetail; onClose: () => void }) {
  const toast = useToast();
  const complete = useCompleteBatch();
  const { data: recipe } = useRecipe(b.product_id);
  const { data: post } = useItems('post_production');
  const { data: finished } = useItems('finished');
  const product = finished?.find((p) => p.id === b.product_id);
  const shelf = product?.shelf_life_days ?? 180;
  const expected = b.expected_yield_pct && b.pack_grams ? Math.floor((b.raw_meat_g * b.expected_yield_pct) / 100 / b.pack_grams) : null;

  const [pouches, setPouches] = useState(expected ? String(expected) : '');
  const [dried, setDried] = useState('');
  const [packed, setPacked] = useState(todayISO());
  const [bestBefore, setBestBefore] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const n = Number(pouches) || 0;
  const byId = useMemo(() => new Map((post ?? []).map((i) => [i.id, i])), [post]);
  const packLines = (recipe?.lines ?? []).filter((l) => l.basis === 'per_pouch');
  const qty = (itemId: number, per: number) => (overrides[itemId] ?? String(Math.round(per * n * 1000) / 1000));
  const bb = bestBefore ?? (packed ? addDays(packed, shelf) : '');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!Number.isInteger(n) || n <= 0) return setError('Enter how many pouches were packed.');
    try {
      await complete.mutateAsync({
        id: b.id,
        input: {
          pouches: n,
          dried_g: dried ? Number(dried) * 1000 : null,
          packed_at: packed,
          best_before: bb || null,
          packaging: packLines.map((l) => ({ item_id: l.item_id, quantity: Number(qty(l.item_id, l.quantity)) || 0 })),
        },
      });
      toast(`${b.code} is ready for sale: ${n} pouches added to stock.`);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? (err.message === 'Validation failed' ? 'Check the numbers and dates.' : err.message) : 'Something went wrong. Please try again.');
    }
  };

  return (
    <Modal
      title={`Finish packing ${b.code}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit" form="finish-form" disabled={complete.isPending}>
            {complete.isPending ? 'Saving…' : 'Mark ready for sale'}
          </button>
        </>
      }
    >
      <form id="finish-form" onSubmit={submit} noValidate>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="form-grid">
          <label className="field">
            <span className="field-label">Pouches packed</span>
            <input className="input" type="number" min={1} step={1} inputMode="numeric" value={pouches} onChange={(e) => setPouches(e.target.value)} autoFocus />
            {expected != null && <span className="subtle">Recipe yield suggests about {fmtNumber(expected)}</span>}
          </label>
          <label className="field">
            <span className="field-label">Dried weight (kg)</span>
            <input className="input" type="number" min={0} step="any" inputMode="decimal" value={dried} onChange={(e) => setDried(e.target.value)} placeholder="Optional" />
            <span className="subtle">Records the real yield</span>
          </label>
          <label className="field">
            <span className="field-label">Packed on</span>
            <input className="input" type="date" value={packed} max={todayISO()} onChange={(e) => setPacked(e.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">Best before</span>
            <input className="input" type="date" value={bb} onChange={(e) => setBestBefore(e.target.value)} />
            <span className="subtle">{shelf} days after packing by default</span>
          </label>
        </div>

        <h3 className="field-label" style={{ margin: '20px 0 8px' }}>Packaging to take from stock</h3>
        {packLines.length === 0 ? (
          <p className="subtle">The recipe lists no packaging, so none will be taken. <Link to={`/production/recipes/${b.product_id}`}>Add packaging to the recipe</Link>.</p>
        ) : (
          <div className="component-grid">
            {packLines.map((l) => {
              const item = byId.get(l.item_id);
              const q = Number(qty(l.item_id, l.quantity)) || 0;
              const short = item ? q > item.on_hand + 1e-9 : false;
              return (
                <label key={l.item_id} className="component-row">
                  <span>
                    {l.name}
                    <span className={short ? 'field-error' : 'subtle'}> · {item ? `${fmtQty(item.on_hand, item.unit)} in stock` : ''}</span>
                  </span>
                  <span className="qty-unit">
                    <input
                      className={`input input-qty${short ? ' invalid' : ''}`}
                      type="number"
                      min={0}
                      step="any"
                      inputMode="decimal"
                      aria-label={`${l.name} used`}
                      value={qty(l.item_id, l.quantity)}
                      onChange={(e) => setOverrides((o) => ({ ...o, [l.item_id]: e.target.value }))}
                    />
                    <span className="unit">{l.unit}</span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </form>
    </Modal>
  );
}
