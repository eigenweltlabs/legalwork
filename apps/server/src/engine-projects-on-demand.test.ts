import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeEngineProjectRegistryPath } from "./engine-project.js";
import { activateEngineProject, activeEngineProjects, keepLegalworkRuntimeConfigFileFresh, managedEngineSettingsFilePath, writeLegalworkRuntimeConfigFile } from "./legalwork-runtime-config.js";
import { nativeEngineLocationApproved } from "./native-engine-project-registry.js";
import { awaitRegisteredEngineProjects } from "./project-engine-registration.js";
import { GLOBAL_TOOL_PERMISSIONS_ID, writeRuntimeOpencodeConfig } from "./runtime-opencode-config-store.js";
import type { ServerConfig } from "./types.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function fixture(count: number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-on-demand-")));
  const previous = process.env.LEGALWORK_RUNTIME_DB; process.env.LEGALWORK_RUNTIME_DB = join(root, "runtime.sqlite");
  cleanups.push(async () => { if (previous === undefined) delete process.env.LEGALWORK_RUNTIME_DB; else process.env.LEGALWORK_RUNTIME_DB = previous; await rm(root, { recursive: true, force: true }); });
  const workspaces = await Promise.all(Array.from({ length: count }, async (_, index) => {
    const path = join(root, `project-${index}`); await mkdir(path);
    return { id: `ws_${index}`, name: `Project ${index}`, path, preset: "starter", workspaceType: "local" as const };
  }));
  const config: ServerConfig = { configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "fixture", hostToken: "host-fixture", approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], workspaces, authorizedRoots: workspaces.map(item => item.path), readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false, engineConfigurationMode: "native-project", engineProjectsOnDemand: true, opencodeBaseUrl: "http://127.0.0.1:1" };
  return { root, config };
}
const settingsIds = async (config: ServerConfig) => Object.keys(JSON.parse(await readFile(managedEngineSettingsFilePath(config), "utf8")).workspaces).sort();
const admitted = (config: ServerConfig, index: number) => nativeEngineLocationApproved(nativeEngineProjectRegistryPath(config), config.workspaces[index]!.path);

test("start publishes only the primary project; the others stay unadmitted (fail closed)", async () => {
  const { config } = await fixture(4);
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  expect(await settingsIds(config)).toEqual(["ws_0"]);
  expect(await admitted(config, 0)).toBe(true);
  for (const index of [1, 2, 3]) expect(await admitted(config, index)).toBe(false);
  expect(await stat(join(config.workspaces[2]!.path, ".opencode", "opencode.json")).catch(() => null)).toBeNull();
  expect(activeEngineProjects(config).map(item => item.id)).toEqual(["ws_0"]);
});

test("first use publishes the project before admission; an unchanged project writes nothing again", async () => {
  const { config } = await fixture(3);
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  await awaitRegisteredEngineProjects(config, config.workspaces[2]);
  expect(await admitted(config, 2)).toBe(true);
  expect(await admitted(config, 1)).toBe(false);
  expect(await settingsIds(config)).toEqual(["ws_0", "ws_2"]);
  const projection = join(config.workspaces[2]!.path, ".opencode", "opencode.json");
  const before = await stat(projection);
  await activateEngineProject(config, config.workspaces[2]!);
  // A restart with the same settings republishes the project without rewriting its file.
  const restarted: ServerConfig = { ...config, workspaces: config.workspaces.map(item => ({ ...item })) };
  await writeLegalworkRuntimeConfigFile(restarted, "ws_0");
  expect(await admitted(restarted, 2)).toBe(false);
  await activateEngineProject(restarted, restarted.workspaces[2]!);
  expect(await admitted(restarted, 2)).toBe(true);
  const after = await stat(projection);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(after.ino).toBe(before.ino);
});

