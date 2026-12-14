import { runtimeDbPath } from "./runtime-db.js";
import type { ServerConfig } from "./types.js";

/**
 * Sync work the server starts for this computer and does not wait for: a sync round, the passes after
 * it, a round a timer starts, a mirror's round. It belongs to a server run: starting the server opens
 * one for its computer (openSyncRun), stopping it ends it for good (stopSyncWork). Work takes the run's
 * signal when it starts (syncWorkSignal) and hands it on to the work it starts; once the run ended the
 * signal is aborted, so work asked to start then does not start, and work running stops at its next
 * step. Work is counted per runtime database, so that the stop waits a while for it and a test's
 * closer waits for all of it (settleSyncWork). (Not the scheduler of document preparation and OCR:
 * background-work/scheduler.ts.)
 */
const running = new Map<string, Map<Promise<unknown>, string>>();
const cancels = new Set<(config: ServerConfig) => void>();
const runs = new Map<string, AbortController>();

/** How long the server's stop waits for sync work told to stop: what runs on after it is cut off as the app ends. */
export const SYNC_WORK_STOP_MS = 2_000;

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

/** The kinds of sync work running for this computer now. */
export function syncWorkRunning(config: ServerConfig): string[] {
  return [...running.get(runtimeDbPath(config))?.values() ?? []];
}

/** The server starts for this computer: a run of its own, whatever an earlier one left running. */
export function openSyncRun(config: ServerConfig): AbortSignal {
  const controller = new AbortController();
  runs.set(runtimeDbPath(config), controller);
  return controller.signal;
}

/**
 * The signal of the run work belongs to: `given` (the run of the work that starts it), else this
 * computer's run. Aborted once that run ended; then nothing starts. Without a server (a test, a
 * command) the computer has a run of its own until a stop ends it.
 */
export function syncWorkSignal(config: ServerConfig, given?: AbortSignal): AbortSignal {
  if (given) return given;
  const key = runtimeDbPath(config);
  let controller = runs.get(key);
  if (!controller) runs.set(key, controller = new AbortController());
  return controller.signal;
}

/** `cancel` clears what a module has waiting to start (its timers) for a computer whose run ends. */
export function onSyncWorkStop(cancel: (config: ServerConfig) => void): void {
  cancels.add(cancel);
}

/** Ends after `ms`, or at once when `signal` aborts. */
export function pauseFor(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((done) => {
    const end = () => { clearTimeout(timer); signal.removeEventListener("abort", end); done(); };
    const timer = setTimeout(end, ms);
    timer.unref?.();
    signal.addEventListener("abort", end, { once: true });
  });
}

/** Nothing waits to start, and what runs has ended: work that starts more is waited for too. For tests' closers. */
export async function settleSyncWork(config: ServerConfig): Promise<void> {
  await waitForSyncWork(config, Number.POSITIVE_INFINITY);
}

/**
 * The server stops: its run ends (work is told to stop, nothing starts after), nothing waits to start,
 * and what runs is waited for, at most `boundMs`; then what waits to start is cleared once more. Answers
 * the kinds still running then (and logs them): they are left to end on their own.
 */
export async function stopSyncWork(config: ServerConfig, boundMs = SYNC_WORK_STOP_MS): Promise<string[]> {
  endSyncRun(config);
  const left = await waitForSyncWork(config, boundMs);
  for (const cancel of cancels) cancel(config);
  if (left.length) console.warn(`[sync] Stopped without waiting longer for: ${[...new Set(left)].join(", ")}.`);
  return left;
}

/** This computer's run ends for good: its signal stays aborted until a server opens a new one. */
export function endSyncRun(config: ServerConfig): void {
  syncWorkSignal(config);
  runs.get(runtimeDbPath(config))?.abort();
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
