import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, TIMEKEEPING_STARTUP_DEFER_MS } from "../server.js";
import { backOfficeTestConfig } from "../back-office/config.test-support.js";
import type { WorkspaceInfo } from "../types.js";

// The window gives up on this request after 10 s (DEFAULT_LEGALWORK_SERVER_TIMEOUT_MS in the app).
const WINDOW_TIMEOUT_MS = 10_000;

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: { project?: boolean; managed?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "timekeeping-startup-route-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const engine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ location: { directory: root }, data: [] }) });
  cleanups.push(() => engine.stop(true));
  const workspaces: WorkspaceInfo[] = options.project === false ? [] : [{ id: "matter", name: "Matter", path: root, preset: "starter", workspaceType: "local" }];
  const config = backOfficeTestConfig(root, { authorizedRoots: [root], workspaces });
  const startup = Promise.withResolvers<void>();
  startup.promise.catch(() => {});
  if (options.managed !== false) config.managedEngineStartup = startup.promise;
  const server = await startServer(config);
  cleanups.push(() => server.stop());
  cleanups.push(() => startup.resolve());
  const base = "http://127.0.0.1:" + server.port;
  const read = () => {
    const startedAt = Date.now();
    const state = { settled: false, ms: 0 };
    const response = fetch(base + "/private-timesheet/activity", { headers: { "x-legalwork-host-token": config.hostToken } })
      .then(result => { state.settled = true; state.ms = Date.now() - startedAt; return result; });
    return { response, state };
  };
  const publishEngine = () => { config.opencodeBaseUrl = engine.url.origin; startup.resolve(); };
  const models = () => fetch(base + "/workspace/matter/opencode/api/model", { headers: { Authorization: "Bearer " + config.token } });
  return { config, startup, read, publishEngine, models };
}

async function profile(response: Promise<Response>) {
  const result = await response;
  expect(result.status).toBe(200);
  expect(typeof (await result.json()).profileId).toBe("string");
}

test("the first activity profile read waits for the first model list after start", async () => {
  const f = await fixture();
  const read = f.read();
  await Bun.sleep(200);
  expect(read.state.settled).toBe(false);
  f.publishEngine();
  // The engine is up, but no model list has been answered yet.
  await Bun.sleep(200);
  expect(read.state.settled).toBe(false);
  expect((await f.models()).status).toBe(200);
  await profile(read.response);
  expect(read.state.ms).toBeGreaterThanOrEqual(400);
  expect(read.state.ms).toBeLessThan(TIMEKEEPING_STARTUP_DEFER_MS);
});

test("without a project no engine starts and the profile read answers at once", async () => {
  const f = await fixture({ project: false });
  const read = f.read();
  await profile(read.response);
  // It did not wait for an engine: that takes the whole deferral, since none is up here.
  expect(read.state.ms).toBeLessThan(TIMEKEEPING_STARTUP_DEFER_MS);
});

test("a failed engine start releases the profile read", async () => {
  const f = await fixture();
  const read = f.read();
  await Bun.sleep(100);
  expect(read.state.settled).toBe(false);
  f.startup.reject(new Error("engine_start_failed"));
  await profile(read.response);
  expect(read.state.ms).toBeLessThan(1_000);
});

test("a start that ends without a published engine releases the profile read", async () => {
  const f = await fixture();
  const read = f.read();
  await Bun.sleep(100);
  f.startup.resolve();
  await profile(read.response);
  expect(read.state.ms).toBeLessThan(1_000);
});

test("without a model list the profile read is released once, before the window gives up", async () => {
  const f = await fixture();
  f.publishEngine();
  const read = f.read();
  await profile(read.response);
  expect(read.state.ms).toBeGreaterThanOrEqual(TIMEKEEPING_STARTUP_DEFER_MS - 100);
  expect(read.state.ms).toBeLessThan(WINDOW_TIMEOUT_MS - 2_000);
  // The wait is spent: later reads answer at once.
  const again = f.read();
  await profile(again.response);
  expect(again.state.ms).toBeLessThan(1_000);
}, 20_000);

test("a remote or unmanaged engine never holds the profile read", async () => {
  const f = await fixture({ managed: false });
  const read = f.read();
  await profile(read.response);
  expect(read.state.ms).toBeLessThan(1_000);
});
