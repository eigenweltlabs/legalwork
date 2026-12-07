import { expect, test } from "bun:test";
import { constants } from "node:os";
import type { ChannelMessage, WorkMessage } from "../host-channel.js";
import { backgroundBudgets } from "./budgets.js";
import { serveBackgroundWork } from "./host-bridge.js";
import { BackgroundWork, type JobPace, type JobSnapshot } from "./scheduler.js";

// The main-process side is plain JavaScript in the desktop app; loaded by URL so this package's type check does not
// pull in Electron code. Typed here to the parts the tests use.
type MainJob = {
  id: string; state: "queued" | "running" | "finished"; pace: JobPace; started: Promise<void>;
  progress(done: number, total?: number): void; bindProcess(pid: number | undefined, restore?: number): () => void; finish(): void;
};
type MainWork = {
  readonly connected: boolean;
  limits: { transcription: { threads: number; idleUnloadMs: number; stallMs: number } };
  start(input: { kind: string; origin: "interactive" | "user" | "background"; label: string; cancel?: () => void; onPace?: (pace: JobPace) => void }): MainJob;
  snapshot(): JobSnapshot[];
  noteInput(): void;
  subscribe(listener: () => void): () => void;
  receive(message: WorkMessage, post: (message: WorkMessage) => void): void;
  disconnect(): void;
};
const mainModule: { createRemoteBackgroundWork: (options?: { setProcessPriority?: (pid: number, priority: number) => void; inputIntervalMs?: number }) => MainWork; backgroundWork: () => unknown } =
  await import(new URL("../../../desktop/electron/background-work.mjs", import.meta.url).href);

const budgets = { quietMs: 40, turnStaleMs: 400, maxPauseMs: { interactive: 0, user: 120, background: 200 }, sliceMs: 60 };
const flush = () => new Promise(resolve => setTimeout(resolve, 10));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A server process (real scheduler + bridge) and main (real client), joined by an in-memory channel that delivers
 * asynchronously like a parent port. */
function serverProcess(main: MainWork, toServer: WorkMessage[] = []) {
  const work = new BackgroundWork({ budgets, log: () => {}, setProcessPriority: () => {} });
  let alive = true;
  const bridge = serveBackgroundWork((message: ChannelMessage) => {
    if (message.type !== "workState" && message.type !== "workCancel") return;
    setTimeout(() => { if (alive) main.receive(message, reply => { toServer.push(reply); setTimeout(() => { if (alive) bridge.receive(reply as Parameters<typeof bridge.receive>[0]); }, 0); }); }, 0);
  }, work);
  return { work, toServer, exit() { alive = false; bridge.close(); main.disconnect(); } };
}

function mainSide() {
  const priorities: [number, number][] = [];
  const main = mainModule.createRemoteBackgroundWork({ setProcessPriority: (pid, priority) => { priorities.push([pid, priority]); }, inputIntervalMs: 10 });
  return { main, priorities };
}

test("limits reach main as soon as the server process loads, before any job", async () => {
  const { main } = mainSide();
  expect(main.connected).toBe(false);
  serverProcess(main);
  await flush();
  expect(main.connected).toBe(true);
  expect(main.limits.transcription).toEqual(backgroundBudgets.transcription);
});

test("an import waits behind running document preparation, shows what it waits for, and starts when that finishes", async () => {
  const { main, priorities } = mainSide();
  const server = serverProcess(main);
  await flush();
  const preparation = server.work.start({ kind: "document-preparation", origin: "user", label: "2 documents", cancel: () => {} });
  const paces: JobPace[] = [];
  const job = main.start({ kind: "transcription", origin: "user", label: "call.m4a", cancel: () => {}, onPace: pace => { paces.push(pace); } });
  const unbind = job.bindProcess(4242, constants.priority.PRIORITY_NORMAL);
  job.progress(0, 60_000);
  let started = false;
  void job.started.then(() => { started = true; });
  await flush();

  expect(job.state).toBe("queued");
  expect(job.pace).toBe("pause");
  expect(main.snapshot().find(item => item.id === job.id)).toMatchObject({ state: "queued", position: 1, waitingFor: "2 documents", kind: "transcription", cancellable: true });
  // Progress goes to the server's list (no state message back for it).
  expect(server.work.snapshot().find(item => item.kind === "transcription")).toMatchObject({ done: 0, total: 60_000 });
  expect(priorities).toEqual([[4242, constants.priority.PRIORITY_LOW]]);
  expect(started).toBe(false);

  preparation.finish();
  await flush();
  expect(started).toBe(true);
  expect(job.state).toBe("running");
  expect(job.pace).toBe("run");
  expect(paces).toEqual(["run"]);
  expect(priorities.at(-1)).toEqual([4242, constants.priority.PRIORITY_BELOW_NORMAL]);

  job.progress(30_000);
  await flush();
  expect(server.work.snapshot().find(item => item.kind === "transcription")).toMatchObject({ done: 30_000, total: 60_000 });
  unbind();
  expect(priorities.at(-1)).toEqual([4242, constants.priority.PRIORITY_NORMAL]);
  job.finish();
  await flush();
  expect(server.work.snapshot()).toEqual([]);
  expect(main.snapshot()).toEqual([]);
});

