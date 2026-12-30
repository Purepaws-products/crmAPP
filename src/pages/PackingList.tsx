// Orders → Packing list. First how many packs of each flavour to get ready, all orders together; then
// the orders one by one. Marking an order packed takes its packs off the totals, for everyone.
import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, PackageCheck, Printer, TriangleAlert } from 'lucide-react';
import type { OrderScope } from '../../shared/orders.ts';
import { packingSummary, packingText, type PackOrder, type PackProduct, type PackTotal } from '../../shared/packing.ts';
import { usePacking, useSetPacked } from '../api.ts';
import { useToast } from '../components/Toast.tsx';
import { fmtNumber, fmtQty } from '../format.ts';

const packs = (n: number) => `${fmtNumber(n)} ${n === 1 ? 'pack' : 'packs'}`;
const orders = (n: number) => `${fmtNumber(n)} ${n === 1 ? 'order' : 'orders'}`;
const today = () => new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
const sizeOf = (p: PackProduct) => (p.grams ? `${p.grams} g` : '');

/**
 * Flavours already laid out, ticked on this phone for today only. How many were ticked is kept, so
 * when more orders come in the row shows what is new instead of staying done.
 */
const TICKS = 'packing-ticks';
function useTicks() {
  const [ticks, setTicks] = useState<Record<string, number>>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(TICKS) || '{}') as { day?: string; ticks?: Record<string, number> };
      return kept.day === new Date().toDateString() ? (kept.ticks ?? {}) : {};
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(TICKS, JSON.stringify({ day: new Date().toDateString(), ticks }));
    } catch {
      // Private browsing: ticks last until the page closes.
    }
  }, [ticks]);
  return [ticks, setTicks] as const;
}

