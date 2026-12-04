import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, alphaMap, detect, clean, setCustomAlpha, type Img } from "../src/core/watermark.ts";
import { alphaFromBlack } from "../src/core/calibrate.ts";

const resetCustom = () => { setCustomAlpha(48, null); setCustomAlpha(96, null); };

function noisy(w: number, h: number): Img {
  const data = new Uint8ClampedArray(w * h * 4);
  let s = 12345;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const base = 40 + 60 * Math.sin(x / 37) * Math.cos(y / 29) + rnd() * 20, o = (y * w + x) * 4;
    data[o] = base; data[o + 1] = base * 0.8; data[o + 2] = base * 0.7; data[o + 3] = 255;
  }
  return { data, width: w, height: h };
}

function marked(w: number, h: number, size: number, stampOpacity: number) {
  const orig = noisy(w, h);
  const img: Img = { data: orig.data.slice(), width: w, height: h };
  const margin = Math.floor((size * 2) / 3);
  const x0 = w - margin - size, y0 = h - margin - size;
  const a = alphaMap(size, stampOpacity);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const o = ((y0 + j) * w + x0 + i) * 4, al = Math.min(a[j * size + i], 0.99);
    for (let c = 0; c < 3; c++) img.data[o + c] = img.data[o + c] * (1 - al) + 255 * al;
  }
  return { orig, img, x0, y0, size };
}

function errors(cleaned: Img, orig: Img, x0: number, y0: number, size: number, halo = 4) {
  let mean = 0, max = 0, n = 0;
  for (let j = -halo; j < size + halo; j++) for (let i = -halo; i < size + halo; i++) {
    const o = ((y0 + j) * orig.width + x0 + i) * 4;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(cleaned.data[o + c] - orig.data[o + c]);
      mean += d; n++; if (d > max) max = d;
    }
  }
  return { mean: mean / n, max };
}

function calibrationImage(w: number, h: number, size: number, margin: number, opacity: number) {
  const img: Img = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  for (let i = 0; i < w * h; i++) img.data[i * 4 + 3] = 255;
  const x0 = w - margin - size, y0 = h - margin - size;
  const a = alphaMap(size, opacity);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const o = ((y0 + j) * w + x0 + i) * 4;
    const v = Math.round(a[j * size + i] * 255);
    img.data[o] = img.data[o + 1] = img.data[o + 2] = v;
  }
  return { img, x0, y0 };
}

test("detects and removes a semi-transparent 48px sparkle", () => {
  resetCustom();
  const { orig, img, x0, y0, size } = marked(1376, 768, 48, 0.62);
  const det = detect(img, DEFAULTS);
  assert.equal(det.found, true);
  assert.equal(det.size, 48);
  assert.equal(det.x, x0);
  assert.equal(det.y, y0);
  assert.ok(det.ncc > 0.95, `expected strong match, got ${det.ncc}`);

  const opacity = clean(img, DEFAULTS, det).opacity;
  assert.ok(Math.abs(opacity - 0.62) < 0.04, `expected ~0.62, got ${opacity}`);
  const err = errors(img, orig, x0, y0, size);
  assert.ok(err.mean < 0.6, `mean error too high: ${err.mean.toFixed(2)}`);
  assert.ok(err.max < 12, `max error too high: ${err.max}`);
  console.log(`  semi-transparent: mean ${err.mean.toFixed(2)}, max ${err.max}, ncc ${det.ncc.toFixed(3)}`);
});

test("detects and removes a near-solid 48px sparkle", () => {
  resetCustom();
  const { orig, img, x0, y0, size } = marked(1376, 768, 48, 1);
  const det = detect(img, DEFAULTS);
  assert.equal(det.found, true);
  assert.equal(det.size, 48);
  assert.equal(det.x, x0);
  assert.equal(det.y, y0);

  const opacity = clean(img, DEFAULTS, det).opacity;
  assert.ok(opacity > 0.97, `expected a solid stamp, got ${opacity}`);
  const err = errors(img, orig, x0, y0, size);
  assert.ok(err.mean < 2, `mean error too high: ${err.mean.toFixed(2)}`);
  assert.ok(err.max < 30, `max error too high: ${err.max}`);
  console.log(`  near-solid: mean ${err.mean.toFixed(2)}, max ${err.max}`);
});

