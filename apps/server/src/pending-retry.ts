/**
 * Work that is tried again for whatever is not done yet: one pass at a time, a pause between
 * passes, and an end after `attempts` passes. Adding ids while a pass runs or waits joins that
 * chain of passes and never starts a second one.
 */
export function pendingRetry(options: {
  retryMs: number;
  attempts: number;
  /** Runs the pass after whatever else is queued. */
  enqueue: (pass: () => Promise<void>) => void;
  /** Tries every pending id and takes out the ones that need no further try. */
  pass: (pending: Set<string>) => Promise<void>;
}) {
  const pending = new Set<string>();
  let attempts = 0, queued = false, timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    queued = true;
    options.enqueue(async () => {
      queued = false;
      // A pass that fails as a whole leaves its ids pending, like a failed id.
      try { await options.pass(pending); } catch { /* tried again below */ }
      attempts += 1;
      // A pass queued meanwhile continues the chain: a timer here would start a second one.
      if (pending.size > 0 && attempts < options.attempts && !queued) {
        timer = setTimeout(run, options.retryMs);
        timer.unref?.();
      }
    });
  };
  return {
    add(ids: Iterable<string>) {
      for (const id of ids) pending.add(id);
      attempts = 0;
      clearTimeout(timer);
      timer = undefined;
      if (!queued) run();
    },
  };
}
