import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readProjectDetails, updateProjectFolders, updateProjectSharedFolders } from "./project-store.js";
import { startServer } from "./server.js";
import { FOLDER_MARKER, findSharedFolder, likelySharedFolder, locateSharedFolder, sharedReference, toRemoteFolder } from "./shared-folders.js";
import type { ServerConfig } from "./types.js";

const CLIENT_TOKEN = "owt_shared_folders_client";
const HOST_TOKEN = "owt_shared_folders_host";
const headers = { authorization: `Bearer ${CLIENT_TOKEN}`, "content-type": "application/json" };
const variables = ["LEGALWORK_DATA_DIR", "LEGALWORK_TOKEN_STORE", "LEGALWORK_PLUGIN_DISCOVERY_HOME", "APPDATA", "LOCALAPPDATA"] as const;
const prior = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
const stops: Array<() => void | Promise<void>> = [];
const roots: string[] = [];
let home = "";

async function temporary(prefix: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

beforeEach(async () => {
  const environment = await temporary("legalwork-shared-folders-env-");
  home = join(environment, "home");
  process.env.LEGALWORK_DATA_DIR = join(environment, "data");
  process.env.LEGALWORK_TOKEN_STORE = join(environment, "tokens.json");
  process.env.LEGALWORK_PLUGIN_DISCOVERY_HOME = home;
  process.env.APPDATA = join(home, "AppData", "Roaming");
  process.env.LOCALAPPDATA = join(home, "AppData", "Local");
  // Dropbox names its folder in its own settings, where the app reads it on every system.
  const settings = JSON.stringify({ personal: { path: join(home, "Dropbox") } });
  for (const directory of [join(home, ".dropbox"), join(process.env.APPDATA, "Dropbox")]) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "info.json"), settings);
  }
});

afterEach(async () => {
  while (stops.length) await stops.pop()?.();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
  for (const name of variables) {
    if (prior[name] === undefined) delete process.env[name];
    else process.env[name] = prior[name];
  }
});

