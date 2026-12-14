import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundWork, onBackgroundSettle, settleBackgroundWork } from "./background-work.js";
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
  onBackgroundSettle((config) => { cancelled.push(config.configPath ?? ""); });
  let ended = false;
  void backgroundWork(anna, first.opened.then(() => {
    // Work that starts more: that is waited for too.
    void backgroundWork(anna, second.opened.then(() => { ended = true; }));
  }));
  void backgroundWork(ben, bens.opened);
  let settled = false;
  const settling = settleBackgroundWork(anna).then(() => { settled = true; });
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
  void backgroundWork(anna, Promise.reject(new Error("synthetic"))).catch(() => undefined);
  await settleBackgroundWork(anna);
  bens.open();
  await settleBackgroundWork(ben);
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
  void backgroundWork(config, round.opened.then(() => { ended = true; }));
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
