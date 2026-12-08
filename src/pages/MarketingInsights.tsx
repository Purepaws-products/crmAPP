// Ads page, step 2: what an order is worth, alerts, Claude's written read, and discount codes.
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { AlertTriangle, Sparkles, Tag } from 'lucide-react';
import { VERDICT_LABELS, type AdRow, type AdVerdict, type MarketingOverview, type OrderEconomics } from '../../shared/marketing.ts';
import { useSaveMarketingSettings, useSetCampaignCoupon, useWriteAdAnalysis } from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';

const money = (n: number | null) => (n == null ? '–' : fmtCurrency(Math.round(n)));

export function VerdictBadge({ v }: { v: AdVerdict | null }) {
  if (!v) return <span className="subtle">–</span>;
  return (
    <span className={`badge verdict-${v.verdict}`} title={v.reason}>
      {VERDICT_LABELS[v.verdict]}
    </span>
  );
}

/** Running ads that are spending without orders, or whose cost per order jumped. */
export function AdAlerts({ data }: { data: MarketingOverview }) {
  if (!data.alerts.length) return null;
  return (
    <div className="card alert-card">
      <div className="card-header">
        <h2><AlertTriangle aria-hidden className="warn" style={{ width: 18, height: 18 }} /> Needs attention</h2>
      </div>
      <ul className="alert-list">
        {data.alerts.map((a) => (
          <li key={a.ad_id + a.kind}>
            <span className="cell-primary">{a.name}</span>
            <span className="cell-secondary">{a.campaign}</span>
            <span>{a.message} Consider pausing it in Ads Manager.</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Average order value and break-even from sales, and the owner's goal. */
export function OrderWorth({ e }: { e: OrderEconomics }) {
  const save = useSaveMarketingSettings();
  const toast = useToast();
  const [goal, setGoal] = useState(String(e.target_cpa));
  const [pct, setPct] = useState(String(e.product_cost_pct));
  const [costs, setCosts] = useState(String(e.order_costs));
  useEffect(() => {
    setGoal(String(e.target_cpa));
    setPct(String(e.product_cost_pct));
    setCosts(String(e.order_costs));
  }, [e.target_cpa, e.product_cost_pct, e.order_costs]);
  const changed = goal !== String(e.target_cpa) || pct !== String(e.product_cost_pct) || costs !== String(e.order_costs);
  const margin = e.aov == null ? null : e.aov * (1 - e.product_cost_pct / 100);

  return (
    <div className="card">
      <div className="card-header">
        <h2>What an order is worth</h2>
        <span className="subtle hide-sm">From the last 90 days of website sales</span>
      </div>
      <div className="card-body worth">
        <dl className="worth-figures">
          <div>
            <dt>Average order</dt>
            <dd className="num">{money(e.aov)}</dd>
            <span className="subtle">{fmtNumber(e.orders_90d)} orders</span>
          </div>
          <div>
            <dt>Left after making it</dt>
            <dd className="num">{money(margin)}</dd>
            <span className="subtle">{e.order_costs > 0 ? `then ${money(e.order_costs)} shipping and fees` : 'before shipping and fees'}</span>
          </div>
          <div>
            <dt>Break-even ad cost per order</dt>
            <dd className="num">{money(e.break_even_cpa)}</dd>
            <span className="subtle">pay more than this and the order loses money</span>
          </div>
          <div>
            <dt>Your goal</dt>
            <dd className="num">{money(e.target_cpa)}</dd>
            <span className="subtle">ads at or under this are winners</span>
          </div>
        </dl>
        <form
          className="worth-form"
          onSubmit={(ev) => {
            ev.preventDefault();
            save.mutate(
              { target_cpa: Number(goal), product_cost_pct: Number(pct), order_costs: Number(costs) },
              { onSuccess: () => toast('Saved. Verdicts updated'), onError: (err) => toast(err.message) },
            );
          }}
        >
          <label className="field">
            <span>Goal: most to pay in ads per order (₹)</span>
            <input className="input" type="number" min={1} step="1" required value={goal} onChange={(ev) => setGoal(ev.target.value)} />
          </label>
          <label className="field">
            <span>Making the product, % of its price</span>
            <input className="input" type="number" min={0} max={100} step="0.1" required value={pct} onChange={(ev) => setPct(ev.target.value)} />
          </label>
          <label className="field">
            <span>Shipping, packing and payment fees per order (₹)</span>
            <input className="input" type="number" min={0} step="1" required value={costs} onChange={(ev) => setCosts(ev.target.value)} />
          </label>
          <div>
            <button className="btn btn-primary" disabled={!changed || save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</button>
          </div>
        </form>
        {e.order_costs === 0 && <p className="subtle">Add what you pay per order for shipping, packing and payment fees: until then break-even looks higher than it is.</p>}
      </div>
    </div>
  );
}

/** Claude's written read of the period: what works, what to stop, what to try. */
export function AdAnalysis({ data }: { data: MarketingOverview }) {
  const write = useWriteAdAnalysis();
  const toast = useToast();
  const a = data.analysis;
  const samePeriod = a && a.from === data.from && a.to === data.to;
  return (
    <div className="card">
      <div className="card-header">
        <h2><Sparkles aria-hidden style={{ width: 18, height: 18 }} /> What to keep, stop and try</h2>
        {data.analysis_ready && (
          <button className="btn" disabled={write.isPending} onClick={() => write.mutate({ from: data.from, to: data.to }, { onError: (e) => toast(e.message) })}>
            {write.isPending ? 'Writing… (up to a minute)' : a ? 'Write it again' : 'Write the analysis'}
          </button>
        )}
      </div>
      <div className="card-body">
        {!data.analysis_ready && !a && (
          <p className="subtle">
            Claude can read these numbers and write what to keep, stop and try next. Add a Claude API key on the server as <code>ANTHROPIC_API_KEY</code> (from console.anthropic.com), then redeploy.
          </p>
        )}
        {data.analysis_ready && !a && !write.isPending && <p className="subtle">Press <strong>Write the analysis</strong> for a plain-words read of the ads in this period.</p>}
        {a && (
          <>
            <p className="subtle">
              Written {fmtRelative(a.at)} for {fmtDate(a.from)} – {fmtDate(a.to)}
              {!samePeriod && ' (a different period from the one shown)'}
            </p>
            <Markdown text={a.text} />
          </>
        )}
      </div>
    </div>
  );
}

/** Just enough Markdown for the analysis: headings, lists, bold. */
function Markdown({ text }: { text: string }) {
  const inline = (s: string): ReactNode[] => s.split(/(\*\*[^*]+\*\*)/g).map((p, i) => (p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : <Fragment key={i}>{p}</Fragment>));
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (!list) return;
    const items = list.items.map((it, i) => <li key={i}>{inline(it)}</li>);
    blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>);
    list = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    const ul = /^[-*•]\s+(.*)$/.exec(line);
    if (ol || ul) {
      const ordered = !!ol;
      if (list && list.ordered !== ordered) flush();
      list ??= { ordered, items: [] };
      list.items.push((ol ?? ul)![1]);
      continue;
    }
    flush();
    if (!line) continue;
    const h = /^#{1,4}\s+(.*)$/.exec(line);
    blocks.push(h ? <h3 key={blocks.length}>{inline(h[1])}</h3> : <p key={blocks.length}>{inline(line)}</p>);
  }
  flush();
  return <div className="prose-analysis">{blocks}</div>;
}

/** The store's discount codes, and which campaign each is given to. */
export function DiscountCodes({ data }: { data: MarketingOverview }) {
  const owner = new Map<string, AdRow>();
  for (const c of data.campaigns) if (c.coupon_code) owner.set(c.coupon_code, c);
  const live = data.coupons.filter((c) => c.active);
  if (!data.coupons.length)
    return (
      <div className="card">
        <div className="card-header"><h2><Tag aria-hidden style={{ width: 18, height: 18 }} /> Discount codes</h2></div>
        <div className="card-body">
          <p className="subtle">No discount codes read from the store yet. They arrive with the next store sync (hourly). If they don't, give the WooCommerce API key Read access to coupons.</p>
        </div>
      </div>
    );
  return (
    <div className="card">
      <div className="card-header">
        <h2><Tag aria-hidden style={{ width: 18, height: 18 }} /> Discount codes</h2>
        <span className="subtle hide-sm">Give each campaign its own code: orders using it count for that campaign</span>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Code</th>
              <th>Offer</th>
              <th className="right">Used</th>
              <th className="hide-sm">Ends</th>
              <th>Campaign</th>
            </tr>
          </thead>
          <tbody>
            {live.map((c) => (
              <tr key={c.code}>
                <td>
                  <span className="cell-primary">{c.code.toUpperCase()}</span>
                  {c.description && <span className="cell-secondary">{c.description}</span>}
                </td>
                <td>{c.label}</td>
                <td className="right num">{fmtNumber(c.usage_count)}{c.usage_limit != null && ` of ${fmtNumber(c.usage_limit)}`}</td>
                <td className="hide-sm">{c.expires ? fmtDate(c.expires) : 'No end date'}</td>
                <td>{owner.get(c.code)?.name ?? <span className="subtle">–</span>}</td>
              </tr>
            ))}
            {!live.length && <tr><td colSpan={5} className="subtle">No live codes. Create one in WordPress → Marketing → Coupons.</td></tr>}
          </tbody>
        </table>
      </div>
      {data.coupons.length > live.length && <div className="card-foot subtle">{data.coupons.length - live.length} expired or used-up codes hidden.</div>}
    </div>
  );
}

/** On a campaign row: its discount code, with a picker. */
export function CampaignCode({ row, data }: { row: AdRow; data: MarketingOverview }) {
  const [editing, setEditing] = useState(false);
  const set = useSetCampaignCoupon();
  const toast = useToast();
  const taken = new Set(data.campaigns.filter((c) => c.id !== row.id && c.coupon_code).map((c) => c.coupon_code!));
  const options = data.coupons.filter((c) => (c.active || c.code === row.coupon_code) && !taken.has(c.code));
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  if (editing)
    return (
      <span onClick={stop} onKeyDown={stop}>
        <select
          className="select select-sm"
          autoFocus
          aria-label={`Discount code for ${row.name}`}
          defaultValue={row.coupon_code ?? ''}
          disabled={set.isPending}
          onBlur={() => setEditing(false)}
          onChange={(e) =>
            set.mutate({ id: row.id, code: e.target.value || null }, { onSuccess: () => setEditing(false), onError: (err) => toast(err.message) })
          }
        >
          <option value="">No code</option>
          {options.map((c) => (
            <option key={c.code} value={c.code}>{c.code.toUpperCase()} · {c.label}</option>
          ))}
        </select>
      </span>
    );
  return (
    <button type="button" className="link-btn" onClick={(e) => (stop(e), setEditing(true))} disabled={!data.coupons.length} title={data.coupons.length ? undefined : 'No discount codes read from the store yet'}>
      {row.coupon_code ? `Code ${row.coupon_code.toUpperCase()} · used ${fmtNumber(row.coupon_orders)}×` : 'Add a code'}
    </button>
  );
}
