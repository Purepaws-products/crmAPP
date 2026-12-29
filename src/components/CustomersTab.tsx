// Insights → Customers: what a customer is worth, what winning one costs, and who comes back.
import { useState } from 'react';
import { useCustomerReport } from '../api.ts';
import { fmtCurrency } from '../format.ts';

const money = (n: number) => fmtCurrency(Math.round(n));
const monthLabel = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });

export function CustomersTab() {
  const [shops, setShops] = useState(false);
  const [show, setShow] = useState<'back' | 'value'>('back');
  const { data: r, error } = useCustomerReport(shops);
  if (error) return <div className="empty">{error.message}</div>;
  if (!r) return <div className="loading">Loading…</div>;
  if (!r.customers) return <div className="empty">No sales yet. Figures appear once orders are paid.</div>;
  const width = Math.max(...r.cohorts.map((c) => c.active_pct.length), 1);
  const stat = (value: string, label: string) => (
    <div>
      <span className="stat-value num">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
  return (
    <>
      <section className="card biz-card">
        <div className="card-header">
          <h2>What a customer is worth</h2>
          <label className="bot-check subtle">
            <input type="checkbox" checked={shops} onChange={(e) => setShops(e.target.checked)} /> Count wholesale shops
          </label>
        </div>
        <div className="card-body">
          <div className="stat-group">
            {stat(String(r.customers), 'customers')}
            {stat(`${r.repeat_rate}%`, `ordered more than once (${r.repeat_customers})`)}
            {stat(money(r.value_per_customer), `margin per customer so far, on ${money(r.revenue_per_customer)} of sales`)}
            {stat(r.value_90d == null ? '–' : money(r.value_90d), `margin in the first 90 days (${r.value_90d_customers} customers old enough)`)}
          </div>
          <p className="subtle">
            {r.repeat_90d_rate != null && `${r.repeat_90d_rate}% order again within 90 days. `}
            {r.median_days_to_second != null && `The middle second order comes ${r.median_days_to_second} days after the first. `}
            Margin is after product, packing, courier and payment fee, before ads: compare it with what a customer costs to win. These are sales that happened, not a forecast.
            {r.estimated_pct > 0 && ` ${r.estimated_pct}% of orders have an estimated product cost.`}
          </p>
        </div>
      </section>

      <section className="card biz-card">
        <div className="card-header">
          <h2>Cost of winning a customer</h2>
        </div>
        <div className="card-body">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Month</th>
                  <th className="right">Ad spend</th>
                  <th className="right">New customers</th>
                  <th className="right hide-sm">From ads</th>
                  <th className="right">Per ad customer</th>
                  <th className="right hide-sm">Per new customer</th>
                </tr>
              </thead>
              <tbody>
                {r.acquisition.map((a) => (
                  <tr key={a.month}>
                    <td>{monthLabel(a.month)}</td>
                    <td className="right num">{money(a.ad_spend)}</td>
                    <td className="right num">{a.new_customers}</td>
                    <td className="right num hide-sm">{a.from_ads}</td>
                    <td className="right num">{a.cost_per_ad_customer == null ? '–' : money(a.cost_per_ad_customer)}</td>
                    <td className="right num hide-sm">{a.blended_cost == null ? '–' : money(a.blended_cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="subtle">
            "Per ad customer" counts only buyers the store traced to an ad, so it is on the high side; "per new customer" spreads the spend over everyone, so it is on the low side.
            {r.unknown_source_pct > 0 && ` ${r.unknown_source_pct}% of new customers have no recorded source.`}
          </p>
        </div>
      </section>

      <section className="card biz-card">
        <div className="card-header">
          <h2>By month of first order</h2>
          <div className="seg" role="group" aria-label="Show">
            <button aria-pressed={show === 'back'} onClick={() => setShow('back')}>Came back</button>
            <button aria-pressed={show === 'value'} onClick={() => setShow('value')}>Margin per customer</button>
          </div>
        </div>
        <div className="card-body">
          <div className="table-wrap">
            <table className="table cohort-table">
              <thead>
                <tr>
                  <th>First order</th>
                  <th className="right">People</th>
                  {Array.from({ length: width }, (_, k) => (
                    <th key={k} className="right">{k === 0 ? 'Month 1' : k + 1}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {r.cohorts.map((c) => (
                  <tr key={c.month}>
                    <td>{monthLabel(c.month)}</td>
                    <td className="right num">{c.customers}</td>
                    {Array.from({ length: width }, (_, k) => (
                      <td key={k} className="right num" style={show === 'back' && k > 0 && c.active_pct[k] ? { background: `color-mix(in srgb, var(--red) ${Math.min(45, c.active_pct[k] * 2)}%, transparent)` } : undefined}>
                        {k >= c.active_pct.length ? '' : show === 'back' ? `${c.active_pct[k]}%` : money(c.value[k])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="subtle">{show === 'back' ? 'The share of each group who ordered again in that month.' : 'Margin before ads, added up month by month, per customer in the group.'}</p>
        </div>
      </section>
    </>
  );
}
