# Sparkle Remover

Remove the visible Gemini sparkle watermark from your own generated images — entirely in the browser. No server, no account, no uploads.

![Stack](https://img.shields.io/badge/React-18-149ECA?logo=react&logoColor=white)
![Build](https://img.shields.io/badge/Vite-5-646CFF?logo=vite&logoColor=white)
![Client side](https://img.shields.io/badge/client--side-100%25-0fb5ae)

## Features

- **Side-by-side previews** — original and cleaned crops around the watermark update live.
- **Click to place** — click either preview to position the mask, or fine-tune with X/Y inputs and 1px / 10px nudge buttons.
- **Tooltip sliders** — detection and repair settings with save-and-reuse in this browser.
- **PNG, JPG and WebP** — lossless PNG or quality control for JPG/WebP.
- **Batch queue** — multiple files, a parallel Web Worker pool, progress, cancel, per-file save, and one ZIP download.
- **Calibration** — upload any Gemini image rendered on a pure black background and the app learns the exact sparkle shape. This is the biggest quality improvement.
- **Private by design** — image decoding, detection and cleanup run in Web Workers on your device. Only the Poppins font is fetched from Google Fonts.

Video is intentionally disabled for now. Browser video needs ffmpeg.wasm, which is slow, memory-heavy and requires special server headers; it would be a separate step for short clips.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # engine accuracy + calibration tests (Node 22+)
npm run build      # type-check + production build into dist/
npm run preview    # preview the production build
```

## How it works

1. **Detect** — a normalised cross-correlation (NCC) search looks for the sparkle at Gemini's standard bottom-right margin, then scans and refines if the match is weak. 48px and 96px stamps are supported.
2. **Reverse the alpha blend** — for each covered pixel, recover `original = (observed − α·logoLuma) / (1 − α)`.
3. **Fill the core** — a solid stamp paints over the pixels underneath, so reverse blending cannot recover them. The mask core is rebuilt from surrounding pixels with a boundary peel-fill and diffusion.
4. **Calibrate (optional)** — detect the sparkle in a black-background reference, extract its real alpha map, peak-normalise it, and store it in `localStorage`.

Scope: this removes the **visible** sparkle only. It does not remove invisible watermarks such as SynthID. Use it on media you own and don't present AI content as human-made.

## Deploy to Vercel

The project is a static Vite app; `vercel.json` is already configured.

**From the dashboard**

1. Push this folder to a GitHub repository.
2. On [vercel.com](https://vercel.com) choose **Add New → Project** and import the repo.
3. Framework preset: **Vite**. Build command: `npm run build`. Output directory: `dist`.
4. Deploy.

**From the CLI**

```bash
npm i -g vercel
vercel --prod
```

## Structure

```
src/core/watermark.ts   detection (NCC), reverse alpha blend, boundary fill/diffusion
src/core/calibrate.ts   learn the real alpha map from a black-background image
src/worker.ts           decode / preview / export / batch off the main thread
src/client.ts           typed Worker request helper with error handling
src/App.tsx             Image + Batch UI
src/knobs.ts            slider metadata and tooltips
tests/engine.test.ts    detection, cleanup and calibration assertions
```

## Browser support

Chromium-based browsers and Safari 16.4+ are recommended (`OffscreenCanvas`, module workers, `createImageBitmap`). Firefox works for the image tab in current versions. WebP export falls back to the browser's supported encoder.
