import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readProjectDetails, updateProjectSharedFolders } from "./project-store.js";
import { startServer } from "./server.js";
import { sharedReference } from "./shared-folders.js";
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

async function start(project: string) {
  const config: ServerConfig = {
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
