import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { projectReferenceDirectory } from "./back-office/project-references.js";
import { legalworkDriveRoot } from "./file-storage/disk-drive.js";
import { readProjectDetails } from "./project-store.js";
import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

const variables = ["LEGALWORK_DATA_DIR", "LEGALWORK_TOKEN_STORE", "LEGALWORK_STORAGE_STORE", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
const prior = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
let root = "";
let server = "";
let config: ServerConfig;
let stop: () => unknown = () => undefined;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-drive-")));
  for (const name of variables) process.env[name] = join(root, name);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  config = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"), token: "drive-client", hostToken: "drive-host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], projectsDirectory: join(root, "data", "Projects"),
    workspaces: [{ id: "ws_home", name: "Home", path: home, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [home], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const started = await startServer(config) as { port: number; stop: (close?: boolean) => unknown };
  stop = () => started.stop(true);
  server = `http://127.0.0.1:${started.port}`;
});

afterAll(async () => {
  await stop();
  await rm(root, { recursive: true, force: true });
  for (const name of variables) {
    if (prior[name] === undefined) delete process.env[name];
    else process.env[name] = prior[name];
  }
});

const headers = { authorization: "Bearer drive-client", "x-legalwork-host-token": "drive-host", "content-type": "application/json" };
type Entry = { path: string; name: string; kind: "file" | "folder"; details?: { matter?: string; client?: string }; localPath?: string; projectId?: string; link?: { recordId: string }; limited?: boolean; shared?: boolean };
type Page = { entries: Entry[]; folder?: { projectId?: string; inProject?: boolean; link?: { recordId: string; name: string }; limited?: boolean; shared?: boolean } };
const drive = (id: string) => `${server}/workspace/ws_home/storage/${id}`;
const page = async (path: string, id = "firm"): Promise<Page> => {
  const response = await fetch(`${drive(id)}/children?${new URLSearchParams({ path })}`, { headers });
  expect(response.status).toBe(200);
  return await response.json() as Page;
};
const names = async (path: string, id = "firm") => (await page(path, id)).entries.map((entry) => entry.name);
const send = (method: string, url: string, body: unknown) => fetch(url, { method, headers, body: JSON.stringify(body) });

