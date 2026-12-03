import { DEFAULTS, detect, type Img } from "./watermark.ts";

/**
 * Learn the real sparkle alpha map from a Gemini image rendered on a pure black
 * background. Detection locates the sparkle first, then we measure the bright
 * blob only inside a small window around it. That keeps unrelated bright image
 * content in the bottom-right quadrant from influencing the learned shape.
 */
export function alphaFromBlack(img: Img): { size: number; alpha: Float32Array } | null {
  const { width: w, height: h, data } = img;
  if (w < 32 || h < 32) return null;

  const det = detect(img, DEFAULTS);
  if (!det.found) return null;

  const size = det.size;
  const cx = det.x + size / 2, cy = det.y + size / 2;
  const half = Math.round(size * 0.85); // a little more than the stamp's half-size
  const x0 = Math.max(0, Math.floor(cx - half)), x1 = Math.min(w, Math.ceil(cx + half));
  const y0 = Math.max(0, Math.floor(cy - half)), y1 = Math.min(h, Math.ceil(cy + half));

  let minx = w, miny = h, maxx = -1, maxy = -1, peak = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const o = (y * w + x) * 4;
    const v = Math.max(data[o], data[o + 1], data[o + 2]);
    if (v <= 12) continue; // ignore black / JPEG noise
    if (v > peak) peak = v;
    if (x < minx) minx = x; if (x > maxx) maxx = x;
    if (y < miny) miny = y; if (y > maxy) maxy = y;
  }
  if (maxx < 0 || peak < 40) return null;

  // If the bright area is much wider than the detected stamp, something else is
  // in the window; trust the detector's box instead of the expanded blob.
  const side = Math.max(maxx - minx + 1, maxy - miny + 1);
  const centerX = side <= size * 1.2 ? (minx + maxx + 1) / 2 : cx;
  const centerY = side <= size * 1.2 ? (miny + maxy + 1) / 2 : cy;
  const left = Math.min(w - size, Math.max(0, Math.round(centerX - size / 2)));
  const top = Math.min(h - size, Math.max(0, Math.round(centerY - size / 2)));

  const alpha = new Float32Array(size * size);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const o = ((top + j) * w + left + i) * 4;
    alpha[j * size + i] = Math.max(data[o], data[o + 1], data[o + 2]) / 255;
  }
  return { size, alpha };
}
