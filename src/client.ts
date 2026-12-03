export class WorkerClient {
  private w: Worker;
  private n = 0;
  private pending = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();

  constructor() {
    this.w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    this.w.onmessage = (e) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      e.data.error ? p.no(new Error(e.data.error)) : p.ok(e.data);
    };
    this.w.onerror = (e) => {
      const err = new Error(e.message || "The image worker failed to start.");
      for (const p of this.pending.values()) p.no(err);
      this.pending.clear();
    };
  }

  call<T = any>(msg: Record<string, unknown>): Promise<T> {
    const id = ++this.n;
    return new Promise<T>((ok, no) => {
      this.pending.set(id, { ok, no });
      this.w.postMessage({ ...msg, id });
    });
  }

  terminate() {
    for (const p of this.pending.values()) p.no(new Error("The image worker was stopped."));
    this.pending.clear();
    this.w.terminate();
  }
}
