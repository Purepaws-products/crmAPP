// The morning summary (Home), profit per order (Analytics), raw materials running out (Inventory)
// and B2B shops (Accounts).
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Copy, MessageCircle, Send } from 'lucide-react';
import {
  useItems,
  useMaterials,
  useMaterialSettings,
  useOwnerSummary,
  useOwnerSummaryOn,
  useProfit,
  useCourierCost,
  useImportCharges,
  useRemindInvoice,
  useSaveShop,
  useSendSummary,
  useShopInvoice,
  useShopPriceList,
  useShopReminders,
  useShops,
} from '../api.ts';
import { fmtCurrency, fmtDate } from '../format.ts';
import { useToast } from './Toast.tsx';
import type { B2bShop } from '../../shared/b2b.ts';
import type { ProfitRow } from '../../shared/profit.ts';

const money = (n: number) => fmtCurrency(Math.round(n));
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const shiftDay = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const waLink = (phone: string | null, text: string) => `https://wa.me/${(phone ?? '').replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;

function useCopy() {
  const toast = useToast();
  return (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast('Copied'),
      () => toast("Couldn't copy: select the text and copy it"),
    );
}

// ---------- morning summary ----------

export function MorningSummaryCard() {
  const q = useOwnerSummary();
  const on = useOwnerSummaryOn();
  const send = useSendSummary();
  const toast = useToast();
  const s = q.data;
  if (!s) return null;
  const p = s.preview;
  const rows: [string, string][] = [
    ['Yesterday', p.yesterday],
    ['To pack', p.to_pack],
    ['Shipped without an AWB', p.missing_awb],
    ['Ad money', p.ads],
    ['Raw materials', p.materials],
    ['Needs a look', p.attention],
  ];
  const to = [...s.phones, ...s.emails];
  return (
    <section className="card biz-card">
      <div className="card-header">
        <h2>Morning summary</h2>
        <label className="bot-check subtle">
          <input type="checkbox" checked={s.on} disabled={on.isPending} onChange={(e) => on.mutate(e.target.checked, { onError: (err) => toast(err.message) })} />
          Send it every day after 8 am
        </label>
      </div>
      <div className="card-body">
        <dl className="biz-summary">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <p className="subtle">
          {to.length ? <>Goes to {to.join(', ')}. </> : <>Add your WhatsApp number or email under <Link to="/marketing">Ads → Weekly report</Link> (near the bottom) to get it. </>}
          {s.phones.length > 0 && !s.template_ok && <>The WhatsApp template “kj_morning_summary” needs approving first (WhatsApp → Settings → Templates); email works now. </>}
          {s.last_sent && <>Last sent {fmtDate(s.last_sent)}.</>}
        </p>
        <button
          className="btn btn-sm"
          disabled={!to.length || send.isPending}
          onClick={() => send.mutate(undefined, { onSuccess: (r) => toast(`Sent to ${r.to}`), onError: (e) => toast(e.message) })}
        >
          <Send size={14} aria-hidden /> {send.isPending ? 'Sending…' : 'Send it now'}
        </button>
      </div>
    </section>
  );
}

// ---------- profit per order ----------

const RANGES = [
  ['7', 'Last 7 days'],
  ['30', 'Last 30 days'],
  ['90', 'Last 90 days'],
] as const;

export function ProfitView() {
  const [days, setDays] = useState<'7' | '30' | '90'>('30');
  const [losing, setLosing] = useState(false);
  const to = istToday();
  const from = shiftDay(to, -Number(days) + 1);
  const q = useProfit(from, to);
  const r = q.data;
  const rows = useMemo(() => (r ? (losing ? r.rows.filter((x) => x.profit < 0) : r.rows) : []), [r, losing]);
  return (
    <>
    <section className="card biz-card">
      <div className="card-header">
        <h2>Profit per order</h2>
        <div className="seg" role="group" aria-label="Period">
          {RANGES.map(([k, label]) => (
            <button key={k} aria-pressed={days === k} onClick={() => setDays(k)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="card-body">
        {!r && <div className="loading">Loading…</div>}
        {r && (
          <>
            <div className="stat-group">
              <div><span className="stat-value num">{money(r.totals.revenue)}</span><span className="stat-label">{r.totals.orders} sales, after refunds</span></div>
              <div><span className="stat-value num">{money(r.totals.gross)}</span><span className="stat-label">Gross profit (after product cost)</span></div>
              <div><span className="stat-value num">{money(r.totals.profit)}</span><span className="stat-label">Contribution margin ({r.totals.revenue ? Math.round((r.totals.profit / r.totals.revenue) * 100) : 0}%)</span></div>
              <div><span className="stat-value num">{money(r.totals.ads)}</span><span className="stat-label">Ad spend matched to orders</span></div>
              <div>
                <span className={`stat-value num${r.totals.profit_after_all_ads < 0 ? ' warn' : ''}`}>{money(r.totals.profit_after_all_ads)}</span>
                <span className="stat-label">After all ad spend ({money(r.totals.unmatched_ads)} on days with no ad order)</span>
              </div>
            </div>
            <p className="subtle">
              Product and packing at the cost of the stock that was shipped
              {r.estimated_cost_orders ? ` (${r.estimated_cost_orders} orders use the ${r.settings.product_cost_pct}% product cost, because a cost is missing)` : ''}. Courier from your bills
              {r.courier_estimated_orders ? ` (${r.courier_estimated_orders} orders have no charge yet: what the customer paid for delivery, or ${money(r.settings.free_ship_cost)} when free)` : ''}, {r.settings.payment_fee_pct}% payment fee, and that
              day's ad spend shared by the orders that came from the ads. Change the estimates in <Link to="/marketing">Ads → What an order is worth</Link>.
              {r.totals.returned > 0 && ` ${r.totals.returned} returned or refunded after shipping cost ${money(r.totals.lost_on_returns)}; ${money(r.totals.refunded)} was refunded in all.`}
            </p>
            <label className="bot-check subtle">
              <input type="checkbox" checked={losing} onChange={(e) => setLosing(e.target.checked)} /> Only orders that lost money ({r.totals.losing})
            </label>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th className="right">Paid</th>
                    <th className="right hide-sm">Product</th>
                    <th className="right hide-sm">Packing + courier</th>
                    <th className="right hide-sm">Fee</th>
                    <th className="right">Ads</th>
                    <th className="right">Margin</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.slice(0, 300).map((x) => (
                    <tr key={x.id}>
                      <td>
                        <span className="cell-primary">{x.number}</span>
                        <div className="cell-secondary">
                          {fmtDate(x.day)} · {x.customer}
                          {x.from_ads && ` · ${x.from_ads === 'meta' ? 'Meta' : 'Google'} ad`}
                          {x.outcome !== 'sale' && ` · ${x.outcome === 'rto' ? 'came back (RTO)' : 'refunded'}`}
                        </div>
                      </td>
                      <td className="right num">{money(x.revenue)}</td>
                      <td className="right num hide-sm">{money(x.product)}{x.product_basis !== 'actual' && <span className="subtle" title={x.product_basis === 'average' ? "Today's average cost: the shipped lots had none" : 'From the product cost %'}> *</span>}</td>
                      <td className="right num hide-sm">{money(x.packing)} + <CourierCost row={x} /></td>
                      <td className="right num hide-sm">{money(x.fees)}</td>
                      <td className="right num">{x.ads ? money(x.ads) : '–'}</td>
                      <td className={`right num${x.profit < 0 ? ' biz-loss' : ''}`}>
                        {money(x.profit)} <span className="subtle">{x.margin_pct}%</span>
                      </td>
                    </tr>
                  ))}
                  {!rows.length && (
                    <tr>
                      <td colSpan={7} className="subtle">No paid orders in this period.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </section>
    <CourierBills />
    </>
  );
}

/** The courier charge on one order: click to type what the bill says. */
function CourierCost({ row }: { row: ProfitRow }) {
  const save = useCourierCost();
  const [value, setValue] = useState<string | null>(null);
  if (value === null)
    return (
      <button type="button" className="link-btn num" title={row.courier_actual ? 'Charged by the courier. Click to change.' : 'An estimate. Click to type the real charge.'} onClick={() => setValue(row.courier_actual ? String(row.courier) : '')}>
        {money(row.courier)}
        {!row.courier_actual && <span className="subtle"> *</span>}
      </button>
    );
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ id: row.id, amount: value.trim() ? Number(value) : null }, { onSuccess: () => setValue(null) });
      }}
    >
      <input className="input" aria-label={`Courier charge for order ${row.number}`} inputMode="decimal" pattern="[0-9]*[.]?[0-9]*" size={6} autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
      <button className="btn btn-sm" disabled={save.isPending}>Save</button>
    </form>
  );
}

function CourierBills() {
  const imp = useImportCharges();
  const [text, setText] = useState('');
  const toast = useToast();
  const r = imp.data;
  const run = (save: boolean) => imp.mutate({ text, save }, { onSuccess: (x) => x.saved && toast(`Saved ${x.count} courier charges`), onError: (e) => toast(e.message) });
  return (
    <section className="card biz-card">
      <div className="card-header">
        <h2>Courier bills</h2>
      </div>
      <div className="card-body">
        <p className="subtle">
          Choose the CSV from Shiprocket or DTDC, or paste rows from a spreadsheet: a header row with AWB and total charge, or one "AWB, amount" per line. Charges printed on receipt photos (Orders → Read courier receipts) are picked up by themselves.
        </p>
        <input type="file" accept=".csv,.txt,text/csv" onChange={(e) => void e.target.files?.[0]?.text().then((t) => (setText(t), imp.reset()))} />
        <textarea className="textarea" aria-label="Courier bill rows" rows={5} value={text} onChange={(e) => (setText(e.target.value), imp.reset())} />
        <div className="btn-row">
          <button className="btn" disabled={!text.trim() || imp.isPending} onClick={() => run(false)}>Check</button>
          <button className="btn btn-primary" disabled={!r || r.saved || imp.isPending} onClick={() => run(true)}>Save charges</button>
        </div>
        {imp.error && <p className="warn">{imp.error.message}</p>}
        {r && (
          <p className="subtle">
            {r.saved ? 'Saved' : 'Found'} {r.count} AWBs totalling {money(r.total)}; {r.matched} are on orders here
            {r.count > r.matched && ', the rest apply when their AWB reaches an order'}.{r.columns && ` Read the columns ${r.columns}.`}
            {r.skipped > 0 && ` ${r.skipped} rows had no AWB or amount.`}
          </p>
        )}
      </div>
    </section>
  );
}

// ---------- raw materials ----------

const STATUS_WORDS = { out: 'Out', order_now: 'Order now', soon: 'Soon', ok: 'Fine' } as const;

export function MaterialsCard() {
  const q = useMaterials();
  const save = useMaterialSettings();
  const copy = useCopy();
  const toast = useToast();
  const f = q.data;
  if (!f) return null;
  const shown = f.lines.filter((l) => l.status !== 'ok');
  return (
    <section className="card biz-card" style={{ marginBottom: 24 }}>
      <div className="card-header">
        <h2>Raw materials running out</h2>
        <div className="biz-inline subtle">
          Supplier takes
          <input
            className="input input-num"
            type="number"
            min={1}
            max={90}
            defaultValue={f.settings.lead_days}
            aria-label="Lead time in days"
            onBlur={(e) => Number(e.target.value) !== f.settings.lead_days && save.mutate({ ...f.settings, lead_days: Number(e.target.value) || 7 }, { onError: (err) => toast(err.message) })}
          />
          days · buy for
          <input
            className="input input-num"
            type="number"
            min={7}
            max={180}
            defaultValue={f.settings.cover_days}
            aria-label="Days each order covers"
            onBlur={(e) => Number(e.target.value) !== f.settings.cover_days && save.mutate({ ...f.settings, cover_days: Number(e.target.value) || 30 }, { onError: (err) => toast(err.message) })}
          />
          days
        </div>
      </div>
      <div className="card-body">
        {!shown.length && <p className="subtle">Nothing runs out within {f.settings.lead_days + 7} days at the rate it's being used. {f.lines.length ? '' : 'Rates appear once production uses stock.'}</p>}
        {!!shown.length && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="right">Left</th>
                  <th className="right hide-sm">Used a day</th>
                  <th>Runs out</th>
                  <th className="right">Buy</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((l) => (
                  <tr key={l.item_id}>
                    <td>
                      <Link to={`/inventory/${l.item_id}`} className="cell-primary">{l.name}</Link>
                      <div className="cell-secondary">{l.supplier ?? 'No supplier on record'}</div>
                    </td>
                    <td className="right num">{l.on_hand} {l.unit}</td>
                    <td className="right num hide-sm">{l.per_day} {l.unit}</td>
                    <td>
                      <span className={`biz-status biz-${l.status}`}>{STATUS_WORDS[l.status]}</span>{' '}
                      <span className="subtle">{l.runs_out ? `${fmtDate(l.runs_out)} (${l.days_left} days)` : ''}</span>
                    </td>
                    <td className="right num">{l.buy_qty ? `${l.buy_qty} ${l.buy_unit}` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {f.orders.map((po) => (
          <div key={po.supplier_id ?? 'none'} className="biz-po">
            <div className="wa-auto-label">
              Draft order{po.supplier ? ` for ${po.supplier}` : ' (no supplier on record)'}
              {po.estimate > 0 && <span className="subtle"> · about {money(po.estimate)} at the last prices</span>}
            </div>
            <pre className="biz-pre">{po.text}</pre>
            <div className="biz-inline">
              <button className="btn btn-sm" onClick={() => copy(po.text)}>
                <Copy size={14} aria-hidden /> Copy
              </button>
              {po.phone && (
                <a className="btn btn-sm" href={waLink(po.phone, po.text)} target="_blank" rel="noreferrer">
                  <MessageCircle size={14} aria-hidden /> Send on WhatsApp
                </a>
              )}
              <Link className="btn btn-sm" to="/purchases/new">Record the purchase when it comes</Link>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------- B2B shops ----------

export function ShopsTab() {
  const q = useShops();
  const reminders = useShopReminders();
  const toast = useToast();
  const [open, setOpen] = useState<number | null>(null);
  const [all, setAll] = useState(false);
  if (!q.data) return <div className="loading">Loading…</div>;
  const { shops, reminders_on, template_ok } = q.data;
  const list = all ? shops : shops.filter((s) => s.is_shop || s.owed > 0);
  const overdue = shops.reduce((a, s) => a + s.overdue, 0);
  return (
    <div className="card biz-card">
      <div className="card-header">
        <h2>Shops (B2B)</h2>
        <label className="bot-check subtle">
          <input type="checkbox" checked={reminders_on} disabled={reminders.isPending} onChange={(e) => reminders.mutate(e.target.checked, { onError: (err) => toast(err.message) })} />
          WhatsApp payment reminders for overdue invoices
        </label>
      </div>
      <div className="card-body">
        <p className="subtle">
          Each shop's own prices, a credit limit (an invoice that goes over it is refused) and reminders: 3 days after the due date, then weekly, at most 4 per invoice.
          Shops are the customers under Parties; invoices and payments stay in Sales & bills.
          {reminders_on && !template_ok && ' The WhatsApp template “kj_invoice_reminder” needs approving first (WhatsApp → Settings → Templates).'}
          {overdue > 0 && <> Overdue now: <strong>{money(overdue)}</strong>.</>}
        </p>
        <label className="bot-check subtle">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show every customer, to set one up as a shop
        </label>
        <div className="table-wrap">
          <table className="table table-click">
            <thead>
              <tr>
                <th>Shop</th>
                <th className="right">Owed</th>
                <th className="right">Overdue</th>
                <th className="right hide-sm">Credit limit</th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <ShopRow key={s.party_id} s={s} open={open === s.party_id} onToggle={() => setOpen(open === s.party_id ? null : s.party_id)} />
              ))}
              {!list.length && (
                <tr>
                  <td colSpan={4} className="subtle">No shops yet. Tick “Show every customer” to set one up, or add the shop under Parties first.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function ShopRow({ s, open, onToggle }: { s: B2bShop; open: boolean; onToggle: () => void }) {
  const used = s.credit_limit ? Math.round((s.owed / s.credit_limit) * 100) : null;
  return (
    <>
      <tr onClick={onToggle} aria-expanded={open}>
        <td>
          <span className="cell-primary">{s.name}</span>
          <div className="cell-secondary">{s.phone ?? 'No phone'}{s.is_shop ? '' : ' · not set up'}</div>
        </td>
        <td className="right num">{s.owed ? money(s.owed) : '–'}</td>
        <td className={`right num${s.overdue ? ' biz-loss' : ''}`}>{s.overdue ? `${money(s.overdue)} (${s.oldest_overdue_days} days)` : '–'}</td>
        <td className="right num hide-sm">{s.credit_limit != null ? `${money(s.credit_limit)}${used != null ? ` · ${used}% used` : ''}` : '–'}</td>
      </tr>
      {open && (
        <tr className="biz-open">
          <td colSpan={4}>
            <ShopDetail s={s} />
          </td>
        </tr>
      )}
    </>
  );
}

function ShopDetail({ s }: { s: B2bShop }) {
  const items = useItems('finished');
  const save = useSaveShop();
  const priceList = useShopPriceList();
  const invoice = useShopInvoice();
  const remind = useRemindInvoice();
  const toast = useToast();
  const copy = useCopy();
  const [limit, setLimit] = useState(s.credit_limit == null ? '' : String(s.credit_limit));
  const [prices, setPrices] = useState<Record<string, string>>(Object.fromEntries(Object.entries(s.prices).map(([k, v]) => [k, String(v)])));
  const [reminders, setReminders] = useState(s.reminders);
  const [qty, setQty] = useState<Record<string, string>>({});
  const products = (items.data ?? []).filter((i) => i.active !== false);
  const priced = products.filter((p) => Number(prices[p.sku]) > 0);
  const invoiceTotal = priced.reduce((a, p) => a + (Number(qty[p.sku]) || 0) * Number(prices[p.sku]), 0);
  const doSave = () =>
    save.mutate(
      { id: s.party_id, credit_limit: limit.trim() === '' ? null : Number(limit), prices: Object.fromEntries(Object.entries(prices).map(([k, v]) => [k, Number(v) || 0])), reminders },
      { onSuccess: () => toast('Shop saved'), onError: (e) => toast(e.message) },
    );
  return (
    <div className="biz-shop">
      <div className="biz-inline">
        <label className="subtle">
          Credit limit ₹ <input className="input input-num" type="number" min={0} placeholder="No limit" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </label>
        <label className="bot-check subtle">
          <input type="checkbox" checked={reminders} onChange={(e) => setReminders(e.target.checked)} /> Payment reminders for this shop
        </label>
      </div>
      <div className="wa-auto-label">Price list (₹ a pack; blank = not sold to this shop)</div>
      <div className="biz-prices">
        {products.map((p) => (
          <label key={p.sku} className="subtle">
            <span>{p.name}{p.sale_price ? ` · MRP ${money(p.sale_price)}` : ''}</span>
            <input className="input input-num" type="number" min={0} step="0.5" value={prices[p.sku] ?? ''} onChange={(e) => setPrices({ ...prices, [p.sku]: e.target.value })} />
          </label>
        ))}
      </div>
      <div className="biz-inline">
        <button className="btn btn-primary btn-sm" disabled={save.isPending} onClick={doSave}>{save.isPending ? 'Saving…' : 'Save shop'}</button>
        {s.is_shop && (
          <button
            className="btn btn-sm"
            disabled={priceList.isPending}
            onClick={() => priceList.mutate(s.party_id, { onSuccess: (r) => (s.phone ? window.open(waLink(s.phone, r.text), '_blank', 'noreferrer') : copy(r.text)), onError: (e) => toast(e.message) })}
          >
            <MessageCircle size={14} aria-hidden /> {s.phone ? 'Send price list on WhatsApp' : 'Copy price list'}
          </button>
        )}
      </div>

      {s.is_shop && priced.length > 0 && (
        <>
          <div className="wa-auto-label">New invoice from the price list</div>
          <div className="biz-prices">
            {priced.map((p) => (
              <label key={p.sku} className="subtle">
                <span>{p.name} · {money(Number(prices[p.sku]))}</span>
                <input className="input input-num" type="number" min={0} placeholder="Packs" value={qty[p.sku] ?? ''} onChange={(e) => setQty({ ...qty, [p.sku]: e.target.value })} />
              </label>
            ))}
          </div>
          <button
            className="btn btn-sm"
            disabled={!invoiceTotal || invoice.isPending}
            onClick={() =>
              invoice.mutate(
                { id: s.party_id, date: istToday(), qty: Object.fromEntries(Object.entries(qty).map(([k, v]) => [k, Math.max(0, Math.round(Number(v) || 0))])) },
                { onSuccess: (d) => (setQty({}), toast(`Invoice ${d.number} made`)), onError: (e) => toast(e.message) },
              )
            }
          >
            Make invoice{invoiceTotal ? ` for ${money(invoiceTotal)}` : ''}
          </button>
        </>
      )}

      {s.invoices.length > 0 && (
        <>
          <div className="wa-auto-label">Unpaid invoices</div>
          {s.invoices.map((d) => (
            <div key={d.doc_id} className="bot-unanswered">
              <span>
                {d.number} · {money(d.owed)} of {money(d.total)} · due {fmtDate(d.due_date)}
                {d.days_overdue > 0 && <span className="biz-loss"> · {d.days_overdue} days late</span>}
                {d.reminded > 0 && <span className="subtle"> · reminded {d.reminded}×</span>}
              </span>
              <button className="btn btn-sm" disabled={remind.isPending} onClick={() => remind.mutate(d.doc_id, { onSuccess: () => toast('Reminder queued'), onError: (e) => toast(e.message) })}>
                Remind now
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
