// Browser port of the removal engine: NCC detection + reverse alpha blend + diffusion fill.
export interface Settings {
  maskSize: number; opacity: number; logoLuma: number; alphaCeiling: number;
  opaqueFill: "auto" | "on" | "off"; fillCoreAbove: number; fillGrow: number;
  gainWhenDrifts: number; trustAutoMarginNcc: number; minNcc: number;
  scanStride: number; refineRadius: number; skipBelowAlpha: number;
  diffusionStrength: number; dilationRadius: number; maxDiffusionPasses: number;
}
export interface Detection { x: number; y: number; size: number; ncc: number; found: boolean }
export interface Img { data: Uint8ClampedArray; width: number; height: number }

export const DEFAULTS: Settings = {
  // 1.00 matches the detected stamp exactly; larger values grow the mask and can
  // leave a dark rim where the reverse blend touches untouched pixels.
  maskSize: 1, opacity: 0, logoLuma: 255, alphaCeiling: 0.99,
  opaqueFill: "auto", fillCoreAbove: 0.75, fillGrow: 1, gainWhenDrifts: 0.62,
  trustAutoMarginNcc: 0.5, minNcc: 0.3, scanStride: 8, refineRadius: 8, skipBelowAlpha: 0.002,
  diffusionStrength: 0.6, dilationRadius: 2, maxDiffusionPasses: 120,
};

const custom = new Map<number, Float32Array>(); // calibrated alpha maps, peak-normalised, keyed by 48 | 96
export function setCustomAlpha(size: number, a: Float32Array | null) {
  if (!a) { custom.delete(size); return; }
  let peak = 0; for (const v of a) if (v > peak) peak = v;
  custom.set(size, peak > 0 ? a.map((v) => v / peak) : a);
}

/** Alpha map of `size` px scaled by `opacity`. Uses a calibrated map if loaded, else a procedural star. */
export function alphaMap(size: number, opacity: number): Float32Array {
  const v = new Float32Array(size * size);
  // Prefer an exact map, then whichever calibrated resolution exists. A 96px
  // calibration is still useful for a 48px stamp (and vice versa).
  const base = custom.get(size) ?? custom.get(96) ?? custom.get(48) ?? null;
  if (base) {                                   // bilinear resample of the calibrated map
    const bs = Math.round(Math.sqrt(base.length));
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const fx = ((x + 0.5) / size) * bs - 0.5, fy = ((y + 0.5) / size) * bs - 0.5;
      const x0 = Math.max(0, Math.floor(fx)), y0 = Math.max(0, Math.floor(fy));
      const x1 = Math.min(bs - 1, x0 + 1), y1 = Math.min(bs - 1, y0 + 1);
      const tx = Math.max(0, fx - x0), ty = Math.max(0, fy - y0);
      const top = base[y0 * bs + x0] * (1 - tx) + base[y0 * bs + x1] * tx;
      const bot = base[y1 * bs + x0] * (1 - tx) + base[y1 * bs + x1] * tx;
      v[y * size + x] = (top * (1 - ty) + bot * ty) * opacity;
    }
    return v;
  }
  const c = (size - 1) / 2, r = size / 2;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const nx = Math.abs((x - c) / r), ny = Math.abs((y - c) / r);
    const d = Math.pow(nx, 2 / 3) + Math.pow(ny, 2 / 3);
    v[y * size + x] = Math.min(1, Math.max(0, (1 - d) * size * 0.35 + 0.5)) * opacity;
  }
  return v;
}

function gray(img: Img): Float32Array {
  const n = img.width * img.height, g = new Float32Array(n), d = img.data;
  for (let i = 0; i < n; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return g;
}

function nccAt(g: Float32Array, w: number, h: number, x: number, y: number, a: Float32Array, s: number): number {
  if (x < 0 || y < 0 || x + s > w || y + s > h) return -1;
  const n = s * s; let sg = 0, sa = 0;
  for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) { sg += g[(y + j) * w + x + i]; sa += a[j * s + i]; }
  const mg = sg / n, ma = sa / n; let num = 0, dg = 0, da = 0;
  for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) {
    const p = g[(y + j) * w + x + i] - mg, q = a[j * s + i] - ma;
    num += p * q; dg += p * p; da += q * q;
  }
  return dg < 1e-3 || da < 1e-6 ? 0 : num / Math.sqrt(dg * da);
}

