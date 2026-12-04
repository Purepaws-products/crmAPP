import { useRef, useState } from 'react';
import { Camera, FileText, ImagePlus, Loader2, X } from 'lucide-react';
import type { PurchaseBill } from '../../shared/erp.ts';
import { ApiError, billUrl, uploadBill } from '../api.ts';

const MAX_SIDE = 2000;

/**
 * Phone photos are 3–12 MB. Shrink them to at most 2000px on the long side as JPEG (~300–600 KB),
 * still sharp enough to read a bill. PDFs, and images the browser can't decode (HEIC outside Safari),
 * are sent as they are.
 */
export async function shrink(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

interface Pending {
  key: number;
  name: string;
}

let k = 1;

/** Take a photo or choose from the gallery/files. Each file uploads straight away; `bills` holds the uploaded ones. */
export function BillPicker({
  bills,
  onAdd,
  onRemove,
  max = 10,
}: {
  bills: PurchaseBill[];
  onAdd: (bill: PurchaseBill) => void;
  onRemove?: (bill: PurchaseBill) => void;
  max?: number;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const gallery = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState<string | null>(null);
  const full = bills.length + pending.length >= max;

  const handle = async (files: FileList | null) => {
    setError(null);
    const list = Array.from(files ?? []).slice(0, Math.max(0, max - bills.length - pending.length));
    await Promise.all(
      list.map(async (file) => {
        const p = { key: k++, name: file.name };
        setPending((s) => [...s, p]);
        try {
          const blob = await shrink(file);
          onAdd(await uploadBill(blob, file.name || 'bill'));
        } catch (err) {
          setError(err instanceof ApiError ? err.message : `Couldn't upload ${file.name}. Check your connection and try again.`);
        } finally {
          setPending((s) => s.filter((x) => x.key !== p.key));
        }
      }),
    );
  };

  return (
    <div className="bill-picker">
      <div className="bill-buttons">
        <button type="button" className="btn" disabled={full} onClick={() => camera.current?.click()}>
          <Camera aria-hidden /> Take photo
        </button>
        <button type="button" className="btn" disabled={full} onClick={() => gallery.current?.click()}>
          <ImagePlus aria-hidden /> <span className="show-sm">Choose from gallery</span><span className="hide-sm">Upload photo or PDF</span>
        </button>
        {/* capture opens the rear camera on phones; desktops fall back to a file picker. */}
        <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { handle(e.target.files); e.target.value = ''; }} />
        <input ref={gallery} type="file" accept="image/*,application/pdf" multiple hidden onChange={(e) => { handle(e.target.files); e.target.value = ''; }} />
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {(bills.length > 0 || pending.length > 0) && (
        <ul className="bill-thumbs">
          {bills.map((b) => (
            <li key={b.id}>
              <a href={billUrl(b.id)} target="_blank" rel="noreferrer" title={b.original_name ?? 'Bill'}>
                {b.mime === 'application/pdf' || b.mime === 'image/heic' ? (
                  <span className="bill-doc"><FileText aria-hidden /><span>{b.mime === 'application/pdf' ? 'PDF' : 'HEIC'}</span></span>
                ) : (
                  <img src={billUrl(b.id)} alt={b.original_name ?? 'Bill photo'} loading="lazy" />
                )}
              </a>
              {onRemove && (
                <button type="button" className="bill-remove" aria-label="Remove bill" onClick={() => onRemove(b)}>
                  <X size={14} />
                </button>
              )}
            </li>
          ))}
          {pending.map((p) => (
            <li key={p.key} className="bill-pending" aria-label={`Uploading ${p.name}`}>
              <Loader2 className="spin" aria-hidden />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
