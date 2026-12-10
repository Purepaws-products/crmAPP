// Builds shipping labels in the browser and downloads them. Loaded only when someone asks for a label.
import { labelsPdf, type TextFallback } from '../shared/label-pdf.ts';
import type { OrderLabel } from '../shared/orders.ts';
import regularUrl from '@fontsource/barlow/files/barlow-latin-500-normal.woff?url';
import boldUrl from '@fontsource/barlow/files/barlow-latin-700-normal.woff?url';
// Built into this file: Hostinger's CDN can turn PNGs into WebP on the way, which a PDF can't hold.
import logoData from './assets/kj-seal.png?inline';

const bytes = async (url: string) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error("The label design couldn't be loaded. Check your connection and try again");
  return new Uint8Array(await res.arrayBuffer());
};

/** Letters the brand font doesn't have are drawn with the device's own fonts, at print resolution. */
const SCALE = 600 / 72;
function canvasText(): TextFallback {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  const font = (size: number, bold: boolean) => `${bold ? 700 : 500} ${size * SCALE}px Barlow, "Nirmala UI", "Noto Sans", sans-serif`;
  return {
    measure(text, size, bold) {
      ctx.font = font(size, bold);
      return ctx.measureText(text).width / SCALE;
    },
    async draw(text, size, bold) {
      ctx.font = font(size, bold);
      const m = ctx.measureText(text);
      const up = Math.ceil(Math.max(m.actualBoundingBoxAscent, size * SCALE));
      canvas.width = Math.max(1, Math.ceil(m.width));
      canvas.height = up + Math.ceil(Math.max(m.actualBoundingBoxDescent, size * SCALE * 0.3));
      ctx.font = font(size, bold); // resizing the canvas resets it
      ctx.fillText(text, 0, up);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
      if (!blob) throw new Error("The label couldn't be drawn on this device");
      return { png: new Uint8Array(await blob.arrayBuffer()), width: canvas.width / SCALE, height: canvas.height / SCALE, baseline: up / SCALE };
    },
  };
}

export async function downloadLabels(labels: OrderLabel[]) {
  const [regular, bold] = await Promise.all([bytes(regularUrl), bytes(boldUrl)]);
  const logo = Uint8Array.from(atob(logoData.slice(logoData.indexOf(',') + 1)), (c) => c.charCodeAt(0));
  const pdf = await labelsPdf(labels, { regular, bold, logo, fallback: canvasText() });
  const url = URL.createObjectURL(new Blob([pdf as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = labels.length === 1 ? `label-${labels[0].number.replace(/[^\w-]+/g, '')}.pdf` : `labels-${labels.length}-orders-${new Date().toLocaleDateString('en-CA')}.pdf`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
