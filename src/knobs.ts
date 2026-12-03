import type { Settings } from "./core/watermark";
export type Knob = { key: keyof Settings; label: string; min: number; max: number; step: number; tip: string };
export const KNOBS: Knob[] = [
  { key: "fillCoreAbove", label: "Fill mask core above", min: 0, max: 1, step: 0.01, tip: "Share of the mask peak above which pixels are rebuilt (filled) instead of reverse-blended." },
  { key: "fillGrow", label: "Fill grow (px)", min: 0, max: 10, step: 1, tip: "Grow the filled area to hide the rim." },
  { key: "maskSize", label: "Mask size ×", min: 0.8, max: 2, step: 0.01, tip: "Scale of the treated area." },
  { key: "gainWhenDrifts", label: "Gain when stamp drifts", min: 0, max: 2, step: 0.01, tip: "Correction strength when the stamp is not at the standard margin. Above 1.00 over-corrects." },
  { key: "trustAutoMarginNcc", label: "Trust auto-margin if NCC ≥", min: 0, max: 1, step: 0.01, tip: "If the standard corner position matches at least this well, skip scanning." },
  { key: "minNcc", label: "Min NCC to accept detection", min: 0, max: 1, step: 0.01, tip: "Below this the app falls back to the standard corner position." },
  { key: "scanStride", label: "Scan stride (px)", min: 1, max: 32, step: 1, tip: "Step of the coarse search. Smaller is slower but safer." },
  { key: "refineRadius", label: "Refine radius (px)", min: 0, max: 32, step: 1, tip: "Fine search window around the best coarse match." },
  { key: "skipBelowAlpha", label: "Skip pixels below α", min: 0, max: 0.1, step: 0.001, tip: "Ignore stamp pixels fainter than this." },
  { key: "alphaCeiling", label: "Alpha ceiling", min: 0.5, max: 1, step: 0.01, tip: "Max alpha used when reversing the blend (avoids dividing by ~0)." },
  { key: "logoLuma", label: "Logo luma", min: 0, max: 255, step: 1, tip: "Brightness of the stamp. 255 = white." },
  { key: "diffusionStrength", label: "Diffusion strength", min: 0, max: 1, step: 0.01, tip: "How strongly filled pixels blend toward their neighbours each pass." },
  { key: "dilationRadius", label: "Dilation radius (px)", min: 0, max: 10, step: 1, tip: "Extra growth of the fill mask." },
  { key: "maxDiffusionPasses", label: "Max diffusion passes", min: 0, max: 400, step: 10, tip: "Smoothing passes after the boundary fill." },
];
