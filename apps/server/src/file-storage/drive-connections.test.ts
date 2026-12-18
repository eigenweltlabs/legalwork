import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { ServerConfig } from "../types.js";
import { startServer } from "../server.js";
import { ensureWikiAgentToken, grantWikiAgentSession } from "../wiki/agent-access.js";
import { diskDriveAdapter, diskLocations, folderInside } from "./disk-drive.js";
import { bindDriveConnection, driveAddress, driveFolderHere, drivePlace, wholeService } from "./drive-connections.js";
import { findSharedFolder } from "../shared-folders.js";
import { StorageStore } from "./store.js";
import { storageInputSchema } from "./schema.js";
import { withStorage } from "./service.js";

const keys = ["LEGALWORK_TOKEN_STORE", "LEGALWORK_RUNTIME_DB", "LEGALWORK_ENV_STORE", "LEGALWORK_STORAGE_STORE", "LEGALWORK_DATA_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "LEGALWORK_PLUGIN_DISCOVERY_HOME"];
const prior = new Map(keys.map((key) => [key, process.env[key]]));
let root: string, folder: string, config: ServerConfig;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
const rootsSchema = z.object({ roots: z.array(z.object({ id: z.string(), kind: z.string(), localPath: z.string().optional(), service: z.string().optional() })) });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "drive-connections-")));
  for (const key of keys) process.env[key] = join(root, key);
  const workspace = join(root, "project");
  folder = join(root, "Akten");
  await mkdir(workspace);
  await mkdir(join(folder, "Mandat"), { recursive: true });
  await writeFile(join(folder, "Mandat", "Vertrag.txt"), "Entwurf");
  config = { host: "127.0.0.1", port: 0, token: "fixture-owner", hostToken: "fixture-host", configPath: join(root, "server.json"), approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [],
    workspaces: [{ id: "project", name: "Project", path: workspace, workspaceType: "local", preset: "default" }], authorizedRoots: [root], readOnly: false, startedAt: Date.now(),
    tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
});
afterEach(async () => {
  await server?.stop(); server = undefined;
  for (const [key, value] of prior) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(root, { recursive: true, force: true });
});

test("a folder only on this computer keeps its path, is found while it is there and lists its files", async () => {
  const place = await drivePlace({ kind: "local", path: join(folder, ".", "Mandat", "..") });
  expect(place).toEqual({ kind: "local", path: folder });
  expect(driveAddress(place)).toBe(folder);
  expect(await driveFolderHere(place)).toBe(folder);
  expect(await driveFolderHere({ kind: "local", path: join(root, "Fehlt") })).toBeUndefined();
  await expect(drivePlace({ kind: "local", path: join(root, "Fehlt") })).rejects.toMatchObject({ code: "storage_drive_missing" });
  const connection = bindDriveConnection(config, { name: "Akten", config: { kind: "drive" as const, place }, readOnly: false, enabled: true, secrets: {} });
  const page = await withStorage(connection, (adapter) => adapter.list("Mandat"));
  expect(page.entries.map((entry) => entry.name)).toEqual(["Vertrag.txt"]);
  // Shares and sync apps are stored as where they are, the same for every computer.
  expect(await drivePlace({ kind: "network", server: "srv", share: "Daten", path: "\\Mandate\\Acme\\" })).toEqual({ kind: "network", server: "srv", share: "Daten", path: "Mandate/Acme" });
  expect(driveAddress({ kind: "cloud", service: "Tresorit", path: "Mandate" })).toBe("Tresorit › Mandate");
});