export function detect(img: Img, st: Settings): Detection {
  const { width: w, height: h } = img, g = gray(img);
  let best: Detection = { x: 0, y: 0, size: 48, ncc: -1, found: false };
  for (const size of [48, 96]) {
    if (size * 3 > Math.min(w, h)) continue;
    const a = alphaMap(size, 1), m = Math.floor((size * 2) / 3);
    const px = w - m - size, py = h - m - size, n0 = nccAt(g, w, h, px, py, a, size);
    if (n0 >= st.trustAutoMarginNcc) return { x: px, y: py, size, ncc: n0, found: true };
    const cand: Detection = { x: px, y: py, size, ncc: n0, found: false };
    const x0 = Math.floor(w * 0.7), y0 = Math.floor(h * 0.7), stride = Math.max(1, st.scanStride);
    for (let y = y0; y + size <= h; y += stride) for (let x = x0; x + size <= w; x += stride) {
      const n = nccAt(g, w, h, x, y, a, size);
      if (n > cand.ncc) { cand.x = x; cand.y = y; cand.ncc = n; }
    }
    const cx = cand.x, cy = cand.y, r = st.refineRadius;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const n = nccAt(g, w, h, cx + dx, cy + dy, a, size);
      if (n > cand.ncc) { cand.x = cx + dx; cand.y = cy + dy; cand.ncc = n; }
    }
    if (cand.ncc > best.ncc) best = cand;
  }
  best.found = best.ncc >= st.minNcc;
  if (!best.found) {
    const size = w > 1024 && h > 1024 ? 96 : 48, m = Math.floor((size * 2) / 3);
    best.x = Math.max(0, w - m - size); best.y = Math.max(0, h - m - size); best.size = size;
  }
  return best;
}

export function remove(img: Img, det: Detection, st: Settings, opacity: number): void {
  const { width: w, height: h, data: d } = img;
  const sz = Math.round(det.size * st.maskSize);
  const ox = det.x + Math.floor(det.size / 2) - Math.floor(sz / 2);
  const oy = det.y + Math.floor(det.size / 2) - Math.floor(sz / 2);
  const a = alphaMap(sz, opacity);
  let peak = 0; for (const v of a) if (v > peak) peak = v;
  const fillOn = st.opaqueFill === "on" ? true : st.opaqueFill === "off" ? false : opacity >= 0.95;
  const gain = det.ncc >= st.trustAutoMarginNcc ? 1 : st.gainWhenDrifts;
  const fill = new Uint8Array(sz * sz);
  for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
    const px = ox + i, py = oy + j;
    if (px < 0 || py < 0 || px >= w || py >= h) continue;
    let al = a[j * sz + i];
    if (al < st.skipBelowAlpha) continue;
    if (fillOn && al >= st.fillCoreAbove * peak && al >= st.alphaCeiling * 0.9) { fill[j * sz + i] = 1; continue; }
    al = Math.min(al, st.alphaCeiling);
    const o = (py * w + px) * 4;
    for (let c = 0; c < 3; c++) {
      const orig = d[o + c];
      const rec = Math.min(255, Math.max(0, (orig - al * st.logoLuma) / (1 - al)));
      d[o + c] = Math.round(orig + gain * (rec - orig));
    }
  }
  diffuse(img, fill, ox, oy, sz, st);
}

