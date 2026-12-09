import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectDetails, ProjectRemoteFolder, ProjectSharedFolder } from "@legalwork/types/workspace";

import * as cloudMirrors from "./legal-storage/cloud-mirrors.js";
import * as legalStorageMirrors from "./legal-storage/mirrors.js";
import { LEGACY_PROJECT_BACKUP, migrateLegacyProject, migrateLegacyProjects } from "./project-legacy-migration.js";
import { readProjectDetails } from "./project-store.js";
import { projectSyncStore } from "./project-sync-store.js";
import { startServer } from "./server.js";
import { toRemoteFolder } from "./shared-folders.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const exists = (path: string) => stat(path).then(() => true, () => false);

/** A computer with the app's own projects folder; nothing is mirrored for real. */
async function computer() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-legacy-migration-")));
  const spies = [
    spyOn(legalStorageMirrors, "setMirrorDemand").mockImplementation(() => false),
    spyOn(cloudMirrors, "setCloudMirrorDemand").mockImplementation(() => false),
  ];
  cleanups.push(async () => {
    for (const spy of spies) spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  });
  const config: ServerConfig = {
    host: "127.0.0.1", port: 0, configPath: join(root, "server.json"), projectsDirectory: join(root, "projects"),
    token: "legacy-owner", hostToken: "legacy-host", approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: ["*"], workspaces: [],
    authorizedRoots: [root], readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  return { root, config };
}

/** A legacy project as an older app left it: its record, and its folder with notes. */
async function legacyProject(config: ServerConfig, input: { id: string; home: string; contentPath?: string; details: ProjectDetails; preset?: string }) {
  await mkdir(join(input.home, ".legalwork"), { recursive: true });
  const record = `${JSON.stringify(input.details, null, 2)}\n`;
  await writeFile(join(input.home, ".legalwork", "project.json"), record);
  const workspace: WorkspaceInfo = { id: input.id, name: "Acme", path: input.home, preset: input.preset ?? "starter", workspaceType: "local", ...(input.contentPath ? { contentPath: input.contentPath } : {}) };
  config.workspaces = [...config.workspaces, workspace];
  return { workspace, record };
}

const link = (id: string, name: string): ProjectRemoteFolder => ({
  id, connectionId: "conn_drive", connectionName: "Google Drive", connectionFingerprint: "a".repeat(64), folder: { path: `/Mandate/${name}`, name },
});

