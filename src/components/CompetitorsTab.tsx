// Insights → Competitors: what other sellers charge, and whether they have stock.
import { useState } from 'react';
import { useCompetitorChange, useCompetitors } from '../api.ts';
import { fmtCurrency } from '../format.ts';

const day = (at: string) => new Date(at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

export function CompetitorsTab() {
  const { data: r, error } = useCompetitors();
  const change = useCompetitorChange();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [ours, setOurs] = useState('');
  const [grams, setGrams] = useState('');
  if (error) return <div className="empty">{error.message}</div>;
  if (!r) return <div className="loading">Loading…</div>;
  return (
    <>
      <section className="card biz-card">
        <div className="card-header">
          <h2>Watched products</h2>
        </div>
        <div className="card-body">
          {r.products.length === 0 ? (
            <p className="subtle">Nothing watched yet. Add the page of a product you compete with.</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th className="right">Price</th>
                    <th className="right">Per 100 g</th>
                    <th className="right hide-sm">Yours per 100 g</th>
                    <th>Stock</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {r.products.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <a href={p.url} target="_blank" rel="noreferrer">
                          {p.name}
                        </a>
                        <div className="subtle">
                          {p.our_name && `Against ${p.our_name}. `}
                          {p.checked_at && `Checked ${day(p.checked_at)}.`}
                          {p.error && ` ${p.error}.`}
                        </div>
                      </td>
                      <td className="right num">
                        {p.price == null ? '–' : p.currency && p.currency !== 'INR' ? `${p.currency} ${p.price}` : fmtCurrency(p.price)}
                        {p.was != null && p.changed_at && (
                          <div className="subtle">
                            was {p.was}, changed {day(p.changed_at)}
                          </div>
                        )}
                      </td>
                      <td className="right num">{p.per_100g == null ? '–' : p.per_100g}</td>
                      <td className="right num hide-sm">{p.our_per_100g == null ? '–' : p.our_per_100g}</td>
                      <td>{p.in_stock == null ? '–' : p.in_stock ? 'In stock' : 'Out of stock'}</td>
                      <td className="right">
                        <button className="btn btn-sm" disabled={change.isPending} onClick={() => change.mutate({ check: p.id })}>
                          Check now
                        </button>{' '}
                        <button className="btn btn-sm btn-danger" disabled={change.isPending} onClick={() => window.confirm(`Stop watching ${p.name}?`) && change.mutate({ remove: p.id })}>
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="subtle">Pages are read once a day. Changes appear in the morning summary. Some sites, Amazon among them, refuse automatic checks.</p>
        </div>
      </section>

      <form
        className="card biz-card"
        onSubmit={(e) => {
          e.preventDefault();
          change.mutate(
            { add: { name, url, our_item_id: ours ? Number(ours) : null, grams: grams ? Number(grams) : null } },
            { onSuccess: () => (setName(''), setUrl(''), setGrams('')) },
          );
        }}
      >
        <div className="card-header">
          <h2>Watch a product</h2>
        </div>
        <div className="card-body">
          <label className="field">
            <span>Name</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Brand and flavour" required />
          </label>
          <label className="field">
            <span>Product page</span>
            <input className="input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" required />
          </label>
          <label className="field">
            <span>Their pack size (grams)</span>
            <input className="input" type="number" min={1} value={grams} onChange={(e) => setGrams(e.target.value)} />
          </label>
          <label className="field">
            <span>Compare with your</span>
            <select className="select" value={ours} onChange={(e) => setOurs(e.target.value)}>
              <option value="">–</option>
              {r.ours.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
          </label>
          {change.error && <p className="form-error">{change.error.message}</p>}
          <button className="btn btn-primary" disabled={change.isPending}>
            {change.isPending ? 'Checking…' : 'Watch'}
          </button>
        </div>
      </form>
    </>
  );
}
