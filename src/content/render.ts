// Draws content-studio slides in Kochin Jerky's own art style: black pouches, Bebas Neue capitals,
// the red notched ribbon, claw marks, the bull seal and moody food photos. The same drawing is the
// preview in the editor and the JPG that gets posted, so what the owner sees is what goes out.
import '@fontsource/bebas-neue/400.css';
import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/800.css';
import { SIZE, type Format, type Slide, type Tone } from '../../shared/content.ts';

// The shop's palette (read from kochinjerkycompany.com).
const INK = '#0a0a0a';
const RED = '#b9121b';
const EMBER = '#8a0a14';
const AMBER = '#f8bf80';
const WHITE = '#ffffff';
const DISPLAY = '"Bebas Neue", Impact, sans-serif';
const COND = '"Barlow Condensed", "Arial Narrow", sans-serif';

type Ctx = CanvasRenderingContext2D;
interface Box {
  l: number;
  t: number;
  r: number;
  b: number;
  W: number;
  H: number;
}
/** A pack shot with its background removed and trimmed. ribbon: the store's red ribbon is baked into the picture. */
export interface Cut {
  img: HTMLCanvasElement;
  ribbon: boolean;
  /** With a baked-in ribbon: the pouch alone, cropped off the ribbon. */
  pouch?: HTMLCanvasElement;
}
export interface Art {
  pack: Cut | null;
  photo: HTMLImageElement | null;
  logo: Cut | null;
  price: number | null;
  index: number;
  count: number;
}

export async function fontsReady() {
  await Promise.all([document.fonts.load(`100px "Bebas Neue"`), document.fonts.load(`800 40px "Barlow Condensed"`), document.fonts.load(`600 40px "Barlow Condensed"`)]);
}

// ---------- images ----------

const images = new Map<string, Promise<HTMLImageElement>>();
export function loadImage(url: string): Promise<HTMLImageElement> {
  let p = images.get(url);
  if (!p) {
    p = new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Couldn't load ${url}`));
      img.src = url;
    });
    images.set(url, p);
    p.catch(() => images.delete(url));
  }
  return p;
}

const canvas = (w: number, h: number) => Object.assign(document.createElement('canvas'), { width: w, height: h });

