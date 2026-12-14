import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onSyncWorkStop, settleSyncWork, stopSyncWork, syncWork, syncWorkSignal } from "./sync-work.js";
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
  const signal = syncWorkSignal(config);
  let ended = false;
  void syncWork(config, "listening round", new Promise<void>((done) => signal.addEventListener("abort", () => { ended = true; done(); }, { once: true })));
  expect(await stopSyncWork(config, 60_000)).toEqual([]);
  expect(ended).toBe(true);
  expect(warned).not.toHaveBeenCalled();
  // Work started after the stop (a new server here) has a signal of its own.
  expect(syncWorkSignal(config).aborted).toBe(false);
  const forever = gate();
  cleanups.push(async () => { forever.open(); });
  void syncWork(config, "stuck upload", forever.opened);
  const started = Date.now();
  expect(await stopSyncWork(config, 200)).toEqual(["stuck upload"]);
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(String(warned.mock.calls[0]?.[0])).toContain("stuck upload");
});
