import { performance } from "node:perf_hooks";

/**
 * Named start-up marks in main.log: `[startup] <name> <ms>ms at <epoch ms>`,
 * measured from process start. One line each; they make the order of a launch readable
 * without a profiler.
 */
/**
 * @param {string} name
 * @param {(line: string) => void} [log]
 */
export function startupMark(name, log = console.info) {
  log(`[startup] ${name} ${Math.round(performance.now())}ms at ${Date.now()}`);
}

/**
 * A gate that holds work until main-process initialization has finished.
 * The window is created before that point, so desktop IPC from the renderer
 * waits here and sees the same state it saw when the window came last.
 */
export function createStartupGate() {
  /** @type {() => void} */
  let open = () => {};
  /** @type {Promise<void>} */
  const opened = new Promise((resolve) => { open = resolve; });
  return { opened, open: () => open() };
}

/**
 * Resolves once the renderer has run its bundle ("renderer-loaded", the
 * document's DOMContentLoaded), or after `capMs` ("timeout"), whichever comes
 * first. Importing the embedded server blocks the main process for seconds;
 * starting it after the renderer has run keeps the window's first paint from
 * waiting on that freeze.
 * @param {{ once(event: "dom-ready", listener: () => void): unknown; removeListener(event: "dom-ready", listener: () => void): unknown }} webContents
 * @param {number} capMs
 * @param {(callback: () => void, ms: number) => unknown} [setTimer]
 * @param {(timer: unknown) => void} [clearTimer]
 * @returns {Promise<"renderer-loaded" | "timeout">}
 */
export function rendererLoadedOrTimeout(webContents, capMs, setTimer = (callback, ms) => setTimeout(callback, ms), clearTimer = (timer) => clearTimeout(/** @type {NodeJS.Timeout} */ (timer))) {
  return new Promise((resolve) => {
    const onLoad = () => { clearTimer(timer); resolve("renderer-loaded"); };
    const timer = setTimer(() => { webContents.removeListener("dom-ready", onLoad); resolve("timeout"); }, capMs);
    webContents.once("dom-ready", onLoad);
  });
}

/**
 * Chromium writes localStorage to disk lazily and loses the last writes when
 * the app is ended from outside (shutdown, task manager, crash). The saved
 * start view lives there, so it is written out regularly and before quitting.
 * @param {{ flushStorageData(): void }} session
 * @param {number} intervalMs
 * @param {(callback: () => void, ms: number) => void} [repeat]
 * @returns {() => void} flush now
 */
export function keepStorageFlushed(session, intervalMs, repeat = (callback, ms) => { setInterval(callback, ms).unref(); }) {
  const flush = () => { try { session.flushStorageData(); } catch { /* best effort */ } };
  repeat(flush, intervalMs);
  return flush;
}

/**
 * Older versions let the app windows' session keep the local server's answers (note text, history,
 * file listings) in its HTTP cache on disk, so an erased note stayed readable there. The server now
 * marks every answer no-store; this empties what is left, at every start: the app's own files load
 * from disk, so this cache holds nothing worth keeping and emptying it is cheap. The built-in
 * browser's sessions for websites are separate and stay untouched.
 * @param {{ clearCache(): Promise<void> }} session the session of the app windows
 * @returns {Promise<void>}
 */
export function clearAppHttpCache(session) {
  return Promise.resolve().then(() => session.clearCache()).catch(() => { /* Best effort; the next start tries again. */ });
}