test.skipIf(process.platform !== "darwin" && process.platform !== "win32")("native LegalStorage cannot be added back as a local drive or through an alias", async () => {
  const mount = process.platform === "win32"
    ? join(root, "legalstorage-explorer", "a".repeat(64), "LegalStorage")
    : join(root, "Library", "CloudStorage", "LegalWorkDev-LegalStorage");
  const child = join(mount, "Client");
  const alias = join(root, "Shortcut");
  await mkdir(child, { recursive: true });
  await symlink(child, alias, process.platform === "win32" ? "junction" : "dir");
  for (const path of [mount, child, alias]) {
    await expect(drivePlace({ kind: "local", path })).rejects.toMatchObject({ status: 409 });
    expect(await driveFolderHere({ kind: "local", path })).toBeUndefined();
  }
  const parent = dirname(mount);
  await mkdir(join(parent, "Other"));
  const page = await diskDriveAdapter(config, parent).list("");
  expect(page.entries.map(item => item.name)).toEqual(["Other"]);
  await expect(folderInside(parent, basename(mount))).rejects.toMatchObject({ status: 404 });
  expect(await folderInside(parent, "Other")).toBe(join(parent, "Other"));
});

test("saved self-connections stay out of Files and Settings without deleting data or hiding namesakes", async () => {
  const store = new StorageStore(config);
  const own = storageInputSchema.parse({ name: "Old", config: { kind: "drive", place: { kind: "cloud", service: "LegalWorkDev", path: "Client" } } });
  const old = await store.save("project", own);
  const ordinary = join(folder, "LegalStorage");
  await mkdir(ordinary);
  const valid = await store.save("project", storageInputSchema.parse({ name: "LegalWorkDev", config: { kind: "drive", place: { kind: "local", path: ordinary } } }));
  const saved = await readFile(store.path, "utf8");
  server = await startServer(config);
  const base = "http://127.0.0.1:" + server.port + "/workspace/project/storage";
  const headers = { authorization: "Bearer " + config.token, "x-legalwork-host-token": config.hostToken, "content-type": "application/json" };
  const settings = await (await fetch(base, { headers })).json();
  expect(settings.connections).toEqual([valid]);
  const { roots } = rootsSchema.parse(await (await fetch(base + "/roots", { headers })).json());
  expect(roots.find(item => item.id === valid.id)?.localPath).toBe(ordinary);
  expect(roots.find(item => item.id === old.id)).toBeUndefined();
  for (const [method, suffix] of [["POST", ""], ["POST", "/team"], ["POST", "/test"], ["PUT", "/" + valid.id]]) {
    const response = await fetch(base + suffix, { method, headers, body: JSON.stringify(own) });
    expect(await response.json()).toMatchObject({ code: "legal_storage_native_folder" });
    expect(response.status).toBe(409);
  }
  expect(await readFile(store.path, "utf8")).toEqual(saved);
});

test("a sync app as a whole is its folder with every folder, a folder in it the synced one", async () => {
  const synced = join(root, "Tresorit");
  const drive = join(root, "Tresorit Drive");
  for (const path of [join(synced, "Mandate"), join(drive, "Mandate"), join(drive, "Archiv")]) await mkdir(path, { recursive: true });
  const places = { mounts: [], clouds: [{ service: "Tresorit", root: synced, partial: true as const }, { service: "Tresorit", root: drive }] };
  const whole = { kind: "cloud" as const, service: "Tresorit", path: "" };
  const inside = { kind: "cloud" as const, service: "Tresorit", path: "Mandate" };
  expect(await findSharedFolder({ ...whole, id: "", main: false, name: "" }, wholeService(whole, places))).toBe(drive);
  expect(await findSharedFolder({ ...inside, id: "", main: false, name: "" }, wholeService(inside, places))).toBe(join(synced, "Mandate"));
});

