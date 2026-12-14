import { runtimeDbPath } from "./runtime-db.js";
import type { ServerConfig } from "./types.js";

/**
 * Work the server starts for this computer and does not wait for: a sync round, the passes after it,
 * a round a timer starts. Kept per runtime database, so that stopping the server waits for it
 * (settleBackgroundWork) and no timer starts more: no work goes on with a store that was closed,
 * or in a folder that is gone.
 */
const running = new Map<string, Set<Promise<unknown>>>();
const cancels = new Set<(config: ServerConfig) => void>();

/** `work`, counted as running for this computer until it ends. */
export function backgroundWork<T>(config: ServerConfig, work: Promise<T>): Promise<T> {
  const key = runtimeDbPath(config);
  let set = running.get(key);
  if (!set) running.set(key, set = new Set());
  const counted = set.add(work);
  const done = () => {
    counted.delete(work);
    if (!counted.size && running.get(key) === counted) running.delete(key);
  };
  work.then(done, done);
  return work;
}

/** `cancel` clears what a module has waiting to start (its timers) for a computer whose work settles. */
export function onBackgroundSettle(cancel: (config: ServerConfig) => void): void {
  cancels.add(cancel);
}

/** Nothing waits to start, and what runs has ended: work that starts more is waited for too. */
export async function settleBackgroundWork(config: ServerConfig): Promise<void> {
  const key = runtimeDbPath(config);
  for (;;) {
    for (const cancel of cancels) cancel(config);
    const set = running.get(key);
    if (!set?.size) return;
    await Promise.allSettled([...set]);
  }
}
