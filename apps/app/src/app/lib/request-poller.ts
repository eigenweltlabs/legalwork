import { isOfficeAddinRuntime } from "./runtime-env";

type PollOptions = {
  intervalMs: number | (() => number | false);
  maxBackoffMs?: number;
  pauseWhenHidden?: boolean;
  /** With pauseWhenHidden false: event wakes still read while hidden, but the timer does not (one catch-up read when shown). */
  pauseTimerWhenHidden?: boolean;
  schedule?: (callback: () => void, ms: number) => () => void;
};

/** One request at a time, with coalesced event wakeups and backoff after failures. */
export function startRequestPolling(run: (signal: AbortSignal) => Promise<unknown>, options: PollOptions) {
  const controller = new AbortController();
  let running = false;
  let pending = false;
  let failures = 0;
  let cancelTimer: (() => void) | undefined;
  const schedule = options.schedule ?? ((callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  });
  const documentHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  const hidden = () => options.pauseWhenHidden !== false && documentHidden();
  const timerHidden = () => hidden() || (options.pauseTimerWhenHidden === true && documentHidden());
  // The Office pane runs a poll only when woken (a server event, focus,
  // becoming visible) or to retry a failure: no timers while it sits idle.
  const interval = () => isOfficeAddinRuntime() ? false : typeof options.intervalMs === "function" ? options.intervalMs() : options.intervalMs;

  const wake = () => {
    if (controller.signal.aborted) return;
    cancelTimer?.();
    cancelTimer = undefined;
    if (hidden()) return;
    if (running) { pending = true; return; }
    running = true;
    void (async () => {
      try {
        await run(controller.signal);
        failures = 0;
      } catch {
        failures++;
      } finally {
        running = false;
        if (controller.signal.aborted) return;
        const next = interval();
        const delay = failures
          ? Math.min(options.maxBackoffMs ?? 60_000, Math.max(next || 3000, 1000) * 2 ** Math.min(failures, 6))
          : pending ? 0 : next;
        pending = false;
        if (delay !== false && !timerHidden()) cancelTimer = schedule(() => { if (timerHidden()) { cancelTimer = undefined; return; } wake(); }, delay);
      }
    })();
  };
  // Shown again: one catch-up read (a hidden window skipped its timer).
  const visible = () => { if (!documentHidden()) wake(); };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
  wake();
  return {
    wake,
    stop: () => {
      controller.abort();
      cancelTimer?.();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
    },
  };
}