/** Removes a plain white background (flood fill from the edges), notes a baked-in ribbon, trims. */
export function cutout(img: HTMLImageElement): Cut {
  const scale = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const c = canvas(w, h);
  const x = c.getContext('2d', { willReadFrequently: true })!;
  x.drawImage(img, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h);
  const px = d.data;
  const alpha = (i: number) => px[i * 4 + 3];
  const white = (i: number) => px[i * 4] > 226 && px[i * 4 + 1] > 226 && px[i * 4 + 2] > 226 && alpha(i) > 0;
  const corners = [0, w - 1, (h - 1) * w, h * w - 1];
  if (corners.some((i) => alpha(i) > 200) && corners.filter(white).length >= 3) {
    const seen = new Uint8Array(w * h);
    const q = new Int32Array(w * h);
    let head = 0;
    let tail = 0;
    const push = (i: number) => {
      if (seen[i]) return;
      seen[i] = 1;
      if (white(i)) q[tail++] = i;
    };
    for (let i = 0; i < w; i++) {
      push(i);
      push((h - 1) * w + i);
    }
    for (let j = 0; j < h; j++) {
      push(j * w);
      push(j * w + w - 1);
    }
    while (head < tail) {
      const i = q[head++];
      px[i * 4 + 3] = 0;
      const col = i % w;
      if (col > 0) push(i - 1);
      if (col < w - 1) push(i + 1);
      if (i >= w) push(i - w);
      if (i < w * (h - 1)) push(i + w);
    }
    // Soften the light fringe left around the edge, so no white halo shows on black.
    for (let i = 0; i < w * h; i++) {
      if (!alpha(i)) continue;
      const col = i % w;
      const nextToClear = (col > 0 && !alpha(i - 1)) || (col < w - 1 && !alpha(i + 1)) || (i >= w && !alpha(i - w)) || (i < w * (h - 1) && !alpha(i + w));
      if (nextToClear && px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2] > 560) px[i * 4 + 3] = 70;
    }
    x.putImageData(d, 0, 0);
  }
  // The store's hero shots carry a red ribbon out to both sides: in each row, the first solid
  // pixel in from either edge (within the outer fifth) is red.
  const reddish = (i: number) => px[i * 4] > 150 && px[i * 4 + 1] < 130 && px[i * 4 + 2] < 110;
  const edge = Math.round(w * 0.2);
  let left = 0;
  let right = 0;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < edge; i++) if (alpha(j * w + i) > 200) { if (reddish(j * w + i)) left++; break; }
    for (let i = w - 1; i >= w - edge; i--) if (alpha(j * w + i) > 200) { if (reddish(j * w + i)) right++; break; }
  }
  const ribbon = left > h * 0.08 && right > h * 0.08;
  // Trim to what's left.
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++)
      if (px[(j * w + i) * 4 + 3] > 16) {
        if (i < minX) minX = i;
        if (i > maxX) maxX = i;
        if (j < minY) minY = j;
        if (j > maxY) maxY = j;
      }
  if (maxX < 0) return { img: c, ribbon };
  const out = canvas(maxX - minX + 1, maxY - minY + 1);
  out.getContext('2d')!.drawImage(c, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  if (!ribbon) return { img: out, ribbon };
  // The pouch alone, for standing it in a photo: the columns it fills top to bottom (the ribbon
  // only covers a band across the middle, and sits behind the pouch).
  const tall = (maxY - minY + 1) * 0.82;
  let p0 = -1;
  let p1 = -1;
  for (let i = minX; i <= maxX; i++) {
    let n = 0;
    for (let j = minY; j <= maxY; j++) if (px[(j * w + i) * 4 + 3] > 16) n++;
    if (n > tall) {
      if (p0 < 0) p0 = i;
      p1 = i;
    }
  }
  if (p0 < 0 || p1 - p0 < (maxX - minX) * 0.2) return { img: out, ribbon };
  const pouch = canvas(p1 - p0 + 1, maxY - minY + 1);
  pouch.getContext('2d')!.drawImage(c, p0, minY, pouch.width, pouch.height, 0, 0, pouch.width, pouch.height);
  return { img: out, ribbon, pouch };
}

const cuts = new Map<string, Promise<Cut>>();
export function loadCut(url: string): Promise<Cut> {
  let p = cuts.get(url);
  if (!p) {
    p = loadImage(url).then(cutout);
    cuts.set(url, p);
    p.catch(() => cuts.delete(url));
  }
  return p;
}

// ---------- drawing helpers ----------

const ink = (tone: Tone) => (tone === 'white' ? INK : WHITE);
const subInk = (tone: Tone) => (tone === 'black' ? AMBER : tone === 'red' ? WHITE : RED);

function ground(x: Ctx, b: Box, tone: Tone) {
  x.fillStyle = tone === 'red' ? RED : tone === 'white' ? WHITE : INK;
  x.fillRect(0, 0, b.W, b.H);
  if (tone === 'white') return;
  // A soft fall-off to the corners, like the studio shots on black.
  const g = x.createRadialGradient(b.W / 2, b.H * 0.45, b.W * 0.25, b.W / 2, b.H * 0.45, b.H * 0.85);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, tone === 'red' ? 'rgba(60,0,4,0.45)' : 'rgba(0,0,0,0.6)');
  x.fillStyle = g;
  x.fillRect(0, 0, b.W, b.H);
}

const font = (size: number, family = DISPLAY, weight = 400) => `${weight} ${Math.round(size)}px ${family}`;

/** Splits text into lines that fit maxW at the given font. Explicit new lines are kept. */
function wrap(x: Ctx, text: string, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    let line = '';
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (line && x.measureText(next).width > maxW) {
        out.push(line);
        line = w;
      } else line = next;
    }
    if (line) out.push(line);
  }
  return out;
}

