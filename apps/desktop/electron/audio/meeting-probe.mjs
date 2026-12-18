const unavailable = () => ({ supported: false, processes: [] });

/** @typedef {{ on: (event: string, listener: (value: any) => void) => unknown, once: (event: string, listener: (value: any) => void) => unknown, postMessage: (value: string) => void, terminate: () => Promise<number> }} MeetingWorker */

/**
 * One reusable metadata reader per platform: it reports "ready" once, then
 * answers one request per poll. A failed reader settles its poll and is not
 * restarted before the retry delay, so a broken reader is not relaunched on
 * every three-second poll.
 */
export class ReusableMeetingProbe {
  /** @param {{createWorker: () => MeetingWorker, normalize?: (processes: object[]) => object[], now?: () => number, startupTimeoutMs?: number, pollTimeoutMs?: number, retryDelayMs?: number}} options */
  constructor({ createWorker, normalize = processes => processes, now = Date.now, startupTimeoutMs = 8000, pollTimeoutMs = 2000, retryDelayMs = 30000 }) {
    this.createWorker = createWorker;
    this.normalize = normalize;
    this.now = now;
    this.startupTimeoutMs = startupTimeoutMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.retryDelayMs = retryDelayMs;
    this.child = null;
    this.pending = null;
    this.ready = false;
    this.retryAt = 0;
  }

  poll() {
    if (this.pending) return this.pending.promise;
    if (this.now() < this.retryAt) return Promise.resolve(unavailable());
    let resolveResult = (_value) => {};
    const promise = new Promise(resolve => { resolveResult = resolve; });
    this.pending = { promise, resolve: resolveResult, sent: false, timer: setTimeout(() => this.fail(), this.ready ? this.pollTimeoutMs : this.startupTimeoutMs) };
    try {
      if (!this.child) this.start();
      this.request();
    } catch { this.fail(); }
    return promise;
  }

  start() {
    const child = this.createWorker();
    this.child = child;
    child.on("message", value => {
      if (this.child !== child) return;
      if (value === "ready" && !this.ready) { this.ready = true; this.request(); return; }
      if (!this.pending?.sent || typeof value?.supported !== "boolean" || !Array.isArray(value.processes)) { this.fail(); return; }
      this.finish({ supported: value.supported, processes: value.supported ? this.normalize(value.processes) : [] });
    });
    child.once("error", () => { if (this.child === child) this.fail(); });
    child.once("exit", () => { if (this.child === child) this.fail(); });
  }

  request() {
    if (!this.ready || !this.pending || this.pending.sent) return;
    this.pending.sent = true;
    clearTimeout(this.pending.timer);
    this.pending.timer = setTimeout(() => this.fail(), this.pollTimeoutMs);
    this.child.postMessage("poll");
  }

  finish(result) {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  fail() { this.retryAt = this.now() + this.retryDelayMs; this.stop(); }
  stop() {
    const child = this.child;
    this.child = null; this.ready = false;
    this.finish(unavailable());
    try { void child?.terminate(); } catch { /* It may already have exited. */ }
  }
  dispose() { this.retryAt = 0; this.stop(); }
}
