// Turns the colour seal into a pure black shape for thermal printers: node scripts/trace-seal.mjs
// Red can't be printed in one colour, so the scalloped edge becomes black and the red inside becomes white.
import fs from 'node:fs';
import upng from '@pdf-lib/upng';
const UPNG = upng.default ?? upng;

const file = fs.readFileSync(new URL('../src/assets/kj-seal.png', import.meta.url));
const img = UPNG.decode(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
const px = new Uint8Array(UPNG.toRGBA8(img)[0]);
const { width: W, height: H } = img;

// The white ring just inside the scalloped edge is where "red is black" switches to "red is white".
const C = { x: 250, y: 253 };
const RING = 199;
const P = 4; // white margin, so every outline closes
const w = W + 2 * P;
const h = H + 2 * P;
let g = new Float64Array(w * h).fill(255);
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const inside = Math.hypot(x - C.x, y - C.y) < RING;
    const v = inside ? px[i] : Math.min(px[i + 1], px[i + 2]);
    g[(y + P) * w + x + P] = 255 + ((v - 255) * px[i + 3]) / 255;
  }
// A light blur evens out the jagged edges of the small original.
const K = [0.2, 0.6, 0.2];
for (const d of [1, w]) g = g.map((v, i) => (i < w || i >= w * (h - 1) ? v : K[0] * g[i - d] + K[1] * v + K[2] * g[i + d]));

// Marching squares: black stays on the left of every edge, so holes run the other way round.
const T = 128.3717; // never equal to a pixel, which would break an outline
const next = new Map();
const key = (p) => p.map((n) => n.toFixed(6)).join();
for (let y = 0; y < h - 1; y++)
  for (let x = 0; x < w - 1; x++) {
    const q = [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]];
    const v = q.map(([a, b]) => g[b * w + a]);
    const cuts = [];
    for (let e = 0; e < 4; e++) {
      const [a, b] = [v[e], v[(e + 1) % 4]];
      if (a < T === b < T) continue;
      // Always measured from the same end, so neighbouring squares agree.
      const swap = e > 1;
      const [p0, p1, v0, v1] = swap ? [q[(e + 1) % 4], q[e], b, a] : [q[e], q[(e + 1) % 4], a, b];
      const t = (T - v0) / (v1 - v0);
      cuts.push({ p: [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t], leaves: a < T });
    }
    for (let i = 0; i < cuts.length; i++) {
      const c = cuts[i];
      if (c.leaves) next.set(key(c.p), { p: c.p, to: cuts[(i + 1) % cuts.length].p });
    }
  }
const loops = [];
while (next.size) {
  let [k, n] = next.entries().next().value;
  const loop = [];
  while (n) {
    loop.push(n.p);
    next.delete(k);
    k = key(n.to);
    n = next.get(k);
  }
  loops.push(loop);
}
const area = (l) => Math.abs(l.reduce((s, [x, y], i) => s + x * l[(i + 1) % l.length][1] - l[(i + 1) % l.length][0] * y, 0) / 2);
const simplify = (pts, eps) => {
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0], pts.at(-1)];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  let far = 0;
  let at = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = pts[i];
    const d = len ? Math.abs((b[0] - a[0]) * (a[1] - y) - (a[0] - x) * (b[1] - a[1])) / len : Math.hypot(x - a[0], y - a[1]);
    if (d > far) [far, at] = [d, i];
  }
  return far > eps ? [...simplify(pts.slice(0, at + 1), eps).slice(0, -1), ...simplify(pts.slice(at), eps)] : [a, b];
};
const MIN = 14; // specks smaller than this (in original pixels) are dirt
const kept = loops.filter((l) => area(l) >= MIN);
const f = (n) => String(+(n - P + 0.5).toFixed(1));
const d = kept.map((l) => `M${simplify([...l, l[0]], 0.15).slice(0, -1).map(([x, y]) => `${f(x)} ${f(y)}`).join('L')}Z`).join('');
fs.writeFileSync(
  new URL('../shared/seal-path.ts', import.meta.url),
  `// Made by scripts/trace-seal.mjs from src/assets/kj-seal.png. Don't edit by hand.\n/** The company seal as one black shape (SVG path), in a ${W} × ${H} box. */\nexport const SEAL_SIZE = ${W};\nexport const SEAL_PATH =\n  '${d}';\n`,
);
console.log(`${kept.length} outlines (${loops.length - kept.length} specks dropped), ${(d.length / 1024).toFixed(0)} KB`);
