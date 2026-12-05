import { expect, test } from "bun:test";
import { constants } from "node:os";
import { BackgroundWork, backgroundWork, type JobPace } from "./scheduler.js";

const budgets = { quietMs: 40, turnStaleMs: 400, maxPauseMs: { interactive: 0, user: 120, background: 200 }, sliceMs: 60 };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const scheduler = (priorities: [number, number][] = []) =>
  new BackgroundWork({ budgets, log: () => {}, setProcessPriority: (pid, priority) => { priorities.push([pid, priority]); } });

test("one job of the lane runs at a time; the next waits visibly and starts when it ends", async () => {
  const work = scheduler();
  const first = work.start({ kind: "document-preparation", origin: "user", label: "A.pdf" });
  const second = work.start({ kind: "transcription", origin: "user", label: "call.wav", cancel: () => {} });
  expect(first.state).toBe("running");
  expect(second.state).toBe("queued");
  expect(work.snapshot().find(job => job.id === second.id)).toMatchObject({ state: "queued", position: 1, waitingFor: "A.pdf", cancellable: true });
  let started = false;
  void second.started.then(() => { started = true; });
  await sleep(5);
  expect(started).toBe(false);
  first.finish();
  await sleep(0);
  expect(started).toBe(true);
  expect(second.state).toBe("running");
  second.finish();
  expect(work.snapshot()).toEqual([]);
});

test("a job the user waits for takes the lane from background work at its next checkpoint", async () => {
  const work = scheduler();
  const background = work.start({ kind: "document-preparation", origin: "background", label: "index" });
  const user = work.start({ kind: "transcription", origin: "user", label: "call.wav" });
  expect(user.state).toBe("running");
  expect(background.state).toBe("queued");
  let resumed = false;
  const waiting = background.checkpoint().then(() => { resumed = true; });
  await sleep(5);
  expect(resumed).toBe(false);
  user.finish();
  await waiting;
  expect(background.state).toBe("running");
});

test("work for the running chat turn starts at once and pauses the lane until it is done", async () => {
  const work = scheduler();
  const job = work.start({ kind: "document-preparation", origin: "user", label: "A.pdf" });
  const read = work.start({ kind: "ocr", origin: "interactive", label: "Read PDF" });
  expect(read.state).toBe("running");
  expect(job.pace).toBe("pause");
  let resumed = false;
  const waiting = job.checkpoint().then(() => { resumed = true; });
  await sleep(5);
  expect(resumed).toBe(false);
  read.finish();
  await waiting;
  expect(job.pace).toBe("run");
});

test("typing throttles a job the user waits for and pauses other work until the app is quiet", async () => {
  const work = scheduler();
  const user = work.start({ kind: "transcription", origin: "user", label: "call.wav" });
  work.noteInput();
  expect(user.pace).toBe("throttle");
  await user.checkpoint();
  user.finish();
  const background = work.start({ kind: "document-preparation", origin: "background", label: "index" });
  work.noteInput();
  expect(background.pace).toBe("pause");
  const at = Date.now();
  for (let i = 0; i < 4; i++) { await sleep(15); work.noteInput(); }
  await background.checkpoint();
  // Resumed only after quietMs without input.
  expect(Date.now() - at).toBeGreaterThanOrEqual(60 + budgets.quietMs - 10);
  expect(background.pace).toBe("run");
  background.finish();
});

test("a chat turn pauses the lane until the turn ends and the app is quiet again", async () => {
  const work = scheduler();
  const paces: JobPace[] = [];
  const job = work.start({ kind: "transcription", origin: "user", label: "call.wav", onPace: pace => { paces.push(pace); } });
  work.noteEngineEvent({ type: "session.status", sessionID: "s1", status: "busy" });
  expect(job.pace).toBe("pause");
  expect(work.activity().turn).toBe(true);
  work.noteEngineEvent({ type: "session.text.delta", sessionID: "s1" });
  work.noteEngineEvent({ type: "session.idle", sessionID: "s1" });
  expect(work.activity().turn).toBe(false);
  expect(job.pace).toBe("throttle");
  await sleep(budgets.quietMs + 20);
  expect(job.pace).toBe("run");
  expect(paces).toEqual(["run", "pause", "throttle", "run"]);
  job.finish();
});

