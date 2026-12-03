/// <reference lib="webworker" />
import { clean, detect, setCustomAlpha, type Detection, type Img, type Settings } from "./core/watermark";
const ctxw = self as unknown as DedicatedWorkerGlobalScope;
let cur: Img | null = null;

async function decode(file: Blob): Promise<Img> {
  const bmp = await createImageBitmap(file);
  const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext("2d")!;
  g.drawImage(bmp, 0, 0);
  const id = g.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  return { data: id.data, width: id.width, height: id.height };
}
async function encode(img: Img, fmt: string, q: number): Promise<Blob> {
  const c = new OffscreenCanvas(img.width, img.height);
  c.getContext("2d")!.putImageData(new ImageData(img.data as Uint8ClampedArray<ArrayBuffer>, img.width, img.height), 0, 0);
  return c.convertToBlob({ type: fmt, quality: fmt === "image/png" ? undefined : q });
}

ctxw.onmessage = async (e: MessageEvent) => {
  const m = e.data, id = m.id;
  try {
    if (m.type === "alpha") { setCustomAlpha(m.size, m.data); ctxw.postMessage({ id }); return; }
    if (m.type === "load") {
      cur = await decode(m.file);
      ctxw.postMessage({ id, w: cur.width, h: cur.height, det: detect(cur, m.settings) });
      return;
    }
    if (!cur && m.type !== "batch") throw new Error("No image is loaded.");
    if (m.type === "detect") {
      ctxw.postMessage({ id, det: detect(cur!, m.settings) });
    } else if (m.type === "preview") {
      // Only clean a crop around the stamp: fast even on 4K images.
      const det: Detection = m.det, st: Settings = m.settings, pad = Math.round(det.size * 1.5);
      const x0 = Math.max(0, det.x - pad), y0 = Math.max(0, det.y - pad);
      const cw = Math.max(1, Math.min(cur!.width - x0, det.size + 2 * pad));
      const ch = Math.max(1, Math.min(cur!.height - y0, det.size + 2 * pad));
      const orig = new Uint8ClampedArray(cw * ch * 4);
      for (let y = 0; y < ch; y++) {
        const s = ((y0 + y) * cur!.width + x0) * 4;
        orig.set(cur!.data.subarray(s, s + cw * 4), y * cw * 4);
      }
      const crop: Img = { data: orig.slice(), width: cw, height: ch };
      const r = clean(crop, st, { ...det, x: det.x - x0, y: det.y - y0 });
      ctxw.postMessage({ id, x0, y0, cw, ch, orig, cleaned: crop.data, opacity: r.opacity }, [orig.buffer, crop.data.buffer]);
    } else if (m.type === "export") {
      const img: Img = { data: cur!.data.slice(), width: cur!.width, height: cur!.height };
      clean(img, m.settings, m.det);
      ctxw.postMessage({ id, blob: await encode(img, m.fmt, m.quality) });
    } else if (m.type === "batch") {
      const img = await decode(m.file), det = detect(img, m.settings);
      const r = clean(img, m.settings, det);
      ctxw.postMessage({ id, blob: await encode(img, m.fmt, m.quality), det, opacity: r.opacity });
    }
  } catch (err) { ctxw.postMessage({ id, error: String(err) }); }
};
