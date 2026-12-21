import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endSyncRun, onSyncWorkStop, openSyncRun, settleSyncWork, stopSyncWork, syncWork, syncWorkRunning, syncWorkSignal } from "./sync-work.js";
import { syncProjectRecords } from "./back-office/project-records.js";
import { scheduleBackOfficeSync, syncBackOffice } from "./back-office/sync.js";
import { syncCalendarRecords } from "./calendar/records.js";
import { scheduleFirmHubSync } from "./firm-hub.js";
import { mirrorSet, type MirrorKind } from "./legal-storage/mirror-engine.js";
import { resumeCopies } from "./project-connections.js";
import { scheduleProjectItemSync, syncProjectItemRecords } from "./project-item-records.js";
import { runProjectSync, scheduleProjectSync } from "./project-sync.js";
import { refreshTaskParts, syncTaskRecords } from "./task-records.js";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { closeBackOfficeStoreForTests } from "./back-office/store.js";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function computer(): Promise<ServerConfig> {
  const root = await mkdtemp(join(tmpdir(), "legalwork-background-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return backOfficeTestConfig(root, { authorizedRoots: [root], startedAt: 0 });
}

/** A promise this test ends itself. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((done) => { open = done; });
  return { opened, open };
}

test("settling waits for what runs, and for what it starts; what waits to start is cancelled; another computer's work is not waited for", async () => {
  const anna = await computer(), ben = await computer();
  const first = gate(), second = gate(), bens = gate();
  const cancelled: string[] = [];
  onSyncWorkStop((config) => { cancelled.push(config.configPath ?? ""); });
  let ended = false;
  void syncWork(anna, "first", first.opened.then(() => {
    // Work that starts more: that is waited for too.
    void syncWork(anna, "second", second.opened.then(() => { ended = true; }));
  }));
  void syncWork(ben, "Ben's", bens.opened);
  let settled = false;
  const settling = settleSyncWork(anna).then(() => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  first.open();
  await first.opened;
  await Promise.resolve();
  expect(settled).toBe(false);
  second.open();
  await settling;
  expect(ended).toBe(true);
  expect(cancelled).toContain(anna.configPath ?? "");
  // A failure in the work does not keep it from settling.
  void syncWork(anna, "failing", Promise.reject(new Error("synthetic"))).catch(() => undefined);
  await settleSyncWork(anna);
  bens.open();
  await settleSyncWork(ben);
});

test("the server's stop waits for the work it started, so nothing runs on after it", async () => {
  const config = await computer();
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(config.configPath ?? "", "..", "data");
  process.env.LEGALWORK_TOKEN_STORE = join(config.configPath ?? "", "..", "tokens.json");
  cleanups.push(async () => {
    await closeBackOfficeStoreForTests(config);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = await startServer(config);
  const round = gate();
  let ended = false;
  void syncWork(config, "round", round.opened.then(() => { ended = true; }));
  let stopped = false;
  const stopping = Promise.resolve(server.stop()).then(() => { stopped = true; });
  try {
    await new Promise((done) => setImmediate(done));
    expect(stopped).toBe(false);
  } finally {
    round.open();
  }
  await stopping;
  expect(ended).toBe(true);
}, 60_000);

test("a stop tells sync work to stop: work that listens ends at once, work that never ends is left after the bound and named", async () => {
  const config = await computer();
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(async () => { warned.mockRestore(); });
  openSyncRun(config);
  const signal = syncWorkSignal(config);
  let ended = false;
  void syncWork(config, "listening round", new Promise<void>((done) => signal.addEventListener("abort", () => { ended = true; done(); }, { once: true })));
  expect(await stopSyncWork(config, 60_000)).toEqual([]);
  expect(ended).toBe(true);
  expect(warned).not.toHaveBeenCalled();
  openSyncRun(config);
  const forever = gate();
  cleanups.push(async () => { forever.open(); });
  void syncWork(config, "stuck upload", forever.opened);
  const started = Date.now();
  expect(await stopSyncWork(config, 200)).toEqual(["stuck upload"]);
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(String(warned.mock.calls[0]?.[0])).toContain("stuck upload");
});

test("a run that ended stays ended: a signal read during the stop's wait or after it is aborted; a new server's run is its own", async () => {
  const config = await computer();
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(async () => { warned.mockRestore(); });
  const first = openSyncRun(config);
  const forever = gate();
  cleanups.push(async () => { forever.open(); });
  void syncWork(config, "stuck upload", forever.opened);
  let duringWait: AbortSignal | undefined;
  setTimeout(() => { duringWait = syncWorkSignal(config); }, 20);
  await stopSyncWork(config, 200);
  expect(duringWait?.aborted).toBe(true);
  expect(syncWorkSignal(config).aborted).toBe(true);
  expect(syncWorkSignal(config)).toBe(first);
  // The next server: its run is not the old one's, and what the old run's work holds stays aborted.
  const second = openSyncRun(config);
  expect(second.aborted).toBe(false);
  expect(syncWorkSignal(config)).toBe(second);
  expect(syncWorkSignal(config, first).aborted).toBe(true);
  endSyncRun(config);
  expect(second.aborted).toBe(true);
});

test("after the run ended, none of the sync work starts and none of its timers is set", async () => {
  const config = await computer();
  openSyncRun(config);
  endSyncRun(config);
  const timers = spyOn(globalThis, "setTimeout");
  cleanups.push(async () => { timers.mockRestore(); });
  const asked = [
    syncBackOffice(config), runProjectSync(config), syncProjectItemRecords(config), syncTaskRecords(config), refreshTaskParts(config, "task-1"),
    syncCalendarRecords(config), scheduleFirmHubSync(config, { force: true }), syncProjectRecords(config), resumeCopies(config),
  ];
  scheduleBackOfficeSync(config, 60_000);
  scheduleProjectSync(config, 60_000);
  scheduleProjectItemSync(config, 60_000);
  // A mirror asked for now is stopped at once.
  const kind: MirrorKind = { name: "test-mirrors", root: () => join(config.configPath ?? "", "..", "mirrors"), stateDir: () => "", open: async () => { throw new Error("not used"); } };
  expect(mirrorSet(kind, config).abort.signal.aborted).toBe(true);
  expect(syncWorkRunning(config)).toEqual([]);
  expect(timers).not.toHaveBeenCalled();
  timers.mockRestore();
  await Promise.all(asked);
  expect(syncWorkRunning(config)).toEqual([]);
});

test("the stop clears what waits to start: the Back Office, project and notes timers, and every mirror", async () => {
  const config = await computer();
  openSyncRun(config);
  const timers = spyOn(globalThis, "setTimeout");
  const cleared = spyOn(globalThis, "clearTimeout");
  cleanups.push(async () => { timers.mockRestore(); cleared.mockRestore(); });
  scheduleBackOfficeSync(config, 60_000);
  scheduleProjectSync(config, 60_000);
  scheduleProjectItemSync(config, 60_000);
  const kind: MirrorKind = { name: "test-mirrors", root: () => join(config.configPath ?? "", "..", "mirrors"), stateDir: () => "", open: async () => { throw new Error("not used"); } };
  const mirrors = mirrorSet(kind, config);
  const set = timers.mock.results.map((result) => result.value);
  expect(set).toHaveLength(3);
  timers.mockRestore();
  await stopSyncWork(config);
  const clearedTimers: unknown[] = cleared.mock.calls.map(([timer]) => timer);
  for (const timer of set) expect(clearedTimers.includes(timer)).toBe(true);
  expect(mirrors.abort.signal.aborted).toBe(true);
});

test("while the server stops, nothing new comes in: a request is turned away, and a change a watcher would report starts nothing", async () => {
  const config = await computer();
  const previous = { LEGALWORK_DATA_DIR: process.env.LEGALWORK_DATA_DIR, LEGALWORK_TOKEN_STORE: process.env.LEGALWORK_TOKEN_STORE };
  process.env.LEGALWORK_DATA_DIR = join(config.configPath ?? "", "..", "data");
  process.env.LEGALWORK_TOKEN_STORE = join(config.configPath ?? "", "..", "tokens.json");
  cleanups.push(async () => {
    await closeBackOfficeStoreForTests(config);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const server = await startServer(config);
  const round = gate();
  void syncWork(config, "round", round.opened);
  // What the start began (the firm hub's first pass) may still run on a slow computer: only what is new counts.
  const before = syncWorkRunning(config);
  const stopping = Promise.resolve(server.stop());
  try {
    await new Promise((done) => setImmediate(done));
    const answer = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(answer.status).toBe(503);
    scheduleProjectItemSync(config, 0);
    scheduleProjectSync(config, 0);
    void syncProjectItemRecords(config);
    expect(syncWorkRunning(config)).toContain("round");
    expect(syncWorkRunning(config).filter((kind) => !before.includes(kind))).toEqual([]);
  } finally {
    round.open();
  }
  await stopping;
  expect(syncWorkRunning(config)).toEqual([]);
}, 60_000);