test.skipIf(process.platform === "win32")("a link in a sync app's drive into its other folder shows and opens as that folder, a link elsewhere does not", async () => {
  // Tresorit Drive shows a tresor synced here as a link to it in Tresorit's sync folder. Dropbox's two folders stand in for them.
  const home = join(root, "LEGALWORK_PLUGIN_DISCOVERY_HOME");
  const drive = join(home, "Dropbox"), synced = join(home, "Dropbox (Kanzlei)");
  await mkdir(join(synced, "Mandat"), { recursive: true });
  await writeFile(join(synced, "Mandat", "Vertrag.txt"), "Entwurf");
  // Tresorit marks a synced tresor's folder with a desktop.ini, as Windows does, not a document.
  await writeFile(join(synced, "Mandat", "desktop.ini"), "[.ShellClassInfo]");
  await mkdir(join(root, "Privat"));
  await writeFile(join(root, "Privat", "Notiz.txt"), "privat");
  await mkdir(join(home, ".dropbox"));
  await writeFile(join(home, ".dropbox", "info.json"), JSON.stringify({ personal: { path: drive }, business: { path: synced } }));
  await mkdir(drive);
  await symlink(join(synced, "Mandat"), join(drive, "Mandat"));
  await symlink(join(root, "Privat"), join(drive, "Privat"));

  const place = { kind: "cloud" as const, service: "Dropbox", path: "" };
  expect(await driveFolderHere(place)).toBe(drive);
  const connection = bindDriveConnection(config, { name: "Dropbox", config: { kind: "drive" as const, place }, readOnly: false, enabled: true, secrets: {} });
  await withStorage(connection, async (adapter) => {
    expect((await adapter.list("")).entries.map(({ name, kind }) => ({ name, kind }))).toEqual([{ name: "Mandat", kind: "folder" }]);
    expect((await adapter.list("Mandat")).entries.map((entry) => entry.name)).toEqual(["Vertrag.txt"]);
    expect((await adapter.read("Mandat/Vertrag.txt")).data.toString()).toBe("Entwurf");
    await adapter.write("Mandat/Neu.txt", Buffer.from("neu"), "text/plain", { createOnly: true });
    await expect(adapter.read("Privat/Notiz.txt")).rejects.toMatchObject({ code: "storage_outside_drive" });
  });
  expect(await readFile(join(synced, "Mandat", "Neu.txt"), "utf8")).toBe("neu");
  // Its folders name a client or matter like any other.
  expect(await folderInside(drive, "Mandat", "Dropbox")).toBe(join(synced, "Mandat"));
  await expect(folderInside(drive, "Privat", "Dropbox")).rejects.toMatchObject({ code: "storage_not_found" });
});

test.skipIf(process.platform === "win32")("a tresor that Tresorit Drive on a Mac shows twice, as its online folder and as a link to its sync folder, shows once and opens from its sync folder", async () => {
  // Tresorit names the link like the tresor with a space added. Dropbox's two folders stand in for Tresorit Drive and the sync folder.
  const home = join(root, "LEGALWORK_PLUGIN_DISCOVERY_HOME");
  const drive = join(home, "Dropbox"), synced = join(home, "Dropbox (Kanzlei)");
  await mkdir(join(drive, "Mandat"), { recursive: true });
  await writeFile(join(drive, "Mandat", "Vertrag.txt"), "online");
  await mkdir(join(synced, "Mandat"), { recursive: true });
  await writeFile(join(synced, "Mandat", "Vertrag.txt"), "Entwurf");
  // Tresorit gives the sync folder its icon: macOS keeps it in a hidden "Icon\r", not a document.
  await writeFile(join(synced, "Mandat", "Icon\r"), "");
  await symlink(join(synced, "Mandat"), join(drive, "Mandat "));
  // A link elsewhere stands for nothing: the online folder stays.
  await mkdir(join(drive, "Privat"));
  await mkdir(join(root, "Privat"));
  await symlink(join(root, "Privat"), join(drive, "Privat "));
  await mkdir(join(home, ".dropbox"));
  await writeFile(join(home, ".dropbox", "info.json"), JSON.stringify({ personal: { path: drive }, business: { path: synced } }));

  const adapter = diskDriveAdapter(config, drive, "Dropbox");
  expect((await adapter.list("")).entries.map(({ name, path, localPath }) => ({ name, path, localPath })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: "Mandat", path: "Mandat", localPath: join(synced, "Mandat") },
    { name: "Privat", path: "Privat", localPath: join(drive, "Privat") },
  ]);
  expect((await adapter.list("Mandat")).entries.map(({ name, localPath }) => ({ name, localPath }))).toEqual([{ name: "Vertrag.txt", localPath: join(synced, "Mandat", "Vertrag.txt") }]);
  expect((await adapter.read("Mandat/Vertrag.txt")).data.toString()).toBe("Entwurf");
  await adapter.write("Mandat/Neu.txt", Buffer.from("neu"), "text/plain", { createOnly: true });
  expect(await readFile(join(synced, "Mandat", "Neu.txt"), "utf8")).toBe("neu");
  expect(await readFile(join(drive, "Mandat", "Neu.txt"), "utf8").catch(() => null)).toBeNull();
  expect(await folderInside(drive, "Mandat", "Dropbox")).toBe(join(synced, "Mandat"));
  expect(await folderInside(drive, "Privat", "Dropbox")).toBe(join(drive, "Privat"));
});

