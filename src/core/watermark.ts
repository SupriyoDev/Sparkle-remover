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

function lumaAt(img: Img, x: number, y: number): number {
  const o = (y * img.width + x) * 4;
  return 0.299 * img.data[o] + 0.587 * img.data[o + 1] + 0.114 * img.data[o + 2];
}

function median(values: number[] | Float32Array): number {
  if (!values.length) return 0;
  const v = Array.from(values).sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** Monomial terms for a total-degree `deg` surface: 1, u, v, u², uv, v², … */
function termsFor(deg: number): Array<[number, number]> {
  const t: Array<[number, number]> = [];
  for (let d = 0; d <= deg; d++) for (let k = 0; k <= d; k++) t.push([d - k, k]);
  return t;
}

function basisRow(u: number, v: number, terms: Array<[number, number]>): Float64Array {
  const row = new Float64Array(terms.length);
  for (let t = 0; t < terms.length; t++) row[t] = Math.pow(u, terms[t][0]) * Math.pow(v, terms[t][1]);
  return row;
}

/**
 * Estimate the background under a stamp-sized box from a smooth polynomial
 * surface fitted to the surrounding pixels. Pixels inside the box where the
 * star is bright are skipped so the mark cannot drag the surface up, and
 * robust reweighting drops outliers such as other UI elements.
 */
function backgroundPatch(
  img: Img, x0: number, y0: number, sz: number, skip?: Float32Array, deg = 2,
): { bg: Float32Array; maxBg: number; terms: Array<[number, number]> } | null {
  const pad = Math.max(6, Math.round(sz * 0.15));
  const rx0 = Math.max(0, x0 - pad), ry0 = Math.max(0, y0 - pad);
  const rx1 = Math.min(img.width, x0 + sz + pad), ry1 = Math.min(img.height, y0 + sz + pad);

  const half = sz / 2, terms = termsFor(deg);
  const us: number[] = [], vs: number[] = [], os: number[] = [];
  for (let y = ry0; y < ry1; y++) for (let x = rx0; x < rx1; x++) {
    const i = x - x0, j = y - y0;
    const inside = i >= 0 && j >= 0 && i < sz && j < sz;
    if (inside && skip && skip[j * sz + i] >= 0.05) continue; // likely stamp
    us.push((i - (sz - 1) / 2) / half);
    vs.push((j - (sz - 1) / 2) / half);
    os.push(lumaAt(img, x, y));
  }
  if (us.length < Math.max(40, terms.length * 6)) return null;

  const B = us.map((u, k) => basisRow(u, vs[k], terms));
  const coef = robustFit(B, os, terms.length);

  const bg = new Float32Array(sz * sz);
  let maxBg = -1e9;
  for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
    const u = (i - (sz - 1) / 2) / half, v = (j - (sz - 1) / 2) / half;
    const val = evalRow(basisRow(u, v, terms), coef);
    bg[j * sz + i] = val;
    if (val > maxBg) maxBg = val;
  }
  return { bg, maxBg, terms };
}

function evalRow(row: Float64Array, coef: Float64Array): number {
  let s = 0;
  for (let t = 0; t < row.length; t++) s += row[t] * coef[t];
  return s;
}

function robustFit(B: Float64Array[], o: number[], n: number): Float64Array {
  let keep = new Uint8Array(o.length).fill(1);
  for (let iter = 0; iter < 4; iter++) {
    const coef = solveNormalEquations(B, o, keep, n);
    const res = o.map((v, k) => Math.abs(v - evalRow(B[k], coef)));
    const med = median(res), mad = median(res.map((r) => Math.abs(r - med))) || 1;
    const limit = med + 2.5 * mad;
    const next = new Uint8Array(o.length);
    let kept = 0;
    for (let k = 0; k < o.length; k++) if (res[k] <= limit) { next[k] = 1; kept++; }
    if (kept < o.length * 0.35 || kept === keep.reduce((s, v) => s + v, 0)) { keep = next; break; }
    keep = next;
  }
  return solveNormalEquations(B, o, keep, n);
}

/** Least-squares normal equations for the polynomial background. */
function solveNormalEquations(B: Float64Array[], o: number[], keep: Uint8Array, n: number): Float64Array {
  const M = new Float64Array(n * n), r = new Float64Array(n);
  for (let k = 0; k < o.length; k++) {
    if (!keep[k]) continue;
    const row = B[k];
    for (let a = 0; a < n; a++) {
      r[a] += row[a] * o[k];
      for (let b = 0; b < n; b++) M[a * n + b] += row[a] * row[b];
    }
  }
  for (let a = 0; a < n; a++) M[a * n + a] += 1e-6; // tiny ridge for stability
  return gaussSolve(M, r);
}

