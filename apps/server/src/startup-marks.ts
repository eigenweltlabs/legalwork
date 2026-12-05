import { performance } from "node:perf_hooks";

/**
 * Named start-up marks, the same line the desktop main process writes:
 * `[startup] <name> <ms>ms at <epoch ms>`, measured from process start.
 */
export function startupMark(name: string) {
  console.info(`[startup] ${name} ${Math.round(performance.now())}ms at ${Date.now()}`);
}