test("Legal storage is a plain drive: folders and files anywhere, and projects in any folder", async () => {
  // Nothing is made for you: the drive starts empty.
  expect(await names("")).toEqual([]);
  expect((await send("POST", `${drive("firm")}/folders`, { path: "Clients" })).status).toBe(201);
  expect((await send("POST", `${drive("firm")}/folders`, { path: "Clients/Northstar GmbH" })).status).toBe(201);
  expect((await send("POST", `${drive("firm")}/folders`, { path: "Clients/Northstar GmbH/Commercial dispute" })).status).toBe(201);
  const upload = await fetch(`${drive("firm")}/content?${new URLSearchParams({ path: "Clients/Northstar GmbH/Engagement.txt" })}`, { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: "Engagement letter" });
  expect(upload.status).toBeLessThan(300);
  expect(await names("Clients/Northstar GmbH")).toEqual(["Commercial dispute", "Engagement.txt"]);

  // A folder names its matter: it shows the matter's client, and projects made in it get the matter.
  const { store, scope, actor, directoryId } = await projectReferenceDirectory(config);
  const client = store.saveRecord(scope, actor, { objectId: "clients", revision: 0, values: { name: "Northstar GmbH" } });
  const matter = store.saveRecord(scope, actor, { objectId: "matters", revision: 0, values: { name: "Commercial dispute", clients: [client.id] } });
  const linked = await send("PUT", `${drive("firm")}/folder-link`, { path: "Clients/Northstar GmbH/Commercial dispute", record: { directoryId, objectId: "matters", recordId: matter.id } });
  expect(linked.status).toBe(200);
  expect((await page("Clients/Northstar GmbH")).entries[0]).toMatchObject({ name: "Commercial dispute", details: { matter: "Commercial dispute", client: "Northstar GmbH" } });
  const matterFolder = await page("Clients/Northstar GmbH/Commercial dispute");
  expect(matterFolder.folder?.link).toMatchObject({ recordId: matter.id, name: "Commercial dispute" });
  const parentFolder = (await page("Clients/Northstar GmbH")).entries[0]?.localPath;

  const created = await send("POST", `${server}/workspaces/local`, { name: "Claim", folderMode: "selected", parentFolder, preset: "starter" });
  expect(created.status).toBe(201);
  const project = config.workspaces.find((workspace) => workspace.name === "Claim");
  expect(project).toBeDefined();
  const fields = (await readProjectDetails(project!.path)).fields;
  expect(fields.some((field) => field.type === "backoffice" && field.objectId === "matters" && field.value?.recordIds[0] === matter.id)).toBe(true);
  expect((await page("Clients/Northstar GmbH/Commercial dispute")).entries).toEqual([expect.objectContaining({ name: "Claim", projectId: project!.id })]);
  // The matter it takes from its folder needs no badge of its own there.
  expect((await page("Clients/Northstar GmbH/Commercial dispute")).entries[0]?.link).toBeUndefined();
  expect((await page("Clients/Northstar GmbH/Commercial dispute/Claim")).folder).toMatchObject({ projectId: project!.id, inProject: true });

  // Files go into the project's folder like any other; no project goes inside a project.
  const claim = await fetch(`${drive("firm")}/content?${new URLSearchParams({ path: "Clients/Northstar GmbH/Commercial dispute/Claim/Statement.txt" })}`, { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: "Statement of claim" });
  expect(claim.status).toBeLessThan(300);
  const [statement] = (await page("Clients/Northstar GmbH/Commercial dispute/Claim")).entries;
  expect(await readFile(statement!.localPath!, "utf8")).toBe("Statement of claim");
  const nested = await send("POST", `${server}/workspaces/local`, { name: "Inner", folderMode: "selected", parentFolder: join(parentFolder!, "Claim"), preset: "starter" });
  expect(nested.status).toBe(409);

  // The folder is named as the project: the name of a folder already there is refused, that folder can be used instead.
  expect((await send("POST", `${server}/workspaces/local`, { name: "Claim", folderMode: "selected", parentFolder, preset: "starter" })).status).toBe(409);
  expect((await send("POST", `${drive("firm")}/folders`, { path: "Clients/Northstar GmbH/Commercial dispute/Settlement" })).status).toBe(201);
  const settlement = (await page("Clients/Northstar GmbH/Commercial dispute")).entries.find((entry) => entry.name === "Settlement");
  const used = await send("POST", `${server}/workspaces/local`, { name: "Settlement", folderMode: "selected", folderPath: settlement?.localPath, driveFolder: true, preset: "starter" });
  expect(used.status).toBe(201);
  const usedProject = config.workspaces.find((workspace) => workspace.name === "Settlement");
  expect((await readProjectDetails(usedProject!.path)).fields.some((field) => field.type === "backoffice" && field.objectId === "matters" && field.value?.recordIds[0] === matter.id)).toBe(true);
  expect((await page("Clients/Northstar GmbH/Commercial dispute")).entries.find((entry) => entry.name === "Settlement")?.projectId).toBe(usedProject!.id);
  // A folder holding a project, or the top of a drive, is no project.
  expect((await send("POST", `${server}/workspaces/local`, { name: "Northstar", folderMode: "selected", folderPath: join(parentFolder!, ".."), driveFolder: true, preset: "starter" })).status).toBe(409);
  expect((await send("POST", `${server}/workspaces/local`, { name: "Drive", folderMode: "selected", folderPath: join(parentFolder!, "..", "..", ".."), driveFolder: true, preset: "starter" })).status).toBe(400);

  // A project's own folder can name a record too: it becomes the project's matter, and leaves it again.
  const other = store.saveRecord(scope, actor, { objectId: "matters", revision: 0, values: { name: "Arbitration", clients: [client.id] } });
  const claimPath = "Clients/Northstar GmbH/Commercial dispute/Claim";
  expect((await send("PUT", `${drive("firm")}/folder-link`, { path: claimPath, record: { directoryId, objectId: "matters", recordId: other.id } })).status).toBe(200);
  const matterIds = async () => (await readProjectDetails(project!.path)).fields.flatMap((field) => field.type === "backoffice" && field.objectId === "matters" ? field.value?.recordIds ?? [] : []);
  expect((await matterIds())[0]).toBe(other.id);
  expect((await page("Clients/Northstar GmbH/Commercial dispute")).entries.find((entry) => entry.name === "Claim")).toMatchObject({ projectId: project!.id, link: { recordId: other.id } });
  expect((await send("PUT", `${drive("firm")}/folder-link`, { path: claimPath, record: null })).status).toBe(200);
  expect(await matterIds()).not.toContain(other.id);
  // Inside a project, folders are the project's: they name no record of their own.
  expect((await send("POST", `${drive("firm")}/folders`, { path: `${claimPath}/Exhibits` })).status).toBe(201);
  expect((await send("PUT", `${drive("firm")}/folder-link`, { path: `${claimPath}/Exhibits`, record: { directoryId, objectId: "matters", recordId: other.id } })).status).toBe(409);
  // Open project works from any of the project's folders.
  expect((await page(`${claimPath}/Exhibits`)).folder).toMatchObject({ projectId: project!.id, inProject: true });

  // A folder that is or holds a project stays where its project is.
  expect((await send("POST", `${drive("firm")}/rename`, { path: "Clients/Northstar GmbH", name: "Northstar", kind: "folder" })).status).toBe(409);
  const removed = await fetch(`${drive("firm")}/folders?${new URLSearchParams({ path: "Clients/Northstar GmbH/Commercial dispute", recursive: "true" })}`, { method: "DELETE", headers });
  expect(removed.status).toBe(409);
  expect((await send("POST", `${drive("firm")}/rename`, { path: "Clients/Northstar GmbH/Engagement.txt", name: "Engagement letter.txt", kind: "file" })).status).toBe(200);

  // Sharing: a folder not at the firm yet says so, a project's like any other.
  const sharing = (path: string) => fetch(`${drive("firm")}/folder-sharing?${new URLSearchParams({ path })}`, { headers });
  expect(await (await sharing("Clients")).json()).toEqual({ state: "not_synced" });
  expect(await (await sharing("Clients/Northstar GmbH/Commercial dispute/Claim")).json()).toEqual({ state: "not_synced" });
  expect((await send("PUT", `${drive("firm")}/folder-sharing`, { path: "Clients", access: "org", orgRole: "viewer", members: [] })).status).toBe(409);

  // Projects in no drive are listed apart, only on this computer.
  expect(await names("", "projects")).toEqual(["Home"]);
}, 60_000);