function gaussSolve(M: Float64Array, r: Float64Array): Float64Array {
  const n = r.length, a = Float64Array.from(M), b = Float64Array.from(r);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(a[row * n + col]) > Math.abs(a[piv * n + col])) piv = row;
    if (Math.abs(a[piv * n + col]) < 1e-12) continue;
    if (piv !== col) {
      for (let t = 0; t < n; t++) { const tmp = a[col * n + t]; a[col * n + t] = a[piv * n + t]; a[piv * n + t] = tmp; }
      const tmp = b[col]; b[col] = b[piv]; b[piv] = tmp;
    }
    const d = a[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const f = a[row * n + col] / d;
      if (!f) continue;
      for (let t = col; t < n; t++) a[row * n + t] -= f * a[col * n + t];
      b[row] -= f * b[col];
    }
  }
  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let s = b[row];
    for (let t = row + 1; t < n; t++) s -= a[row * n + t] * x[t];
    const d = a[row * n + row];
    x[row] = Math.abs(d) < 1e-12 ? 0 : s / d;
  }
  return x;
}

/**
 * Read the alpha map from the image itself. A mark is a white blend, so
 * observed = background*(1-alpha) + logoLuma*alpha. We estimate the background
 * under the stamp, recover alpha for every pixel, keep the connected blob that
 * contains the brightest point, and use those per-pixel alphas directly. This
 * follows the true anti-aliased edge and, crucially, measures faint marks
 * instead of assuming 0.62.
 */
