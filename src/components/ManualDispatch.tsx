import { useState } from 'react';
import { CheckCircle2, ImagePlus, ScanText } from 'lucide-react';
import { useApplyAwbs, useManualDispatch, useMatchAwbs } from '../api.ts';
import type { AwbMatchResult } from '../../shared/orders.ts';
import { Modal } from './Modal.tsx';
import { useToast } from './Toast.tsx';

/** Asked after a shipping label is printed: a manual dispatch moves to Shipped now, its AWB comes later. */
export function ManualDispatchAsk({ ids, onClose }: { ids: number[]; onClose: () => void }) {
  const ship = useManualDispatch();
  const toast = useToast();
  const one = ids.length === 1;
  const yes = () =>
    ship.mutate(ids, {
      onSuccess: (r) => {
        const done = r.shipped.length ? `${r.shipped.length === 1 ? `#${r.shipped[0]}` : `${r.shipped.length} orders`} moved to Shipped` : 'Nothing moved';
        toast(r.skipped.length ? `${done}. Not moved: ${r.skipped.map((s) => `#${s.number} (${s.reason})`).join('; ')}` : done);
        onClose();
      },
      onError: (e) => toast(e.message),
    });
  return (
    <Modal
      title="Manual dispatch?"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={ship.isPending}>No, keep in New orders</button>
          <button className="btn btn-primary" onClick={yes} disabled={ship.isPending}>{ship.isPending ? 'Moving…' : 'Yes, move to Shipped'}</button>
        </>
      }
    >
      <p><strong>{one ? 'Is this order a manual dispatch?' : `Are these ${ids.length} orders manual dispatches?`}</strong></p>
      <p className="subtle">
        Yes moves {one ? 'it' : 'them'} to Shipped now and takes the stock. Add the AWB later with <strong>AWBs from receipts</strong> in the Shipped
        column: the customer gets the tracking details then. No leaves {one ? 'it' : 'them'} in New orders.
      </p>
    </Modal>
  );
}

/** Reads the text on each photo in the browser (the engine loads only when photos are picked). */
async function readTexts(files: File[], onProgress: (n: number) => void) {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng');
  try {
    const out: string[] = [];
    for (const [i, f] of files.entries()) {
      onProgress(i + 1);
      const { data } = await worker.recognize(f);
      out.push(data.text ?? '');
    }
    return out;
  } finally {
    await worker.terminate();
  }
}