/** The largest size (down to min) at which the text wraps into maxLines within maxW. */
function fit(x: Ctx, text: string, maxW: number, maxLines: number, max: number, min: number, family = DISPLAY, weight = 400) {
  for (let s = max; s >= min; s -= 4) {
    x.font = font(s, family, weight);
    const lines = wrap(x, text, maxW);
    if (lines.length <= maxLines && lines.every((l) => x.measureText(l).width <= maxW)) return { size: s, lines };
  }
  x.font = font(min, family, weight);
  return { size: min, lines: wrap(x, text, maxW).slice(0, maxLines) };
}

interface TextOpts {
  x: number;
  y: number; // top
  w: number;
  max: number;
  min?: number;
  lines: number;
  color: string;
  align?: 'left' | 'center';
  family?: string;
  weight?: number;
  lead?: number;
}
/** Draws a block of text from its top edge; returns its height. */
function block(x: Ctx, text: string, o: TextOpts): number {
  const t = (o.family ?? DISPLAY) === DISPLAY ? text.toUpperCase() : text;
  if (!t.trim()) return 0;
  const { size, lines } = fit(x, t, o.w, o.lines, o.max, o.min ?? Math.round(o.max * 0.45), o.family, o.weight);
  const lead = size * (o.lead ?? ((o.family ?? DISPLAY) === DISPLAY ? 0.9 : 1.12));
  x.font = font(size, o.family, o.weight);
  x.fillStyle = o.color;
  x.textAlign = o.align ?? 'left';
  const ax = o.align === 'center' ? o.x + o.w / 2 : o.x;
  lines.forEach((l, i) => x.fillText(l, ax, o.y + size * 0.86 + i * lead));
  x.textAlign = 'left';
  return size * 0.86 + (lines.length - 1) * lead + size * 0.14;
}
const measureBlock = (x: Ctx, text: string, o: TextOpts) => {
  x.save();
  x.globalAlpha = 0;
  const h = block(x, text, o);
  x.restore();
  return h;
};

function drawFit(x: Ctx, img: CanvasImageSource & { width: number; height: number }, cx: number, cy: number, maxW: number, maxH: number, rot = 0, shadow = 0.5) {
  const s = Math.min(maxW / img.width, maxH / img.height);
  const w = img.width * s;
  const h = img.height * s;
  x.save();
  x.translate(cx, cy);
  x.rotate(rot);
  if (shadow) {
    x.shadowColor = `rgba(0,0,0,${shadow})`;
    x.shadowBlur = 48;
    x.shadowOffsetY = 24;
  }
  x.drawImage(img, -w / 2, -h / 2, w, h);
  x.restore();
  return { w, h };
}

function cover(x: Ctx, img: HTMLImageElement, b: Box) {
  const s = Math.max(b.W / img.naturalWidth, b.H / img.naturalHeight);
  const w = img.naturalWidth * s;
  const h = img.naturalHeight * s;
  x.drawImage(img, (b.W - w) / 2, (b.H - h) / 2, w, h);
}

/** The red band with notched ends from the shop's product shots. */
function ribbon(x: Ctx, y: number, h: number, W: number, color: string) {
  const d = h * 0.42;
  x.fillStyle = color;
  x.beginPath();
  x.moveTo(0, y);
  x.lineTo(W, y);
  x.lineTo(W - d, y + h / 2);
  x.lineTo(W, y + h);
  x.lineTo(0, y + h);
  x.lineTo(d, y + h / 2);
  x.closePath();
  x.fill();
}

