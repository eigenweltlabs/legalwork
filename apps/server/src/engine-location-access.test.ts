import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { startServer } from "./server.js";
import { activeCaptureProfile, timekeepingPreset } from "./time-capture/profile.js";
import { ensureWikiAgentToken } from "./wiki/agent-access.js";
import type { ServerConfig } from "./types.js";

const stops: Array<() => void | Promise<void>> = [], roots: string[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("the engine reads the definitions of a project the shared token cannot see, and nothing else", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-engine-location-"));
  roots.push(root);
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, token: "shared", hostToken: "host", configPath: join(root, "server.json"),
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], workspaces: [], authorizedRoots: [root], readOnly: false,
    startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const active = (await activeCaptureProfile(config)).profileId;
  for (const [id, account] of [["mine", active], ["theirs", "another-account"]]) {
    await mkdir(join(root, id));
    config.workspaces.push({ id, name: id, path: join(root, id), preset: timekeepingPreset(account), workspaceType: "local" });
  }
  const server = await startServer(config);
  stops.push(() => server.stop());
  const engine = await ensureWikiAgentToken(config);
  const get = async (path: string, engineToken?: string) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { authorization: `Bearer ${config.token}`, ...(engineToken ? { "x-legalwork-engine-token": engineToken } : {}) } });
    return `${response.status} ${z.object({ code: z.string() }).parse(await response.json()).code}`;
  };
  // People with the shared token still cannot open the project.
  expect(await get("/workspace/mine/agents/definitions")).toBe("404 workspace_not_found");
  expect(await get("/workspace/mine/commands/definitions")).toBe("404 workspace_not_found");
  // The engine gets past that rule. No engine runs in this test, so the read ends at the engine.
  expect(await get("/workspace/mine/agents/definitions", engine)).toBe("503 opencode_unavailable");
  expect(await get("/workspace/mine/commands/definitions", engine)).toBe("503 opencode_unavailable");
  // A Timekeeping project of another account stays closed, also to the engine.
  expect(await get("/workspace/theirs/agents/definitions", engine)).toBe("404 workspace_not_found");
  // The credential opens nothing else, and the shared token is not that credential.
  expect(await get("/workspaces", engine)).toBe("403 engine_location_endpoint_denied");
  expect(await get("/workspace/mine/agents/definitions", config.token)).toBe("403 engine_location_unauthorized");
});