test("measures a faint 0.30 stamp instead of assuming 0.62", () => {
  resetCustom();
  const w = 1376, h = 768, size = 48;
  const orig = noisy(w, h), img: Img = { data: orig.data.slice(), width: w, height: h };
  const margin = Math.floor((size * 2) / 3), x0 = w - margin - size, y0 = h - margin - size;
  const a = alphaMap(size, 1);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const o = ((y0 + j) * w + x0 + i) * 4, al = Math.min(a[j * size + i] * 0.3, 0.99);
    for (let c = 0; c < 3; c++) img.data[o + c] = img.data[o + c] * (1 - al) + 255 * al;
  }
  const det = detect(img, DEFAULTS);
  assert.equal(det.found, true);
  const opacity = clean(img, DEFAULTS, det).opacity;
  assert.ok(Math.abs(opacity - 0.3) < 0.04, `expected ~0.30, got ${opacity}`);
  const err = errors(img, orig, x0, y0, size);
  assert.ok(err.mean < 0.6, `mean error too high: ${err.mean.toFixed(2)}`);
  assert.ok(err.max < 12, `max error too high: ${err.max}`);
  // A guessed 0.62 would darken the whole core; make sure we did not.
  let worstDark = 0;
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    if (a[j * size + i] < 0.9) continue;
    const o = ((y0 + j) * w + x0 + i) * 4;
    for (let c = 0; c < 3; c++) worstDark = Math.max(worstDark, orig.data[o + c] - img.data[o + c]);
  }
  assert.ok(worstDark < 10, `faint stamp left a dark ghost: ${worstDark}`);
  console.log(`  faint: opacity ${opacity.toFixed(2)}, mean ${err.mean.toFixed(2)}, max ${err.max}`);
});

function resampleMap(base: Float32Array, bs: number, size: number) {
  const v = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const fx = ((x + 0.5) / size) * bs - 0.5, fy = ((y + 0.5) / size) * bs - 0.5;
    const x0 = Math.max(0, Math.floor(fx)), y0 = Math.max(0, Math.floor(fy));
    const x1 = Math.min(bs - 1, x0 + 1), y1 = Math.min(bs - 1, y0 + 1);
    const tx = Math.max(0, fx - x0), ty = Math.max(0, fy - y0);
    const top = base[y0 * bs + x0] * (1 - tx) + base[y0 * bs + x1] * tx;
    const bot = base[y1 * bs + x0] * (1 - tx) + base[y1 * bs + x1] * tx;
    v[y * size + x] = top * (1 - ty) + bot * ty;
  }
  return v;
}

test("detects the 96px stamp on a 2K image", () => {
  resetCustom();
  const { orig, img, x0, y0, size } = marked(2048, 1152, 96, 0.62);
  const det = detect(img, DEFAULTS);
  assert.equal(det.found, true);
  assert.equal(det.size, 96);
  assert.equal(det.x, x0);
  assert.equal(det.y, y0);

  clean(img, DEFAULTS, det);
  const err = errors(img, orig, x0, y0, size);
  assert.ok(err.mean < 0.8, `mean error too high: ${err.mean.toFixed(2)}`);
  console.log(`  2K / 96px: mean ${err.mean.toFixed(2)}, ncc ${det.ncc.toFixed(3)}`);
});

test("a 48px calibration transfers to a proportionally scaled 96px stamp", () => {
  resetCustom();
  const { img: cal } = calibrationImage(1024, 768, 48, 80, 0.62);
  const learned = alphaFromBlack(cal);
  assert.ok(learned);
  setCustomAlpha(48, learned.alpha);

  const w = 2048, h = 1152, size = 96, x0 = w - 64 - size, y0 = h - 64 - size;
  const truth96 = resampleMap(alphaMap(48, 1), 48, 96);
  const orig = noisy(w, h), marked96: Img = { data: orig.data.slice(), width: w, height: h };
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const o = ((y0 + j) * w + x0 + i) * 4, al = Math.min(truth96[j * size + i] * 0.62, 0.99);
    for (let c = 0; c < 3; c++) marked96.data[o + c] = marked96.data[o + c] * (1 - al) + 255 * al;
  }
  const det = detect(marked96, DEFAULTS);
  assert.equal(det.found, true);
  assert.equal(det.size, 96);
  clean(marked96, DEFAULTS, det);
  const err = errors(marked96, orig, x0, y0, size, 6);
  assert.ok(err.mean < 0.8, `mean error too high: ${err.mean.toFixed(2)}`);
  assert.ok(err.max < 12, `max error too high: ${err.max}`);
  console.log(`  cross-resolution: mean ${err.mean.toFixed(2)}, max ${err.max}`);
});

test("falls back to the standard corner when nothing matches", () => {
  resetCustom();
  const w = 1024, h = 768;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = 90; data[i * 4 + 1] = 110; data[i * 4 + 2] = 120; data[i * 4 + 3] = 255; }
  const det = detect({ data, width: w, height: h }, DEFAULTS);
  assert.equal(det.found, false);
  assert.equal(det.size, 48);
  assert.equal(det.x, w - 32 - 48);
  assert.equal(det.y, h - 32 - 48);
});

