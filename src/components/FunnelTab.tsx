// Insights → Website: from product view to paid order, and what was recovered from the ones that stopped.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useFunnel, useRecoverySettings } from '../api.ts';
import { fmtCurrency, fmtDate } from '../format.ts';
import { useToast } from './Toast.tsx';
import { Columns } from './Bars.tsx';

const KIND = { failed_payment: 'Failed payments', cart: 'Unfinished checkouts' } as const;

export function FunnelTab() {
  const [days, setDays] = useState(30);
  const { data, error } = useFunnel(days);
  const save = useRecoverySettings();
  const toast = useToast();
  if (error) return <div className="empty">{error.message}</div>;
  if (!data) return <div className="loading">Loading…</div>;
  const { funnel: f, recovery: r } = data;
  const top = Math.max(f.steps[0]?.visits ?? 0, ...f.steps.map((s) => s.visits), 1);
  return (
    <>
      <section className="card biz-card">
        <div className="card-header">
          <h2>From view to order</h2>
          <div className="seg" role="group" aria-label="Period">
            {[7, 30, 90].map((d) => (
              <button key={d} aria-pressed={days === d} onClick={() => setDays(d)}>Last {d} days</button>
            ))}
          </div>
        </div>
        <div className="card-body">
          {!f.since ? (
            <p>Nothing has arrived from the store yet. Install the plugin and paste the address below into it.</p>
          ) : (
            <>
              <ul className="funnel">
                {f.steps.map((s) => (
                  <li key={s.key}>
                    <span className="funnel-label">{s.label}</span>
                    <span className="funnel-track"><span style={{ width: `${(s.visits / top) * 100}%` }} /></span>
                    <span className="num">{s.visits}</span>
                    <span className="subtle num">{s.from_previous == null ? '' : `${s.from_previous}%`}</span>
                  </li>
                ))}
              </ul>
              <div className="mini-charts">
                {([['view', 'Visits'], ['cart', 'Added to cart'], ['checkout', 'Reached checkout'], ['purchase', 'Orders']] as const).map(([key, label]) => (
                  <Columns key={key} label={label} data={f.daily.map((d) => ({ x: fmtDate(d.day), y: d[key] }))} />
                ))}
              </div>
              <p className="subtle">Counted per visitor, since {fmtDate(f.since.slice(0, 10))}. The percentage is of the step above. The team's own visits are left out.</p>
              {!!f.products.length && (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Product</th><th className="right">Viewed</th><th className="right">Added to cart</th><th className="right">Rate</th></tr></thead>
                    <tbody>
                      {f.products.map((p) => (
                        <tr key={p.product}><td>{p.product}</td><td className="right num">{p.viewed}</td><td className="right num">{p.carted}</td><td className="right num">{p.cart_rate}%</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
          <p className="subtle">
            Plugin address:{' '}
            {f.hook_url ? (
              <button type="button" className="link-btn" onClick={() => void navigator.clipboard.writeText(f.hook_url!).then(() => toast('Address copied'))}>Copy it</button>
            ) : (
              'set PUBLIC_URL on the server first.'
            )}{' '}
            Keep it private: paste it only into WooCommerce → CRM events.
          </p>
        </div>
      </section>

      <section className="card biz-card">
        <div className="card-header"><h2>Winning back unpaid orders</h2></div>
        <div className="card-body">
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Last 30 days</th><th className="right">Waiting now</th><th className="right">Reminded</th><th className="right">Then ordered</th><th className="right">Worth</th></tr></thead>
              <tbody>
                {r.rows.map((x) => (
                  <tr key={x.kind}>
                    <td>{KIND[x.kind]}</td>
                    <td className="right num">{r.waiting[x.kind]}</td>
                    <td className="right num">{x.reminded}</td>
                    <td className="right num">{x.ordered}</td>
                    <td className="right num">{fmtCurrency(x.value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="subtle">"Then ordered" is an order within 3 days of the reminder. Some of those people would have come back anyway.</p>
          <p className="subtle">
            WhatsApp reminders: turn on "Failed payments" and "Unfinished checkouts" in <Link to="/whatsapp/settings">WhatsApp settings</Link> once Meta approves their templates.
          </p>
          <label className="bot-check">
            <input type="checkbox" checked={r.settings.email_on} disabled={save.isPending} onChange={(e) => save.mutate({ email_on: e.target.checked }, { onError: (x) => toast(x.message) })} /> Also send one reminder by email
          </label>
          <label className="bot-check">
            Count a checkout as unfinished after{' '}
            <select className="select" value={r.settings.cart_hours} onChange={(e) => save.mutate({ cart_hours: Number(e.target.value) })}>
              {[1, 2, 4, 8, 24].map((h) => <option key={h} value={h}>{h} {h === 1 ? 'hour' : 'hours'}</option>)}
            </select>
          </label>
        </div>
      </section>
    </>
  );
}
