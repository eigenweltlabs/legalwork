import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as systemOne from "./systemone.js";
import { readEigenweltConnection, withEigenweltConnectionLock, writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { clearCachedEigenweltPaidManifest, writeCachedEigenweltPaidManifest } from "./eigenwelt-paid-manifest.js";
import { projectSyncStore } from "./project-sync-store.js";
import { runProjectSync } from "./project-sync.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

/**
 * The engine keeps one instance per workspace folder, built from the engine
 * config file as it was then. A sign-in from one workspace rewrote the file,
 * but only that workspace's instance was rebuilt (by the app), so every other
 * workspace kept serving its old provider list: no Eigenwelt models there
 * until it was reopened. The server now reloads the other idle workspaces
 * whenever the Eigenwelt models in the file change.
 */

const priorEnv = { ...process.env };
let temporary: string;
let config: ServerConfig;
let app: Awaited<ReturnType<typeof startServer>>;
let engine: ReturnType<typeof Bun.serve>;
const reloaded: string[] = [];
let statusAsked = 0;

const dir = (id: string) => join(temporary, id);

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "legalwork-eigenwelt-reload-"));
  for (const key of [
    "LEGALWORK_TOKEN_STORE",
    "LEGALWORK_RUNTIME_DB",
    "LEGALWORK_ENV_STORE",
    "LEGALWORK_DATA_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ])
    process.env[key] = join(temporary, key);
  // Unreachable platform: the entitlements poll's model sync just fails quietly.
  process.env.EIGENWELT_PLATFORM_URL = "http://127.0.0.1:9";
  // A stand-in engine: records instance reloads, and ws_busy has a task running.
  engine = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const directory = url.searchParams.get("location[directory]") ?? "";
      if (url.pathname === "/api/rpc/legalwork.managed-settings/refresh") { reloaded.push(directory); return Response.json({ refreshed: true }); }
      if (url.pathname === "/api/session/active") {
        statusAsked++;
        return Response.json({ data: { ses_busy: { type: "running" } } });
      }
      if (url.pathname === "/api/session/ses_busy") return Response.json({ data: { id: "ses_busy", location: { directory: dir("ws_busy") } } });
      return Response.json({});
    },
  });
  const workspaces = ["ws_a", "ws_b", "ws_busy"];
  for (const id of workspaces) await mkdir(dir(id), { recursive: true });
  config = {
    host: "127.0.0.1",
    port: 0,
    token: "client-token",
    hostToken: "owner-token",
    configPath: join(temporary, "config.json"),
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: workspaces.map((id) => ({ id, name: id, path: dir(id), preset: "default", workspaceType: "local" })),
    authorizedRoots: [temporary],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
    opencodeBaseUrl: `http://127.0.0.1:${engine.port}`,
  };
  app = await startServer(config);
});

afterAll(async () => {
  await app?.stop();
  engine?.stop(true);
  await rm(temporary, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key];
  Object.assign(process.env, priorEnv);
});