/** Photos of courier receipts or a booking list in, AWBs onto the orders shipped without one. */
export function AwbReader({ onClose }: { onClose: () => void }) {
  const match = useMatchAwbs();
  const apply = useApplyAwbs();
  const toast = useToast();
  const [reading, setReading] = useState<{ at: number; of: number } | null>(null);
  const [result, setResult] = useState<AwbMatchResult | null>(null);
  const [picks, setPicks] = useState<Record<string, number>>({});
  const pick = async (list: FileList | null) => {
    const files = [...(list ?? [])].filter((f) => f.type.startsWith('image/')).slice(0, 40);
    if (!files.length) return toast('Pick photos or screenshots (JPG or PNG).');
    setResult(null);
    setPicks({});
    try {
      setReading({ at: 0, of: files.length });
      const texts = await readTexts(files, (at) => setReading({ at, of: files.length }));
      setReading(null);
      match.mutate(texts, {
        onSuccess: (r) => {
          setResult(r);
          setPicks(Object.fromEntries(r.check.filter((c) => c.options[0]).map((c) => [c.awb, c.options[0].order_id])));
        },
        onError: (e) => toast(e.message),
      });
    } catch (e) {
      setReading(null);
      toast(e instanceof Error ? e.message : "The photos couldn't be read");
    }
  };
  const chosen = result ? result.check.filter((c) => picks[c.awb]).map((c) => ({ order_id: picks[c.awb], awb: c.awb, courier: c.courier })) : [];
  const save = () =>
    apply.mutate(chosen, {
      onSuccess: (r) => {
        toast(`AWB saved on ${r.saved.map((n) => `#${n}`).join(', ')}`);
        onClose();
      },
      onError: (e) => toast(e.message),
    });
  const busy = !!reading || match.isPending;
  const taken = new Set(Object.values(picks).filter(Boolean));
  return (
    <Modal
      title="AWBs from courier receipts"
      onClose={onClose}
      footer={
        result && result.check.length ? (
          <>
            <button className="btn" onClick={onClose}>Done</button>
            <button className="btn btn-primary" disabled={!chosen.length || apply.isPending} onClick={save}>{apply.isPending ? 'Saving…' : `Save ${chosen.length || ''} picked`}</button>
          </>
        ) : (
          <button className="btn" onClick={onClose}>{result ? 'Done' : 'Cancel'}</button>
        )
      }
    >
      <p className="subtle">
        Add photos of the courier receipts, or screenshots of the booking list. The app reads each AWB and finds its order among the ones shipped without
        one, by pincode, phone, name and order number. Clear matches are saved at once and the customer gets the tracking details; the rest you pick below.
      </p>
      <label className={`btn${busy ? ' disabled' : ' btn-primary'}`} style={{ marginTop: 8 }}>
        <ImagePlus aria-hidden /> {reading ? `Reading photo ${reading.at || 1} of ${reading.of}…` : match.isPending ? 'Matching…' : result ? 'Add more photos' : 'Choose photos'}
        <input type="file" accept="image/*" multiple hidden disabled={busy} onChange={(e) => void pick(e.target.files)} />
      </label>
      {result && (
        <div className="awb-result">
          {result.saved.length > 0 && (
            <>
              <h3><CheckCircle2 aria-hidden /> Saved ({result.saved.length})</h3>
              <ul className="awb-list">
                {result.saved.map((s) => (
                  <li key={s.awb}>
                    <span className="num">{s.awb}</span> → #{s.number} {s.customer_name}{s.city ? `, ${s.city}` : ''}
                    <span className="subtle"> · matched on {s.why.join(', ')}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {result.check.length > 0 && (
            <>
              <h3><ScanText aria-hidden /> Pick the order ({result.check.length})</h3>
              <ul className="awb-list">
                {result.check.map((c) => {
                  const options = [...c.options, ...result.waiting.filter((w) => !c.options.some((o) => o.order_id === w.order_id))];
                  return (
                    <li key={c.awb}>
                      <span className="num">{c.awb}</span>
                      {c.courier ? <span className="subtle"> · {c.courier}</span> : null}
                      <select
                        className="input"
                        value={picks[c.awb] ?? 0}
                        onChange={(e) => setPicks((p) => ({ ...p, [c.awb]: Number(e.target.value) }))}
                        aria-label={`Order for AWB ${c.awb}`}
                      >
                        <option value={0}>Not one of these orders</option>
                        {options.map((o) => (
                          <option key={o.order_id} value={o.order_id} disabled={taken.has(o.order_id) && picks[c.awb] !== o.order_id}>
                            #{o.number} {o.customer_name}{o.city ? `, ${o.city}` : ''}{o.why.length ? ` (${o.why.join(', ')})` : ''}
                          </option>
                        ))}
                      </select>
                      <small className="subtle awb-text">{c.text.split('\n').slice(0, 3).join(' · ')}</small>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {result.already.length > 0 && <p className="subtle">Already on an order: {result.already.join(', ')}.</p>}
          {!result.saved.length && !result.check.length && !result.already.length && (
            <p className="warn">No AWB numbers found. Try a sharper photo, straight on, with the AWB in view.</p>
          )}
          {result.waiting.length > 0 && !result.check.length && (
            <p className="subtle">{result.waiting.length} shipped order{result.waiting.length === 1 ? ' still has' : 's still have'} no AWB.</p>
          )}
        </div>
      )}
    </Modal>
  );
}
