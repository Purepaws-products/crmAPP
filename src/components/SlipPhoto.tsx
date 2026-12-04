import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Camera, ImagePlus, Loader2, ScanText, X } from 'lucide-react';
import { ApiError, trackingPhotoUrl, uploadTrackingPhoto, useRemoveTrackingPhoto } from '../api.ts';
import { awbCandidates, guessCourier } from '../../shared/shipping.ts';
import { shrink } from './BillPicker.tsx';

export interface SlipReading {
  awbs: string[];
  /** The delivery company named on the slip, e.g. "DTDC". */
  courier: string | null;
  /** The slip is a Shiprocket or Nimbuspost label. */
  aggregator: 'shiprocket' | 'nimbuspost' | null;
}

/** Reads the text on the photo in the browser. The OCR engine loads only when a photo is added. */
async function readSlip(image: Blob): Promise<SlipReading> {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng');
  try {
    const { data } = await worker.recognize(image);
    const text = data.text ?? '';
    const lower = text.toLowerCase();
    return {
      awbs: awbCandidates(text),
      courier: guessCourier(text)?.name ?? null,
      aggregator: lower.includes('shiprocket') ? 'shiprocket' : lower.includes('nimbus') ? 'nimbuspost' : null,
    };
  } finally {
    await worker.terminate();
  }
}

/**
 * The photo of the courier slip (or the screenshot the courier sent). It is saved on the order straight
 * away, shown on the customer's tracking page and attached to the shipping email, and its text is read
 * to suggest the AWB.
 */
export function SlipPhoto({
  orderId,
  hasSlip,
  onRead,
  onPickAwb,
}: {
  orderId: number;
  hasSlip: boolean;
  onRead?: (r: SlipReading) => void;
  onPickAwb: (awb: string) => void;
}) {
  const qc = useQueryClient();
  const remove = useRemoveTrackingPhoto();
  const camera = useRef<HTMLInputElement>(null);
  const gallery = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(hasSlip ? trackingPhotoUrl(orderId, Date.now()) : null);
  const [busy, setBusy] = useState<'upload' | null>(null);
  const [reading, setReading] = useState(false);
  const [found, setFound] = useState<SlipReading | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handle = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setFound(null);
    setBusy('upload');
    const blob = await shrink(file);
    const local = URL.createObjectURL(blob);
    setPreview(local);
    setReading(true);
    readSlip(blob)
      .then((r) => {
        setFound(r);
        onRead?.(r);
      })
      .catch(() => setFound({ awbs: [], courier: null, aggregator: null }))
      .finally(() => setReading(false));
    try {
      await uploadTrackingPhoto(orderId, blob);
      qc.invalidateQueries({ queryKey: ['orders'] });
    } catch (err) {
      setPreview(hasSlip ? trackingPhotoUrl(orderId, Date.now()) : null);
      setError(err instanceof ApiError ? err.message : 'Couldn’t save the photo. Check your connection and try again.');
    } finally {
      setBusy(null);
    }
  };

  const clear = () =>
    remove.mutate(orderId, {
      onSuccess: () => {
        setPreview(null);
        setFound(null);
      },
      onError: (err) => setError(err.message),
    });

  return (
    <div className="slip">
      {preview ? (
        <div className="slip-photo">
          <a href={trackingPhotoUrl(orderId, Date.now())} target="_blank" rel="noreferrer">
            <img src={preview} alt="Courier slip" />
          </a>
          {busy ? (
            <span className="slip-state"><Loader2 className="spin" aria-hidden /> Saving</span>
          ) : (
            <button type="button" className="bill-remove" aria-label="Remove photo" onClick={clear} disabled={remove.isPending}>
              <X size={14} />
            </button>
          )}
        </div>
      ) : null}
      <div className="bill-buttons">
        <button type="button" className="btn" disabled={!!busy} onClick={() => camera.current?.click()}>
          <Camera aria-hidden /> {preview ? 'Retake' : 'Take photo'}
        </button>
        <button type="button" className="btn" disabled={!!busy} onClick={() => gallery.current?.click()}>
          <ImagePlus aria-hidden /> <span className="show-sm">From gallery</span><span className="hide-sm">Upload screenshot</span>
        </button>
        <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { handle(e.target.files?.[0]); e.target.value = ''; }} />
        <input ref={gallery} type="file" accept="image/*" hidden onChange={(e) => { handle(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      {reading && (
        <p className="subtle slip-read"><Loader2 className="spin" aria-hidden /> Reading the tracking number…</p>
      )}
      {found && !reading && (
        found.awbs.length ? (
          <div className="slip-read">
            <span className="subtle"><ScanText aria-hidden /> Found on the photo:</span>
            {found.awbs.map((a) => (
              <button key={a} type="button" className="chip-btn num" onClick={() => onPickAwb(a)}>{a}</button>
            ))}
          </div>
        ) : (
          <p className="subtle slip-read">Couldn’t read a tracking number from the photo. Type it in.</p>
        )
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
    </div>
  );
}
