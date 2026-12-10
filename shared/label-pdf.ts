// Shipping labels as a PDF: one 150 × 100 mm page per order, with the company letterhead on top.
// No browser or server APIs here: fonts are passed in, so it can be tested anywhere.
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { OrderLabel } from './orders.ts';
import { SEAL_PATH, SEAL_SIZE } from './seal-path.ts';

export const LABEL_MM = { width: 150, height: 100 } as const;

/** The letterhead, word for word as on the printed template. */
export const LETTERHEAD = [
  'Kochin Jerky OPC Pvt Ltd, First floor,',
  'B11, Seaport - Airport Rd, Near Divine Nagar,',
  'Thuthiyoor, Chittethukara, Kakkanad, Kerala',
  '682037',
  '+91 9995950088, +91 9995960088',
];

/** Draws text the label font has no letters for (Malayalam, Hindi, Tamil…) as a picture. */
export interface TextFallback {
  measure(text: string, size: number, bold: boolean): number;
  /** Sizes in points; `baseline` is the distance from the top of the picture to the baseline. */
  draw(text: string, size: number, bold: boolean): Promise<{ png: Uint8Array; width: number; height: number; baseline: number }>;
}

export interface LabelAssets {
  regular: Uint8Array;
  bold: Uint8Array;
  fallback?: TextFallback;
}

const MM = 72 / 25.4;
const INK = rgb(0, 0, 0);

const tidy = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').replace(/\s+,/g, ',').replace(/^[\s,]+|[\s,]+$/g, '');

/** "+919847012345" → "+91 98470 12345"; anything else is kept as written. */
export const labelPhone = (p: string | null) => {
  const m = /^\+91(\d{5})(\d{5})$/.exec(p ?? '');
  return m ? `+91 ${m[1]} ${m[2]}` : tidy(p);
};