function selfAlpha(img: Img, det: Detection, st: Settings): { alpha: Float32Array; opacity: number } | null {
  const sz = Math.round(det.size * st.maskSize);
  if (sz < 24 || sz * 3 > Math.min(img.width, img.height)) return null;
  const cx = det.x + det.size / 2, cy = det.y + det.size / 2;
  const x0 = Math.round(cx - sz / 2), y0 = Math.round(cy - sz / 2);
  if (x0 < 0 || y0 < 0 || x0 + sz > img.width || y0 + sz > img.height) return null;

  // Pass 1: fit the background while skipping pixels where the star is bright,
  // so the mark cannot drag the surface up (the old failure mode).
  const prior = alphaMap(sz, 1);
  const deg = sz >= 64 ? 4 : 3;
  const info = backgroundPatch(img, x0, y0, sz, prior, deg);
  if (!info) return null;
  let { bg, maxBg } = info;
  if (st.logoLuma - maxBg < 25) return null;

  const measure = (bgv: Float32Array) => {
    const raw = new Float32Array(sz * sz);
    let peak = 0, peakIdx = 0;
    for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
      const den = st.logoLuma - bgv[j * sz + i];
      if (den < 25) continue;
      const v = Math.max(0, Math.min(0.995, (lumaAt(img, x0 + i, y0 + j) - bgv[j * sz + i]) / den));
      raw[j * sz + i] = v;
      if (v > peak) { peak = v; peakIdx = j * sz + i; }
    }
    return { raw, peak, peakIdx };
  };

  let { raw, peak, peakIdx } = measure(bg);
  if (peak < 0.03) return null;

  // The brighter core is one connected blob. Noise and unrelated bright
  // objects do not connect to it, so flood fill from the peak.
  const thresh = Math.max(0.015, peak * 0.12);
  const mask = new Uint8Array(sz * sz);
  const stack = [peakIdx];
  mask[peakIdx] = 1;
  let area = 0, minx = sz, miny = sz, maxx = -1, maxy = -1, sx = 0, sy = 0;
  while (stack.length) {
    const k = stack.pop()!;
    if (!mask[k]) continue;
    const i = k % sz, j = (k / sz) | 0;
    area++; sx += i; sy += j;
    if (i < minx) minx = i; if (i > maxx) maxx = i;
    if (j < miny) miny = j; if (j > maxy) maxy = j;
    if (i > 0) { const q = k - 1; if (!mask[q] && raw[q] >= thresh) { mask[q] = 1; stack.push(q); } }
    if (i < sz - 1) { const q = k + 1; if (!mask[q] && raw[q] >= thresh) { mask[q] = 1; stack.push(q); } }
    if (j > 0) { const q = k - sz; if (!mask[q] && raw[q] >= thresh) { mask[q] = 1; stack.push(q); } }
    if (j < sz - 1) { const q = k + sz; if (!mask[q] && raw[q] >= thresh) { mask[q] = 1; stack.push(q); } }
  }
  if (area < sz * sz * 0.04 || area > sz * sz * 0.85) return null;
  const bw = maxx - minx + 1, bh = maxy - miny + 1;
  if (bw < sz * 0.5 || bh < sz * 0.5 || bw > sz * 1.02 || bh > sz * 1.02) return null;
  if (Math.abs(sx / area - (sz - 1) / 2) > sz * 0.2 || Math.abs(sy / area - (sz - 1) / 2) > sz * 0.2) return null;

  // It must overlap the built-in/calibrated star, or it is some other blob.
  let overlap = 0, priorMass = 0;
  for (let k = 0; k < sz * sz; k++) if (prior[k] > 0.1) { priorMass++; if (mask[k]) overlap++; }
  if (priorMass > 0 && overlap < priorMass * 0.35) return null;

  const erode = (r: number) => {
    let cur = mask;
    for (let n = 0; n < r; n++) {
      const next = cur.slice();
      for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
        const k = j * sz + i;
        if (!cur[k]) continue;
        if (i === 0 || j === 0 || i === sz - 1 || j === sz - 1 ||
            !cur[k - 1] || !cur[k + 1] || !cur[k - sz] || !cur[k + sz]) next[k] = 0;
      }
      cur = next;
    }
    return cur;
  };
  let core = erode(Math.max(1, Math.round(sz / 24)));
  let coreCount = 0; for (const v of core) coreCount += v;
  if (coreCount < 16) { core = erode(1); coreCount = 0; for (const v of core) coreCount += v; }
  if (coreCount < 8) return null;

  // Pass 2: the blob is known now, so re-fit the background skipping the whole
  // mark (including its soft edge) and re-measure for a cleaner estimate.
  const skip = new Float32Array(sz * sz);
  for (let k = 0; k < sz * sz; k++) skip[k] = mask[k] ? Math.max(raw[k], 0.06) : 0;
  const info2 = backgroundPatch(img, x0, y0, sz, skip, deg);
  if (info2) {
    bg = info2.bg;
    const again = measure(bg);
    if (again.peak >= 0.03) { raw = again.raw; peak = again.peak; }
  }
  if (st.logoLuma - bg.reduce((m, v) => (v > m ? v : m), -1e9) < 25) return null;

  // Two shape models compete. When the observed stamp matches the built-in or
  // calibrated star, that exact map is best: it has no noise, and the inverse
  // blend multiplies alpha errors by 1/(1-a). When the mark differs (Gemini's
  // own render, a rescaled variant), the symmetrised measurement follows its
  // real outline. Pick whichever correlates better with what we see.
  const sym = new Float32Array(sz * sz);
  for (let k = 0; k < sz * sz; k++) sym[k] = raw[k];
  for (const flipX of [false, true]) {
    for (let rot = 0; rot < 4; rot++) {
      for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
        let si = i - (sz - 1) / 2, sj = j - (sz - 1) / 2;
        for (let r = 0; r < rot; r++) { const t = si; si = -sj; sj = t; }
        let ii = Math.round(si + (sz - 1) / 2), jj = Math.round(sj + (sz - 1) / 2);
        if (flipX) ii = sz - 1 - ii;
        ii = Math.min(sz - 1, Math.max(0, ii)); jj = Math.min(sz - 1, Math.max(0, jj));
        sym[j * sz + i] += raw[jj * sz + ii];
      }
    }
  }
  for (let k = 0; k < sz * sz; k++) sym[k] /= 9;

  const plateau = (() => {
    const vals: number[] = [];
    for (let k = 0; k < sz * sz; k++) if (sym[k] > 0.02) vals.push(sym[k]);
    if (!vals.length) return 0;
    vals.sort((a, b) => a - b);
    return vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.9))];
  })();
  if (!(plateau > 0.02)) return null;

  const measuredShape = new Float32Array(sz * sz);
  for (let k = 0; k < sz * sz; k++) {
    const t = Math.max(0, Math.min(1, sym[k] / plateau));
    measuredShape[k] = mask[k] ? t * t * (3 - 2 * t) : 0; // smoothstep: firm core, soft rim
  }

  const correlate = (u: Float32Array, v: Float32Array) => {
    let mu = 0, mv = 0, n = 0;
    for (let k = 0; k < sz * sz; k++) { mu += u[k]; mv += v[k]; n++; }
    mu /= n; mv /= n;
    let num = 0, du = 0, dv = 0;
    for (let k = 0; k < sz * sz; k++) {
      const a = u[k] - mu, b = v[k] - mv;
      num += a * b; du += a * a; dv += b * b;
    }
    return du < 1e-9 || dv < 1e-9 ? 0 : num / Math.sqrt(du * dv);
  };

  const priorCorr = correlate(measuredShape, prior);

  if (priorCorr > 0.95) {
    // The outline matches the known star almost exactly. Use that map: it is
    // noise-free, and the inverse blend multiplies alpha errors by 1/(1-a).
    const fitOpacity = (bgv: Float32Array) => {
      let num = 0, den = 0;
      for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
        const k = j * sz + i;
        if (prior[k] <= 0) continue;
        const d = st.logoLuma - bgv[k];
        if (d < 25) continue;
        num += prior[k] * d * (lumaAt(img, x0 + i, y0 + j) - bgv[k]);
        den += (prior[k] * d) * (prior[k] * d);
      }
      return den > 0 ? num / den : -1;
    };

    let opacity = fitOpacity(bg);
    if (!isFinite(opacity) || opacity < 0.02) return null;

    // Final polish: a smooth background that also explains the faint parts of
    // the box. Only pixels the star does not cover contribute, so the surface
    // is corrected without letting the mark pull it up again.
    const refine = backgroundPatch(
      img, x0, y0, sz, (() => { const s = new Float32Array(sz * sz); for (let k = 0; k < sz * sz; k++) s[k] = prior[k] > 0.02 ? 1 : 0; return s; })(), deg,
    );
    if (refine) { bg = refine.bg; const o2 = fitOpacity(bg); if (o2 > 0.02 && isFinite(o2)) opacity = o2; }

    const alpha = new Float32Array(sz * sz);
    for (let k = 0; k < sz * sz; k++) alpha[k] = prior[k] * opacity;
    return { alpha, opacity };
  }

  // A different render (Gemini's own sparkle, a rescaled variant): a fixed star
  // leaves visible residue, so follow the measured outline pixel by pixel. Cap
  // each pixel at the stamp's own plateau so background noise, which the inverse
  // blend would amplify by 1/(1-a), cannot leak into the result.
  const opacity = Math.min(plateau, 0.985);
  if (!isFinite(opacity) || opacity < 0.02) return null;
  const alpha = new Float32Array(sz * sz);
  for (let k = 0; k < sz * sz; k++) alpha[k] = mask[k] ? Math.min(raw[k], opacity) : 0;
  return { alpha, opacity };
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