test("cancelling the preparation starts the waiting import; the scheduler's cancel reaches main's job", async () => {
  const { main } = mainSide();
  const server = serverProcess(main);
  await flush();
  const preparation = server.work.start({ kind: "document-preparation", origin: "user", label: "2 documents", cancel: () => { preparation.finish(); } });
  let cancelled = 0;
  const job = main.start({ kind: "transcription", origin: "user", label: "call.m4a", cancel: () => { cancelled++; job.finish(); } });
  await flush();
  expect(job.state).toBe("queued");

  expect(server.work.cancel(preparation.id)).toBe(true);
  await flush();
  expect(job.state).toBe("running");

  const serverId = server.work.snapshot().find(item => item.kind === "transcription")!.id;
  expect(server.work.cancel(serverId)).toBe(true);
  await flush();
  expect(cancelled).toBe(1);
  await flush();
  expect(server.work.snapshot()).toEqual([]);
});

test("keys and scrolls in main pause the server's background job, with few messages", async () => {
  const { main } = mainSide();
  const server = serverProcess(main);
  await flush();
  const preparation = server.work.start({ kind: "document-preparation", origin: "background", label: "index" });
  expect(preparation.pace).toBe("run");
  for (let i = 0; i < 50; i++) main.noteInput();
  await sleep(20);
  expect(preparation.pace).toBe("pause");
  // One at once, one trailing for the rest of the burst.
  expect(server.toServer.filter(message => message.type === "workInput").length).toBe(2);
  await sleep(budgets.quietMs + 30);
  expect(preparation.pace).toBe("run");
  preparation.finish();
});

test("input pauses main's own import too, and its worker drops to idle priority while paused", async () => {
  const { main, priorities } = mainSide();
  const server = serverProcess(main);
  await flush();
  const paces: JobPace[] = [];
  const job = main.start({ kind: "transcription", origin: "user", label: "call.m4a", onPace: pace => { paces.push(pace); } });
  job.bindProcess(7, constants.priority.PRIORITY_NORMAL);
  await flush();
  expect(job.pace).toBe("run");
  main.noteInput();
  await sleep(10);
  expect(job.pace).toBe("pause");
  expect(priorities.at(-1)).toEqual([7, constants.priority.PRIORITY_LOW]);
  await sleep(budgets.quietMs + 30);
  expect(job.pace).toBe("run");
  expect(paces).toEqual(["run", "pause", "run"]);
  job.finish();
  await flush();
  expect(server.work.snapshot()).toEqual([]);
});

for (const phase of ["queued", "running"] as const) {
  test(`the server process exits while main's import is ${phase}: it is released, and the restarted server has no ghost`, async () => {
    const { main, priorities } = mainSide();
    const first = serverProcess(main);
    await flush();
    const preparation = phase === "queued" ? first.work.start({ kind: "document-preparation", origin: "user", label: "2 documents" }) : null;
    const paces: JobPace[] = [];
    const job = main.start({ kind: "transcription", origin: "user", label: "call.m4a", onPace: pace => { paces.push(pace); } });
    job.bindProcess(9, constants.priority.PRIORITY_NORMAL);
    await flush();
    expect(job.state).toBe(phase);
    if (phase === "queued") expect(main.snapshot().find(item => item.id === job.id)).toMatchObject({ state: "queued", waitingFor: "2 documents" });
    let started = false;
    void job.started.then(() => { started = true; });
    let notified = 0;
    main.subscribe(() => { notified++; });

    first.exit();
    await flush();
    expect(main.connected).toBe(false);
    expect(started).toBe(true);
    expect(job.state).toBe("running");
    expect(job.pace).toBe("run");
    expect(paces.at(-1)).toBe("run");
    expect(priorities.at(-1)).toEqual([9, constants.priority.PRIORITY_BELOW_NORMAL]);
    // Subscribers (the recorder) hear it once, and the released job waits for nothing: the card stops saying so.
    expect(notified).toBe(1);
    expect(main.snapshot() as unknown[]).toEqual([{ id: job.id, kind: "transcription", origin: "user", label: "call.m4a", state: "running", cancellable: false }]);
    preparation?.finish();

    // The supervisor restarts the server: a fresh scheduler, nothing of main's old job.
    const second = serverProcess(main);
    await flush();
    expect(main.connected).toBe(true);
    expect(main.snapshot()).toEqual([]);
    job.finish();
    job.progress(5);
    await flush();
    expect(second.toServer).toEqual([]);
    expect(second.work.snapshot()).toEqual([]);

    // New imports are governed again.
    const next = main.start({ kind: "transcription", origin: "user", label: "next.m4a" });
    await flush();
    expect(second.work.snapshot()).toMatchObject([{ kind: "transcription", label: "next.m4a", state: "running" }]);
    expect(next.state).toBe("running");
    next.finish();
    await flush();
    expect(second.work.snapshot()).toEqual([]);
  });
}

test("a main job arriving twice is one job; unknown ids are ignored", async () => {
  const work = new BackgroundWork({ budgets, log: () => {} });
  const sent: ChannelMessage[] = [];
  const bridge = serveBackgroundWork(message => { sent.push(message); }, work);
  bridge.receive({ type: "workStart", id: "main-1", kind: "transcription", origin: "user", label: "a", cancellable: false });
  bridge.receive({ type: "workStart", id: "main-1", kind: "transcription", origin: "user", label: "a", cancellable: false });
  bridge.receive({ type: "workFinish", id: "main-unknown" });
  bridge.receive({ type: "workProgress", id: "main-unknown", done: 1 });
  expect(work.snapshot()).toHaveLength(1);
  const states = sent.filter((message): message is Extract<ChannelMessage, { type: "workState" }> => message.type === "workState");
  // Never reports main's job under the scheduler's own id.
  expect(states.flatMap(state => state.jobs.map(job => job.id))).toEqual(["main-1"]);
  bridge.receive({ type: "workFinish", id: "main-1" });
  expect(work.snapshot()).toEqual([]);
  bridge.close();
});
