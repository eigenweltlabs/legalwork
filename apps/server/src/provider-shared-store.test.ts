import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLegalworkRuntimeSettings } from "./legalwork-runtime-config.js";
import { readLegalworkWorkspaceConfig, writeLegalworkWorkspaceConfig } from "./legalwork-workspace-config-store.js";
import { foldProvidersIntoSharedRow, readProjectRuntimeConfig } from "./provider-shared-store.js";
import { GLOBAL_PROVIDERS_ID, readRuntimeOpencodeConfig, writeRuntimeOpencodeConfig, type RuntimeOpencodeConfig } from "./runtime-opencode-config-store.js";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()?.(); });

const lmStudio = (baseURL = "http://localhost:1234/v1", models = ["qwen"]) => ({ package: "@opencode/ai/providers/openai-compatible", name: "LM Studio",
  settings: { baseURL }, models: Object.fromEntries(models.map(id => [id, { name: id }])) });

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-shared-providers-")));
  const previous = { LEGALWORK_RUNTIME_DB: process.env.LEGALWORK_RUNTIME_DB, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.LEGALWORK_RUNTIME_DB = join(root, "runtime.sqlite");
  process.env.XDG_CONFIG_HOME = join(root, "xdg");
  cleanup.push(async () => {
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const ids = ["ws_a", "ws_b", "ws_c"];
  for (const id of ids) await mkdir(join(root, id));
  const config: ServerConfig = { configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "client", hostToken: "host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], authorizedRoots: [root], engineConfigurationMode: "managed",
    workspaces: ids.map(id => ({ id, name: id, path: join(root, id), workspaceType: "local", preset: "starter" })),
    readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
  return { config,
    save: (id: string, value: RuntimeOpencodeConfig) => writeRuntimeOpencodeConfig(config, id, () => value),
    status: (id: string, value: Record<string, unknown>) => writeLegalworkWorkspaceConfig(config, id, () => ({ customProviderModelRefresh: value })),
    own: async (id: string) => Object.keys((await readRuntimeOpencodeConfig(config, id)).providers ?? {}),
    engine: async (id: string) => (await buildLegalworkRuntimeSettings(config, id)).configuration.providers ?? {} };
}

test("a provider added in one project reaches every project, and disconnecting it anywhere removes it everywhere", async () => {
  const { config, engine, own } = await setup();
  const server = await startServer(config);
  cleanup.push(() => server.stop());
  const call = async (id: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${server.port}/workspace/${id}${path}`, { method: body ? "PATCH" : "GET",
      headers: { Authorization: "Bearer client", "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(response.status).toBe(200);
    return response.json();
  };
  await call("ws_a", "/config", { opencode: { providers: { "lm-studio": lmStudio() } }, legalwork: { customProviderModelRefresh: { "lm-studio": { enabled: true } } } });
  for (const id of ["ws_a", "ws_b", "ws_c"]) {
    expect(await engine(id)).toHaveProperty("lm-studio.settings.baseURL", "http://localhost:1234/v1");
    const view = await call(id, "/config");
    expect(view.opencode.providers).toHaveProperty("lm-studio");
    expect(view.legalwork.customProviderModelRefresh["lm-studio"].enabled).toBe(true);
    expect((await call(id, "/events")).items).toHaveLength(1);
    expect(await own(id)).toEqual([]);
  }
  // Another project edits the same connection instead of creating its own copy.
  await call("ws_b", "/config", { opencode: { providers: { "lm-studio": { models: { gemma: { name: "gemma" } } } } } });
  expect(Object.keys((await engine("ws_a"))["lm-studio"]?.models ?? {})).toEqual(["gemma"]);
  expect((await readProjectRuntimeConfig(config, "ws_c")).providerModelSelection).toEqual({ "lm-studio": ["gemma"] });
  // Switching it off stays a choice of one project.
  await call("ws_c", "/providers/lm-studio/enabled", { enabled: false });
  expect((await buildLegalworkRuntimeSettings(config, "ws_c")).providerActivation).toEqual({ "lm-studio": "deny" });
  expect((await buildLegalworkRuntimeSettings(config, "ws_a")).providerActivation).toEqual({});

  await writeRuntimeOpencodeConfig(config, "ws_c", current => ({ ...current, providers: { "lm-studio": lmStudio("http://localhost:9999/v1") } }));
  await call("ws_b", "/config", { opencode: { providers: { "lm-studio": null } } });
  for (const id of ["ws_a", "ws_b", "ws_c"]) expect(await engine(id)).not.toHaveProperty("lm-studio");
  expect((await call("ws_a", "/config")).legalwork.customProviderModelRefresh["lm-studio"]).toMatchObject({ enabled: false, disconnected: true });
});

test("start-up shares providers earlier builds saved per project and merges the models of one connection", async () => {
  const { config, save, status, own, engine } = await setup();
  await save("ws_a", { default_agent: "plan", providers: { "lm-studio": lmStudio(undefined, ["qwen"]), eigenwelt: lmStudio("https://account.example/v1") }, providerModelSelection: { "lm-studio": ["qwen"] } });
  await save("ws_b", { providers: { "lm-studio": lmStudio("http://localhost:1234/v1/", ["gemma"]) }, providerModelSelection: { "lm-studio": ["gemma"] } });
  await status("ws_a", { "lm-studio": { enabled: true, lastUpdatedAt: 1 } });
  expect(await foldProvidersIntoSharedRow(config)).toEqual(["lm-studio"]);
  expect(await own("ws_a")).toEqual(["eigenwelt"]);
  expect(await own("ws_b")).toEqual([]);
  expect((await readRuntimeOpencodeConfig(config, "ws_a")).default_agent).toBe("plan");
  expect(Object.keys((await engine("ws_c"))["lm-studio"]?.models ?? {}).sort()).toEqual(["gemma", "qwen"]);
  expect((await readProjectRuntimeConfig(config, "ws_c")).providerModelSelection).toEqual({ "lm-studio": ["qwen", "gemma"] });
  expect(await readLegalworkWorkspaceConfig(config, GLOBAL_PROVIDERS_ID)).toMatchObject({ customProviderModelRefresh: { "lm-studio": { enabled: true, lastUpdatedAt: 1 } } });
  expect(await foldProvidersIntoSharedRow(config)).toEqual([]);
});

test("a working connection takes a shared ID before a failing one, and the other keeps its own definition", async () => {
  const { config, save, status, own, engine } = await setup();
  await save("ws_a", { providers: { "lm-studio": lmStudio("http://localhost:4321/v1") } });
  await status("ws_a", { "lm-studio": { enabled: true, lastError: "Model endpoint returned HTTP 401." } });
  await save("ws_b", { providers: { "lm-studio": lmStudio() } });
  await foldProvidersIntoSharedRow(config);
  expect(await own("ws_a")).toEqual(["lm-studio"]);
  expect(await engine("ws_a")).toHaveProperty("lm-studio.settings.baseURL", "http://localhost:4321/v1");
  expect(await engine("ws_c")).toHaveProperty("lm-studio.settings.baseURL", "http://localhost:1234/v1");
});

test("leftovers without a key and project file references are not spread to other projects", async () => {
  const { config, save, status, own, engine } = await setup();
  await save("ws_a", { providers: { "lm-studio": lmStudio(), files: { ...lmStudio(), settings: { baseURL: "http://localhost:1/v1", apiKey: "{file:.opencode/key}" } } } });
  await status("ws_a", { "lm-studio": { enabled: true, lastError: "Model endpoint returned HTTP 401." } });
  await save("ws_b", { providers: { "lm-studio-2": lmStudio() } });
  // A connection that worked before is shared even if its last check failed.
  await status("ws_b", { "lm-studio": { enabled: false, disconnected: true }, "lm-studio-2": { enabled: true, lastUpdatedAt: 1, lastError: "Model endpoint returned HTTP 401." } });
  await status("ws_c", { "lm-studio-2": { enabled: false, disconnected: true } });
  expect(await foldProvidersIntoSharedRow(config)).toEqual(["lm-studio-2"]);
  expect((await own("ws_a")).sort()).toEqual(["files", "lm-studio"]);
  expect(Object.keys(await engine("ws_c"))).toEqual(["lm-studio-2"]);
});