const call = (method: string, path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${app.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      "x-legalwork-host-token": config.hostToken,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// The reloads run in the background, one workspace after another; the busy
// workspace is checked last, so its status request marks the pass as done.
async function reloadPassDone() {
  for (let attempt = 0; attempt < 100 && statusAsked < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function reset() {
  reloaded.length = 0;
  statusAsked = 0;
}

test("a sign-in from one workspace reloads the other idle workspaces' engines", async () => {
  reset();
  const signIn = await call("PUT", "/workspace/ws_a/eigenwelt/connection", {
    entitlements: { plan: "plus", subscriptionStatus: "active", features: ["premium_models"] },
    platformToken: "access",
    baseURL: "https://paid.gateway.test/v1",
    apiKey: "sk-firm-key",
    models: [{ id: "Eigenwelt Europe" }],
  });
  expect(signIn.status).toBe(200);
  await reloadPassDone();
  // ws_a is the app's own (it reloads it); ws_busy has a task that a reload would abort.
  expect(reloaded).toEqual([dir("ws_b")]);
});

test("a rebuild that leaves the Eigenwelt models as they were reloads nothing", async () => {
  reset();
  // The first entitlements poll after a start always rebuilds the config file.
  expect((await call("GET", "/workspace/ws_a/eigenwelt/entitlements")).status).toBe(200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(reloaded).toEqual([]);
});

test("a sign-out reloads them too, so the models leave every workspace", async () => {
  reset();
  expect((await call("PUT", "/workspace/ws_b/eigenwelt/connection", { disconnect: true })).status).toBe(200);
  await reloadPassDone();
  expect(reloaded).toEqual([dir("ws_a")]);
});

test("account publication can refresh credentials without waiting on its own account-write lock", async () => {
  let readinessRead = false;
  const settings = spyOn(systemOne, "readSystemOneSettings").mockImplementation(async () => {
    await withEigenweltConnectionLock(config, async () => { readinessRead = true; });
    return { providers: [], selection: { providerId: "eigenwelt", model: "EigenJev" } };
  });
  try {
    const result = await call("PUT", "/workspace/ws_a/eigenwelt/connection", {
      platformToken: "new-access", baseURL: "https://paid.gateway.test/v1", apiKey: "new-key", models: [],
    });
    expect(result.status).toBe(200);
    expect(readinessRead).toBe(true);
  } finally { settings.mockRestore(); }
});

test("the account API signs out while preserving an old project without ownership records", async () => {
  const previousPlatform = process.env.EIGENWELT_PLATFORM_URL;
  const requests: string[] = [];
  const platform = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({});
  } });
  process.env.EIGENWELT_PLATFORM_URL = `http://127.0.0.1:${platform.port}`;
  const home = join(temporary, "managed", "legacy"), content = join(temporary, "Documents", "Legacy matter");
  await mkdir(home, { recursive: true }); await mkdir(content, { recursive: true });
  await writeFile(join(content, "contract.txt"), "Preserved document");
  await writeFile(join(home, "history.txt"), "Preserved local history");
  config.projectsDirectory = join(temporary, "managed");
  config.workspaces.push({ id: "legacy", name: "Legacy matter", path: home, contentPath: content, workspaceType: "local", preset: "default" });
  const store = await projectSyncStore(config), projectId = crypto.randomUUID();
  store.saveLink({ workspaceId: "legacy", projectId, orgId: "firm", origin: "remote", role: "member", ownerUserId: "owner", settings: { access: "org", memberIds: [], scope: { documents: true, notes: false, tasks: false, recordings: false, metadata: false, reviews: false, calendar: false } }, confirmed: true, remoteUpdatedAt: null, filesReconciledAt: null, state: "active", allowDeletions: false, lastSyncAt: null, lastError: null, report: null });
  const file = await stat(join(content, "contract.txt"));
  store.fileBase(projectId).put("contract.txt", { path: "contract.txt", sha256: createHash("sha256").update("Preserved document").digest("hex"), size: file.size, mtimeMs: file.mtimeMs });
  try {
    await writeEigenweltConnection(config, { platformURL: `http://127.0.0.1:${platform.port}`, platformToken: "test-access", accessTokenExpiresAt: Date.now() + 3_600_000, account: { userId: "member", orgId: "firm", orgName: "Test firm", userName: "Test member", userEmail: null } });
    const response = await call("PUT", "/workspace/ws_a/eigenwelt/connection", { disconnect: true });
    expect(response.status).toBe(200);
    expect((await readEigenweltConnection(config)).account).toBeNull();
    expect(config.workspaces.some(workspace => workspace.id === "legacy")).toBe(false);
    expect(await readFile(join(content, "contract.txt"), "utf8")).toBe("Preserved document");
    expect(await readFile(join(home, "history.txt"), "utf8")).toBe("Preserved local history");
    expect(requests.some(request => request.startsWith("GET /api/projects") || request.startsWith("GET /api/tasks"))).toBe(false);
  } finally {
    platform.stop(true);
    if (previousPlatform === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
    else process.env.EIGENWELT_PLATFORM_URL = previousPlatform;
  }
});

test("sign-in discovers shared projects without waiting for a background notification or timer", async () => {
  // Clear the startup round while signed out; the fallback timer is a minute away.
  await runProjectSync(config);
  const previousPlatform = process.env.EIGENWELT_PLATFORM_URL, projectId = crypto.randomUUID();
  const scope = { documents: false, notes: false, tasks: false, recordings: false, metadata: false, reviews: false, calendar: false };
  const platform = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (new URL(request.url).pathname === "/api/projects") return Response.json({
      projects: [{ id: projectId, name: "Shared fixture", ownerUserId: "owner", role: "member", access: "org", memberIds: [], scope, fields: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }], nextCursor: null,
    });
    return Response.json({});
  } });
  process.env.EIGENWELT_PLATFORM_URL = `http://127.0.0.1:${platform.port}`;
  try {
    const response = await call("PUT", "/workspace/ws_a/eigenwelt/connection", {
      platformURL: process.env.EIGENWELT_PLATFORM_URL, platformToken: "test-access", accessTokenExpiresAt: Date.now() + 3_600_000,
      account: { userId: "member", orgId: "firm", orgName: "Test firm", userName: "Test member", userEmail: null },
    });
    expect(response.status).toBe(200);
    const store = await projectSyncStore(config);
    for (let attempt = 0; attempt < 150 && !store.linkByProject(projectId); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    const copy = store.linkByProject(projectId);
    expect(copy?.role).toBe("member");
    const list = await (await call("GET", "/workspaces")).json();
    expect(list.items.some((workspace: { id: string }) => workspace.id === copy?.workspaceId)).toBe(true);
  } finally {
    await writeEigenweltConnection(config, { account: null, platformToken: null, refreshToken: null });
    await runProjectSync(config);
    platform.stop(true);
    if (previousPlatform === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
    else process.env.EIGENWELT_PLATFORM_URL = previousPlatform;
  }
});

test("startup returns only the account scope and cached routing without reaching the platform", async () => {
  const account = { userId: "member", orgId: "firm", orgName: "Example", userName: "Test", userEmail: null };
  const routing = { tier: "medium", rank: 0, defaultFor: [] } satisfies import("@legalwork/types/model-routing").ModelRouting;
  const read = async () => {
    const response = await call("GET", "/api/eigenwelt/model-routing");
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    await writeEigenweltConnection(config, { account, platformToken: "test-access" });
    await writeCachedEigenweltPaidManifest(config, {
      baseURL: "https://gateway.test/v1", apiKey: "test-key", models: [{ id: "Sol", routing }],
    });
    expect(await read()).toEqual({
      account: { orgId: account.orgId, userId: account.userId },
      platformURL: process.env.EIGENWELT_PLATFORM_URL,
      modelRouting: { Sol: routing },
    });
    // Even if a manifest is left behind, it cannot identify a signed-out user.
    await writeEigenweltConnection(config, { account: null, platformToken: null, refreshToken: null, entitlements: null });
    expect(await read()).toBeNull();
  } finally {
    await clearCachedEigenweltPaidManifest(config);
    await writeEigenweltConnection(config, { account: null, platformToken: null, refreshToken: null, entitlements: null });
  }
});