/** Tapered claw marks, as on the Ghost Jerky pack. */
function claws(x: Ctx, b: Box, color: string) {
  const p0 = { x: b.W * 0.95, y: b.H * 0.08 };
  const p1 = { x: b.W * 0.1, y: b.H * 0.66 };
  const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  const nx = -(p1.y - p0.y) / len;
  const ny = (p1.x - p0.x) / len;
  [-1.5, -0.5, 0.5, 1.5].forEach((k, n) => {
    const off = k * b.W * 0.085;
    const a = { x: p0.x + nx * off + (n % 2) * 30, y: p0.y + ny * off };
    const c = { x: p1.x + nx * off - (n % 2) * 40, y: p1.y + ny * off };
    const ctrl = { x: (a.x + c.x) / 2 + nx * 60, y: (a.y + c.y) / 2 + ny * 60 };
    const left: [number, number][] = [];
    const right: [number, number][] = [];
    for (let i = 0; i <= 28; i++) {
      const t = i / 28;
      const px = (1 - t) ** 2 * a.x + 2 * (1 - t) * t * ctrl.x + t * t * c.x;
      const py = (1 - t) ** 2 * a.y + 2 * (1 - t) * t * ctrl.y + t * t * c.y;
      const wdt = Math.sin(Math.PI * Math.pow(t, 0.8)) * b.W * 0.032;
      left.push([px + nx * wdt, py + ny * wdt]);
      right.push([px - nx * wdt, py - ny * wdt]);
    }
    x.fillStyle = n % 2 ? EMBER : color;
    x.beginPath();
    left.forEach(([px, py], i) => (i ? x.lineTo(px, py) : x.moveTo(px, py)));
    right.reverse().forEach(([px, py]) => x.lineTo(px, py));
    x.closePath();
    x.fill();
  });
}