test("a legacy project in the app's own folder: every kind of folder becomes a connection, its notes move, the old record stays beside it", async () => {
  const { root, config } = await computer();
  const home = join(config.projectsDirectory ?? root, "ws_acme"), content = join(home, "files"), further = join(root, "Gutachten");
  await mkdir(join(content, "Notes"), { recursive: true });
  await mkdir(further, { recursive: true });
  await writeFile(join(content, "Vertrag.docx"), "contract");
  await writeFile(join(content, "Notes", "Termin-ee006b29.md"), "# Termin\n");
  await writeFile(join(content, "Notes", "Anlage.pdf"), "not a note");
  const furtherId = crypto.randomUUID(), linked = link(crypto.randomUUID(), "Acme Drive"), removed = link(crypto.randomUUID(), "Alt");
  // A colleague's folder on the firm's file server, from when the project was shared with this computer.
  const theirs: ProjectSharedFolder = { kind: "network", id: crypto.randomUUID(), main: false, server: "fileserver", share: "kanzlei", path: "Mandate/Acme", name: "Acme (Ben)" };
  const { workspace, record } = await legacyProject(config, { id: "ws_acme", home, contentPath: content, details: {
    version: 1, revision: 4, fields: [], personalizationPrompt: "Kurz antworten.",
    localFolders: [{ id: furtherId, path: further }],
    remote: { version: 1, folders: [linked, removed], initialization: "ready" },
    sharedFolders: [theirs], removedSharedFolders: [removed.id],
  } });

  const migrated = await migrateLegacyProject(config, workspace);
  expect(migrated?.contentPath).toBe(content);
  const details = await readProjectDetails(home);
  expect(details).toMatchObject({ layout: 2, personalizationPrompt: "Kurz antworten.", removedSharedFolders: [removed.id] });
  expect(details.folders).toEqual([
    { id: expect.any(String), kind: "local", name: "Acme", path: content, shared: false },
    { id: furtherId, kind: "local", name: "Gutachten", path: further, shared: false },
    { id: linked.id, kind: "cloud", name: "Acme Drive", remote: linked, shared: true },
    { id: theirs.id, kind: "cloud", name: "Acme (Ben)", remote: toRemoteFolder(theirs), shared: true },
  ]);
  // Storage links are the cloud connections; what described the folders before is only in the backup.
  expect(details.remote).toEqual({ version: 1, folders: [linked], initialization: "ready" });
  expect(details.localFolders).toBeUndefined();
  expect(details.sharedFolders).toBeUndefined();
  expect(await readFile(join(home, ".legalwork", LEGACY_PROJECT_BACKUP), "utf8")).toBe(record);
  // Notes are where a layout 2 project keeps them; anything else stays a document.
  expect(await readFile(join(home, "Notes", "Termin-ee006b29.md"), "utf8")).toBe("# Termin\n");
  expect(await readdir(join(content, "Notes"))).toEqual(["Anlage.pdf"]);
  expect(await readFile(join(content, "Vertrag.docx"), "utf8")).toBe("contract");

  // Once: a second run leaves it as it is.
  const revision = details.revision;
  expect(await migrateLegacyProject(config, workspace)).toBeNull();
  expect((await readProjectDetails(home)).revision).toBe(revision);
  expect(await readFile(join(home, ".legalwork", LEGACY_PROJECT_BACKUP), "utf8")).toBe(record);
});

test("a folder the user chose keeps its notes; a run cut short before the switch starts over without doubling them", async () => {
  const { root, config } = await computer();
  const home = join(config.projectsDirectory ?? root, "ws_akte"), chosen = join(root, "Mandanten", "Acme");
  await mkdir(join(chosen, "Notes"), { recursive: true });
  await writeFile(join(chosen, "Notes", "Frist-ee006b30.md"), "# Frist\n");
  await writeFile(join(chosen, "Notes", "Termin-ee006b29.md"), "# Termin\n");
  const { workspace } = await legacyProject(config, { id: "ws_akte", home, contentPath: chosen, details: { version: 1, revision: 1, fields: [] } });
  // An earlier run copied one note already; another note of that name is there with other content.
  await mkdir(join(home, "Notes"), { recursive: true });
  await writeFile(join(home, "Notes", "Frist-ee006b30.md"), "# Frist\n");
  await writeFile(join(home, "Notes", "Termin-ee006b29.md"), "# Anderer Termin\n");

  expect(await migrateLegacyProjects(config)).toBe(1);
  expect((await readProjectDetails(home)).folders).toEqual([{ id: expect.any(String), kind: "local", name: "Acme", path: chosen, shared: false }]);
  expect((await readdir(join(home, "Notes"))).sort()).toEqual(["Frist-ee006b30.md", "Termin-ee006b29 (2).md", "Termin-ee006b29.md"]);
  expect(await readFile(join(home, "Notes", "Termin-ee006b29 (2).md"), "utf8")).toBe("# Termin\n");
  expect(await readFile(join(home, "Notes", "Termin-ee006b29.md"), "utf8")).toBe("# Anderer Termin\n");
  // Nothing leaves the user's folder.
  expect((await readdir(join(chosen, "Notes"))).sort()).toEqual(["Frist-ee006b30.md", "Termin-ee006b29.md"]);
  expect(workspace.contentPath).toBe(chosen);
});