export function remove(img: Img, det: Detection, st: Settings, opacity: number, measured?: Float32Array): void {
  const { width: w, height: h, data: d } = img;
  const sz = Math.round(det.size * st.maskSize);
  const ox = det.x + Math.floor(det.size / 2) - Math.floor(sz / 2);
  const oy = det.y + Math.floor(det.size / 2) - Math.floor(sz / 2);
  const a = measured ?? alphaMap(sz, opacity);
  let peak = 0; for (const v of a) if (v > peak) peak = v;
  const fillOn = st.opaqueFill === "on" ? true : st.opaqueFill === "off" ? false : opacity >= 0.95;
  const gain = measured || det.ncc >= st.trustAutoMarginNcc ? 1 : st.gainWhenDrifts;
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

/** Estimate opacity from the pixels under the stamp core (1.0 for a solid mark). */
export function pickOpacity(img: Img, det: Detection, st: Settings): number {
  const sz = Math.round(det.size * st.maskSize), a = alphaMap(sz, 1);
  const ox = det.x + (det.size >> 1) - (sz >> 1), oy = det.y + (det.size >> 1) - (sz >> 1);
  if (ox < 0 || oy < 0 || ox + sz > img.width || oy + sz > img.height) return 0.62;
  const info = backgroundPatch(img, ox, oy, sz);
  if (!info) return 0.62;
  const samples: number[] = [];
  for (let j = 0; j < sz; j++) for (let i = 0; i < sz; i++) {
    if (a[j * sz + i] < 0.9) continue;
    const den = st.logoLuma - info.bg[j * sz + i];
    if (den < 25) continue;
    const v = (lumaAt(img, ox + i, oy + j) - info.bg[j * sz + i]) / den;
    samples.push(Math.max(0, Math.min(1, v)));
  }
  if (!samples.length) return 0.62;
  const op = median(samples);
  if (!isFinite(op)) return 0.62;
  return op > 0.97 ? 1 : Math.max(0.05, Math.min(0.99, op));
}

/** Cleans `src` in place. opacity 0 => measure the mark directly from the image. */
export function clean(src: Img, st: Settings, det: Detection): { opacity: number } {
  if (st.opacity === 0 && det.found) {
    const self = selfAlpha(src, det, st);
    if (self) {
      remove(src, det, st, self.opacity, self.alpha);
      return { opacity: self.opacity };
    }
  }
  const opacity = st.opacity > 0 ? st.opacity : pickOpacity(src, det, st);
  remove(src, det, st, opacity);
  return { opacity };
}
