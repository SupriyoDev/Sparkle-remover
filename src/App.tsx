import { useCallback, useEffect, useRef, useState } from "react";
import { zipSync } from "fflate";
import { DEFAULTS, type Detection, type Settings } from "./core/watermark";
import { alphaFromBlack } from "./core/calibrate";
import { KNOBS } from "./knobs";
import { WorkerClient } from "./client";

type Tab = "image" | "batch";
type Fmt = "image/png" | "image/jpeg" | "image/webp";
type NoticeKind = "error" | "ok" | "info";
type Notice = { kind: NoticeKind; msg: string };
type Prev = { x0: number; y0: number; cw: number; ch: number; orig: Uint8ClampedArray; cleaned: Uint8ClampedArray; opacity: number };
type Row = { file: File; status: "queued" | "working" | "done" | "error"; ncc?: number; blob?: Blob; msg?: string };

const blobExt = (b: Blob) => b.type === "image/jpeg" ? "jpg" : b.type === "image/webp" ? "webp" : "png";

const loadSettings = (): Settings => {
  try {
    const raw = JSON.parse(localStorage.getItem("settings") || "{}");
    if (!raw || typeof raw !== "object") return DEFAULTS;
    return { ...DEFAULTS, ...raw };
  } catch { return DEFAULTS; }
};

const loadOutput = (): { fmt: Fmt; quality: number } => {
  try {
    const raw = JSON.parse(localStorage.getItem("output") || "{}");
    const fmt: Fmt = raw.fmt === "image/jpeg" || raw.fmt === "image/webp" ? raw.fmt : "image/png";
    const quality = typeof raw.quality === "number" && Number.isFinite(raw.quality) ? raw.quality : 0.92;
    return { fmt, quality: Math.min(1, Math.max(0.5, quality)) };
  } catch { return { fmt: "image/png", quality: 0.92 }; }
};

const readCalSize = (): number => (localStorage.getItem("alpha96") ? 96 : localStorage.getItem("alpha48") ? 48 : 0);
const isImage = (f: File) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name);
const base = (n: string) => n.replace(/\.[^.]+$/, "");
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const fmtBytes = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const decimals = (step: number) => step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
const showNum = (n: number, step: number) => Number(n.toFixed(decimals(step))).toString();

const download = (blob: Blob, name: string) => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
};

function Preview({ data, w, h, zoom, det, p, onPick, label }: {
  data?: Uint8ClampedArray; w: number; h: number; zoom: boolean;
  det: Detection | null; p: Prev | null; onPick?: (x: number, y: number) => void; label: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !data) return;
    c.width = w; c.height = h;
    c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(data), w, h), 0, 0);
  }, [data, w, h]);
  return (
    <div className={"pv" + (zoom ? " zoom" : "") + (data ? "" : " empty")}
      style={{ aspectRatio: w && h ? `${w}/${h}` : "4/3" }}
      title={data ? "Click to place the mask" : `No ${label.toLowerCase()} preview yet`}
      onClick={(e) => {
        if (!onPick || !p || !data) return;
        const r = e.currentTarget.getBoundingClientRect();
        onPick(p.x0 + ((e.clientX - r.left) / r.width) * p.cw, p.y0 + ((e.clientY - r.top) / r.height) * p.ch);
      }}>
      {data
        ? <canvas ref={ref} aria-label={`${label} preview`} />
        : <div className="pv-empty"><span aria-hidden="true">✦</span><small>Upload an image</small></div>}
      {det && p && data && <div className="box" aria-hidden="true"
        style={{ left: `${((det.x - p.x0) / p.cw) * 100}%`, top: `${((det.y - p.y0) / p.ch) * 100}%`,
          width: `${(det.size / p.cw) * 100}%`, height: `${(det.size / p.ch) * 100}%` }} />}
    </div>
  );
}

