import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readProjectDetails } from "./project-store.js";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

const variables = ["LEGALWORK_DATA_DIR", "LEGALWORK_TOKEN_STORE", "LEGALWORK_STORAGE_STORE", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
const prior = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
let root = "";
let base = "";
let config: ServerConfig;
let stop: () => unknown = () => undefined;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-firm-storage-")));
  for (const name of variables) process.env[name] = join(root, name);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  config = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"), token: "firm-client", hostToken: "firm-host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], projectsDirectory: join(root, "projects"),
    workspaces: [{ id: "ws_home", name: "Home", path: home, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [home], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const server = await startServer(config) as { port: number; stop: (close?: boolean) => unknown };
  stop = () => server.stop(true);
  base = `http://127.0.0.1:${server.port}/workspace/ws_home/storage/firm`;
});

afterAll(async () => {
  await stop();
  await rm(root, { recursive: true, force: true });
  for (const name of variables) {
    if (prior[name] === undefined) delete process.env[name];
    else process.env[name] = prior[name];
  }
});

const headers = { authorization: "Bearer firm-client", "x-legalwork-host-token": "firm-host", "content-type": "application/json" };
type Entry = { path: string; name: string; kind: "file" | "folder"; details?: { matter?: string; client?: string; practiceArea?: string }; localPath?: string };
const children = async (path: string): Promise<Entry[]> => {
  const response = await fetch(`${base}/children?${new URLSearchParams({ path })}`, { headers });
  expect(response.status).toBe(200);
  return ((await response.json()) as { entries: Entry[] }).entries;
};
const names = async (path: string) => (await children(path)).map((entry) => entry.name);
const post = (path: string, body: unknown) => fetch(`${base}/${path}`, { method: "POST", headers, body: JSON.stringify(body) });

test("firm storage is one folder tree of clients, matters and projects, and works like a DMS", async () => {
  expect(await names("")).toEqual(["Clients", "Matters", "Projects"]);

  // New folders at the top make clients, matters (with their project) and projects.
  expect((await post("folders", { path: "Clients/Northstar GmbH" })).status).toBe(201);
  expect((await post("folders", { path: "Clients/Northstar GmbH/Commercial dispute" })).status).toBe(201);
  expect((await post("folders", { path: "Clients/Halden AG" })).status).toBe(201);
  expect((await post("folders", { path: "Projects/Internal know-how" })).status).toBe(201);
  expect(await names("Clients")).toEqual(["Halden AG", "Northstar GmbH"]);
  const [matter] = await children("Matters");
  expect(matter).toMatchObject({ name: "Commercial dispute", kind: "folder", details: { client: "Northstar GmbH" } });
  expect(await names("Projects")).toEqual(["Home", "Internal know-how"]);

  // The matter's project is linked to it, so its files are the matter folder's.
  const project = config.workspaces.find((workspace) => workspace.name === "Commercial dispute");
  expect(project).toBeDefined();
  const fields = (await readProjectDetails(project!.path)).fields;
  expect(fields.some((field) => field.type === "backoffice" && field.objectId === "matters" && field.value?.recordIds.length === 1)).toBe(true);

  // Upload, new subfolder, rename and move inside the matter, seen the same under its client.
  const upload = await fetch(`${base}/content?${new URLSearchParams({ path: "Matters/Commercial dispute/Claim.txt" })}`, { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: "Statement of claim" });
  expect(upload.status).toBeLessThan(300);
  expect((await post("folders", { path: "Matters/Commercial dispute/Pleadings" })).status).toBe(201);
  expect((await post("rename", { path: "Matters/Commercial dispute/Claim.txt", name: "Statement of claim.txt", kind: "file" })).status).toBe(200);
  const moved = await post("transfer", { path: "Matters/Commercial dispute/Statement of claim.txt", kind: "file", destinationId: "firm", destinationPath: "Matters/Commercial dispute/Pleadings", mode: "move" });
  expect(moved.status).toBe(200);
  expect(await names("Clients/Northstar GmbH/Commercial dispute")).toEqual(["Pleadings"]);
  const [file] = await children("Clients/Northstar GmbH/Commercial dispute/Pleadings");
  expect(file).toMatchObject({ name: "Statement of claim.txt", kind: "file" });
  expect(await readFile(file!.localPath!, "utf8")).toBe("Statement of claim");

  // Dropping the matter on another client makes it that client's.
  const transfer = await post("transfer", { path: "Clients/Northstar GmbH/Commercial dispute", kind: "folder", destinationId: "firm", destinationPath: "Clients/Halden AG", mode: "move" });
  expect(transfer.status).toBe(200);
  expect(await names("Clients/Halden AG")).toEqual(["Commercial dispute"]);
  expect(await names("Clients/Northstar GmbH")).toEqual([]);

  // Clients and matters are the Back Office's: they are not deleted from here.
  const removed = await fetch(`${base}/folders?${new URLSearchParams({ path: "Matters/Commercial dispute", recursive: "true" })}`, { method: "DELETE", headers });
  expect(removed.status).toBe(400);
  expect(await names("Matters/Commercial dispute")).toEqual(["Pleadings"]);
}, 60_000);
