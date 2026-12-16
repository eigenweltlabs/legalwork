// The server's background-work scheduler (apps/server/src/background-work/scheduler.ts), reached from the Electron
// main process. In-process mode: the embedded server runs in this process and registers the scheduler under a
// global key when it loads. Server-process mode (the default): the scheduler lives in the server's utility process
// and is reached over its parent port (server-process-host.mjs, apps/server/src/background-work/host-bridge.ts)
// through `remoteBackgroundWork`. With a remote server, before the server has loaded, or while its process
// restarts there is none and callers carry on without it.
import os from "node:os";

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
  if (remoteBackgroundWork.connected) return remoteBackgroundWork;
  const value = /** @type {Record<symbol, unknown>} */ (globalThis)[KEY];
  return value && typeof value === "object" && "start" in value && "noteInput" in value
    ? /** @type {BackgroundWork} */ (value)
    : null;
}

const PRIORITY_RUN = os.constants.priority.PRIORITY_BELOW_NORMAL;
const PRIORITY_HELD = os.constants.priority.PRIORITY_LOW;

/** @typedef {import("../../server/src/host-channel.js").WorkMessage} WorkMessage */

/**
 * The scheduler of the server process, as seen from main. `start` answers at once with a job that waits ("queued",
 * paused) until the server's state says otherwise; the server sends its whole state on every change, so
 * `snapshot()` and each job's state and pace are read locally, without a request. Processes bound to a job are
 * main's own children: their priority is set here from the relayed pace, by the scheduler's rule. When the server
 * process exits, every job still open is released (it runs on without the governor and never waits for a server
 * that is gone); the restarted server starts empty and does not know them.
 * @param {{ setProcessPriority?: (pid: number, priority: number) => void, inputIntervalMs?: number, now?: () => number }} [options]
 */