function diffuse(img: Img, mask: Uint8Array, ox: number, oy: number, s: number, st: Settings) {
  let m = mask;
  const grow = Math.max(st.fillGrow, st.dilationRadius);
  for (let k = 0; k < grow; k++) {
    const prev = m; m = prev.slice();
    for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) {
      if (prev[j * s + i]) continue;
      if ((i < s - 1 && prev[j * s + i + 1]) || (i > 0 && prev[j * s + i - 1]) ||
          (j < s - 1 && prev[(j + 1) * s + i]) || (j > 0 && prev[(j - 1) * s + i])) m[j * s + i] = 1;
    }
  }
  if (!m.some((v) => v)) return;
  const { width: w, height: h, data: d } = img;
  // work on a (s+2)^2 float patch so each pass is cheap
  const P = s + 2, patch = new Float32Array(P * P * 3);
  const at = (i: number, j: number) => ((j + 1) * P + (i + 1)) * 3;
  for (let j = -1; j <= s; j++) for (let i = -1; i <= s; i++) {
    const px = Math.min(w - 1, Math.max(0, ox + i)), py = Math.min(h - 1, Math.max(0, oy + j));
    for (let c = 0; c < 3; c++) patch[at(i, j) + c] = d[(py * w + px) * 4 + c];
  }
  // Peel-fill: set masked pixels from the boundary inward so diffusion starts near the answer.
  const known = new Uint8Array(s * s); for (let k = 0; k < s * s; k++) known[k] = m[k] ? 0 : 1;
  for (let ring = 0; ring < s; ring++) {
    const newly: number[] = [];
    for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) {
      if (known[j * s + i]) continue;
      const acc = [0, 0, 0]; let cnt = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj; if (!di && !dj) continue;
        const inside = ii >= 0 && jj >= 0 && ii < s && jj < s;
        if (inside && !known[jj * s + ii]) continue;
        const k = at(ii, jj); acc[0] += patch[k]; acc[1] += patch[k + 1]; acc[2] += patch[k + 2]; cnt++;
      }
      if (cnt) { newly.push(j * s + i); const k = at(i, j); for (let c = 0; c < 3; c++) patch[k + c] = acc[c] / cnt; }
    }
    if (!newly.length) break;
    for (const k of newly) known[k] = 1;
  }
  for (let pass = 0; pass < st.maxDiffusionPasses; pass++) {
    const snap = patch.slice();
    for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) {
      if (!m[j * s + i]) continue;
      const k = at(i, j);
      for (let c = 0; c < 3; c++) {
        const avg = (snap[k - 3 + c] + snap[k + 3 + c] + snap[k - P * 3 + c] + snap[k + P * 3 + c]) / 4;
        patch[k + c] = snap[k + c] + st.diffusionStrength * (avg - snap[k + c]);
      }
    }
  }
  for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) {
    const px = ox + i, py = oy + j;
    if (!m[j * s + i] || px < 0 || py < 0 || px >= w || py >= h) continue;
    for (let c = 0; c < 3; c++) d[(py * w + px) * 4 + c] = Math.round(patch[at(i, j) + c]);
  }
}

/** A solid stamp paints its core ~255 in every channel; a 0.62 stamp cannot (needs bg*0.38+158). */
export function pickOpacity(img: Img, det: Detection, st: Settings): number {
  const sz = Math.round(det.size * st.maskSize), a = alphaMap(sz, 1);
  const ox = det.x + (det.size >> 1) - (sz >> 1), oy = det.y + (det.size >> 1) - (sz >> 1);
  let core = 0, bright = 0;
  for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
    if (a[j * sz + i] < 0.9) continue;
    const x = ox + i, y = oy + j; if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
    const o = (y * img.width + x) * 4; core++;
    if (Math.min(img.data[o], img.data[o + 1], img.data[o + 2]) >= 245) bright++;
  }
  return core > 0 && bright / core >= 0.9 ? 1 : 0.62;
}

/** Cleans `src` in place. opacity 0 => auto-pick from the pixels under the stamp. */
export function clean(src: Img, st: Settings, det: Detection): { opacity: number } {
  const opacity = st.opacity > 0 ? st.opacity : pickOpacity(src, det, st);
  remove(src, det, st, opacity);
  return { opacity };
}