test("a global change republishes only projects in use; others read it on first use", async () => {
  const { config } = await fixture(3);
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  await activateEngineProject(config, config.workspaces[1]!);
  const stop = keepLegalworkRuntimeConfigFileFresh(config, "ws_0");
  cleanups.push(async () => { stop(); });
  await writeRuntimeOpencodeConfig(config, GLOBAL_TOOL_PERMISSIONS_ID, current => ({ ...current, permissions: [{ action: "shell", resource: "*", effect: "deny" }] }));
  await stop();
  const settings = JSON.parse(await readFile(managedEngineSettingsFilePath(config), "utf8")).workspaces;
  expect(Object.keys(settings).sort()).toEqual(["ws_0", "ws_1"]);
  for (const id of ["ws_0", "ws_1"]) expect(settings[id].configuration.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" });
  expect(await admitted(config, 2)).toBe(false);
  await activateEngineProject(config, config.workspaces[2]!);
  const later = JSON.parse(await readFile(managedEngineSettingsFilePath(config), "utf8")).workspaces;
  expect(later.ws_2.configuration.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" });
});

test("a failed first publication leaves the project unadmitted and is retried on the next use", async () => {
  const { root, config } = await fixture(2);
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  const storage = config.managedEngineStorageDirectory;
  const { writeFile } = await import("node:fs/promises");
  config.managedEngineStorageDirectory = join(root, "blocked"); await writeFile(config.managedEngineStorageDirectory, "not a folder");
  await expect(awaitRegisteredEngineProjects(config, config.workspaces[1])).rejects.toMatchObject({ code: "project_engine_setup_failed" });
  expect(activeEngineProjects(config).map(item => item.id)).toEqual(["ws_0"]);
  config.managedEngineStorageDirectory = storage;
  expect(await admitted(config, 1)).toBe(false);
  await awaitRegisteredEngineProjects(config, config.workspaces[1]);
  expect(await admitted(config, 1)).toBe(true);
});

test("removing a project republishes only the projects in use", async () => {
  const { config } = await fixture(5);
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  await activateEngineProject(config, config.workspaces[3]!);
  config.workspaces = config.workspaces.filter(item => item.id !== "ws_3");
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  expect(await settingsIds(config)).toEqual(["ws_0"]);
  expect(JSON.parse(await readFile(nativeEngineProjectRegistryPath(config), "utf8")).projects).toHaveLength(1);
});

test("projects published by another process stay unadmitted after a restart until used", async () => {
  const { config } = await fixture(3);
  const eager: ServerConfig = { ...config, engineProjectsOnDemand: false };
  await writeLegalworkRuntimeConfigFile(eager, "ws_0");
  for (const index of [0, 1, 2]) expect(await admitted(eager, index)).toBe(true);
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  expect(await admitted(config, 1)).toBe(false);
  expect(await admitted(config, 2)).toBe(false);
});

test("first use also runs the project's support-file check that start no longer does for every project", async () => {
  const { config } = await fixture(2);
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(config.workspaces[1]!.path, ".opencode"), "a stray file");
  await activateEngineProject(config, config.workspaces[1]!);
  expect((await stat(join(config.workspaces[1]!.path, ".opencode"))).isDirectory()).toBe(true);
  expect(await admitted(config, 1)).toBe(true);
});

test("a project's legacy connector row is folded into the shared row on its first use, not at start", async () => {
  const { root, config } = await fixture(3);
  const previousXdg = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = join(root, "xdg");
  cleanups.push(async () => { if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg; });
  const { writeRuntimeOpencodeConfig: write, readGlobalMcpMap, readRuntimeOpencodeConfig } = await import("./runtime-opencode-config-store.js");
  const { importConnectorsIntoSharedRow } = await import("./mcp-shared-store.js");
  const { legalworkRuntimeConfigFilePath } = await import("./legalwork-runtime-config.js");
  const { globalOpenCodeConfigPath } = await import("./mcp.js");
  const legacy = { type: "remote" as const, url: "https://legacy.example/mcp", disabled: false, oauth: {} };
  await write(config, "ws_2", current => ({ ...current, mcp: { servers: { legacy } } }));
  // Start: only the primary project's sources are imported.
  await importConnectorsIntoSharedRow(config, { runtimeConfigFile: legalworkRuntimeConfigFilePath(config), globalOpencodeConfigFile: globalOpenCodeConfigPath(), workspaces: config.workspaces.slice(0, 1) });
  expect((await readGlobalMcpMap(config)).legacy).toBeUndefined();
  await writeLegalworkRuntimeConfigFile(config, "ws_0");
  await activateEngineProject(config, config.workspaces[2]!);
  expect((await readGlobalMcpMap(config)).legacy).toMatchObject({ url: "https://legacy.example/mcp" });
  expect((await readRuntimeOpencodeConfig(config, "ws_2")).mcp?.servers?.legacy).toBeUndefined();
});

test("completed storage migrations are remembered in one file instead of re-reading every receipt", async () => {
  const { root, config } = await fixture(2);
  const { projectSessionMovesPending } = await import("./project-storage-sessions.js");
  const { writeFile, rm: remove } = await import("node:fs/promises");
  for (const workspace of config.workspaces) {
    workspace.previousPath = join(root, `old-${workspace.id}`);
    await writeFile(join(workspace.path, ".project-storage-migration.json"), JSON.stringify({ version: 1, id: workspace.id, source: workspace.previousPath, fingerprints: {}, complete: true, referencesComplete: true }));
  }
  expect(await projectSessionMovesPending(config)).toBe(false);
  // The receipts are not read again once recorded as complete.
  for (const workspace of config.workspaces) await remove(join(workspace.path, ".project-storage-migration.json"));
  expect(await projectSessionMovesPending(config)).toBe(false);
  // A project whose migration is not complete is still found.
  const extra = join(root, "project-new"); await mkdir(extra);
  config.workspaces.push({ id: "ws_new", name: "New", path: extra, preset: "starter", workspaceType: "local", previousPath: join(root, "old-new") });
  await writeFile(join(extra, ".project-storage-migration.json"), JSON.stringify({ version: 1, id: "ws_new", source: join(root, "old-new"), fingerprints: {}, complete: false }));
  expect(await projectSessionMovesPending(config)).toBe(true);
});

async function startServerSteps(config: ServerConfig) {
  const { importConnectorsAtStart } = await import("./mcp-shared-store.js");
  const { legalworkRuntimeConfigFilePath } = await import("./legalwork-runtime-config.js");
  const { globalOpenCodeConfigPath } = await import("./mcp.js");
  await importConnectorsAtStart(config, { runtimeConfigFile: legalworkRuntimeConfigFilePath(config), globalOpencodeConfigFile: globalOpenCodeConfigPath() });
  await writeLegalworkRuntimeConfigFile(config, config.workspaces[0]!.id);
}
const restart = (config: ServerConfig): ServerConfig => ({ ...config, workspaces: config.workspaces.map(item => ({ ...item })) });
const legacyRemote = { type: "remote" as const, url: "https://legacy.example/mcp", disabled: false, oauth: {} };

test("connectors added from another project reach the first turn here after a start, without that project being used", async () => {
  const { root, config } = await fixture(3);
  const previousXdg = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = join(root, "xdg");
  cleanups.push(async () => { if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg; });
  const { addMcp } = await import("./mcp.js");
  // Added from project 1: one in the shared store (current builds), one left
  // in project 1's own row by an earlier build.
  await addMcp(config, "ws_1", "shared-connector", { type: "local", command: ["node", "connector.mjs"] });
  await writeRuntimeOpencodeConfig(config, "ws_1", current => ({ ...current, mcp: { servers: { legacy: legacyRemote } } }));
  const started = restart(config);
  await startServerSteps(started);
  // First turn in project 2; project 1 is never used.
  await awaitRegisteredEngineProjects(started, started.workspaces[2]);
  const settings = JSON.parse(await readFile(managedEngineSettingsFilePath(started), "utf8")).workspaces;
  expect(Object.keys(settings.ws_2.configuration.mcp.servers).sort()).toEqual(["legacy", "shared-connector"]);
  expect(settings.ws_1).toBeUndefined();
  expect(await admitted(started, 1)).toBe(false);
});

test("after the one-time fold a start reads no connector sources of projects that are not used", async () => {
  const { root, config } = await fixture(3);
  const previousXdg = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = join(root, "xdg");
  cleanups.push(async () => { if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousXdg; });
  const { readGlobalMcpMap, readRuntimeOpencodeConfig } = await import("./runtime-opencode-config-store.js");
  const { writeFile } = await import("node:fs/promises");
  await startServerSteps(restart(config));
  // Sources an unused project gains later are left alone by the next start...
  await writeRuntimeOpencodeConfig(config, "ws_1", current => ({ ...current, mcp: { servers: { legacy: legacyRemote } } }));
  const file = join(config.workspaces[1]!.path, "opencode.json"), authored = JSON.stringify({ mcp: { "file-legacy": { type: "remote", url: "https://file.example/mcp" } } });
  await writeFile(file, authored);
  const started = restart(config);
  await startServerSteps(started);
  expect(await readFile(file, "utf8")).toBe(authored);
  expect((await readRuntimeOpencodeConfig(started, "ws_1")).mcp?.servers?.legacy).toBeDefined();
  expect(Object.keys(await readGlobalMcpMap(started))).toEqual([]);
  // ...and folded when that project is first used.
  await activateEngineProject(started, started.workspaces[1]!);
  expect(Object.keys(await readGlobalMcpMap(started)).sort()).toEqual(["file-legacy", "legacy"]);
});
