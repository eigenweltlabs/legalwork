import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-engine-startup-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const engine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/model") return Response.json({ location: { directory: root }, data: [] });
    return Response.json({ message: `Unexpected fixture endpoint ${path}` }, { status: 404 });
  } });
  cleanups.push(() => { engine.stop(true); });
  const startup = Promise.withResolvers<void>();
  startup.promise.catch(() => {});
  const workspace: WorkspaceInfo = { id: "matter", name: "Matter", path: root, preset: "starter", workspaceType: "local" };
  const config: ServerConfig = { host: "127.0.0.1", port: 0, token: "fixture-client", hostToken: "fixture-host", workspaces: [workspace],
    configPath: join(root, "server.json"), approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], authorizedRoots: [root], readOnly: false,
    startedAt: 0, tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false, managedEngineStartup: startup.promise };
  const server = await startServer(config);
  cleanups.push(() => server.stop());
  const get = (path: string) => fetch(`http://127.0.0.1:${server.port}/workspace/matter/opencode/api/${path}`, { headers: { Authorization: "Bearer fixture-client" } });
  return { startup, config, engineUrl: engine.url.origin, get };
}

test("the model list waits for a starting engine instead of failing", async () => {
  const f = await fixture();
  const models = f.get("model");
  let settled = false;
  void models.then(() => { settled = true; });
  // Other reads still fail fast while the engine starts.
  expect((await f.get("provider")).status).toBe(503);
  expect(settled).toBe(false);
  // As the engine lifecycle publishes it.
  f.config.opencodeBaseUrl = f.engineUrl;
  f.startup.resolve();
  const response = await models;
  expect(response.status, await response.clone().text()).toBe(200);
  expect((await response.json()).data).toEqual([]);
});

test("the model list fails when the engine does not start", async () => {
  const f = await fixture();
  const models = f.get("model");
  f.startup.reject(new Error("engine_start_failed"));
  expect((await models).status).toBe(503);
});