test("a project whose folder is its own data folder: notes stay, and the user's own files folder is left as it is", async () => {
  const { root, config } = await computer();
  delete config.projectsDirectory;
  const folder = join(root, "Acme");
  await mkdir(join(folder, "Notes"), { recursive: true });
  await mkdir(join(folder, "files"), { recursive: true });
  await writeFile(join(folder, "Notes", "Termin-ee006b29.md"), "# Termin\n");
  await writeFile(join(folder, "files", "Schriftsatz.docx"), "brief");
  const { workspace } = await legacyProject(config, { id: "ws_folder", home: folder, details: { version: 1, revision: 1, fields: [] } });

  const migrated = await migrateLegacyProject(config, workspace);
  expect(migrated?.contentPath).toBe(folder);
  expect((await readProjectDetails(folder)).folders).toEqual([{ id: expect.any(String), kind: "local", name: "Acme", path: folder, shared: false }]);
  expect(await readFile(join(folder, "Notes", "Termin-ee006b29.md"), "utf8")).toBe("# Termin\n");
  expect(await readFile(join(folder, "files", "Schriftsatz.docx"), "utf8")).toBe("brief");
  expect(await readdir(folder)).toContain("files");
});

test("projects at the firm, not projects, and instructions in the folder stay as they are", async () => {
  const { root, config } = await computer();
  const make = async (id: string, details: Partial<ProjectDetails> = {}, preset?: string) => {
    const home = join(config.projectsDirectory ?? root, id), content = join(home, "files");
    await mkdir(join(content, "Notes"), { recursive: true });
    await writeFile(join(content, "Notes", "Termin-ee006b29.md"), "# Termin\n");
    return { home, content, ...await legacyProject(config, { id, home, contentPath: content, preset, details: { version: 1, revision: 2, fields: [], ...details } }) };
  };
  // Shared with colleagues, documents included.
  const shared = await make("ws_shared");
  (await projectSyncStore(config)).saveLink({
    workspaceId: shared.workspace.id, projectId: crypto.randomUUID(), orgId: "org_kanzlei", origin: "local", role: "owner", ownerUserId: "user_anna",
    settings: { access: "members", memberIds: ["user_ben"], scope: { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true } },
    confirmed: true, remoteUpdatedAt: null, filesReconciledAt: null, state: "active", allowDeletions: false, lastSyncAt: null, lastError: null, report: null,
  });
  const synced = await make("ws_synced", { syncProjectId: crypto.randomUUID() });
  const wiki = await make("ws_wiki", {}, "wiki");
  const instructed = await make("ws_instructed");
  await writeFile(join(instructed.content, "AGENTS.md"), "Immer auf Deutsch.");

  expect(await migrateLegacyProjects(config)).toBe(0);
  for (const project of [shared, synced, wiki, instructed]) {
    expect(await readFile(join(project.home, ".legalwork", "project.json"), "utf8")).toBe(project.record);
    expect(await exists(join(project.home, ".legalwork", LEGACY_PROJECT_BACKUP))).toBe(false);
    expect(await readdir(join(project.content, "Notes"))).toEqual(["Termin-ee006b29.md"]);
  }
});

test("a project made from a chosen folder over HTTP is a record with that folder as its main connection", async () => {
  const { root, config } = await computer();
  const chosen = join(root, "Acme");
  await mkdir(chosen, { recursive: true });
  await writeFile(join(chosen, "AGENTS.md"), "Ein Dokument wie jedes andere.");
  const server = await startServer(config);
  cleanups.push(async () => { await server.stop?.(); });
  const request = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer legacy-owner", "x-legalwork-host-token": "legacy-host", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const created = await request("/workspaces/local", { folderPath: chosen, name: "Acme", preset: "starter" });
  expect(created.status).toBe(201);
  const { activeId } = await created.json();
  expect(await (await request(`/workspace/${activeId}/project/folders/v2`)).json()).toMatchObject({ layout: 2, folders: [{ kind: "local", name: "Acme", path: chosen, state: "ready" }] });
  // The same folder again is the same project.
  const again = await request("/workspaces/local", { folderPath: chosen, name: "Acme", preset: "starter" });
  expect((await again.json()).activeId).toBe(activeId);
});
