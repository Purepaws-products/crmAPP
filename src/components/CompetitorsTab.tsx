// Insights → Competitors: where you sit on price, what they sell that you don't, what changed, and every
// page watched. The figures are worked out in shared/competitor-analysis.ts.
import { useState } from 'react';
import { useCompetitorChange, useCompetitors } from '../api.ts';
import { fmtCurrency } from '../format.ts';
import { isMultiPack, type CompetitorChange, type CompetitorProduct, type CompetitorReport } from '../../shared/competitors.ts';
import { analyse, toCsv } from '../../shared/competitor-analysis.ts';
import { RankBars } from './Bars.tsx';
import { Kpi } from './Charts.tsx';

const day = (at: string) => new Date(at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
const money = (n: number) => fmtCurrency(Math.round(n));
const adLibrary = (name: string) => `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=IN&search_type=keyword_unordered&q=${encodeURIComponent(name)}`;

const sentence = (c: CompetitorChange) =>
  c.kind === 'out' ? 'ran out of stock' : c.kind === 'back' ? 'is back in stock' : c.kind === 'new' ? `is new${c.to ? ` at ${money(c.to)}` : ''}` : `is ${c.kind}: ${money(c.from!)} → ${money(c.to!)}`;
const MARK: Record<CompetitorChange['kind'], string> = { cheaper: '▼', dearer: '▲', out: '✕', back: '✓', new: '+' };

type Group = ReturnType<typeof analyse>['groups'][number];

/** One line per seller, one dot per price, on a shared scale. Products at the same price share a dot. */
function PriceMap({ group }: { group: Group }) {
  const all = group.rows.flatMap((r) => r.points.map((p) => p.value));
  const pad = (Math.max(...all) - Math.min(...all)) * 0.12 || all[0] * 0.2;
  const [low, high] = [Math.min(...all) - pad, Math.max(...all) + pad];
  const at = (v: number) => `${((v - low) / (high - low)) * 100}%`;
  return (
    <div className="price-map">
      {group.rows.map((row) => {
        const dots = [...new Set(row.points.map((p) => Math.round(p.value)))];
        return (
          <div key={row.seller} className={`price-row ${row.you ? 'you' : ''}`}>
            <span className="price-seller">{row.seller}</span>
            <span className="price-line">
              {dots.map((v) => {
                const here = row.points.filter((p) => Math.round(p.value) === v);
                return (
                  <span key={v} className="price-dot" style={{ left: at(v) }} tabIndex={0} title={here.map((p) => p.name).join('\n')}>
                    <span className="num">
                      {money(v)}
                      {here.length > 1 && <span className="subtle"> ×{here.length}</span>}
                    </span>
                  </span>
                );
              })}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function Stock({ stock }: { stock: CompetitorProduct['stock'] }) {
  const out = stock.filter((s) => !s.in).length;
  return (
    <span className="stock-strip" role="img" aria-label={`Out of stock on ${out} of ${stock.length} days read`}>
      {stock.map((s) => (
        <span key={s.day} className={s.in ? '' : 'out'} title={`${day(s.day)}: ${s.in ? 'in stock' : 'out of stock'}`} />
      ))}
    </span>
  );
}

function download(r: CompetitorReport) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff', toCsv(r)], { type: 'text/csv;charset=utf-8' }));
  a.download = 'competitor-prices.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}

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
  const a = analyse(r);
  const main = a.groups.find((g) => g.gap != null);
  const card = (title: React.ReactNode, children: React.ReactNode, action?: React.ReactNode) => (
    <section className="card biz-card">
      <div className="card-header">
        <h2>{title}</h2>
        {action}
      </div>
      <div className="card-body">{children}</div>
    </section>
  );

  return (
    <>
      {r.products.length > 0 && (
        <>
          <div className="kpis">
            <Kpi label="Watching" value={String(r.products.length)} sub={`products from ${a.shops.length} seller${a.shops.length === 1 ? '' : 's'}`} />
            <Kpi
              label="Your price per 100 g"
              value={main ? `${Math.abs(main.gap!)}% ${main.gap! > 0 ? 'dearer' : 'cheaper'}` : '–'}
              sub={main ? `than their middle price, ${main.meat.toLowerCase()}` : 'needs pack sizes, theirs and yours'}
            />
            <Kpi label="Out of stock now" value={String(a.outNow.length)} sub="of theirs" />
            <Kpi label="Changes" value={String(r.changes.length)} sub="in the last 14 days" />
          </div>

          {a.takeaways.length > 0 &&
            card(
              'What this tells you',
              <ul className="actions">
                {a.takeaways.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>,
            )}

          {a.groups.length > 0 &&
            card(
              'Price per 100 g',
              <>
                {a.groups.map((g) => (
                  <div key={g.meat}>
                    <h3 className="price-title">{g.meat}</h3>
                    <PriceMap group={g} />
                  </div>
                ))}
                <p className="subtle">Cheaper is to the left. Point at a dot to see the products. Each kind has its own scale.</p>
              </>,
            )}

          <div className="chart-pair">
            {card(
              'Cheapest way to try their jerky',
              <>
                <RankBars
                  bars={[...a.sellers]
                    .sort((x, y) => x.entry!.price - y.entry!.price)
                    .map((s) => ({ key: s.name, label: s.name, you: s.you, sub: `${s.entry!.name}${s.entry!.grams ? `, ${s.entry!.grams} g` : ''}`, value: s.entry!.price, shown: money(s.entry!.price) }))}
                />
                <p className="subtle">The cheapest single pack of jerky from each.</p>
              </>,
            )}
            {card(
              'Their bundle discounts',
              a.bundles.length ? (
                <>
                  <RankBars bars={a.bundles.map((b) => ({ key: b.shop + b.name, label: b.name, sub: `${money(b.each)} a pack, ${b.packs} packs`, value: Math.max(0, b.off), shown: `${b.off}%` }))} />
                  <p className="subtle">Against their usual single pack of the same meat. "5 flavours" is counted as 5 packs.</p>
                </>
              ) : (
                <p className="subtle">No bundles found whose pack count is in the name.</p>
              ),
            )}
          </div>

          {a.flavours.length > 0 &&
            card(
              'Jerky flavours',
              <>
                <div className="table-wrap">
                  <table className="table matrix">
                    <thead>
                      <tr>
                        <th>Flavour</th>
                        <th>You</th>
                        {a.shops.map((s) => (
                          <th key={s}>{s}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {a.flavours.map((f) => (
                        <tr key={f.flavour}>
                          <td>{f.flavour}</td>
                          {[f.you, ...f.shops].map((n, i) => (
                            <td key={i}>
                              <span className={`has ${i === 0 ? 'you' : ''} ${n ? 'yes' : ''}`} title={`${n} product${n === 1 ? '' : 's'}`}>
                                {n || ''}
                              </span>
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="subtle">Read from product names, so an unusual name can be missed. Yours are products with a sale price and pack size.</p>
              </>,
            )}

          {r.changes.length > 0 &&
            card(
              'Changed in the last 14 days',
              <ul className="actions">
                {r.changes.slice(0, 10).map((c, i) => (
                  <li key={i}>
                    <span>
                      <span aria-hidden>{MARK[c.kind]} </span>
                      <strong>{c.shop}</strong> {c.name} {sentence(c)}
                    </span>
                    <span className="subtle">{day(c.at)}</span>
                  </li>
                ))}
              </ul>,
            )}
        </>
      )}

      {a.shops.map((name) => {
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
              <details open={list.length <= 8}>
              <summary>Show every product</summary>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th className="right">Price</th>
                      <th className="right">Grams</th>
                      <th className="hide-sm">Price trend</th>
                      <th>Stock, last 30 days</th>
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
                        <td>
                          {p.in_stock == null ? '–' : p.in_stock ? 'In stock' : 'Out'}
                          {p.stock.length > 1 && <Stock stock={p.stock} />}
                        </td>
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
              </details>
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
          {r.products.length > 0 && (
            <button type="button" className="btn btn-sm" onClick={() => download(r)}>
              Download all as a spreadsheet
            </button>
          )}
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
