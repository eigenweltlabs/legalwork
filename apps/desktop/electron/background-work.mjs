// The server's background-work scheduler (apps/server/src/background-work/scheduler.ts), reached from the Electron
// main process. The embedded server runs in this process and registers the scheduler under a global key when it
// loads; with a remote server, or before the server has loaded, there is none and callers carry on without it.

const KEY = Symbol.for("legalwork.backgroundWork");

/**
 * @typedef {"run" | "throttle" | "pause"} BackgroundJobPace
 * @typedef {{
 *   id: string, state: "queued" | "running" | "finished", pace: BackgroundJobPace,
 *   started: Promise<void>,
 *   progress: (done: number, total?: number) => void,
 *   bindProcess: (pid: number | undefined, restore?: number) => () => void,
 *   finish: () => void,
 * }} BackgroundJob
 * @typedef {{
 *   start: (input: { kind: string, origin: "interactive" | "user" | "background", label: string, cancel?: () => void, onPace?: (pace: BackgroundJobPace, job: BackgroundJob) => void }) => BackgroundJob,
 *   snapshot: () => { id: string, state: "queued" | "running" | "paused" | "throttled", position?: number, waitingFor?: string }[],
 *   noteInput: () => void,
 *   subscribe: (listener: () => void) => () => void,
 *   limits: { transcription: { threads: number, idleUnloadMs: number, stallMs: number } },
 * }} BackgroundWork
 */

/** @returns {BackgroundWork | null} */
export function backgroundWork() {
  const value = /** @type {Record<symbol, unknown>} */ (globalThis)[KEY];
  return value && typeof value === "object" && "start" in value && "noteInput" in value
    ? /** @type {BackgroundWork} */ (value)
    : null;
}

// Input that means "the user is working in this window right now". Plain mouse movement does not count.
const ACTIVE_INPUT = new Set(["rawKeyDown", "keyDown", "char", "mouseDown", "mouseWheel", "gestureScrollBegin",
  "gestureScrollUpdate", "gesturePinchBegin", "touchStart", "touchMove"]);

/**
 * Tells the scheduler about keys, clicks and scrolls in every window of the app, so heavy background work pauses
 * while the user types or interacts and resumes when the app has been quiet for a short while. Event driven: one
 * listener per web contents, nothing polls.
 * @param {import("electron").App} app
 * @param {() => BackgroundWork | null} [scheduler]
 */
export function watchUserInput(app, scheduler = backgroundWork) {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("input-event", (_inputEvent, input) => {
      if (ACTIVE_INPUT.has(input.type)) scheduler()?.noteInput();
    });
  });
}
