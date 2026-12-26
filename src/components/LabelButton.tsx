import { useState } from 'react';
import { Printer } from 'lucide-react';
import { request } from '../api.ts';
import type { OrderLabel } from '../../shared/orders.ts';
import { useToast } from './Toast.tsx';
import { ManualDispatchAsk } from './ManualDispatch.tsx';

/** Downloads a PDF with one 150 × 100 mm shipping label per order. */
export function LabelButton({ ids, text, className = 'btn', title, askManual }: { ids: number[]; text: string; className?: string; title?: string; askManual?: number[] }) {
  const [busy, setBusy] = useState(false);
  /** New orders to ask about once their labels are out: manual dispatch moves them to Shipped. */
  const [ask, setAsk] = useState<number[] | null>(null);
  const toast = useToast();
  const run = async () => {
    setBusy(true);
    try {
      const all = await request<OrderLabel[]>('/orders/labels', { method: 'POST', body: JSON.stringify({ ids }) });
      const ready = all.filter((l) => l.address_1);
      const skipped = all.length - ready.length;
      if (!ready.length) {
        toast(all.length === 1 ? 'This order has no delivery address' : 'These orders have no delivery address');
        return;
      }
      const { downloadLabels } = await import('../labels.ts');
      await downloadLabels(ready);
      const done = ready.length === 1 ? 'Label downloaded' : `${ready.length} labels downloaded`;
      toast(skipped ? `${done}. ${skipped} skipped: no delivery address` : done);
      const printed = new Set(ready.map((l) => l.id));
      const toAsk = (askManual ?? []).filter((id) => printed.has(id));
      if (toAsk.length) setAsk(toAsk);
    } catch (err) {
      toast(err instanceof Error ? err.message : "The label couldn't be made. Try again");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
    {ask && <ManualDispatchAsk ids={ask} onClose={() => setAsk(null)} />}
    <button className={className} disabled={busy || ids.length === 0} onClick={() => void run()} title={title}>
      <Printer aria-hidden /> {busy ? 'Preparing…' : text}
    </button>
    </>
  );
}