export function PackingListView({ scope, onOpen }: { scope: OrderScope; onOpen: (id: number) => void }) {
  const q = usePacking();
  const set = useSetPacked();
  const toast = useToast();
  const [withUnpaid, setWithUnpaid] = useState(false);
  const [ticks, setTicks] = useTicks();
  const s = useMemo(() => (q.data ? packingSummary(q.data, { scope, withUnpaid }) : null), [q.data, scope, withUnpaid]);
  const names = useMemo(() => new Map((q.data?.products ?? []).map((p) => [p.key, p])), [q.data]);

  if (q.isError && !q.data) return <div className="empty">The packing list couldn't be loaded. Check your connection, then refresh</div>;
  if (!s) return <div className="loading">Adding up the orders…</div>;

  const mark = (list: PackOrder[], packed: boolean) =>
    set.mutate(
      { ids: list.map((o) => o.id), packed },
      {
        onSuccess: () => {
          // Packs in a finished order leave the pile: its flavours were ticked for the whole pile.
          if (packed)
            setTicks((t) => {
              const next = { ...t };
              for (const o of list) for (const l of o.lines) if (next[l.key]) next[l.key] = Math.max(0, next[l.key] - l.quantity);
              return next;
            });
          toast(packed ? (list.length === 1 ? `#${list[0].number} packed` : `${orders(list.length)} packed`) : `#${list[0].number} is back on the list`);
        },
        onError: (e) => toast(e.message),
      },
    );
  const copy = () => navigator.clipboard.writeText(packingText(s, today())).then(() => toast('Copied. Paste it into WhatsApp'), () => toast("Couldn't copy. Use Print instead"));
  const make = s.groups.flatMap((g) => g.rows).reduce((n, r) => n + (r.make ?? 0), 0);
  const counted = s.groups.some((g) => g.rows.some((r) => r.make != null));

  return (
    <div className="pk">
      <div className="pk-top">
        <div>
          <h2>{s.packs ? `${packs(s.packs)} for ${orders(s.todo.length)}` : s.packed.length ? 'Everything is packed' : 'Nothing to pack'}</h2>
          <p className="muted">
            {s.packs > 0 && s.grams > 0 && `${fmtQty(s.grams, 'g')} of jerky. `}
            {s.packs > 0 && counted && (make ? `${packs(make)} still to make.` : 'All of it is in stock.')}
            {!s.packs && (s.packed.length ? `${orders(s.packed.length)} ready to ship.` : 'Paid and COD orders show up here as they come in.')}
          </p>
          <p className="pk-print-only">Printed {new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</p>
        </div>
        {s.packs > 0 && (
          <div className="pk-actions">
            <button className="btn" onClick={copy}><Copy aria-hidden /> Copy for WhatsApp</button>
            <button className="btn" onClick={() => window.print()}><Printer aria-hidden /> Print</button>
          </div>
        )}
      </div>

      {s.unpaid > 0 && (
        <label className="check pk-unpaid">
          <input type="checkbox" checked={withUnpaid} onChange={(e) => setWithUnpaid(e.target.checked)} />
          Count {orders(s.unpaid)} still waiting for payment
        </label>
      )}

      {s.groups.length > 0 && (
        <div className="pk-groups">
          {s.groups.map((g) => (
            <section className="card" key={g.meat} aria-label={g.meat}>
              <header className="pk-meat"><h3>{g.meat}</h3><span className="num">{fmtNumber(g.quantity)}</span></header>
              <ul>
                {g.rows.map((r) => <Flavour key={r.key} r={r} ticked={ticks[r.key] ?? 0} onTick={(n) => setTicks((t) => ({ ...t, [r.key]: n }))} />)}
              </ul>
            </section>
          ))}
        </div>
      )}
      {s.packs > 0 && scope !== 'all' && <p className="subtle pk-note">Stock is shared by every order, so what to make shows under All orders.</p>}
      {s.packs > 0 && scope === 'all' && !counted && <p className="subtle pk-note">No finished packs are counted in Inventory. Once they are, this also shows how many to make.</p>}

      {s.empty.length > 0 && (
        <p className="pk-warn"><TriangleAlert aria-hidden /> <span>Not counted, because they have no items on record: {s.empty.map((o, i) => <span key={o.id}>{i > 0 && ', '}<button className="link-btn" onClick={() => onOpen(o.id)}>#{o.number}</button></span>)}. Check them by hand.</span></p>
      )}

      {s.todo.length > 0 && (
        <section className="card pk-orders">
          <div className="card-header">
            <h2>Order by order</h2>
            {s.todo.length > 1 && (
              <button className="btn btn-sm" disabled={set.isPending} onClick={() => window.confirm(`Mark all ${s.todo.length} orders as packed?\n\nPaid ones still in New move to Packing, and those customers are told their order is being packed.`) && mark(s.todo, true)}>Mark all packed</button>
            )}
          </div>
          <ul>{s.todo.map((o) => <Order key={o.id} o={o} names={names} busy={set.isPending} onOpen={onOpen} onPack={() => mark([o], true)} />)}</ul>
        </section>
      )}

      {s.packed.length > 0 && (
        <details className="card pk-done">
          <summary><PackageCheck aria-hidden /> {orders(s.packed.length)} packed, waiting to ship</summary>
          <ul>
            {s.packed.map((o) => (
              <li key={o.id}>
                <button className="link-btn" onClick={() => onOpen(o.id)}>#{o.number}</button> <span>{o.customer_name}</span>
                <button className="btn btn-sm" disabled={set.isPending} onClick={() => mark([o], false)}>Not packed</button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {(q.data?.history ?? 0) > 0 && <p className="subtle pk-note">{orders(q.data!.history)} imported as history {q.data!.history === 1 ? "isn't" : "aren't"} counted.</p>}
    </div>
  );
}

function Flavour({ r, ticked, onTick }: { r: PackTotal; ticked: number; onTick: (n: number) => void }) {
  const done = ticked >= r.quantity;
  const more = ticked > 0 && !done;
  return (
    <li>
      <button className={`pk-row${done ? ' done' : ''}`} role="checkbox" aria-checked={done} aria-label={`${r.quantity} ${r.flavour} ${r.meat}`} onClick={() => onTick(done ? 0 : r.quantity)}>
        <span className="pk-box" aria-hidden>{done && <Check />}</span>
        <span className="pk-count num">{fmtNumber(r.quantity)}</span>
        <span className="pk-name">
          <strong>{r.flavour}</strong>
          <small>
            {[sizeOf(r), r.sku].filter(Boolean).join(', ')}
            {r.from_combo > 0 && `. ${fmtNumber(r.from_combo)} from combos`}
          </small>
          {r.problem && <small className="warn">{r.problem === 'empty_combo' ? 'Combo with no contents set in Inventory: check what goes in' : 'Not in Inventory: check the name by hand'}</small>}
        </span>
        <span className="pk-stock">
          {more ? <b className="warn">{fmtNumber(r.quantity - ticked)} more</b> : r.make == null ? null : r.make ? <><b>Make {fmtNumber(r.make)}</b><small>{fmtNumber(r.have!)} in stock</small></> : <small>In stock</small>}
        </span>
      </button>
    </li>
  );
}

function Order({ o, names, busy, onOpen, onPack }: { o: PackOrder; names: Map<string, PackProduct>; busy: boolean; onOpen: (id: number) => void; onPack: () => void }) {
  const total = o.lines.reduce((n, l) => n + l.quantity, 0);
  return (
    <li className="pk-order">
      <div className="pk-who">
        <button className="link-btn" onClick={() => onOpen(o.id)}>#{o.number}</button>
        <span>{o.customer_name}{o.city && <small>{o.city}</small>}</span>
      </div>
      <ul className="pk-lines">
        {o.lines.map((l) => {
          const p = names.get(l.key)!;
          return <li key={l.key}><b className="num">{fmtNumber(l.quantity)}</b> {p.flavour}{p.meat !== 'Other' && ` ${p.meat}`}</li>;
        })}
        {o.changed && <li className="warn">Changed after it was packed: check it again</li>}
        {(o.payment_status === 'pending' || o.payment_status === 'unpaid') && <li className="warn">Waiting for payment</li>}
        {o.notes && <li className="pk-says">{o.notes}</li>}
      </ul>
      <button className="btn pk-pack" disabled={busy} onClick={onPack} aria-label={`Mark #${o.number} packed`}><Check aria-hidden /> Packed <span className="num pk-of">{fmtNumber(total)}</span></button>
      <span className="pk-print-box" aria-hidden />
    </li>
  );
}