function NumField({ label, value, onCommit, disabled }: {
  label: string; value: number | null; onCommit: (n: number) => void; disabled: boolean;
}) {
  const [text, setText] = useState(value == null ? "" : String(value));
  useEffect(() => { setText(value == null ? "" : String(value)); }, [value]);
  const commit = () => {
    const n = Math.round(Number(text));
    if (text.trim() !== "" && Number.isFinite(n)) onCommit(n);
    else setText(value == null ? "" : String(value));
  };
  return (
    <label className="num">
      <span>{label}</span>
      <input type="number" inputMode="numeric" value={text} disabled={disabled}
        onChange={(e) => setText(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
    </label>
  );
}

const NUDGES = [
  { label: "←", dx: -1, dy: 0, title: "Move 1px left" },
  { label: "↑", dx: 0, dy: -1, title: "Move 1px up" },
  { label: "↓", dx: 0, dy: 1, title: "Move 1px down" },
  { label: "→", dx: 1, dy: 0, title: "Move 1px right" },
  { label: "⇇", dx: -10, dy: 0, title: "Move 10px left" },
  { label: "⇈", dx: 0, dy: -10, title: "Move 10px up" },
  { label: "⇊", dx: 0, dy: 10, title: "Move 10px down" },
  { label: "⇉", dx: 10, dy: 0, title: "Move 10px right" },
] as const;

export default function App() {
  const [tab, setTab] = useState<Tab>("image");
  const [st, setSt] = useState<Settings>(loadSettings);
  const [fmt, setFmt] = useState<Fmt>(() => loadOutput().fmt);
  const [quality, setQuality] = useState(() => loadOutput().quality);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState<"open" | "export" | null>(null);
  const [calMsg, setCalMsg] = useState("");
  const [calSize, setCalSize] = useState(readCalSize);
  const [calBusy, setCalBusy] = useState(false);
  const [calRev, setCalRev] = useState(0);

  const noticeTimer = useRef<number | undefined>(undefined);
  const savedTimer = useRef<number | undefined>(undefined);
  const pickRef = useRef<HTMLInputElement>(null);
  const multiRef = useRef<HTMLInputElement>(null);
  const calRef = useRef<HTMLInputElement>(null);
  const openSeq = useRef(0);

  const notify = useCallback((msg: string, kind: NoticeKind = "info") => {
    window.clearTimeout(noticeTimer.current);
    setNotice({ kind, msg });
    noticeTimer.current = window.setTimeout(() => setNotice(null), kind === "error" ? 6000 : 3500);
  }, []);
  useEffect(() => () => {
    window.clearTimeout(noticeTimer.current);
    window.clearTimeout(savedTimer.current);
  }, []);

  // ---------- single image ----------
  const main = useRef<WorkerClient | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [dim, setDim] = useState<[number, number]>([0, 0]);
  const [det, setDet] = useState<Detection | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [prev, setPrev] = useState<Prev | null>(null);
  const [zoom, setZoom] = useState(false);
  const [over, setOver] = useState(false);
  const req = useRef(0);
  const getMain = () => (main.current ??= new WorkerClient());

  useEffect(() => () => { main.current?.terminate(); }, []);

  const applyCustomAlpha = useCallback(async (w: WorkerClient) => {
    for (const size of [48, 96]) {
      let data: Float32Array | null = null;
      const raw = localStorage.getItem("alpha" + size);
      if (raw) {
        try {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr) && arr.length === size * size) data = new Float32Array(arr);
        } catch { /* ignore corrupt calibration */ }
      }
      await w.call({ type: "alpha", size, data });
    }
  }, []);

  const openFile = async (f: File | undefined | null) => {
    if (!f) return;
    if (!isImage(f)) { notify("That file is not an image. Choose a PNG, JPG or WebP.", "error"); return; }
    const seq = ++openSeq.current;
    setBusy("open");
    try {
      const w = getMain();
      await applyCustomAlpha(w);
      const r = await w.call<{ w: number; h: number; det: Detection }>({ type: "load", file: f, settings: st });
      if (seq !== openSeq.current) return;
      setFile(f); setDim([r.w, r.h]); setDet(r.det); setPos(null); setPrev(null);
      if (!r.det.found) notify("Watermark not found automatically — click a preview to place the mask.", "info");
    } catch (e) {
      if (seq === openSeq.current) notify("Could not open image: " + e, "error");
    } finally {
      if (seq === openSeq.current) setBusy(null);
    }
  };

  const eff: Detection | null = det && (pos ? { ...det, x: pos.x, y: pos.y } : det);
  const maskLeft = det ? Math.max(0, dim[0] - det.size) : 0;
  const maskTop = det ? Math.max(0, dim[1] - det.size) : 0;

  const placeMask = (x: number, y: number) => {
    if (!det) return;
    setPos({ x: clamp(Math.round(x), 0, maskLeft), y: clamp(Math.round(y), 0, maskTop) });
  };
  const setManual = (x: number, y: number) => placeMask(x, y);
  const nudge = (dx: number, dy: number) => eff && placeMask(eff.x + dx, eff.y + dy);

  // Debounced live preview; re-detects automatically unless the user placed the mask manually.
  useEffect(() => {
    if (!file || !det) return;
    const my = ++req.current;
    const t = setTimeout(async () => {
      try {
        const w = getMain();
        let d = det;
        if (!pos) {
          d = (await w.call<{ det: Detection }>({ type: "detect", settings: st })).det;
          if (my !== req.current) return;
          setDet(d);
        }
        const target = pos ? { ...d, x: pos.x, y: pos.y } : d;
        const r = await w.call<Prev>({ type: "preview", settings: st, det: target });
        if (my === req.current) setPrev(r);
      } catch (e) {
        if (my === req.current) notify("Preview failed: " + e, "error");
      }
    }, 130);
    return () => clearTimeout(t);
  }, [file, st, pos, calRev]); // eslint-disable-line react-hooks/exhaustive-deps

  const exportOne = async () => {
    if (!file || !eff || busy) return;
    setBusy("export");
    try {
      const r = await getMain().call<{ blob: Blob }>({ type: "export", settings: st, det: eff, fmt, quality });
      const name = `${base(file.name)}_clean.${blobExt(r.blob)}`;
      download(r.blob, name);
      notify(`Saved ${name}`, "ok");
    } catch (e) {
      notify(String(e), "error");
    } finally {
      setBusy(null);
    }
  };

  const patch = (p: Partial<Settings>) => { setSt((s) => ({ ...s, ...p })); setSaved(false); };
  const saveSettings = () => {
    try {
      localStorage.setItem("settings", JSON.stringify(st));
      localStorage.setItem("output", JSON.stringify({ fmt, quality }));
      setSaved(true);
      window.clearTimeout(savedTimer.current);
      savedTimer.current = window.setTimeout(() => setSaved(false), 3500);
      notify("Settings saved for future uploads.", "ok");
    } catch { notify("Could not save settings in this browser.", "error"); }
  };
  const resetSettings = () => { setSt(DEFAULTS); setPos(null); setSaved(false); notify("Settings reset to defaults.", "info"); };

  // ---------- batch ----------
  const [rows, setRows] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [batchOver, setBatchOver] = useState(false);
  const [zipping, setZipping] = useState(false);
  const cancel = useRef(false);

  const addFiles = (fs: FileList | File[]) => {
    if (running) { notify("Wait for the current batch to finish, or cancel it first.", "info"); return; }
    const images = Array.from(fs).filter(isImage);
    if (!images.length) { notify("No image files were found in that selection.", "error"); return; }
    setRows((r) => [...r, ...images.map((file) => ({ file, status: "queued" as const }))]);
  };

  const runBatch = async () => {
    if (running || !rows.length) return;
    const queue = rows;
    setRunning(true); setCancelling(false); cancel.current = false;
    setRows((r) => r.map((row) => ({ ...row, status: "queued", ncc: undefined, blob: undefined, msg: undefined })));
    const n = Math.max(1, Math.min(queue.length, 4, (navigator.hardwareConcurrency || 4) - 1));
    const pool = Array.from({ length: n }, () => new WorkerClient());
    try {
      for (const w of pool) await applyCustomAlpha(w);
      let next = 0, ok = 0, failed = 0;
      const upd = (i: number, p: Partial<Row>) => setRows((r) => r.map((x, k) => (k === i ? { ...x, ...p } : x)));
      await Promise.all(pool.map(async (w) => {
        while (!cancel.current) {
          const i = next++;
          if (i >= queue.length) return;
          const row = queue[i];
          upd(i, { status: "working" });
          try {
            const r = await w.call<{ blob: Blob; det: Detection }>({ type: "batch", file: row.file, settings: st, fmt, quality });
            upd(i, { status: "done", blob: r.blob, ncc: r.det.ncc });
            ok++;
          } catch (e) {
            upd(i, { status: "error", msg: String(e) });
            failed++;
          }
        }
      }));
      if (cancel.current && ok + failed < queue.length) notify(`Batch cancelled after ${ok + failed} of ${queue.length}.`, "info");
      else if (failed) notify(`Cleaned ${ok} image${ok === 1 ? "" : "s"}; ${failed} failed.`, "error");
      else notify(`Cleaned ${ok} image${ok === 1 ? "" : "s"}.`, "ok");
    } catch (e) {
      notify("Batch failed: " + e, "error");
    } finally {
      pool.forEach((w) => w.terminate());
      setRunning(false);
      setCancelling(false);
    }
  };

  const zipAll = async () => {
    if (zipping) return;
    setZipping(true);
    try {
      const files: Record<string, Uint8Array> = {};
      for (const r of rows) if (r.blob) {
        const stem = base(r.file.name);
        const ext = blobExt(r.blob);
        let name = `${stem}_clean.${ext}`;
        let n = 2;
        while (Object.prototype.hasOwnProperty.call(files, name)) name = `${stem}_clean (${n++}).${ext}`;
        files[name] = new Uint8Array(await r.blob.arrayBuffer());
      }
      const count = Object.keys(files).length;
      if (!count) { notify("Nothing to download yet. Clean an image first.", "info"); return; }
      download(new Blob([zipSync(files, { level: 0 })], { type: "application/zip" }), "cleaned-images.zip");
      notify(`Zipped ${count} image${count === 1 ? "" : "s"}.`, "ok");
    } catch (e) {
      notify("Could not create the zip: " + e, "error");
    } finally {
      setZipping(false);
    }
  };

  const done = rows.filter((r) => r.status === "done").length;
  const finished = rows.filter((r) => r.status === "done" || r.status === "error").length;
  const pct = rows.length ? Math.round((finished / rows.length) * 100) : 0;

  // ---------- calibration ----------
  const calibrate = async (f: File | undefined | null) => {
    if (!f) return;
    setCalBusy(true);
    setCalMsg("Reading the reference image…");
    try {
      const bmp = await createImageBitmap(f);
      const c = document.createElement("canvas");
      c.width = bmp.width; c.height = bmp.height;
      const g = c.getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      const id = g.getImageData(0, 0, c.width, c.height);
      bmp.close();
      const r = alphaFromBlack({ data: id.data, width: id.width, height: id.height });
      if (!r) {
        setCalMsg("No sparkle found. Use a Gemini image generated on a pure black background, with the sparkle in the bottom-right corner.");
        notify("No sparkle found in that image.", "error");
        return;
      }
      localStorage.setItem("alpha" + r.size, JSON.stringify(Array.from(r.alpha, (v) => Math.round(v * 1000) / 1000)));
      localStorage.removeItem("alpha" + (r.size === 48 ? 96 : 48));
      setCalSize(r.size);
      setCalMsg(`Saved a ${r.size}px logo map. The preview now uses the real sparkle shape.`);
      await applyCustomAlpha(getMain());
      setCalRev((v) => v + 1);
      notify("Calibration saved — the preview now uses the real sparkle shape.", "ok");
    } catch (e) {
      setCalMsg(String(e));
      notify("Could not read that calibration image: " + e, "error");
    } finally {
      setCalBusy(false);
    }
  };

  const clearCal = async () => {
    localStorage.removeItem("alpha48");
    localStorage.removeItem("alpha96");
    setCalSize(0);
    setCalMsg("Calibration cleared — using the built-in sparkle shape.");
    try {
      await applyCustomAlpha(getMain());
      setCalRev((v) => v + 1);
      notify("Calibration cleared.", "ok");
    } catch (e) { notify(String(e), "error"); }
  };

  // ---------- settings panel ----------
  const knob = (k: (typeof KNOBS)[number]) => {
    const v = Number(st[k.key]);
    const id = "knob-" + k.key;
    const set = (n: number) => patch({ [k.key]: Number(clamp(n, k.min, k.max).toFixed(4)) } as Partial<Settings>);
    return (
      <div className="knob" key={k.key}>
        <div className="row">
          <label htmlFor={id} title={k.tip}>{k.label} <span className="tip" title={k.tip} aria-hidden="true">i</span></label>
          <span className="val">
            <button type="button" aria-label={`Decrease ${k.label}`} onClick={() => set(v - k.step)}>−</button>
            <b>{showNum(v, k.step)}</b>
            <button type="button" aria-label={`Increase ${k.label}`} onClick={() => set(v + k.step)}>+</button>
          </span>
        </div>
        <input id={id} type="range" min={k.min} max={k.max} step={k.step} value={v}
          title={k.tip} aria-label={k.label} onChange={(e) => set(+e.target.value)} />
      </div>
    );
  };

  const settingsPanel = (
    <div className="card settings-card">
      <div className="card-head">
        <div>
          <h2>Cleanup settings</h2>
          <p className="sub">Tune detection and repair, then save to reuse.</p>
        </div>
        <button type="button" className="btn sm" onClick={saveSettings}>Save</button>
      </div>
      <div className={"note" + (saved ? " ok" : "")}>
        {saved ? "✓ Settings saved — they will be used for every upload." : "Everything runs locally in your browser. Nothing leaves this device."}
      </div>

      <div className="fields">
        <div>
          <label className="l" htmlFor="opaque-fill">Opaque fill</label>
          <select id="opaque-fill" value={st.opaqueFill}
            onChange={(e) => patch({ opaqueFill: e.target.value as Settings["opaqueFill"] })}>
            <option value="auto">Auto (on for high white)</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </div>
        <div>
          <label className="l" htmlFor="stamp-opacity">Stamp opacity</label>
          <select id="stamp-opacity" value={st.opacity}
            onChange={(e) => patch({ opacity: +e.target.value })}>
            <option value={0}>Auto (measured from image)</option>
            <option value={1}>1.0 (solid)</option>
            <option value={0.62}>0.62 (semi-transparent)</option>
            <option value={0.3}>0.30 (faint)</option>
          </select>
        </div>
      </div>

      <div className="knobs">{KNOBS.map(knob)}</div>

      <div className="fields">
        <div>
          <label className="l" htmlFor="output-format">Output format</label>
          <select id="output-format" value={fmt}
            onChange={(e) => { setFmt(e.target.value as Fmt); setSaved(false); }}>
            <option value="image/png">PNG (lossless)</option>
            <option value="image/jpeg">JPG</option>
            <option value="image/webp">WebP</option>
          </select>
        </div>
        {fmt !== "image/png" && (
          <div className="knob" style={{ margin: 0 }}>
            <div className="row"><label htmlFor="output-quality">Quality</label><span className="val"><b>{Math.round(quality * 100)}</b></span></div>
            <input id="output-quality" type="range" min={0.5} max={1} step={0.01} value={quality}
              aria-label="Output quality" onChange={(e) => { setQuality(+e.target.value); setSaved(false); }} />
          </div>
        )}
      </div>

      <details className="cal">
        <summary>Calibrate with the real logo <span className="badge">best quality</span></summary>
        <p className="sub">Ask Gemini for any image on a pure black background, then upload it here. The app learns the exact sparkle shape and stores it in this browser.</p>
        <div className="cal-actions">
          <button type="button" className="btn sm" disabled={calBusy} onClick={() => calRef.current?.click()}>
            {calBusy ? "Reading…" : "Choose reference image"}
          </button>
          <button type="button" className="btn sm ghost" disabled={!calSize || calBusy} onClick={() => { void clearCal(); }}>
            Clear calibration
          </button>
          <input ref={calRef} type="file" accept="image/*" hidden
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void calibrate(f); }} />
        </div>
        <div className={"cal-status" + (calSize ? " on" : "")}>
          {calSize ? `✓ Using a calibrated ${calSize}px logo map` : "Using the built-in sparkle shape"}
        </div>
        {calMsg && <div className="mono">{calMsg}</div>}
      </details>
    </div>
  );

  return (
    <>
      {notice && <div className={"toast " + notice.kind} role="status" aria-live="polite">{notice.msg}</div>}
      <header>
        <div className="brand">
          <span className="logo" aria-hidden="true">✦</span>
          <div>
            <h1>Sparkle Remover</h1>
            <p>Runs 100% in your browser — nothing is uploaded.</p>
          </div>
        </div>
        <span className="privacy">Private by design</span>
      </header>

      <div className="tabs" role="tablist" aria-label="Workspace">
        <button type="button" role="tab" aria-selected={tab === "image"}
          className={"tab" + (tab === "image" ? " on" : "")} onClick={() => setTab("image")}>Image</button>
        <button type="button" role="tab" aria-selected={tab === "batch"}
          className={"tab" + (tab === "batch" ? " on" : "")} onClick={() => setTab("batch")}>Batch</button>
        <button type="button" className="tab" disabled title="Planned: an ffmpeg.wasm pipeline for short clips">Video <span className="soon">soon</span></button>
      </div>

      {tab === "image" && (
        <main>
          <div className="card image-card">
            <div className={"drop" + (over ? " over" : "") + (busy === "open" ? " busy" : "")}
              role="button" tabIndex={0} aria-label="Choose an image"
              onClick={() => pickRef.current?.click()}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pickRef.current?.click(); } }}
              onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setOver(true); }}
              onDragEnter={(e) => { e.preventDefault(); setOver(true); }}
              onDragLeave={(e) => { if (e.currentTarget === e.target) setOver(false); }}
              onDrop={(e) => { e.preventDefault(); setOver(false); void openFile(e.dataTransfer.files[0]); }}>
              {busy === "open"
                ? <><span className="drop-icon pulse" aria-hidden="true">✦</span><span>Opening image…</span></>
                : file
                  ? <><span className="file-name">{file.name}</span><span className="hint">{dim[0]}×{dim[1]} · click to change</span></>
                  : <><span className="drop-icon" aria-hidden="true">✦</span><span>Drop an image here or click to choose</span><span className="hint">PNG, JPG or WebP · stays on your device</span></>}
              <input ref={pickRef} type="file" accept="image/*" hidden
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void openFile(f); }} />
            </div>

            <div className="preview-head">
              <span>Click a preview to place the mask</span>
              <button type="button" className="btn sm" onClick={() => setZoom(!zoom)} aria-pressed={zoom}>
                Zoom {zoom ? "on" : "off"}
              </button>
            </div>

            <div className="pair">
              <div>
                <b>ORIGINAL</b>
                <Preview data={prev?.orig} w={prev?.cw ?? 0} h={prev?.ch ?? 0} zoom={zoom} det={eff} p={prev}
                  onPick={(x, y) => setManual(x - (det?.size ?? 0) / 2, y - (det?.size ?? 0) / 2)} label="Original" />
              </div>
              <div>
                <b>CLEANED</b>
                <Preview data={prev?.cleaned} w={prev?.cw ?? 0} h={prev?.ch ?? 0} zoom={zoom} det={eff} p={prev}
                  onPick={(x, y) => setManual(x - (det?.size ?? 0) / 2, y - (det?.size ?? 0) / 2)} label="Cleaned" />
              </div>
            </div>

            <div className={"meta" + (eff && !eff.found ? " warn" : "")} aria-live="polite">
              {eff
                ? <>
                  <span className={"pill " + (pos ? "manual" : "auto")}>{pos ? "Manual" : "Auto"}</span>
                  <span>pos ({eff.x}, {eff.y})</span>
                  <span>match {(eff.ncc * 100).toFixed(1)}%</span>
                  <span>opacity {prev?.opacity ?? "–"}</span>
                  {!eff.found && <span className="low">low confidence — click to place</span>}
                </>
                : "No image loaded"}
            </div>

            <h3>Watermark position</h3>
            <div className="pos">
              <NumField label="X" value={eff?.x ?? null} disabled={!eff} onCommit={(n) => eff && setManual(n, eff.y)} />
              <NumField label="Y" value={eff?.y ?? null} disabled={!eff} onCommit={(n) => eff && setManual(eff.x, n)} />
            </div>
            <button type="button" className="btn sm" disabled={!pos} onClick={() => setPos(null)}>↻ Auto-detect</button>
            <div className="nudge">
              {NUDGES.map((n) => (
                <button type="button" key={n.label + n.dx + n.dy} className="sq" title={n.title}
                  aria-label={n.title} disabled={!eff} onClick={() => nudge(n.dx, n.dy)}>{n.label}</button>
              ))}
            </div>
            <p className="hint center">Tip: use the X/Y boxes and nudge buttons to fine-tune the mask.</p>
          </div>
          {settingsPanel}
        </main>
      )}

      {tab === "batch" && (
        <main>
          <div className="card batch-card">
            <div className={"drop" + (batchOver ? " over" : "") + (running ? " disabled" : "")}
              role="button" tabIndex={running ? -1 : 0} aria-label="Add images to the batch"
              onClick={() => { if (!running) multiRef.current?.click(); }}
              onKeyDown={(e) => { if (!running && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); multiRef.current?.click(); } }}
              onDragOver={(e) => { e.preventDefault(); if (!running) setBatchOver(true); }}
              onDragEnter={(e) => { e.preventDefault(); if (!running) setBatchOver(true); }}
              onDragLeave={(e) => { if (e.currentTarget === e.target) setBatchOver(false); }}
              onDrop={(e) => { e.preventDefault(); setBatchOver(false); if (!running) addFiles(e.dataTransfer.files); }}>
              <span className="drop-icon" aria-hidden="true">✦</span>
              <span>{running ? "Batch in progress…" : "Drop many images here or click to choose"}</span>
              <span className="hint">Cleaned with a parallel worker pool · PNG, JPG or WebP</span>
              <input ref={multiRef} type="file" accept="image/*" multiple hidden
                onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
            </div>

            <div className="progress-head">
              <span>{finished} of {rows.length} finished{done ? ` · ${done} ready` : ""}</span>
              <b>{pct}%</b>
            </div>
            <div className="prog"><i style={{ width: `${pct}%` }} /></div>

            <div className="batch-actions">
              <button type="button" className="btn fill" disabled={running || !rows.length} onClick={() => { void runBatch(); }}>
                {running ? "Working…" : `${done && done === rows.length ? "Re-clean" : "Clean"} ${rows.length} image${rows.length === 1 ? "" : "s"}`}
              </button>
              <button type="button" className="btn" disabled={!running} onClick={() => { cancel.current = true; setCancelling(true); }}>
                {cancelling ? "Cancelling…" : "Cancel"}
              </button>
              <button type="button" className="btn dark" disabled={!done || running || zipping} onClick={() => { void zipAll(); }}>
                {zipping ? "Zipping…" : "Download all (.zip)"}
              </button>
              <button type="button" className="btn ghost" disabled={running || !rows.length} onClick={() => setRows([])}>Clear</button>
            </div>

            <div className="table-wrap">
              <table>
                <thead><tr><th>File</th><th>Status</th><th>Match</th><th><span className="sr-only">Save</span></th></tr></thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      <td className="file-cell"><span>{r.file.name}</span><small>{fmtBytes(r.file.size)}</small></td>
                      <td>
                        <span className={"status " + r.status}>{r.status}</span>
                        {r.msg && <span className="row-msg">{r.msg}</span>}
                      </td>
                      <td>{r.ncc != null ? `${(r.ncc * 100).toFixed(0)}%` : ""}</td>
                      <td>{r.blob && (
                        <button type="button" className="btn sm" onClick={() => download(r.blob!, `${base(r.file.name)}_clean.${blobExt(r.blob!)}`)}>Save</button>
                      )}</td>
                    </tr>
                  ))}
                  {!rows.length && <tr><td colSpan={4} className="empty-row">Add a few images to get started.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
          {settingsPanel}
        </main>
      )}

      <footer className="foot">
        Removes the visible sparkle only — not invisible watermarks such as SynthID. Use it on media you own.
      </footer>

      {tab === "image" && (
        <div className="bar">
          <div className="bar-inner">
            <button type="button" className="btn ghost" onClick={resetSettings}>↺ Reset</button>
            <button type="button" className="btn fill" disabled={!file || !eff || !!busy} onClick={() => { void exportOne(); }}>
              {busy === "export" ? "Preparing…" : "Apply & download"}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
