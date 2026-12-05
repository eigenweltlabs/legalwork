/**
 * Tells the local server when the network may be back, so a signed-in account
 * that is waiting between token refreshes (offline) reconnects at once instead
 * of at its next scheduled attempt (up to 60 s later).
 *
 * Electron has no main-process event for this: `net.isOnline()` is read every
 * 2 s (no network traffic, it asks Chromium's network-change notifier) and a
 * change from offline to online is reported. A wake from sleep is reported too,
 * after a short settle delay. The server limits what it does with these
 * signals (at most one attempt per 5 s, and only while it is waiting).
 *
 * Injected with Electron modules so tests run without Electron.
 */

const POLL_MS = 2_000;
const RESUME_SETTLE_MS = 2_000;

export class NetworkWatch {
  /**
   * @param {{
   *   isOnline: () => boolean,
   *   powerMonitor?: { on: (event: string, listener: () => void) => unknown, off?: (event: string, listener: () => void) => unknown },
   *   onBack: (reason: "online" | "resume") => void,
   *   pollMs?: number,
   *   resumeSettleMs?: number,
   * }} options
   */
  constructor(options) {
    this.isOnline = options.isOnline;
    this.powerMonitor = options.powerMonitor ?? null;
    this.onBack = options.onBack;
    this.pollMs = options.pollMs ?? POLL_MS;
    this.resumeSettleMs = options.resumeSettleMs ?? RESUME_SETTLE_MS;
    this.online = true;
    this.pollTimer = null;
    this.resumeTimer = null;
    this.resumeListener = null;
  }

  start() {
    if (this.pollTimer) return;
    this.online = this.read(true);
    this.pollTimer = setInterval(() => this.check(), this.pollMs);
    this.pollTimer.unref?.();
    if (this.powerMonitor) {
      this.resumeListener = () => {
        if (this.resumeTimer) clearTimeout(this.resumeTimer);
        this.resumeTimer = setTimeout(() => {
          this.resumeTimer = null;
          this.report("resume");
        }, this.resumeSettleMs);
        this.resumeTimer.unref?.();
      };
      try {
        this.powerMonitor.on("resume", this.resumeListener);
      } catch {
        this.resumeListener = null;
      }
    }
  }

  check() {
    const online = this.read(this.online);
    const back = online && !this.online;
    this.online = online;
    if (back) this.report("online");
  }

  read(fallback) {
    try {
      return this.isOnline() === true;
    } catch {
      return fallback;
    }
  }

  report(reason) {
    try {
      this.onBack(reason);
    } catch {
      // A signal is a hint; the server's own schedule still reconnects.
    }
  }

  dispose() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    if (this.resumeListener) {
      try {
        this.powerMonitor?.off?.("resume", this.resumeListener);
      } catch {
        // shutting down
      }
      this.resumeListener = null;
    }
  }
}