/** The round seal: the real logo when the library has it, otherwise a drawn stand-in. */
function seal(x: Ctx, art: Art, cx: number, cy: number, size: number) {
  if (art.logo) {
    drawFit(x, art.logo.img, cx, cy, size, size, 0, 0.35);
    return;
  }
  const teeth = 30;
  x.fillStyle = RED;
  x.beginPath();
  for (let i = 0; i <= teeth * 2; i++) {
    const r = i % 2 ? size * 0.47 : size * 0.5;
    const a = (i / (teeth * 2)) * Math.PI * 2;
    x.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  x.fill();
  x.fillStyle = INK;
  x.beginPath();
  x.arc(cx, cy, size * 0.4, 0, Math.PI * 2);
  x.fill();
  x.fillStyle = WHITE;
  x.font = font(size * 0.34);
  x.textAlign = 'center';
  x.fillText('KJ', cx, cy + size * 0.12);
  x.textAlign = 'left';
}

function price(x: Ctx, art: Art, s: Slide, px: number, baseline: number, color: string) {
  if (!s.show_price || art.price == null) return;
  x.fillStyle = color;
  x.font = font(64, COND, 600);
  x.fillText('₹', px, baseline - 6);
  const w = x.measureText('₹').width;
  x.font = font(120);
  x.fillText(String(Math.round(art.price)), px + w + 4, baseline);
}

/** Small marks every slide carries: the name, and the slide count on carousels. */
function marks(x: Ctx, b: Box, s: Slide, art: Art, withName: boolean) {
  const color = s.layout === 'photo' || s.layout === 'seal' ? WHITE : ink(s.tone);
  const y = b.b + (b.H - b.b) * 0.55;
  x.save();
  x.globalAlpha = 0.72;
  x.fillStyle = color;
  x.font = font(28, COND, 800);
  if ('letterSpacing' in x) (x as Ctx & { letterSpacing: string }).letterSpacing = '3px';
  if (withName) x.fillText('KOCHIN JERKY CO.', b.l, y);
  if (art.count > 1) {
    x.textAlign = 'right';
    x.fillText(`${art.index + 1}/${art.count}`, b.r, y);
  }
  x.restore();
}

// ---------- layouts ----------

type LayoutFn = (x: Ctx, s: Slide, b: Box, art: Art) => void;

const LAYOUT_FNS: Record<Slide['layout'], LayoutFn> = {
  ribbon(x, s, b, art) {
    ground(x, b, s.tone);
    const h = b.b - b.t;
    const mid = b.t + h * 0.6;
    const band = b.H * 0.2;
    if (!art.pack?.ribbon) ribbon(x, mid - band / 2, band, b.W, s.tone === 'red' ? INK : RED);
    if (art.pack?.ribbon) drawFit(x, art.pack.img, b.W / 2, mid + h * 0.02, b.W, h * 0.56, 0, 0.45);
    else if (art.pack) drawFit(x, art.pack.img, b.W / 2, mid, b.W * 0.6, h * 0.58);
    const hh = block(x, s.headline, { x: b.l, y: b.t, w: b.r - b.l, max: 148, lines: 2, color: ink(s.tone) });
    block(x, s.sub, { x: b.l, y: b.t + hh + 16, w: b.r - b.l, max: 46, min: 34, lines: 1, color: subInk(s.tone), family: COND, weight: 800 });
    price(x, art, s, b.l, b.b, ink(s.tone));
    seal(x, art, b.r - 75, b.b - 75, 150);
  },

  stack(x, s, b, art) {
    ground(x, b, s.tone);
    const w = b.r - b.l;
    const text = s.headline.toUpperCase().trim() || 'KOCHIN JERKY';
    let lines = text.split('\n').filter(Boolean);
    if (lines.length === 1) {
      const words = lines[0].split(/\s+/);
      const n = words.length >= 5 ? 3 : words.length >= 2 ? 2 : 1;
      const per = Math.ceil(words.length / n);
      lines = Array.from({ length: n }, (_, i) => words.slice(i * per, (i + 1) * per).join(' ')).filter(Boolean);
    }
    lines = lines.slice(0, 4);
    const sizes = lines.map((l) => {
      x.font = font(100);
      return Math.min(330, (w / Math.max(1, x.measureText(l).width)) * 100);
    });
    const room = (b.b - b.t) * (art.pack ? 0.62 : 0.8);
    const total = sizes.reduce((a, z) => a + z * 0.9, 0);
    const k = total > room ? room / total : 1;
    let y = b.t;
    x.fillStyle = s.tone === 'red' ? INK : s.tone === 'white' ? INK : WHITE;
    lines.forEach((l, i) => {
      const size = sizes[i] * k;
      x.font = font(size);
      x.fillText(l, b.l, y + size * 0.86);
      y += size * 0.9;
    });
    block(x, s.sub, { x: b.l, y: y + 20, w: art.pack ? w * 0.55 : w, max: 48, min: 34, lines: 2, color: subInk(s.tone), family: COND, weight: 800, lead: 1.05 });
    if (art.pack) {
      const ph = (b.b - b.t) * 0.5;
      drawFit(x, art.pack.img, b.r - b.W * 0.2, b.b - ph * 0.42, b.W * 0.52, ph, -0.12);
    }
  },

  photo(x, s, b, art) {
    if (art.photo) {
      cover(x, art.photo, b);
      const g = x.createLinearGradient(0, b.H * 0.3, 0, b.H);
      g.addColorStop(0, 'rgba(10,10,10,0)');
      g.addColorStop(1, 'rgba(10,10,10,0.94)');
      x.fillStyle = g;
      x.fillRect(0, 0, b.W, b.H);
    } else ground(x, b, 'black');
    const w = b.r - b.l;
    const subH = s.sub ? measureBlock(x, s.sub, { x: b.l, y: 0, w, max: 46, min: 34, lines: 2, color: AMBER, family: COND, weight: 800, lead: 1.05 }) + 18 : 0;
    const hh = measureBlock(x, s.headline, { x: b.l, y: 0, w, max: 140, lines: 3, color: WHITE });
    block(x, s.headline, { x: b.l, y: b.b - subH - hh, w, max: 140, lines: 3, color: WHITE });
    block(x, s.sub, { x: b.l, y: b.b - subH + 18, w, max: 46, min: 34, lines: 2, color: AMBER, family: COND, weight: 800, lead: 1.05 });
    seal(x, art, b.r - 66, b.t + 66, 132);
  },

  /** A made scene (an empty backdrop) with the real pack standing in it, headline on top. */
  scene(x, s, b, art) {
    if (art.photo) {
      cover(x, art.photo, b);
      // Calm the top third for the headline.
      const g = x.createLinearGradient(0, 0, 0, b.H * 0.5);
      g.addColorStop(0, 'rgba(10,10,10,0.82)');
      g.addColorStop(1, 'rgba(10,10,10,0)');
      x.fillStyle = g;
      x.fillRect(0, 0, b.W, b.H * 0.5);
    } else ground(x, b, 'black');
    const w = b.r - b.l;
    const hh = block(x, s.headline, { x: b.l, y: b.t, w, max: 140, lines: 3, color: WHITE });
    block(x, s.sub, { x: b.l, y: b.t + hh + 16, w, max: 46, min: 34, lines: 2, color: AMBER, family: COND, weight: 800, lead: 1.05 });
    if (art.pack) {
      const h = b.b - b.t;
      const img = art.pack.pouch ?? art.pack.img;
      const k = Math.min((b.W * 0.6) / img.width, (h * 0.5) / img.height);
      const pw = img.width * k;
      const ph = img.height * k;
      const cx = b.W / 2;
      const base = b.b - h * 0.05; // where the pack stands on the surface
      // A soft contact shadow, so the pack sits in the scene instead of floating on it.
      x.save();
      x.translate(cx, base);
      x.scale(1, 0.14);
      const sh = x.createRadialGradient(0, 0, 0, 0, 0, pw * 0.65);
      sh.addColorStop(0, 'rgba(0,0,0,0.6)');
      sh.addColorStop(1, 'rgba(0,0,0,0)');
      x.fillStyle = sh;
      x.beginPath();
      x.arc(0, 0, pw * 0.65, 0, Math.PI * 2);
      x.fill();
      x.restore();
      drawFit(x, img, cx, base - ph / 2, pw, ph, 0, 0.4);
    }
  },

  heat(x, s, b, art) {
    ground(x, b, s.tone === 'white' ? 'black' : s.tone);
    claws(x, b, s.tone === 'red' ? INK : RED);
    const h = b.b - b.t;
    if (art.pack) drawFit(x, art.pack.img, b.W / 2, b.t + h * 0.5, b.W * 0.56, h * 0.48);
    block(x, s.headline, { x: b.l, y: b.t, w: b.r - b.l, max: 128, lines: 2, color: WHITE });
    // The meter: five slanted bars.
    const level = Math.max(0, Math.min(5, s.heat ?? 0));
    const y = b.b - 64;
    x.fillStyle = WHITE;
    x.font = font(72);
    x.fillText('HEAT', b.l, y + 56);
    const x0 = b.l + x.measureText('HEAT').width + 28;
    const bw = (b.r - x0 - 4 * 14 - 18) / 5;
    for (let i = 0; i < 5; i++) {
      const bx = x0 + i * (bw + 14);
      x.beginPath();
      x.moveTo(bx + 18, y);
      x.lineTo(bx + bw + 18, y);
      x.lineTo(bx + bw, y + 58);
      x.lineTo(bx, y + 58);
      x.closePath();
      if (i < level) {
        x.fillStyle = s.tone === 'red' ? INK : RED;
        x.fill();
      } else {
        x.strokeStyle = 'rgba(255,255,255,0.4)';
        x.lineWidth = 3;
        x.stroke();
      }
    }
    block(x, s.sub, { x: b.l, y: y - 76, w: b.r - b.l, max: 46, min: 32, lines: 1, color: s.tone === 'red' ? WHITE : AMBER, family: COND, weight: 800 });
  },

  facts(x, s, b, art) {
    const tone = s.tone;
    ground(x, b, tone);
    const textW = art.pack ? b.W * 0.56 : b.r - b.l;
    if (art.pack) drawFit(x, art.pack.img, b.W * 0.8, b.b - (b.b - b.t) * 0.32, b.W * 0.48, (b.b - b.t) * 0.62, 0.08, tone === 'white' ? 0.22 : 0.5);
    const hh = block(x, s.headline, { x: b.l, y: b.t, w: b.r - b.l, max: 124, lines: 2, color: ink(tone) });
    const rows = s.body
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 4)
      .map((l) => {
        const [v, ...rest] = l.includes('|') ? l.split('|') : l.split(/\s+/);
        return { value: v.trim(), label: rest.join(l.includes('|') ? '|' : ' ').trim() };
      });
    if (!rows.length) return;
    const top = b.t + hh + 56;
    const rowH = Math.min(200, (b.b - top) / rows.length);
    const valueColor = tone === 'red' ? WHITE : RED;
    rows.forEach((r, i) => {
      const y = top + i * rowH;
      block(x, r.value, { x: b.l, y, w: textW, max: rowH * 0.56, min: 40, lines: 1, color: valueColor });
      block(x, r.label, { x: b.l, y: y + rowH * 0.56, w: textW, max: 38, min: 26, lines: 1, color: ink(tone), family: COND, weight: 600 });
      if (i < rows.length - 1) {
        x.fillStyle = tone === 'white' ? 'rgba(10,10,10,0.14)' : 'rgba(255,255,255,0.18)';
        x.fillRect(b.l, y + rowH - 14, textW, 2);
      }
    });
  },

  quote(x, s, b, art) {
    ground(x, b, s.tone);
    const accent = s.tone === 'red' ? INK : RED;
    x.fillStyle = accent;
    x.fillRect(b.l, b.t, 120, 12);
    const w = b.r - b.l;
    const qh = block(x, s.body || s.headline, { x: b.l, y: b.t + 56, w, max: 124, min: 52, lines: 6, color: ink(s.tone), family: COND, weight: 800, lead: 1.08 });
    if (s.body) {
      const ny = b.t + 56 + qh + 48;
      block(x, s.headline, { x: b.l, y: ny, w: w * 0.62, max: 66, min: 44, lines: 1, color: accent });
      block(x, s.sub, { x: b.l, y: ny + 76, w: w * 0.6, max: 36, min: 26, lines: 2, color: s.tone === 'white' ? '#525252' : 'rgba(255,255,255,0.72)', family: COND, weight: 600 });
    }
    if (art.pack) drawFit(x, art.pack.img, b.r - b.W * 0.14, b.b - (b.b - b.t) * 0.17, b.W * 0.34, (b.b - b.t) * 0.36, 0.1);
  },

  offer(x, s, b, art) {
    ground(x, b, s.tone === 'white' ? 'red' : s.tone);
    const w = b.r - b.l;
    const hh = block(x, s.headline, { x: b.l, y: b.t, w, max: 160, lines: 2, color: s.tone === 'black' ? WHITE : INK });
    const sh = block(x, s.sub, { x: b.l, y: b.t + hh + 16, w, max: 46, min: 32, lines: 2, color: s.tone === 'black' ? AMBER : WHITE, family: COND, weight: 800, lead: 1.05 });
    // The ticket stub, with its notches and perforation.
    const tw = b.W * 0.8;
    const th = Math.min(250, (b.b - b.t) * 0.2);
    const t = canvas(Math.ceil(tw), Math.ceil(th));
    const tx = t.getContext('2d')!;
    tx.fillStyle = s.tone === 'black' ? RED : WHITE;
    tx.beginPath();
    tx.roundRect(0, 0, tw, th, 18);
    tx.fill();
    tx.globalCompositeOperation = 'destination-out';
    for (const cx of [0, tw]) {
      tx.beginPath();
      tx.arc(cx, th / 2, 30, 0, Math.PI * 2);
      tx.fill();
    }
    tx.globalCompositeOperation = 'source-over';
    const stub = tw * 0.28;
    tx.strokeStyle = s.tone === 'black' ? 'rgba(255,255,255,0.5)' : 'rgba(10,10,10,0.35)';
    tx.lineWidth = 4;
    tx.setLineDash([12, 12]);
    tx.beginPath();
    tx.moveTo(stub, 16);
    tx.lineTo(stub, th - 16);
    tx.stroke();
    const tInk = s.tone === 'black' ? WHITE : INK;
    tx.globalAlpha = 0.65;
    tx.fillStyle = tInk;
    tx.font = font(th * 0.26);
    tx.textAlign = 'center';
    tx.fillText('CODE', stub / 2, th / 2 + th * 0.09);
    tx.globalAlpha = 1;
    const code = (s.code || 'CODE').toUpperCase();
    const { size } = fit(tx, code, tw - stub - 70, 1, th * 0.7, 40);
    tx.font = font(size);
    tx.fillText(code, stub + (tw - stub) / 2, th / 2 + size * 0.34);
    const cy = b.t + hh + sh + 60 + th / 2 + 20;
    x.save();
    x.translate(b.W / 2, cy);
    x.rotate(-0.04);
    x.shadowColor = 'rgba(0,0,0,0.3)';
    x.shadowBlur = 30;
    x.shadowOffsetY = 14;
    x.drawImage(t, -tw / 2, -th / 2);
    x.restore();
    if (art.pack) {
      const top = cy + th / 2 + 30;
      drawFit(x, art.pack.img, b.W / 2, top + (b.b - top) / 2, b.W * 0.6, b.b - top, 0.05);
    }
  },

  seal(x, s, b, art) {
    if (art.photo) {
      cover(x, art.photo, b);
      x.fillStyle = 'rgba(10,10,10,0.6)';
      x.fillRect(0, 0, b.W, b.H);
    } else ground(x, b, s.tone);
    const h = b.b - b.t;
    const size = Math.min(b.W * 0.56, h * 0.46);
    const cy = b.t + h * 0.34;
    seal(x, art, b.W / 2, cy, size);
    const color = art.photo ? WHITE : ink(s.tone);
    const hh = block(x, s.headline, { x: b.l, y: cy + size / 2 + 56, w: b.r - b.l, max: 128, lines: 2, color, align: 'center' });
    block(x, s.sub, { x: b.l, y: cy + size / 2 + 56 + hh + 16, w: b.r - b.l, max: 44, min: 32, lines: 2, color: art.photo ? AMBER : subInk(s.tone), family: COND, weight: 800, align: 'center', lead: 1.05 });
  },
};