test("Legal storage lists what is shared, and the folders seen by name only, which take nothing", async () => {
  const top = legalworkDriveRoot(config);
  const mark = (folder: string, flags: object) => writeFile(join(folder, ".legalwork-folder.json"), JSON.stringify({ version: 1, id: crypto.randomUUID(), ...flags }));
  await mkdir(join(top, "Above", "Shared", "Inside"), { recursive: true });
  await mark(join(top, "Above"), { limited: true });
  await mark(join(top, "Above", "Shared"), { shared: true });
  await writeFile(join(top, "Above", "Shared", "letter.txt"), "Letter");

  const above = await page("Above");
  expect(above.folder).toMatchObject({ limited: true });
  expect(above.folder?.shared).toBeUndefined();
  expect(above.entries).toEqual([expect.objectContaining({ name: "Shared", shared: true })]);
  expect((await page("")).entries.find((entry) => entry.name === "Above")).toMatchObject({ limited: true });
  // What is in a shared folder is shared too.
  const shared = await page("Above/Shared");
  expect(shared.folder?.shared).toBe(true);
  expect(shared.entries.map((entry) => [entry.name, entry.shared])).toEqual([["Inside", true], ["letter.txt", true]]);
  // Nothing goes into a folder seen by name only, nor out of it.
  expect((await send("POST", `${drive("firm")}/folders`, { path: "Above/Mine" })).status).toBe(403);
  expect((await send("PUT", `${drive("firm")}/folder-link`, { path: "Above", record: null })).status).toBe(403);
});
