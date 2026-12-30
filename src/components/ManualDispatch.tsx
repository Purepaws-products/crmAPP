import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ImagePlus, ScanText } from 'lucide-react';
import { readAwbPhoto, useApplyAwbs, useAwbReader, useManualDispatch, useMatchAwbs, useMatchSlips } from '../api.ts';
import type { AwbMatchResult, AwbOption, AwbSlip, AwbSlipResult } from '../../shared/orders.ts';
import { COURIER_COMPANIES } from '../../shared/shipping.ts';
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
          <button className="btn" onClick={onClose} disabled={ship.isPending}>No, not yet</button>
          <button className="btn btn-primary" onClick={yes} disabled={ship.isPending}>{ship.isPending ? 'Moving…' : 'Yes, move to Shipped'}</button>
        </>
      }
    >
      <p><strong>{one ? 'Is this order a manual dispatch?' : `Are these ${ids.length} orders manual dispatches?`}</strong></p>
      <p className="subtle">
        Yes moves {one ? 'it' : 'them'} to Shipped now and takes the stock. Add the AWB later with <strong>AWBs from receipts</strong> in the Shipped
        column: the customer gets the tracking details then. No leaves {one ? 'it' : 'them'} where {one ? 'it is' : 'they are'}.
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

/** Without Claude on the server: the text is read in the browser (less reliable with digits). */
function AwbReaderOcr({ onClose }: { onClose: () => void }) {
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

/** A photo made smaller before upload: AWBs stay sharp at 2000 px, and uploads stay quick on a phone. */
async function shrink(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return file;
  const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size < 2_500_000 && /jpe?g|png/.test(file.type)) return file;
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  return await new Promise<Blob>((ok) => c.toBlob((b) => ok(b ?? file), 'image/jpeg', 0.88));
}

/** Photos of courier receipts or a booking list in, AWBs onto the orders shipped without one. */
export function AwbReader({ onClose }: { onClose: () => void }) {
  const reader = useAwbReader();
  if (reader.isLoading) return <Modal title="AWBs from courier receipts" onClose={onClose}><div className="loading">Loading…</div></Modal>;
  return reader.data?.ready ? <AwbReaderClaude onClose={onClose} /> : <AwbReaderOcr onClose={onClose} />;
}