export function wrap(text: string, width: number, measure: (s: string) => number): string[] {
  const lines: string[] = [];
  let line = '';
  for (let word of text.split(' ').filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (measure(next) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    // A single word wider than the label is split rather than cut off.
    while (measure(word) > width) {
      const chars = [...word];
      let n = chars.length - 1;
      while (n > 1 && measure(chars.slice(0, n).join('')) > width) n--;
      lines.push(chars.slice(0, n).join(''));
      word = chars.slice(n).join('');
    }
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

export async function labelsPdf(labels: OrderLabel[], assets: LabelAssets): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(labels.length === 1 ? `Shipping label ${labels[0].number}` : `${labels.length} shipping labels`);
  const regular = await pdf.embedFont(assets.regular, { subset: true });
  const bold = await pdf.embedFont(assets.bold, { subset: true });
  const charsets = new Map<PDFFont, Set<number>>([regular, bold].map((f) => [f, new Set(f.getCharacterSet())]));

  const canDraw = (s: string, f: PDFFont) => [...s].every((c) => charsets.get(f)!.has(c.codePointAt(0)!));
  /** Text the font can draw, or the same text for the fallback to draw. */
  const clean = (s: string, f: PDFFont) => {
    const plain = s.replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
    if (canDraw(plain, f)) return plain;
    return assets.fallback ? s : [...plain].filter((c) => canDraw(c, f)).join('');
  };
  const measure = (s: string, f: PDFFont, size: number) =>
    canDraw(s, f) ? f.widthOfTextAtSize(s, size) : (assets.fallback?.measure(s, size, f === bold) ?? 0);

  for (const o of labels) {
    const page = pdf.addPage([LABEL_MM.width * MM, LABEL_MM.height * MM]);
    await drawLabel(page, o);
  }
  return pdf.save();

  /** x and y in mm from the top left; y is the baseline. */
  async function put(page: PDFPage, text: string, x: number, y: number, f: PDFFont, size: number) {
    if (!text) return;
    const py = (LABEL_MM.height - y) * MM;
    if (canDraw(text, f)) {
      page.drawText(text, { x: x * MM, y: py, size, font: f, color: INK });
      return;
    }
    const pic = await assets.fallback!.draw(text, size, f === bold);
    page.drawImage(await pdf.embedPng(pic.png), { x: x * MM, y: py - (pic.height - pic.baseline), width: pic.width, height: pic.height });
  }

  async function drawLabel(page: PDFPage, o: OrderLabel) {
    const line = (x1: number, y1: number, x2: number, y2: number, thickness: number) =>
      page.drawLine({ start: { x: x1 * MM, y: (100 - y1) * MM }, end: { x: x2 * MM, y: (100 - y2) * MM }, thickness, color: INK });

    // Letterhead: the seal on the left, the company address beside it.
    // The seal is a solid black shape, not a picture, so a thermal printer has no greys to guess at.
    page.drawSvgPath(SEAL_PATH, { x: 5 * MM, y: (100 - 3.5) * MM, scale: (39 * MM) / SEAL_SIZE, color: INK });
    for (const [i, t] of LETTERHEAD.entries()) await put(page, t, 48, 14 + i * 5.2, bold, 12);
    line(5, 45, 145, 45, 1.2);

    // Deliver to: shrinks until a long address fits.
    const W = 92 * MM;
    const top = 49.5;
    const bottom = 96;
    const name = clean(tidy(o.customer_name), bold);
    const street = clean([o.address_1, o.address_2].map(tidy).filter(Boolean).join(', '), regular);
    const place = clean([o.city, o.state].map(tidy).filter(Boolean).join(', '), regular);
    const pin = tidy(o.postcode);
    const phone = labelPhone(o.phone);
    type Row = { text: string; font: PDFFont; size: number; gap: number };
    let rows: Row[] = [];
    for (let k = 1; k >= 0.5; k -= 0.04) {
      const block = (text: string, font: PDFFont, size: number, before = 0): Row[] =>
        wrap(text, W, (s) => measure(s, font, size)).map((t, i) => ({ text: t, font, size, gap: (size * 1.2) / MM + (i === 0 ? before : 0) }));
      rows = [
        ...block(name, bold, 17 * k, 0.5),
        ...block(street, regular, 13 * k, 0.5),
        ...block(place, regular, 13 * k),
        ...(pin ? block(`PIN ${pin}`, bold, 15 * k, 1) : []),
        ...(phone ? block(`Phone ${phone}`, bold, 13 * k, 0.5) : []),
      ];
      if (top + rows.reduce((s, r) => s + r.gap, 0) <= bottom) break;
    }
    await put(page, 'Deliver to', 5, top, regular, 9);
    let y = top;
    for (const r of rows) {
      y += r.gap;
      await put(page, r.text, 5, y, r.font, r.size);
    }

    // Order details on the right.
    const X = 103;
    const RW = 42 * MM;
    line(100, 48, 100, 96, 0.6);
    let ry = top;
    const field = async (label: string, value: string, size: number, maxLines = 2) => {
      await put(page, label, X, ry, regular, 8);
      for (const t of wrap(clean(value, bold), RW, (s) => measure(s, bold, size)).slice(0, maxLines)) {
        ry += (size * 1.15) / MM;
        await put(page, t, X, ry, bold, size);
      }
      ry += 5;
    };
    const placed = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(new Date(o.placed_at));
    await field(`Order placed ${placed}`, o.number.replace(/^#/, ''), 14);
    if (o.payment_status === 'cod') await field('Cash on delivery', `Collect Rs ${Math.round(o.total).toLocaleString('en-IN')}`, 12);
    else if (o.payment_status === 'paid') await field('Payment', 'Prepaid', 10);
    if (o.awb) await field(o.courier ?? 'Tracking number', o.awb, 10);
    if (o.items.length) {
      await put(page, 'Contents', X, ry, regular, 8);
      // One SKU to a line; too many and they run on, then shrink, each quantity staying with its SKU.
      const each = o.items.map((i) => `${i.quantity} × ${tidy(i.sku)}`);
      const runOn = [o.items.map((i) => `${i.quantity}×${tidy(i.sku)}`).join(', ')];
      let size = 10;
      let step = 0;
      let room = 0;
      let lines: string[] = [];
      for (const [texts, pt] of [[each, 10], [runOn, 10], [runOn, 9], [runOn, 8], [runOn, 7]] as const) {
        size = pt;
        step = (size * 1.2) / MM;
        room = Math.max(1, Math.floor((bottom - ry) / step));
        lines = texts.flatMap((t) => wrap(clean(t, bold), RW, (s) => measure(s, bold, size)));
        if (lines.length <= room) break;
      }
      const shown = lines.length > room ? [...lines.slice(0, room - 1), 'and more'] : lines;
      for (const t of shown) {
        ry += step;
        await put(page, t, X, ry, bold, size);
      }
    }
  }
}