test("nothing starves: under constant activity a paused job gets a slice after maxPauseMs", async () => {
  const work = scheduler();
  const job = work.start({ kind: "document-preparation", origin: "background", label: "index" });
  work.noteEngineEvent({ type: "session.execution.started", sessionID: "s1" });
  const typing = setInterval(() => work.noteInput(), 10);
  try {
    const at = Date.now();
    let units = 0;
    while (Date.now() - at < 900) { await job.checkpoint(); units++; await sleep(20); }
    // Two or more slices of 60 ms in 900 ms, with pauses of at most 200 ms between them.
    expect(units).toBeGreaterThanOrEqual(4);
    expect(job.heldMs).toBeGreaterThan(0);
  } finally { clearInterval(typing); job.finish(); }
});

test("a turn that starts with execution.started ends with execution.succeeded", () => {
  const work = scheduler();
  work.noteEngineEvent({ type: "session.execution.started", sessionID: "s2" });
  expect(work.activity().turn).toBe(true);
  work.noteEngineEvent({ type: "session.execution.succeeded", sessionID: "s2" });
  expect(work.activity().turn).toBe(false);
});

test("a chat turn without an end event stops holding work back after turnStaleMs", async () => {
  const work = scheduler();
  work.noteEngineEvent({ type: "session.status", sessionID: "s1", status: "busy" });
  expect(work.activity().turn).toBe(true);
  await sleep(budgets.turnStaleMs + 50);
  expect(work.activity().turn).toBe(false);
});

test("bound processes run below normal, at idle priority while held, and are reset when unbound", async () => {
  const priorities: [number, number][] = [];
  const work = scheduler(priorities);
  const job = work.start({ kind: "ocr", origin: "background", label: "index" });
  const unbind = job.bindProcess(4242);
  expect(priorities.at(-1)).toEqual([4242, constants.priority.PRIORITY_BELOW_NORMAL]);
  work.noteInput();
  expect(priorities.at(-1)).toEqual([4242, constants.priority.PRIORITY_LOW]);
  await sleep(budgets.quietMs + 20);
  expect(priorities.at(-1)).toEqual([4242, constants.priority.PRIORITY_BELOW_NORMAL]);
  const count = priorities.length;
  work.noteInput(); work.noteInput();
  expect(priorities.length).toBe(count + 1);
  unbind();
  expect(priorities.at(-1)).toEqual([4242, constants.priority.PRIORITY_BELOW_NORMAL]);
  job.finish();
});

test("run() makes the job current for the work it starts and finishes it on failure", async () => {
  const work = scheduler();
  await expect(work.run({ kind: "ocr", origin: "user", label: "A.pdf" }, async job => {
    expect(work.current()).toBe(job);
    await sleep(1);
    expect(work.current()).toBe(job);
    throw new Error("boom");
  })).rejects.toThrow("boom");
  expect(work.current()).toBeUndefined();
  expect(work.snapshot()).toEqual([]);
});

test("a queued job's wait can be cancelled through its signal", async () => {
  const work = scheduler();
  const first = work.start({ kind: "transcription", origin: "user", label: "call.wav" });
  const controller = new AbortController();
  const queued = work.run({ kind: "document-preparation", origin: "user", label: "A.pdf", signal: controller.signal }, async () => "ran");
  controller.abort(new Error("cancelled"));
  await expect(queued).rejects.toThrow("cancelled");
  expect(work.snapshot().map(job => job.id)).toEqual([first.id]);
  first.finish();
});

test("cancel() reaches the job's own cancel and the process-wide instance is shared", () => {
  const work = scheduler();
  let cancelled = false;
  const job = work.start({ kind: "transcription", origin: "user", label: "call.wav", cancel: () => { cancelled = true; } });
  expect(work.cancel(job.id)).toBe(true);
  expect(cancelled).toBe(true);
  expect(work.cancel("missing")).toBe(false);
  job.finish();
  expect(backgroundWork()).toBe(backgroundWork());
  expect(Reflect.get(globalThis, Symbol.for("legalwork.backgroundWork"))).toBe(backgroundWork());
});
