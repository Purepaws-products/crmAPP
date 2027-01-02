// Selecting several orders (board and list) and the bar of things to do with them.
import { useCallback, useState } from 'react';
import { Ban, CheckCircle2, X } from 'lucide-react';
import { useBulkOrders } from '../api.ts';
import { ORDER_STAGE_LABELS, isUnshipped, type BulkAction, type BulkResult, type OrderStage, type PaymentStatus } from '../../shared/orders.ts';
import { LabelButton } from './LabelButton.tsx';
import { useToast } from './Toast.tsx';

/** The most orders one action or label file takes. */
const MAX = 200;

export interface Picked {
  id: number;
  stage: OrderStage;
  payment_status: PaymentStatus;
}

export function useSelection() {
  const [picked, setPicked] = useState<Map<number, Picked>>(new Map());
  const set = useCallback((orders: Picked[], on: boolean) => {
    setPicked((m) => {
      const next = new Map(m);
      for (const o of orders) {
        if (on) next.set(o.id, { id: o.id, stage: o.stage, payment_status: o.payment_status });
        else next.delete(o.id);
      }
      return next;
    });
  }, []);
  /** Drops everything not in `ids`, so nothing hidden stays selected. */
  const keep = useCallback((ids: number[]) => {
    setPicked((m) => {
      const want = new Set(ids);
      const next = new Map([...m].filter(([id]) => want.has(id)));
      return next.size === m.size ? m : next;
    });
  }, []);
  const clear = useCallback(() => setPicked((m) => (m.size ? new Map() : m)), []);
  return { picked, set, keep, clear, toggle: (o: Picked) => set([o], !picked.has(o.id)) };
}
export type Selection = ReturnType<typeof useSelection>;

/** Ticks or clears a whole column or page. */
export function SelectAll({ orders, sel, label }: { orders: Picked[]; sel: Selection; label: string }) {
  const n = orders.filter((o) => sel.picked.has(o.id)).length;
  return (
    <input
      type="checkbox"
      className="pick"
      aria-label={label}
      title={label}
      disabled={!orders.length}
      checked={orders.length > 0 && n === orders.length}
      ref={(el) => {
        if (el) el.indeterminate = n > 0 && n < orders.length;
      }}
      onChange={() => sel.set(orders, n < orders.length)}
    />
  );
}

const DONE: Record<BulkAction, string> = {
  new: 'moved to New',
  packing: 'moved to Packing',
  packed: 'marked packed',
  shipped: 'moved to Shipped',
  delivered: 'marked delivered',
  cancelled: 'cancelled',
};

const question = (action: BulkAction, n: number) => {
  const these = n === 1 ? 'this order' : `these ${n} orders`;
  if (action === 'new') return `Move ${these} back to New?\n\nStock taken at shipping goes back to its lots, and the courier and AWB are cleared.`;
  if (action === 'packing') return `Move ${these} to Packing?\n\nCustomers of new orders are told their order is being packed. Orders moved back from Shipped get their stock back and nothing is sent.`;
  if (action === 'shipped') return `Move ${these} to Shipped?\n\nStock is taken. Customers get tracking details only where there is a valid AWB.`;
  if (action === 'delivered') return `Mark ${these} delivered?\n\nCustomers with a valid AWB are told their order was delivered.`;
  if (action === 'cancelled') return `Cancel ${these}?\n\nThe store is updated too. Stock already taken at shipping stays out.`;
  return null;
};

export function BulkBar({ sel }: { sel: Selection }) {
  const bulk = useBulkOrders();
  const toast = useToast();
  const [skipped, setSkipped] = useState<BulkResult['skipped']>([]);
  const orders = [...sel.picked.values()];
  const ids = orders.map((o) => o.id);
  if (!ids.length) return null;
  const over = ids.length > MAX;
  const off = bulk.isPending || over;
  const unshipped = orders.filter((o) => isUnshipped(o.stage) && o.payment_status !== 'pending' && o.payment_status !== 'unpaid').map((o) => o.id);
  const clear = () => {
    setSkipped([]);
    sel.clear();
  };
  const run = (action: BulkAction) => {
    const ask = question(action, ids.length);
    if (ask && !window.confirm(ask)) return;
    setSkipped([]);
    bulk.mutate(
      { ids, action },
      {
        onSuccess: (r) => {
          // What couldn't be done stays ticked, with the reason, ready for another try.
          sel.keep(r.skipped.map((s) => s.id));
          setSkipped(r.skipped);
          toast(`${r.done.length} ${DONE[action]}${r.skipped.length ? `, ${r.skipped.length} not changed` : ''}`);
        },
        onError: (e) => toast(e.message),
      },
    );
  };
  const left = skipped.filter((s) => sel.picked.has(s.id));

  return (
    <div className="bulk-bar" role="region" aria-label="Actions for selected orders">
      <div className="bulk-row">
        <strong className="num">{ids.length} selected</strong>
        <button className="icon-btn" onClick={clear} aria-label="Clear selection" title="Clear selection (Esc)">
          <X size={16} />
        </button>
        <span className="subtle">Move to</span>
        {(['new', 'packing', 'shipped', 'delivered'] as const).map((s) => (
          <button key={s} className="btn btn-sm" disabled={off} onClick={() => run(s)}>
            {ORDER_STAGE_LABELS[s]}
          </button>
        ))}
        <span className="bulk-sep" aria-hidden />
        <button className="btn btn-sm" disabled={off} onClick={() => run('packed')}>
          <CheckCircle2 aria-hidden /> Mark packed
        </button>
        <LabelButton className="btn btn-sm" ids={over ? [] : ids} askManual={unshipped} text="Labels" title="Download shipping labels for the selected orders (PDF)" />
        <button className="btn btn-sm btn-danger" disabled={off} onClick={() => run('cancelled')}>
          <Ban aria-hidden /> Cancel
        </button>
      </div>
      {over && <p className="field-error bulk-note">Select {MAX} orders or fewer.</p>}
      {left.length > 0 && (
        <ul className="bulk-note">
          {left.map((s) => (
            <li key={s.id}>
              <span className="num">#{s.number}</span>: {s.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
