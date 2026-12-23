// Pictures for Google picture ads: one upload is cut (centre crop) into the shapes Google needs,
// and a small preview is kept with the ad.
import { GOOGLE_IMAGE_SIZES, type GoogleImageKind } from '../../shared/google-tests.ts';

async function load(src: Blob): Promise<ImageBitmap> {
  return createImageBitmap(src);
}

function draw(img: ImageBitmap, w: number, h: number) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  // Cover: fill the frame, cut the overflow evenly from both sides.
  const scale = Math.max(w / img.width, h / img.height);
  const dw = img.width * scale;
  const dh = img.height * scale;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  return canvas;
}

const toBlob = (c: HTMLCanvasElement) => new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("The picture couldn't be prepared."))), 'image/jpeg', 0.88));

/** The picture in one of Google's shapes, as a JPEG under Google's 5 MB limit. */
export async function cutFor(src: Blob, kind: GoogleImageKind) {
  const img = await load(src);
  const [w, h] = GOOGLE_IMAGE_SIZES[kind];
  return toBlob(draw(img, w, h));
}

/** A small preview to keep with the ad (data URL). */
export async function preview(src: Blob, w = 360, h = 360) {
  const img = await load(src);
  return draw(img, w, h).toDataURL('image/jpeg', 0.7);
}

/** Smaller than Google's minimum (600 × 314 wide, 300 × 300 square)? */
export async function tooSmall(src: Blob) {
  const img = await load(src);
  return img.width < 600 || img.height < 314;
}