test("learns the exact logo alpha from a black-background reference", () => {
  resetCustom();
  const truth = alphaMap(48, 1);
  const { img } = calibrationImage(1024, 768, 48, 80, 0.62);
  const learned = alphaFromBlack(img);
  assert.ok(learned, "expected to find the sparkle");
  assert.equal(learned.size, 48);
  setCustomAlpha(learned.size, learned.alpha);
  const got = alphaMap(48, 1);
  let maxd = 0;
  for (let k = 0; k < truth.length; k++) maxd = Math.max(maxd, Math.abs(got[k] - truth[k]));
  assert.ok(maxd < 0.08, `calibrated map deviates by ${maxd.toFixed(3)}`);
  console.log(`  calibration: size ${learned.size}, max deviation ${maxd.toFixed(3)}`);
});

test("a faint stamp on a dark background leaves no dark ghost", () => {
  resetCustom();
  // The real-world failure: a Gemini sparkle at ~30% opacity over a dark street.
  const w = 1376, h = 768, size = 48;
  const data = new Uint8ClampedArray(w * h * 4);
  let s = 987654;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = 20 + 8 * Math.sin(x / 53) * Math.cos(y / 41) + rnd() * 6, o = (y * w + x) * 4;
    data[o] = v; data[o + 1] = v * 1.1; data[o + 2] = v * 1.3; data[o + 3] = 255;
  }
  const orig: Img = { data: data.slice(), width: w, height: h };
  const img: Img = { data, width: w, height: h };
  const margin = Math.floor((size * 2) / 3), x0 = w - margin - size, y0 = h - margin - size;
  const a = alphaMap(size, 1);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const o = ((y0 + j) * w + x0 + i) * 4, al = Math.min(a[j * size + i] * 0.3, 0.99);
    for (let c = 0; c < 3; c++) img.data[o + c] = img.data[o + c] * (1 - al) + 255 * al;
  }
  const det = detect(img, DEFAULTS);
  assert.equal(det.found, true);
  const opacity = clean(img, DEFAULTS, det).opacity;
  assert.ok(Math.abs(opacity - 0.3) < 0.04, `expected ~0.30, got ${opacity}`);

  const err = errors(img, orig, x0, y0, size);
  assert.ok(err.mean < 1.2, `mean error too high: ${err.mean.toFixed(2)}`);
  // The old bug darkened the whole core. Nothing may be darker than the source.
  let darkest = 0;
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const o = ((y0 + j) * w + x0 + i) * 4;
    for (let c = 0; c < 3; c++) darkest = Math.max(darkest, orig.data[o + c] - img.data[o + c]);
  }
  assert.ok(darkest < 12, `faint stamp left a dark ghost: ${darkest}`);
  console.log(`  faint on dark: opacity ${opacity.toFixed(2)}, mean ${err.mean.toFixed(2)}, darkest ${darkest}`);
});

test("calibration ignores other bright content near the corner", () => {
  resetCustom();
  const { img } = calibrationImage(1024, 768, 48, 80, 0.62);
  // A bright rectangle closer to the corner must not be mistaken for the sparkle.
  for (let y = 768 - 96; y < 768 - 8; y++) for (let x = 1024 - 190; x < 1024 - 10; x++) {
    const o = (y * 1024 + x) * 4;
    img.data[o] = img.data[o + 1] = img.data[o + 2] = 245;
  }
  const learned = alphaFromBlack(img);
  assert.ok(learned, "expected the sparkle to win over the larger blob");
  assert.equal(learned.size, 48);
  let peak = 0;
  for (const v of learned.alpha) if (v > peak) peak = v;
  assert.ok(peak > 0.9, `expected a white sparkle peak, got ${peak}`);
});

test("calibration rejects an image with no compact sparkle", () => {
  resetCustom();
  const w = 1024, h = 768;
  const img: Img = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  for (let i = 0; i < w * h; i++) {
    img.data[i * 4] = 230; img.data[i * 4 + 1] = 230; img.data[i * 4 + 2] = 230; img.data[i * 4 + 3] = 255;
  }
  assert.equal(alphaFromBlack(img), null);
});

test("learns a 96px logo map for 2K/4K references", () => {
  resetCustom();
  const { img } = calibrationImage(2048, 1152, 96, 64, 1);
  const learned = alphaFromBlack(img);
  assert.ok(learned, "expected to find the 96px sparkle");
  assert.equal(learned.size, 96);
  let peak = 0;
  for (const v of learned.alpha) if (v > peak) peak = v;
  assert.ok(peak > 0.9, `expected a white sparkle peak, got ${peak}`);
  console.log(`  large calibration: size ${learned.size}, peak ${peak.toFixed(2)}`);
});
