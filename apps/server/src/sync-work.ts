import { runtimeDbPath } from "./runtime-db.js";
import type { ServerConfig } from "./types.js";

/**
 * Sync work the server starts for this computer and does not wait for: a sync round, the passes after
 * it, a round a timer starts, a mirror's round. Kept per runtime database, so that the server's stop
 * tells it to stop (syncWorkSignal), cancels what waits to start, and waits a while for it
 * (stopSyncWork); a test's closer waits for all of it (settleSyncWork). (Not the scheduler of
 * document preparation and OCR: background-work/scheduler.ts.)
 */
const running = new Map<string, Map<Promise<unknown>, string>>();
const cancels = new Set<(config: ServerConfig) => void>();
const controllers = new Map<string, AbortController>();

/** How long the server's stop waits for sync work told to stop: what runs on after it is cut off as the app ends. */
export const SYNC_WORK_STOP_MS = 5_000;

/** `work` (of this `kind`, for the log), counted as running for this computer until it ends. */
export function syncWork<T>(config: ServerConfig, kind: string, work: Promise<T>): Promise<T> {
  const key = runtimeDbPath(config);
  let counted = running.get(key);
  if (!counted) running.set(key, counted = new Map());
  counted.set(work, kind);
  const done = () => {
    counted.delete(work);
    if (!counted.size && running.get(key) === counted) running.delete(key);
  };
  work.then(done, done);
  return work;
}

/** Aborted when the server stops: each kind of sync work stops at its next step. */
export function syncWorkSignal(config: ServerConfig): AbortSignal {
  const key = runtimeDbPath(config);
  let controller = controllers.get(key);
  if (!controller) controllers.set(key, controller = new AbortController());
  return controller.signal;
}

/** `cancel` clears what a module has waiting to start (its timers) for a computer whose work stops. */
export function onSyncWorkStop(cancel: (config: ServerConfig) => void): void {
  cancels.add(cancel);
}

/** Nothing waits to start, and what runs has ended: work that starts more is waited for too. For tests' closers. */
export async function settleSyncWork(config: ServerConfig): Promise<void> {
  await waitForSyncWork(config, Number.POSITIVE_INFINITY);
}

/**
 * The server stops: sync work is told to stop, nothing waits to start, and what runs is waited for,
 * at most `boundMs`. Answers the kinds still running then (and logs them): they are left to end on their own.
 */
export async function stopSyncWork(config: ServerConfig, boundMs = SYNC_WORK_STOP_MS): Promise<string[]> {
  const key = runtimeDbPath(config);
  controllers.get(key)?.abort();
  // Work started after this (a new server on this computer) gets a signal of its own.
  controllers.delete(key);
  const left = await waitForSyncWork(config, boundMs);
  if (left.length) console.warn(`[sync] Stopped without waiting longer for: ${[...new Set(left)].join(", ")}.`);
  return left;
}

async function waitForSyncWork(config: ServerConfig, boundMs: number): Promise<string[]> {
  const key = runtimeDbPath(config), until = Date.now() + boundMs;
  for (;;) {
    for (const cancel of cancels) cancel(config);
    const counted = running.get(key);
    if (!counted?.size) return [];
    const rest = until - Date.now();
    if (rest <= 0) return [...counted.values()];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = Number.isFinite(rest) ? new Promise<void>((done) => { timer = setTimeout(done, rest); }) : null;
    await Promise.race([Promise.allSettled([...counted.keys()]), ...late ? [late] : []]);
    clearTimeout(timer);
  }
}
