// WhatsApp settings: the shop (catalog in WhatsApp, cart, address and UPI payment in the chat).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useWaCartPay, useWaShop, useWaShopSave, useWaShopShipping, useWaShopShow, useWaStorePush } from '../api.ts';
import { fmtCurrency, fmtRelative } from '../format.ts';
import { Switch } from '../components/Switch.tsx';
import { useToast } from '../components/Toast.tsx';
import { WA_CART_LABELS, type WaCart, type WaShopStatus } from '../../shared/whatsapp.ts';

export function ShopCard() {
  const { data: s } = useWaShop();
  const save = useWaShopSave();
  const toast = useToast();
  if (!s) return null;
  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>WhatsApp shop</h2>
        <Switch
          on={s.on}
          label="WhatsApp shop"
          disabled={save.isPending || (!s.on && s.missing.length > 0)}
          onChange={(on) => save.mutate({ on }, { onSuccess: () => toast(`WhatsApp shop ${on ? 'on' : 'off'}`), onError: (e) => toast(e.message) })}
        />
      </div>
      <div className="card-body wa-shop">
        <p className="subtle">
          Customers open your products in WhatsApp, send a cart, fill in their address and pay by UPI in the chat. Each paid cart becomes a WhatsApp order in{' '}
          <Link to="/orders">Orders</Link>, with the same delivery charges as the website. Carts not paid within 24 hours are cancelled.
        </p>
        {!s.on && s.missing.length > 0 && <p className="subtle">To switch it on, add: {s.missing.join(', ')}.</p>}
        <ShopField label="Catalog ID" hint="Commerce Manager → your catalog → Settings" value={s.catalog_id} field="catalog_id" />
        <ShopField label="Payment configuration name" hint="WhatsApp Manager → Payment settings, after linking Razorpay" value={s.pay_config} field="pay_config" />
        <Products s={s} />
        <Delivery s={s} />
        <StorePush s={s} />
        <ShowShop />
      </div>
      {s.carts.length > 0 && <Carts carts={s.carts} />}
    </section>
  );
}

function ShopField({ label, hint, value, field }: { label: string; hint: string; value: string | null; field: 'catalog_id' | 'pay_config' }) {
  const save = useWaShopSave();
  const toast = useToast();
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft == null || draft.trim() === (value ?? '')) return setDraft(null);
    save.mutate({ [field]: draft.trim() || null }, { onSuccess: () => toast(`${label} saved`), onError: (e) => toast(e.message), onSettled: () => setDraft(null) });
  };
  return (
    <label className="wa-shop-row">
      <span>
        <span className="wa-auto-label">{label}</span>
        <span className="subtle"> · {hint}</span>
      </span>
      <input
        className="input"
        value={draft ?? value ?? ''}
        placeholder="Not set"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
    </label>
  );
}

function Products({ s }: { s: WaShopStatus }) {
  return (
    <div className="wa-shop-row">
      <span>
        <span className="wa-auto-label">Products</span>
        <span className="subtle">
          {' '}
          · {s.products.length} for sale. Customers are charged the prices in Inventory; the catalog itself is filled from the website by the Facebook for
          WooCommerce plugin
        </span>
      </span>
    </div>
  );
}

function Delivery({ s }: { s: WaShopStatus }) {
  const refresh = useWaShopShipping();
  const toast = useToast();
  return (
    <div className="wa-shop-row">
      <span>
        <span className="wa-auto-label">Delivery charges</span>
        <span className="subtle">
          {' '}
          · {s.shipping.checked_at ? `${s.shipping.zones} zones read from the website ${fmtRelative(s.shipping.checked_at)}` : 'not read from the website yet'}
        </span>
        {s.shipping.error && <div className="wa-error">{s.shipping.error}</div>}
      </span>
      <button className="btn" disabled={refresh.isPending} onClick={() => refresh.mutate(undefined, { onSuccess: () => toast('Delivery charges updated'), onError: (e) => toast(e.message) })}>
        {refresh.isPending ? 'Reading…' : 'Read again'}
      </button>
    </div>
  );
}

/** Paid WhatsApp orders are created on the website, so they're packed and shipped from there. */
function StorePush({ s }: { s: WaShopStatus }) {
  const save = useWaStorePush();
  const toast = useToast();
  const p = s.store_push;
  return (
    <div className="wa-shop-row">
      <span>
        <span className="wa-auto-label">Add paid orders to the website</span>
        <span className="subtle">
          {' '}
          · {!p.on ? 'off: add them to the website by hand' : p.waiting ? `${p.waiting} waiting to go` : 'paid WhatsApp orders appear on the website within a minute'}
        </span>
        {p.on && p.error && <div className="wa-error">{p.error}</div>}
        {p.on && p.stuck > 0 && <div className="wa-error">{p.stuck} order{p.stuck === 1 ? '' : 's'} could not be added after several tries: add {p.stuck === 1 ? 'it' : 'them'} on the website by hand.</div>}
      </span>
      <Switch
        on={p.on}
        label="Add paid orders to the website"
        disabled={save.isPending}
        onChange={(next) => save.mutate(next, { onSuccess: () => toast(next ? 'Paid orders will go to the website' : 'Paid orders stay in the app'), onError: (e) => toast(e.message) })}
      />
    </div>
  );
}

function ShowShop() {
  const show = useWaShopShow();
  const toast = useToast();
  return (
    <div className="wa-shop-row">
      <span>
        <span className="wa-auto-label">Shop button in WhatsApp</span>
        <span className="subtle"> · shows the catalog on your WhatsApp profile and turns the cart on</span>
      </span>
      <button className="btn" disabled={show.isPending} onClick={() => show.mutate(undefined, { onSuccess: () => toast('Shop and cart are on in WhatsApp'), onError: (e) => toast(e.message) })}>
        Turn on
      </button>
    </div>
  );
}

function Carts({ carts }: { carts: WaCart[] }) {
  const pay = useWaCartPay();
  const toast = useToast();
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Customer</th>
            <th>Cart</th>
            <th className="num">Total</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {carts.map((c) => (
            <tr key={c.id}>
              <td>
                <Link to={`/whatsapp?chat=${encodeURIComponent(c.phone)}`}>{c.name}</Link>
                <div className="subtle">{fmtRelative(c.created_at)}</div>
              </td>
              <td>
                {c.lines.map((l) => `${l.quantity}× ${l.name}`).join(', ') || '—'}
                {c.problem && <div className="wa-error">{c.problem}</div>}
              </td>
              <td className="num">
                {fmtCurrency(c.total ?? c.subtotal)}
                {c.shipping != null && <div className="subtle">incl. {c.shipping ? fmtCurrency(c.shipping) : 'free'} delivery</div>}
              </td>
              <td>
                {WA_CART_LABELS[c.status]}
                {c.order_id && (
                  <div>
                    <Link to={`/orders?order=${c.order_id}`} className="ticket">
                      {c.order_number}
                    </Link>
                  </div>
                )}
                {c.status === 'awaiting_payment' && (
                  <button
                    className="link-btn"
                    disabled={pay.isPending}
                    onClick={() => pay.mutate(c.id, { onSuccess: () => toast('Payment request sent again'), onError: (e) => toast(e.message) })}
                  >
                    Send payment request again
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