async function start(project: string, pickDirectory?: ServerConfig["pickDirectory"]) {
  const config: ServerConfig = {
    pickDirectory,
    host: "127.0.0.1",
    port: 0,
    configPath: join(project, "server.json"),
    token: CLIENT_TOKEN,
    hostToken: HOST_TOKEN,
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [{ id: "ws_1", name: "Acme", path: project, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [project],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  const server = await startServer(config) as { port: number; stop: (close?: boolean) => void | Promise<void> };
  stops.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

type Folders = { folders: { id: string; path: string; auto?: true; shared?: { main: boolean } }[]; unconnected: { id: string; found?: string }[] };

test("a folder the project shares joins it on a computer that has it, and stays off once taken off there", async () => {
  const project = await temporary("legalwork-shared-folders-project-");
  const acme = join(home, "Dropbox", "Mandate", "Acme");
  await mkdir(acme, { recursive: true });
  const reference = sharedReference({ kind: "cloud", service: "Dropbox", path: "Mandate/Acme" }, false);
  if (!reference) throw new Error("No shared reference");
  await updateProjectSharedFolders(project, () => [reference]);
  const base = await start(project);
  const folders = async (path = "", init?: RequestInit): Promise<Folders> => (await fetch(`${base}/workspace/ws_1/project/folders${path}`, { headers, ...init })).json() as Promise<Folders>;

  // Found here: connected without a click, and open to the agent.
  const first = await folders();
  expect(first.unconnected).toEqual([]);
  expect(first.folders).toMatchObject([{ path: acme, auto: true, shared: { main: false } }]);
  const granted = await (await fetch(`${base}/workspace/ws_1/authorized-folders`, { headers })).json() as { folders: string[] };
  expect(granted.folders.some((folder) => folder.includes("Acme"))).toBe(true);

  // Taken off here, it waits for Connect and never reconnects by itself, even when the project shares it again.
  await folders(`/${first.folders[0]!.id}`, { method: "DELETE" });
  await updateProjectSharedFolders(project, () => [reference]);
  const removed = await folders();
  expect(removed.folders).toEqual([]);
  expect(removed.unconnected).toMatchObject([{ id: reference.id, found: acme, removed: true }]);
  expect((await readProjectDetails(project)).removedSharedFolders).toEqual([reference.id]);

  // Connect brings it back as an ordinary connection.
  const connected = await folders(`/shared/${reference.id}`, { method: "POST", body: "{}" });
  expect(connected.folders).toMatchObject([{ path: acme, shared: { main: false } }]);
  expect(connected.folders[0]!.auto).toBeUndefined();
  expect((await readProjectDetails(project)).removedSharedFolders).toBeUndefined();
});

test.skipIf(process.platform !== "darwin" && process.platform !== "win32")("the native mirror cannot be linked by a picker, a mixed request, or a shared marker", async () => {
  const project = await temporary("legalwork-shared-native-");
  const mount = process.platform === "win32"
    ? join(home, "legalstorage-explorer", "a".repeat(64), "LegalStorage")
    : join(home, "Library", "CloudStorage", "LegalWorkDev-LegalStorage");
  const child = join(mount, "Matter");
  const alias = join(home, "Dropbox", "Matter");
  const ordinary = join(home, "External");
  await mkdir(child, { recursive: true });
  await mkdir(ordinary);
  await mkdir(join(home, "Dropbox"), { recursive: true });
  await symlink(child, alias, process.platform === "win32" ? "junction" : "dir");
  const shared = sharedReference({ kind: "cloud", service: "Dropbox", path: "Matter" }, false);
  if (!shared || shared.kind !== "cloud") throw new Error("Missing shared reference");
  await writeFile(join(child, FOLDER_MARKER), JSON.stringify({ connections: [shared.id] }));
  await updateProjectSharedFolders(project, () => [shared]);
  const base = await start(project, async () => alias);
  const api = "/workspace/ws_1/project/folders";
  const owner = { ...headers, "x-legalwork-host-token": HOST_TOKEN };
  const reject = async (path: string, body: unknown) => {
    const response = await fetch(base + path, { method: "POST", headers: owner, body: JSON.stringify(body) });
    expect(await response.json()).toMatchObject({ code: "legal_storage_native_folder" });
    expect(response.status).toBe(409);
  };
  const grants = async () => (await fetch(base + "/workspace/ws_1/authorized-folders", { headers: owner })).json();
  const before = await grants();
  expect(await findSharedFolder(shared)).toBeUndefined();
  expect(await locateSharedFolder(shared)).toEqual({});
  expect(await likelySharedFolder({ ...shared, path: "Else/Matter" })).toBeUndefined();
  const list = await (await fetch(base + api, { headers: owner })).json();
  expect(list).toMatchObject({ folders: [], unconnected: [{ id: shared.id }] });
  expect(JSON.stringify(list)).not.toContain(alias);
  await reject(api, { paths: [ordinary, alias] });
  await reject(api + "/shared/" + shared.id, { path: alias });
  await reject("/workspaces/pick-folder", {});
  await reject("/workspaces/local", { name: "Test", folderPath: join(alias, "Missing") });
  await reject("/workspaces/local", { name: "Test", folderMode: "default", localFolders: [mount] });
  await reject("/workspaces/local", { name: "Test", folders: [
    { kind: "legal-storage-new", parentId: null, name: "Must not be created" }, { kind: "local", path: alias },
  ] });
  expect((await readProjectDetails(project)).localFolders ?? []).toEqual([]);
  const localId = crypto.randomUUID();
  await updateProjectFolders(project, () => [
    { id: localId, kind: "local", name: "External", path: ordinary, shared: false },
    { id: shared.id, kind: "cloud", name: "Matter", remote: toRemoteFolder(shared), shared: true },
  ]);
  const previous = (await readProjectDetails(project)).folders;
  await reject(api + "/v2", { folder: { kind: "local", path: alias } });
  for (const id of [localId, shared.id]) await reject(api + "/v2/" + id + "/here", { path: alias });
  expect((await readProjectDetails(project)).folders).toEqual(previous);
  expect(await grants()).toEqual(before);
  expect(await readdir(child)).toEqual([FOLDER_MARKER]);
});