test("agents see the drives added as connections, people every drive here, and a folder only here is never shared with the team", async () => {
  server = await startServer(config);
  const base = `http://127.0.0.1:${server.port}`;
  const owner = { Authorization: `Bearer ${config.token}`, "x-legalwork-host-token": config.hostToken, "Content-Type": "application/json" };
  const saved = await fetch(`${base}/workspace/project/storage`, { method: "POST", headers: owner,
    body: JSON.stringify({ name: "Akten", config: { kind: "drive", place: { kind: "local", path: folder } } }) });
  expect(saved.status).toBe(201);
  const { connection } = z.object({ connection: z.object({ id: z.string() }) }).parse(await saved.json());

  const forPeople = rootsSchema.parse(await (await fetch(`${base}/workspace/project/storage/roots`, { headers: owner })).json()).roots;
  expect(forPeople.find((item) => item.id === connection.id)).toMatchObject({ kind: "drive", localPath: folder, service: "This computer" });
  const drivesHere = await diskLocations();
  expect(forPeople.filter((item) => item.kind === "disk").length).toBe(drivesHere.length);

  const token = await ensureWikiAgentToken(config);
  await grantWikiAgentSession(config, { sessionId: "chat-1", directory: join(root, "project"), scope: "owner" });
  const agent = { "x-legalwork-wiki-agent-token": token, "x-legalwork-wiki-agent-session": "chat-1", "x-legalwork-wiki-agent-directory": encodeURIComponent(join(root, "project")) };
  const forAgents = rootsSchema.parse(await (await fetch(`${base}/workspace/project/storage/roots`, { headers: agent })).json()).roots;
  expect(forAgents.some((item) => item.kind === "disk")).toBe(false);
  expect(forAgents.map((item) => item.id)).toContain(connection.id);
  const listed = await fetch(`${base}/workspace/project/storage/${encodeURIComponent(connection.id)}/children?path=Mandat`, { headers: agent });
  expect(listed.status).toBe(200);
  // A drive added as a connection shows in Files instead of the drive found here: its folders name a client or matter there.
  const link = { directoryId: "directory", objectId: "matters", recordId: "matter-1" };
  const linked = await fetch(`${base}/workspace/project/storage/${encodeURIComponent(connection.id)}/folder-link`, { method: "PUT", headers: owner, body: JSON.stringify({ path: "Mandat", record: link }) });
  expect(linked.status).toBe(200);
  expect(JSON.parse(await readFile(join(folder, "Mandat", ".legalwork-folder.json"), "utf8"))).toMatchObject({ record: link });
  const outside = await fetch(`${base}/workspace/project/storage/${encodeURIComponent(connection.id)}/folder-link`, { method: "PUT", headers: owner, body: JSON.stringify({ path: "../project", record: link }) });
  expect(outside.status).toBe(400);
  // An agent cannot open a drive by its id here either.
  const anyDrive = `disk:${Buffer.from(folder).toString("base64url")}`;
  const refused = await fetch(`${base}/workspace/project/storage/${encodeURIComponent(anyDrive)}/children`, { headers: agent });
  expect(refused.status).toBe(404);
  expect(await refused.json()).toMatchObject({ code: "storage_not_found" });

  const shared = await fetch(`${base}/workspace/project/storage/team`, { method: "POST", headers: owner,
    body: JSON.stringify({ name: "Akten", config: { kind: "drive", place: { kind: "local", path: folder } } }) });
  expect(shared.status).toBe(400);
  expect(await shared.json()).toMatchObject({ code: "storage_drive_not_shared" });
});
