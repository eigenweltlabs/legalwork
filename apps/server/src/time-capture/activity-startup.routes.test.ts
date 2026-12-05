import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server.js";
import { backOfficeTestConfig } from "../back-office/config.test-support.js";

test("the first activity profile read waits for the first model list after start", async () => {
  const root = await mkdtemp(join(tmpdir(), "timekeeping-startup-route-"));
  const startup = Promise.withResolvers<void>();
  const config = backOfficeTestConfig(root, { authorizedRoots: [root], workspaces: [{ id: "matter", name: "Matter", path: root, preset: "starter", workspaceType: "local" }] });
  config.managedEngineStartup = startup.promise;
  const server = await startServer(config);
  try {
    const read = fetch("http://127.0.0.1:" + server.port + "/private-timesheet/activity", { headers: { "x-legalwork-host-token": config.hostToken } });
    let settled = false;
    void read.then(() => { settled = true; });
    await Bun.sleep(200);
    expect(settled).toBe(false);
    startup.resolve();
    // The engine is up, but no model list has been answered yet.
    await Bun.sleep(200);
    expect(settled).toBe(false);
    const models = await fetch("http://127.0.0.1:" + server.port + "/workspace/matter/opencode/api/model", { headers: { Authorization: "Bearer " + config.token } });
    expect(models.status).toBe(503);
    const response = await read;
    expect(response.status).toBe(200);
    expect(typeof (await response.json()).profileId).toBe("string");
  } finally {
    startup.resolve();
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});