export function createRemoteBackgroundWork(options = {}) {
  const setProcessPriority = options.setProcessPriority ?? os.setPriority;
  // The scheduler counts the app as busy for 2 s after the last input; one message per quarter second keeps its
  // idea of the last input at most this much late (never early) and costs nothing while the user types.
  const inputIntervalMs = options.inputIntervalMs ?? 250;
  const now = options.now ?? Date.now;
  /** @type {((message: WorkMessage) => void) | null} */
  let send = null;
  /** @type {Map<string, ReturnType<typeof makeJob>>} */
  const jobs = new Map();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {ReturnType<BackgroundWork["snapshot"]>} */
  let snapshot = [];
  let lastInputSent = Number.NEGATIVE_INFINITY;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let inputTimer = null;
  let nextId = 1;

  const setPriority = (/** @type {number} */ pid, /** @type {number} */ priority) => {
    try { setProcessPriority(pid, priority); } catch { /* The process already exited. */ }
  };
  const notify = () => { for (const listener of [...listeners]) listener(); };

  /** @param {Parameters<BackgroundWork["start"]>[0]} input */
  function makeJob(input) {
    /** @type {() => void} */
    let grant = () => {};
    /** @type {Map<number, { applied?: number, restore: number }>} */
    const processes = new Map();
    const job = {
      id: `main-${process.pid}-${nextId++}`,
      input,
      /** @type {"queued" | "running" | "finished"} */
      state: /** @type {"queued" | "running" | "finished"} */ ("queued"),
      /** @type {BackgroundJobPace} */
      pace: /** @type {BackgroundJobPace} */ ("pause"),
      finished: false,
      /** @type {Promise<void>} */
      started: new Promise((resolve) => { grant = resolve; }),
      attached: true,
      seen: false,
      applyPriority() {
        const priority = input.origin === "interactive" || (job.state === "running" && job.pace === "run") ? PRIORITY_RUN : PRIORITY_HELD;
        for (const [pid, bound] of processes) {
          if (bound.applied === priority) continue;
          bound.applied = priority;
          setPriority(pid, priority);
        }
      },
      /** @param {ReturnType<BackgroundWork["snapshot"]>[number] | undefined} entry @param {boolean} [released] */
      apply(entry, released = false) {
        if (job.state === "finished") return;
        if (released) job.attached = false;
        if (entry) job.seen = true;
        /** @type {BackgroundJobPace} */
        let pace;
        if (released || (!entry && job.seen)) { job.state = "running"; pace = "run"; }
        else if (!entry) return;
        else if (entry.state === "queued") { job.state = "queued"; pace = "pause"; }
        else { job.state = "running"; pace = entry.state === "paused" ? "pause" : entry.state === "throttled" ? "throttle" : "run"; }
        if (job.state === "running") grant();
        const changed = pace !== job.pace;
        job.pace = pace;
        job.applyPriority();
        if (changed) input.onPace?.(pace, job);
      },
      /** @param {number} done @param {number} [total] */
      progress(done, total) {
        if (job.attached && !job.finished) send?.({ type: "workProgress", id: job.id, done, ...(total !== undefined ? { total } : {}) });
      },
      /** @param {number | undefined} pid @param {number} [restore] */
      bindProcess(pid, restore = PRIORITY_RUN) {
        if (pid === undefined || job.state === "finished") return () => {};
        processes.set(pid, { restore });
        job.applyPriority();
        return () => {
          if (!processes.delete(pid)) return;
          setPriority(pid, restore);
        };
      },
      finish() {
        if (job.state === "finished") return;
        job.state = "finished";
        job.finished = true;
        for (const [pid, bound] of processes) setPriority(pid, bound.restore);
        processes.clear();
        jobs.delete(job.id);
        if (!job.attached) snapshot = snapshot.filter((entry) => entry.id !== job.id);
        if (job.attached) send?.({ type: "workFinish", id: job.id });
      },
    };
    return job;
  }

  const remote = {
    /** True while a server process is connected; `backgroundWork()` answers null otherwise. */
    get connected() { return send !== null; },
    /** @type {BackgroundWork["limits"]} */
    limits: { transcription: { threads: 2, idleUnloadMs: 5 * 60_000, stallMs: 3 * 60_000 } },
    /** @param {Parameters<BackgroundWork["start"]>[0]} input @returns {BackgroundJob} */
    start(input) {
      const job = makeJob(input);
      if (!send) { job.apply(undefined, true); return job; }
      jobs.set(job.id, job);
      send({ type: "workStart", id: job.id, kind: /** @type {any} */ (input.kind), origin: input.origin, label: input.label, cancellable: Boolean(input.cancel) });
      return job;
    },
    snapshot: () => snapshot,
    noteInput() {
      if (!send) return;
      const at = now();
      if (at - lastInputSent >= inputIntervalMs) { lastInputSent = at; send({ type: "workInput" }); return; }
      if (inputTimer) return;
      inputTimer = setTimeout(() => {
        inputTimer = null;
        lastInputSent = now();
        send?.({ type: "workInput" });
      }, lastInputSent + inputIntervalMs - at);
      inputTimer.unref?.();
    },
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /**
     * A message of the server process (server-process-host.mjs). The first state connects it; `post` sends to it.
     * @param {Extract<WorkMessage, { type: "workState" | "workCancel" }>} message
     * @param {(message: WorkMessage) => void} post
     */
    receive(message, post) {
      if (message.type === "workCancel") {
        jobs.get(message.id)?.input.cancel?.();
        return;
      }
      send = post;
      remote.limits = message.limits;
      snapshot = message.jobs;
      for (const job of [...jobs.values()]) job.apply(snapshot.find((entry) => entry.id === job.id));
      notify();
    },
    /** The server process exited: release every open job and disconnect until the next server process reports. */
    disconnect() {
      if (!send) return;
      send = null;
      if (inputTimer) clearTimeout(inputTimer);
      inputTimer = null;
      lastInputSent = Number.NEGATIVE_INFINITY;
      const open = [...jobs.values()];
      jobs.clear();
      for (const job of open) job.apply(undefined, true);
      // Released jobs run now and wait for nothing; their import card says so until the next server reports.
      snapshot = open.map((job) => ({ id: job.id, kind: job.input.kind, origin: job.input.origin, label: job.input.label, state: /** @type {const} */ ("running"), cancellable: Boolean(job.input.cancel) }));
      notify();
    },
  };
  return remote;
}

/** The server process's scheduler; connected by server-process-host.mjs. */
export const remoteBackgroundWork = createRemoteBackgroundWork();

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