const box = (format: Format): Box => {
  const { w, h } = SIZE[format];
  // Stories keep clear of Instagram's own bars at the top and bottom.
  return format === 'story' ? { l: 80, r: w - 80, t: 250, b: h - 340, W: w, H: h } : { l: 80, r: w - 80, t: 80, b: h - 96, W: w, H: h };
};

/** Draws one slide at full size onto the canvas. */
export function drawSlide(c: HTMLCanvasElement, s: Slide, format: Format, art: Art) {
  const { w, h } = SIZE[format];
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  const x = c.getContext('2d')!;
  x.save();
  x.clearRect(0, 0, w, h);
  x.textBaseline = 'alphabetic';
  const b = box(format);
  LAYOUT_FNS[s.layout](x, s, b, art);
  marks(x, b, s, art, !['ribbon', 'photo', 'seal'].includes(s.layout));
  x.restore();
}

export const assetUrl = (id: number) => `/api/content/assets/${id}/file`;

/** Loads the pictures a slide uses. Missing ones are left out rather than failing the slide. */
export async function loadArt(s: Slide, o: { logoId: number | null; price: number | null; index: number; count: number }): Promise<Art> {
  const [pack, photo, logo] = await Promise.all([
    s.pack_id ? loadCut(assetUrl(s.pack_id)).catch(() => null) : null,
    s.photo_id ? loadImage(assetUrl(s.photo_id)).catch(() => null) : null,
    o.logoId ? loadCut(assetUrl(o.logoId)).catch(() => null) : null,
  ]);
  return { pack, photo, logo, price: o.price, index: o.index, count: o.count };
}

/** The slide as a JPG, ready to post. */
export async function renderJpeg(s: Slide, format: Format, art: Art): Promise<Blob> {
  await fontsReady();
  const c = canvas(SIZE[format].w, SIZE[format].h);
  drawSlide(c, s, format, art);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't make the image"))), 'image/jpeg', 0.92));
}
