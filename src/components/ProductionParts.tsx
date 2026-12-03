import { Check } from 'lucide-react';
import { BATCH_FLOW, BATCH_STATUS_LABELS, type BatchStatus } from '../../shared/erp.ts';
import { fmtPercent, fmtPrice } from '../format.ts';
import type { ItemSummary } from '../../shared/erp.ts';

export function BatchStatusBadge({ status }: { status: BatchStatus }) {
  const cls = status === 'ready' ? 'badge won' : status === 'cancelled' ? 'badge lost' : 'badge batch-open';
  return <span className={cls}>{BATCH_STATUS_LABELS[status]}</span>;
}

/** Prep → Marination → Drying → Packing → Ready, with the current step highlighted. */
export function BatchStepper({ status }: { status: BatchStatus }) {
  const at = BATCH_FLOW.indexOf(status);
  return (
    <ol className={`stepper${status === 'cancelled' ? ' stepper-off' : ''}`} aria-label="Batch progress">
      {BATCH_FLOW.map((s, i) => {
        const state = status === 'cancelled' ? '' : i < at || status === 'ready' ? 'done' : i === at ? 'now' : '';
        return (
          <li key={s} className={state} aria-current={state === 'now' ? 'step' : undefined}>
            <span className="step-dot">{state === 'done' ? <Check aria-hidden /> : i + 1}</span>
            <span className="step-label">{BATCH_STATUS_LABELS[s]}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Cost against list price: "₹96 · 68% margin". */
export function CostAndMargin({ cost, price }: { cost: number | null; price: number | null }) {
  if (cost == null) return <span className="subtle">–</span>;
  const margin = price ? (price - cost) / price : null;
  return (
    <span>
      {fmtPrice(Math.round(cost * 100) / 100)}
      {margin != null && <span className={`subtle margin${margin < 0.3 ? ' margin-low' : ''}`}> · {fmtPercent(margin)} margin</span>}
    </span>
  );
}

/** Small-unit quantity input label: "g", "ml", "pcs". */
export const unitOf = (items: ItemSummary[] | undefined, itemId: number | string) =>
  items?.find((i) => String(i.id) === String(itemId))?.unit ?? '';

export function ItemOptions({ items, exclude = [] }: { items: ItemSummary[]; exclude?: number[] }) {
  return (
    <>
      {items
        .filter((i) => !exclude.includes(i.id))
        .map((i) => (
          <option key={i.id} value={i.id}>
            {i.name}
          </option>
        ))}
    </>
  );
}
