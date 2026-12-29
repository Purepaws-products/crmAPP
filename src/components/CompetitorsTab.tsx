// Insights → Competitors: whether you are dearer or cheaper per 100 g, what changed, and every page watched.
import { useState } from 'react';
import { useCompetitorChange, useCompetitors } from '../api.ts';
import { fmtCurrency } from '../format.ts';
import { isMultiPack, meatOf, type CompetitorChange, type CompetitorProduct } from '../../shared/competitors.ts';
import { RankBars, type Bar } from './Bars.tsx';

const day = (at: string) => new Date(at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
const money = (n: number) => fmtCurrency(Math.round(n));
const adLibrary = (name: string) => `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=IN&search_type=keyword_unordered&q=${encodeURIComponent(name)}`;

const sentence = (c: CompetitorChange) =>
  c.kind === 'out' ? 'ran out of stock' : c.kind === 'back' ? 'is back in stock' : c.kind === 'new' ? `is new${c.to ? ` at ${money(c.to)}` : ''}` : `is ${c.kind}: ${money(c.from!)} → ${money(c.to!)}`;

const median = (n: number[]) => {
  const s = [...n].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** The price over time, drawn only once it has moved. */
function Trend({ history }: { history: CompetitorProduct['history'] }) {
  const prices = history.map((h) => h.price);
  const [low, high] = [Math.min(...prices), Math.max(...prices)];
  if (history.length < 2 || low === high) return <span className="subtle">No change yet</span>;
  const [first, last] = [Date.parse(history[0].at), Date.parse(history[history.length - 1].at)];
  const points = history.map((h) => `${2 + ((Date.parse(h.at) - first) / (last - first || 1)) * 92},${22 - ((h.price - low) / (high - low)) * 20}`).join(' ');
  return (
    <svg className="trend" width="96" height="24" role="img" aria-label={`Price went from ${history[0].price} to ${prices[prices.length - 1]}`}>
      <title>{history.map((h) => `${day(h.at)}: ${h.price}`).join('\n')}</title>
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

export function CompetitorsTab() {
  const { data: r, error } = useCompetitors();
  const change = useCompetitorChange();
  const [shop, setShop] = useState('');
  const [shopName, setShopName] = useState('');
  const [page, setPage] = useState('');
  if (error) return <div className="empty">{error.message}</div>;
  if (!r) return <div className="loading">Loading…</div>;

  const reading = r.products.filter((p) => !p.checked_at).length;
  const meats = [...new Set([...r.products, ...r.ours].map((p) => meatOf(p.name)))].sort();
  const shops = [...new Set(r.products.map((p) => p.shop))];

  return (
    <>
      {r.changes.length > 0 && (
        <section className="card biz-card">
          <div className="card-header">
            <h2>Changed in the last 14 days</h2>
          </div>
          <div className="card-body">
            <ul className="actions">
              {r.changes.slice(0, 8).map((c, i) => (
                <li key={i}>
                  <span>
                    <strong>{c.shop}</strong> {c.name} {sentence(c)}
                  </span>
                  <span className="subtle">{day(c.at)}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}

      {meats.map((meat) => {
        const theirs = r.products.filter((p) => meatOf(p.name) === meat && p.per_100g != null);
        if (!theirs.length) return null;
        const ours = r.ours.filter((o) => meatOf(o.name) === meat);
        const mine = ours.length ? median(ours.map((o) => o.per_100g)) : null;
        const middle = median(theirs.map((p) => p.per_100g!));
        const gap = mine ? Math.round(((mine - middle) / middle) * 100) : null;
        const bars: Bar[] = [
          ...theirs.map((p) => ({
            key: `p${p.id}`,
            label: p.name,
            sub: `${p.shop} · ${money(p.price!)} for ${p.grams} g${p.in_stock === false ? ' · out of stock' : ''}`,
            value: p.per_100g!,
            shown: money(p.per_100g!),
            faded: p.in_stock === false,
            href: p.url,
          })),
          ...ours.map((o) => ({ key: `o${o.id}`, label: `You: ${o.name}`, sub: `${money(o.price)} for ${o.grams} g`, value: o.per_100g, shown: money(o.per_100g), you: true })),
        ].sort((a, b) => a.value - b.value);
        return (
          <section key={meat} className="card biz-card">
            <div className="card-header">
              <h2>{meat}: price per 100 g</h2>
            </div>
            <div className="card-body">
              <p className="verdict">
                {gap == null
                  ? `Theirs: middle price ${money(middle)}. Add a sale price and pack size to your own products in Inventory to compare.`
                  : gap === 0
                    ? `You are at their middle price of ${money(middle)}.`
                    : `You are ${Math.abs(gap)}% ${gap > 0 ? 'dearer' : 'cheaper'} than their middle price (you ${money(mine!)}, them ${money(middle)}).`}
              </p>
              <RankBars bars={bars} />
            </div>
          </section>
        );
      })}

      {shops.map((name) => {
        const list = r.products.filter((p) => p.shop === name);
        const site = r.shops.find((s) => s.id === list[0]?.shop_id);
        const unsized = list.filter((p) => p.checked_at && !p.grams && !isMultiPack(p.name)).length;
        return (
          <section key={name} className="card biz-card">
            <div className="card-header">
              <h2>
                {name} <span className="subtle">{list.length} products</span>
              </h2>
              <div style={{ display: 'flex', gap: 8 }}>
                <a className="btn btn-sm" href={adLibrary(name.replace(/\.(com|in|co\.in)$/i, ''))} target="_blank" rel="noreferrer">
                  See their ads
                </a>
                {site && (
                  <button className="btn btn-sm btn-danger" onClick={() => window.confirm(`Stop watching ${name} and forget its history?`) && change.mutate({ removeShop: site.id })}>
                    Remove shop
                  </button>
                )}
              </div>
            </div>
            <div className="card-body">
              {site && unsized > 0 && (
                <form
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    change.mutate({ shopGrams: site.id, grams: Number(new FormData(e.currentTarget).get('grams')) });
                  }}
                >
                  <span>
                    {unsized} single pack{unsized === 1 ? ' has' : 's have'} no size on the page. Grams in each:
                  </span>
                  <input className="input" name="grams" type="number" min={1} required />
                  <button className="btn btn-sm">Set them all</button>
                </form>
              )}
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th className="right">Price</th>
                      <th className="right">Grams</th>
                      <th className="hide-sm">Price trend</th>
                      <th>Stock</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <a href={p.url} target="_blank" rel="noreferrer">
                            {p.name}
                          </a>
                          {p.error && <div className="subtle">{p.error}</div>}
                        </td>
                        <td className="right num">{p.price == null ? (p.checked_at ? '–' : 'reading…') : money(p.price)}</td>
                        <td className="right">
                          <input
                            key={p.grams ?? 'none'}
                            className="input grams"
                            type="number"
                            min={1}
                            aria-label={`Grams in ${p.name}`}
                            defaultValue={p.grams ?? ''}
                            onBlur={(e) => {
                              const grams = e.target.value ? Number(e.target.value) : null;
                              if (grams !== p.grams) change.mutate({ setGrams: p.id, grams });
                            }}
                          />
                        </td>
                        <td className="hide-sm">
                          <Trend history={p.history} />
                        </td>
                        <td>{p.in_stock == null ? '–' : p.in_stock ? 'In stock' : 'Out'}</td>
                        <td className="right">
                          <button className="btn btn-sm" disabled={change.isPending} onClick={() => window.confirm(`Stop watching ${p.name}?`) && change.mutate({ remove: p.id })}>
                            Hide
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        );
      })}

      <section className="card biz-card">
        <div className="card-header">
          <h2>Watch a competitor</h2>
        </div>
        <div className="card-body">
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              change.mutate({ shop: { name: shopName, url: shop } }, { onSuccess: () => (setShop(''), setShopName('')) });
            }}
          >
            <input className="input" aria-label="Shop address" placeholder="Shop address, e.g. shop.com" value={shop} onChange={(e) => setShop(e.target.value)} required />
            <input className="input" aria-label="Name" placeholder="Name (optional)" value={shopName} onChange={(e) => setShopName(e.target.value)} />
            <button className="btn btn-primary" disabled={change.isPending}>
              Watch whole shop
            </button>
          </form>
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              change.mutate({ add: { name: '', url: page, grams: null } }, { onSuccess: () => setPage('') });
            }}
          >
            <input className="input" type="url" aria-label="Product page" placeholder="Or one product page: https://…" value={page} onChange={(e) => setPage(e.target.value)} required />
            <button className="btn" disabled={change.isPending}>
              Watch page
            </button>
          </form>
          {change.error && <p className="form-error">{change.error.message}</p>}
          <p className="subtle">
            {reading > 0 && `Reading ${reading} page${reading === 1 ? '' : 's'}, a few seconds each. `}
            Read once a day, slowly; new products are picked up too. Some sites, Amazon among them, refuse, and a shop's terms may not allow automatic reading.
          </p>
        </div>
      </section>
    </>
  );
}