function AwbReaderClaude({ onClose }: { onClose: () => void }) {
  const match = useMatchSlips();
  const apply = useApplyAwbs();
  const toast = useToast();
  const [reading, setReading] = useState<{ done: number; of: number } | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  const [result, setResult] = useState<AwbSlipResult | null>(null);
  const [picks, setPicks] = useState<Record<string, number>>({});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  // For photos that don't name the courier (booking lists): remembered for next time.
  const [courier, setCourier] = useState(() => localStorage.getItem('awb-courier') ?? 'DTDC');
  const chooseCourier = (c: string) => (setCourier(c), localStorage.setItem('awb-courier', c));
  useEffect(() => () => Object.values(thumbs).forEach((u) => URL.revokeObjectURL(u)), [thumbs]);

  const pick = async (list: FileList | null) => {
    const files = [...(list ?? [])].filter((f) => f.type.startsWith('image/')).slice(0, 40);
    if (!files.length) return toast('Pick photos or screenshots (JPG or PNG).');
    setResult(null);
    setPicks({});
    setEdits({});
    setFailed([]);
    const slips: AwbSlip[] = [];
    const urls: Record<string, string> = {};
    const bad: string[] = [];
    let done = 0;
    setReading({ done: 0, of: files.length });
    // Three at a time: each photo takes Claude a few seconds.
    const queue = [...files.entries()];
    await Promise.all(
      Array.from({ length: Math.min(3, files.length) }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const [i, f] = next;
          try {
            const out = await readAwbPhoto(await shrink(f));
            if (!out.slips.length) bad.push(`Photo ${i + 1}: no AWB found`);
            for (const s of out.slips) {
              slips.push(s);
              if (s.photo && !urls[s.photo]) urls[s.photo] = URL.createObjectURL(f);
            }
          } catch (e) {
            bad.push(`Photo ${i + 1}: ${e instanceof Error ? e.message : "couldn't be read"}`);
          }
          setReading({ done: ++done, of: files.length });
        }
      }),
    );
    setReading(null);
    setFailed(bad);
    setThumbs(urls);
    if (!slips.length) return;
    match.mutate({ slips, courier: courier || null }, {
      onSuccess: (r) => {
        setResult(r);
        setPicks(Object.fromEntries(r.check.filter((c) => c.options[0] && c.options[0].score >= 3).map((c) => [c.slip.awb, c.options[0].order_id])));
      },
      onError: (e) => toast(e.message),
    });
  };

  const chosen = result
    ? result.check.filter((c) => picks[c.slip.awb]).map((c) => ({ order_id: picks[c.slip.awb], awb: (edits[c.slip.awb] ?? c.slip.awb).trim(), courier: c.slip.courier ?? (courier || null), photo: c.slip.photo }))
    : [];
  const save = () =>
    apply.mutate(chosen, {
      onSuccess: (r) => {
        toast(`AWB saved on ${r.saved.map((n) => `#${n}`).join(', ')}. The customers get the tracking details.`);
        onClose();
      },
      onError: (e) => toast(e.message),
    });
  const busy = !!reading || match.isPending;
  const taken = new Set(Object.values(picks).filter(Boolean));
  const read = (s: AwbSlip) => [s.name, s.pincode, s.phone && `…${s.phone.slice(-4)}`, s.city, s.order_ref && `ref ${s.order_ref}`].filter(Boolean).join(' · ');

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
        Add photos of DTDC or other courier receipts, or screenshots of the booking list. Claude reads each AWB and the receiver&apos;s name, pincode and phone; the app
        finds the order among those shipped without an AWB. Clear matches are saved at once and the customer gets the tracking number on WhatsApp and email.
        Anything unsure waits for you below. Flat, sharp photos with the whole slip in view read best.
      </p>
      <label className="awb-courier">
        <span>Courier, if the photo doesn&apos;t say</span>
        <select className="input" value={courier} onChange={(e) => chooseCourier(e.target.value)} disabled={busy}>
          <option value="">Not known</option>
          {COURIER_COMPANIES.map((c) => <option key={c.key} value={c.name}>{c.name}</option>)}
        </select>
      </label>
      <label className={`btn${busy ? ' disabled' : ' btn-primary'}`} style={{ marginTop: 8 }}>
        <ImagePlus aria-hidden /> {reading ? `Reading ${reading.done} of ${reading.of} photos…` : match.isPending ? 'Matching…' : result ? 'Add more photos' : 'Choose photos'}
        <input type="file" accept="image/*" multiple hidden disabled={busy} onChange={(e) => void pick(e.target.files)} />
      </label>
      {failed.length > 0 && (
        <ul className="awb-list awb-failed">{failed.map((f) => <li key={f}><AlertTriangle aria-hidden /> {f}</li>)}</ul>
      )}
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
                    <div className={s.told ? 'warn' : 'subtle'}>{s.told ?? 'Tracking number sent on WhatsApp and email'}</div>
                  </li>
                ))}
              </ul>
            </>
          )}
          {result.check.length > 0 && (
            <>
              <h3><ScanText aria-hidden /> Check and pick the order ({result.check.length})</h3>
              <ul className="awb-list">
                {result.check.map((c) => {
                  const options = [...c.options, ...result.waiting.filter((w) => !c.options.some((o) => o.order_id === w.order_id))];
                  const k = c.slip.awb;
                  return (
                    <li key={k} className="awb-check">
                      {c.slip.photo && thumbs[c.slip.photo] && (
                        <a href={thumbs[c.slip.photo]} target="_blank" rel="noreferrer" className="awb-thumb" title="Open the photo to check the number">
                          <img src={thumbs[c.slip.photo]} alt="Receipt photo" />
                        </a>
                      )}
                      <div className="awb-check-body">
                        <div className="awb-check-row">
                          <input
                            className="input num awb-edit"
                            value={edits[k] ?? k}
                            onChange={(e) => setEdits((x) => ({ ...x, [k]: e.target.value.toUpperCase() }))}
                            aria-label={`AWB read as ${k}: correct it if a character is wrong`}
                          />
                          {c.slip.courier && <span className="subtle">{c.slip.courier}</span>}
                        </div>
                        <div className="warn">{c.reason}</div>
                        {read(c.slip) && <div className="subtle">On the slip: {read(c.slip)}</div>}
                        <select
                          className="input"
                          value={picks[k] ?? 0}
                          onChange={(e) => setPicks((p) => ({ ...p, [k]: Number(e.target.value) }))}
                          aria-label={`Order for AWB ${k}`}
                        >
                          <option value={0}>Not one of these orders</option>
                          {options.map((o) => (
                            <option key={o.order_id} value={o.order_id} disabled={taken.has(o.order_id) && picks[k] !== o.order_id}>
                              {optionLabel(o)}
                            </option>
                          ))}
                        </select>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {result.already.length > 0 && <p className="subtle">Already on an order: {result.already.map((a) => `${a.awb} (#${a.number})`).join(', ')}.</p>}
          {result.waiting.length > 0 && !result.check.length && (
            <p className="subtle">{result.waiting.length} shipped order{result.waiting.length === 1 ? ' still has' : 's still have'} no AWB.</p>
          )}
        </div>
      )}
    </Modal>
  );
}

const optionLabel = (o: AwbOption) =>
  `#${o.number} ${o.customer_name}${o.city ? `, ${o.city}` : ''}${o.unshipped ? ' · not shipped yet: moves to Shipped' : ''}${o.why.length ? ` (${o.why.join(', ')})` : ''}`;
