import { Database } from "bun:sqlite";
import { runtimeDbPath } from "./runtime-db.js";
import { finishLocalProject, prepareLocalProjects, workspaceFileRoot, workspaceContentPath } from "./project-storage.js";
import { endSyncRun, openSyncRun, settleSyncWork, stopSyncWork } from "./sync-work.js";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as os from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DmsFolder, DmsRole } from "@legalwork/types/legal-storage";
import { projectFolderInputSchema, type ProjectField, type ProjectFolderInput, type ProjectRemoteFolder, type ProjectSyncSettings } from "@legalwork/types/workspace";

import { onSyncChange } from "./app-sync-events.js";
import { writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import type { RemoteFileIndex } from "./eigenwelt-project-storage.js";
import type { BatchOutcome, BatchRemote } from "./project-file-sync.js";
import { resetFirmDatasetCacheForTests } from "./firm-dataset.js";
import * as cloudFolders from "./cloud-folder.js";
import * as folderLocations from "./folder-location.js";
import * as fileSync from "./project-file-sync.js";
import type { IntakeClient } from "./eigenwelt-intake.js";
import type { RemoteProject } from "./eigenwelt-projects.js";
import { ApiError } from "./errors.js";
import { FOLDER_MARKER } from "./shared-folders.js";
import { syncEventStream } from "./app-sync-events.js";
import { checkCondition, conflict, entry, type StorageAdapter } from "./file-storage/common.js";
import * as legalStorageClient from "./legal-storage/client.js";
import * as legalStorageMirrors from "./legal-storage/mirrors.js";
import * as cloudConnections from "./file-storage/cloud-connections.js";
import { buildLegalworkRuntimeSettings } from "./legalwork-runtime-config.js";
import type { BackOfficeActor, BackOfficeValue } from "./back-office/schema.js";
import { connectionValues, mergeConnections } from "./project-connection-records.js";
import { addConnection, chooseConnectionFolder, connectionsChanged, copyToLegalStorage, createProjectConnections, makeMain, projectAccessGaps, projectFolderStatuses, removeConnection, resumeCopies, reviewDocumentPaths, setConnectionShared, settleProjects } from "./project-connections.js";
import { syncExcluded } from "./project-file-sync.js";
import { ensureProjectId, finishProjectDetailsMove, readProjectDetails, setProjectSyncId, updateProjectDetails, updateProjectFolders, updateProjectLocalFolders, updateProjectPersonalization, updateProjectRemote } from "./project-store.js";
import * as eigenweltProjects from "./eigenwelt-projects.js";
import * as orgPolicy from "./org-policy.js";
import * as itemRecords from "./project-item-records.js";
import { projectSyncStore } from "./project-sync-store.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "./back-office/store.js";
import { syncProjectRecord } from "./back-office/project-records.js";
import {
  diffFields,
  noteProjectDetailsSaved,
  noteProjectPersonalizationSaved,
  noteProjectFoldersChanged,
  noteProjectFolderMoved,
  noteProjectRenamed,
  projectFolderChanged,
  projectSyncOverview,
  projectSyncStatus,
  recordProject,
  resolveProjectSync,
  runProjectSync,
  saveProjectSyncSettings,
  scheduleProjectSync,
  setProjectSyncPoked,
  signOutOfFirmProjects,
  startProjectSyncTimer,
  stopProjectSync,
  type ProjectSyncPlatform,
} from "./project-sync.js";
import { notePlatformBusy } from "./platform-answer-timeout.js";
import { ReviewStore } from "./reviews/storage.js";
import { createLocalProjectFolder, moveLocalProjectFolder, registerLocalProject } from "./routes/workspaces.js";
import { taskStore } from "./task-store.js";
import { withSignOutSync } from "./signout-sync.js";
import type { RecorderBridge, ServerConfig, WorkspaceInfo } from "./types.js";

const ORG = "org_kanzlei";
const cleanups: Array<() => Promise<void>> = [];
const originalPlatformUrl = process.env.EIGENWELT_PLATFORM_URL;
const originalRuntimeDb = process.env.LEGALWORK_RUNTIME_DB;

beforeAll(() => {
  process.env.EIGENWELT_PLATFORM_URL = "https://platform.test";
  // Each machine keeps its runtime DB beside its own config.
  delete process.env.LEGALWORK_RUNTIME_DB;
});
afterAll(() => {
  if (originalPlatformUrl === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
  else process.env.EIGENWELT_PLATFORM_URL = originalPlatformUrl;
  if (originalRuntimeDb !== undefined) process.env.LEGALWORK_RUNTIME_DB = originalRuntimeDb;
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  firmNow = undefined;
});
const ALL = { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true };

/**
 * The firm's platform, in memory: who sees which project, as the real access
 * rule has it (owner, listed members, or everyone for `org`), and each
 * project's documents with their sha256 as version.
 */
/** The test's firm: rounds its computers start in the background go to it too, as their own rounds do. */
let firmNow: ProjectSyncPlatform | undefined;
function fakeFirm() {
  // Synthetic server revisions must precede real local edit timestamps on every runner.
  let clock = Date.now() - 60 * 60 * 1000;
  const tick = () => new Date((clock += 1000)).toISOString();
  type Stored = {
    record: Omit<RemoteProject, "role">;
    deleted: boolean;
    personalizationAt: string | null;
    files: Map<string, { path: string; bytes: Buffer }>;
  };
  const projects = new Map<string, Stored>();
  /** Projects whose record came first, by the record's owner: the firm makes them theirs, whoever opens them (recordFirst). */
  const owners = new Map<string, string>();
  const userOf = (client: IntakeClient) => client.platformToken.replace(/^tok_/, "");
  const visible = (stored: Stored, userId: string) =>
    !stored.deleted &&
    (stored.record.access === "org" || stored.record.ownerUserId === userId || stored.record.memberIds.includes(userId));
  const wire = (stored: Stored, userId: string): RemoteProject => ({
    ...stored.record,
    fields: stored.record.scope.metadata ? stored.record.fields : [],
    personalizationPrompt: stored.record.scope.metadata ? stored.record.personalizationPrompt ?? null : null,
    role: stored.record.ownerUserId === userId ? "owner" : "member",
  });
  const lookup = (client: IntakeClient, id: string) => {
    const stored = projects.get(id);
    if (!stored || !visible(stored, userOf(client))) throw new ApiError(404, "intake_not_found", "no such project");
    return stored;
  };
  const version = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  const platform: ProjectSyncPlatform = {
    listProjects: async (client, params) => {
      const userId = userOf(client);
      const since = params.updatedSince ?? "";
      const changed = [...projects.values()].filter((stored) => stored.record.updatedAt > since);
      return {
        projects: changed.filter((stored) => visible(stored, userId)).map((stored) => wire(stored, userId)),
        nextCursor: null,
        hidden: params.updatedSince ? changed.filter((stored) => !visible(stored, userId)).map((stored) => stored.record.id) : [],
      };
    },
    createProject: async (client, input) => {
      const now = tick();
      const stored: Stored = {
        record: { ...input, ownerUserId: owners.get(input.id) ?? userOf(client), createdAt: now, updatedAt: now },
        deleted: false,
        personalizationAt: input.personalizationPrompt === undefined ? null : now,
        files: projects.get(input.id)?.files ?? new Map(),
      };
      projects.set(input.id, stored);
      return wire(stored, userOf(client));
    },
    patchProject: async (client, id, patch) => {
      const stored = lookup(client, id);
      const now = tick();
      const scope = patch.scope ?? stored.record.scope;
      let personalizationPrompt = scope.metadata ? stored.record.personalizationPrompt ?? null : null;
      const applied: string[] = [];
      if (!scope.metadata) stored.personalizationAt = null;
      if (scope.metadata && patch.personalizationPrompt !== undefined && (patch.changedAt ?? now) >= (stored.personalizationAt ?? "")) {
        personalizationPrompt = patch.personalizationPrompt;
        stored.personalizationAt = patch.changedAt ?? now;
        applied.push("personalization");
      }
      const fields = [...stored.record.fields];
      for (const change of patch.fieldChanges ?? []) {
        const index = fields.findIndex((field) => field.id === change.id);
        if (change.field === null) {
          if (index >= 0) fields.splice(index, 1);
        } else if (index >= 0) fields[index] = change.field;
        else fields.push(change.field);
      }
      stored.record = {
        ...stored.record,
        name: patch.name ?? stored.record.name,
        remote: patch.remote ?? stored.record.remote,
        fields,
        personalizationPrompt,
        access: patch.access ?? stored.record.access,
        memberIds: patch.members?.map((member) => member.userId) ?? patch.memberIds ?? stored.record.memberIds,
        members: patch.members ?? stored.record.members,
        orgRole: patch.orgRole ?? stored.record.orgRole,
        scope,
        updatedAt: now,
      };
      return { project: wire(stored, userOf(client)), applied };
    },
    deleteProject: async (client, id) => {
      const stored = lookup(client, id);
      stored.deleted = true;
      stored.files.clear();
      stored.record = { ...stored.record, updatedAt: tick() };
    },
    storage: (client, projectId): StorageAdapter => {
      const files = () => lookup(client, projectId).files;
      const touch = () => {
        const stored = lookup(client, projectId);
        stored.record = { ...stored.record, updatedAt: tick() };
      };
      return {
        list: async () => ({ entries: [] }),
        listFiles: async (prefix) => ({
          entries: [...files().values()].filter((file) => !prefix || file.path.startsWith(`${prefix}/`)).map((file) => ({
            ...entry(file.path, "file", file.bytes.byteLength, null),
            version: version(file.bytes),
          })),
        }),
        stat: async () => null,
        read: async () => {
          throw new Error("not used");
        },
        download: async (path, destination) => {
          const file = files().get(path.toLowerCase());
          if (!file || destination === undefined) throw new ApiError(404, "intake_not_found", "no such file");
          await writeFile(destination, file.bytes, { flag: "wx" });
          return { size: file.bytes.byteLength, version: version(file.bytes), sha256: version(file.bytes) };
        },
        write: async (path, data, _contentType, condition) => {
          const current = files().get(path.toLowerCase());
          checkCondition(current ? { size: current.bytes.byteLength, version: version(current.bytes) } : null, condition);
          files().set(path.toLowerCase(), { path, bytes: data });
          touch();
        },
        upload: async (path, source, _contentType, condition) => {
          const current = files().get(path.toLowerCase());
          checkCondition(current ? { size: current.bytes.byteLength, version: version(current.bytes) } : null, condition);
          files().set(path.toLowerCase(), { path, bytes: typeof source === "string" ? await readFile(source) : source });
          touch();
        },
        mkdir: async () => {},
        deleteFile: async (path, condition) => {
          const current = files().get(path.toLowerCase());
          if (!current) return;
          if (condition?.version && condition.version !== version(current.bytes)) conflict();
          files().delete(path.toLowerCase());
          touch();
        },
      };
    },
  };
  firmNow = platform;
  return { platform, projects, owners };
}

/** One member's computer: its own server config, runtime DB and projects folder. */
/** `background`: the firm the computer's background rounds go to (null: the firm itself, for a test that watches them). */
async function machine(userId: string, userName: string, background: ProjectSyncPlatform | null = firmNow ?? null) {
  const dir = await mkdtemp(join(tmpdir(), `legalwork-${userId}-`));
  const config = {
    configPath: join(dir, "server.json"),
    workspaces: [],
    authorizedRoots: [],
    projectsDirectory: join(dir, "Projects"),
  } as unknown as ServerConfig;
  // Rounds use the fake platform explicitly. Own their background lifecycle
  // too, so pending writes and file watchers cannot escape this fixture.
  const stopSync = startProjectSyncTimer(config, 60_000, 60_000, background ?? undefined);
  cleanups.push(async () => { stopSync(); await closeBackOfficeStoreForTests(config); await rm(dir, { recursive: true, force: true }); });
  await writeEigenweltConnection(config, {
    platformToken: `tok_${userId}`,
    account: { userId, userName, userEmail: `${userId}@kanzlei.test`, orgId: ORG, orgName: "Kanzlei" },
  });
  return { config, dir, userId, stopSync };
}

async function localProject(config: ServerConfig, name: string): Promise<WorkspaceInfo> {
  const folderPath = join(config.projectsDirectory ?? "", name);
  await mkdir(folderPath, { recursive: true });
  return (await registerLocalProject(config, { folderPath, name, preset: "starter" })).workspace;
}

function projectsOf(config: ServerConfig): WorkspaceInfo[] {
  return config.workspaces.filter((workspace) => workspace.workspaceType === "local");
}

const read = (workspace: WorkspaceInfo, path: string) => readFile(join(workspaceFileRoot(workspace, path), path), "utf8").catch(() => null);

async function write(workspace: WorkspaceInfo, path: string, text: string) {
  await mkdir(join(workspaceFileRoot(workspace, path), path, ".."), { recursive: true });
  await writeFile(join(workspaceFileRoot(workspace, path), path), text);
  // Past the settle time, as a file saved a moment ago would be by the next round.
  const past = new Date(Date.now() - 60_000);
  await utimes(join(workspaceFileRoot(workspace, path), path), past, past);
}

/** Every file of a copy past the settle time, as it is a few seconds after it arrived. */
async function settleFiles(workspace: WorkspaceInfo) {
  const past = new Date(Date.now() - 60_000);
  for (const entry of await readdir(workspaceContentPath(workspace), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) await utimes(join(entry.parentPath, entry.name), past, past);
  }
}

function settings(overrides: Partial<ProjectSyncSettings> = {}): ProjectSyncSettings {
  return { access: "members", memberIds: [], scope: ALL, ...overrides };
}

async function changePrompt(config: ServerConfig, workspace: WorkspaceInfo, prompt: string) {
  const before = await readProjectDetails(workspace.path);
  const saved = await updateProjectPersonalization(workspace.path, { revision: before.revision, customInstructions: prompt });
  await noteProjectPersonalizationSaved(config, workspace.id, before.personalizationPrompt ?? "", saved.personalizationPrompt ?? "");
}

describe("project sync between computers", () => {
  test.skipIf(process.platform === "win32")("broken provider settings preserve ordinary sync and keep a learned cloud project blocked", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const local = await localProject(owner.config, "Ordinary project");
    const cloud = await localProject(owner.config, "Existing cloud project");
    // Old Documents=true settings exist before this folder is detected as cloud.
    await saveProjectSyncSettings(owner.config, local, settings({ memberIds: [member.userId] }));
    await saveProjectSyncSettings(owner.config, cloud, settings());
    await write(local, "contract.txt", "Original document");
    await write(cloud, "cloud-private.txt", "Must not be uploaded");
    const userHome = join(owner.dir, "profile");
    const providerConfig = join(userHome, ".dropbox", "info.json");
    await mkdir(join(userHome, ".dropbox"), { recursive: true });
    await writeFile(providerConfig, JSON.stringify({ personal: { path: workspaceContentPath(cloud) } }));
    const profile = spyOn(os, "homedir").mockReturnValue(userHome);
    // The preload's home for child processes would win over the spied one.
    const discoveryHome = process.env.LEGALWORK_PLUGIN_DISCOVERY_HOME;
    delete process.env.LEGALWORK_PLUGIN_DISCOVERY_HOME;
    try {
      expect(await projectSyncStatus(owner.config, cloud)).toMatchObject({ fileSharingDisabledReason: "cloud_folder" });
      await writeFile(providerConfig, "{provider update interrupted");
      expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
      expect((await runProjectSync(member.config, { platform })).error).toBeNull();
      const [copy] = projectsOf(member.config);
      expect(await read(copy, "contract.txt")).toBe("Original document");
      await write(copy, "contract.txt", "Colleague's edit");
      expect((await runProjectSync(member.config, { platform })).error).toBeNull();
      expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
      expect(await read(local, "contract.txt")).toBe("Colleague's edit");
      expect([...projects.values()].some(project => project.files.has("cloud-private.txt"))).toBe(false);
      expect((await projectSyncStore(owner.config)).linkByWorkspace(cloud.id)?.settings.scope.documents).toBe(true);
      expect(await projectSyncStatus(owner.config, cloud)).toMatchObject({ settings: { scope: { documents: false } } });
      expect(await projectSyncStatus(owner.config, local)).toMatchObject({ state: "synced", settings: { scope: { documents: true } } });
    } finally { profile.mockRestore(); process.env.LEGALWORK_PLUGIN_DISCOVERY_HOME = discoveryHome; }
  });

  test("cloud folders show file sharing disabled and reject enabling it through the API", async () => {
    const owner = await machine("user_anna", "Anna");
    const project = await localProject(owner.config, "Cloud project");
    const check = spyOn(cloudFolders, "isCloudFolder").mockResolvedValue(true);
    try {
      expect(await projectSyncStatus(owner.config, project)).toMatchObject({
        fileSharingDisabledReason: "cloud_folder", settings: { scope: { documents: false } },
      });
      await expect(saveProjectSyncSettings(owner.config, project, settings())).rejects.toMatchObject({
        code: "project_sync_cloud_folder", status: 409,
      });
      expect(await saveProjectSyncSettings(owner.config, project, settings({ scope: { ...ALL, documents: false } })))
        .toMatchObject({ settings: { scope: { documents: false, notes: false, recordings: false, tasks: true, metadata: true } } });
    } finally { check.mockRestore(); }
  });

  test("an existing shared cloud project stops copying its documents and notes: the cloud service carries them", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const project = await localProject(owner.config, "Existing cloud project");
    await write(project, "contract.txt", "Previously shared");
    await saveProjectSyncSettings(owner.config, project, settings());
    await runProjectSync(owner.config, { platform });
    await write(project, "contract.txt", "Local document edit");
    await write(project, "new.txt", "Do not share this document");
    await write(project, "Notes/meeting.md", "Shared app note");
    const remote = [...projects.values()][0];
    remote.files.set("remote.txt", { path: "remote.txt", bytes: Buffer.from("Remote document") });
    const check = spyOn(cloudFolders, "isCloudFolder").mockResolvedValue(true);
    try {
      await runProjectSync(owner.config, { platform });
      expect(remote.files.get("contract.txt")?.bytes.toString()).toBe("Previously shared");
      expect(remote.files.has("new.txt")).toBe(false);
      expect(await read(project, "remote.txt")).toBeNull();
      expect(remote.files.has("notes/meeting.md")).toBe(false);
      expect(await projectSyncStatus(owner.config, project)).toMatchObject({
        fileSharingDisabledReason: "cloud_folder", settings: { scope: { documents: false, notes: false } },
      });
    } finally { check.mockRestore(); }
  });

  test("access checks keep an existing cloud copy without hashing its documents", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const project = await localProject(owner.config, "Cloud copy");
    await write(project, "a.txt", "original");
    await saveProjectSyncSettings(owner.config, project, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    await utimes(join(workspaceContentPath(copy), "a.txt"), new Date(), new Date(Date.now() - 30_000));
    await saveProjectSyncSettings(owner.config, project, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform });
    const check = spyOn(cloudFolders, "isCloudFolder").mockImplementation(async path => path === workspaceContentPath(copy));
    const hash = spyOn(fileSync, "hashFile").mockImplementation(async () => { throw new Error("Must not read cloud documents"); });
    try {
      await runProjectSync(member.config, { platform });
      expect((await projectSyncStatus(member.config, copy)).state).toBe("revoked");
      expect(projectsOf(member.config)).toEqual([copy]);
      expect(hash).not.toHaveBeenCalled();
    } finally { hash.mockRestore(); check.mockRestore(); }
  });

  test("sharing review results does not bypass the cloud document restriction", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const project = await localProject(owner.config, "Cloud review");
    await write(project, "contract.pdf", "Cloud document");
    await write(project, "Notes/meeting.md", "App note");
    const review = await new ReviewStore(project.path).create({
      id: "5c0ffee0-1111-4222-8333-944445555777", name: "Review", sessionId: null, revision: 0, createdAt: 1, updatedAt: 1,
      settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } },
      columns: [{ key: "assign", label: "Assignment", question: "Allowed?", kind: "yes_no", options: [], hint: "" }],
      documents: [{ id: "doc-1", path: "contract.pdf", name: "contract.pdf", sourceHash: null, status: "pending", completedPages: 0, pageCount: 0, error: null }],
      cells: [], status: "draft", runId: null, error: null,
    });
    const check = spyOn(cloudFolders, "isCloudFolder").mockResolvedValue(true);
    try {
      await saveProjectSyncSettings(owner.config, project, settings({ scope: { ...ALL, documents: false } }));
      await runProjectSync(owner.config, { platform });
      const remote = [...projects.values()][0];
      expect(remote.files.has("contract.pdf")).toBe(false);
      expect(remote.files.has(`.legalwork/reviews/${review.id}.json`)).toBe(true);
      expect(remote.files.has("notes/meeting.md")).toBe(false);
    } finally { check.mockRestore(); }
  });

  test("a round is announced to open windows when it moved something, not when it changed nothing", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const project = await localProject(owner.config, "PERF announced rounds");
    await saveProjectSyncSettings(owner.config, project, settings({ memberIds: [member.userId] }));
    await write(project, "a.txt", "one");
    // What a window open during one round hears. A round that announced something reaches the window
    // with the stream's next batch, so the test waits for that batch, not for a fixed time: the fixed
    // waits of all rounds together took this test over its time limit on a slow runner.
    const heard = async (config: ServerConfig) => {
      const window = new AbortController();
      const reader = syncEventStream(config, window.signal).body!.getReader();
      const decoder = new TextDecoder();
      let text = "", announced = false;
      const stopListening = onSyncChange(config, (change) => { if (change === "projects") announced = true; });
      try { expect((await runProjectSync(config, { platform })).error).toBeNull(); }
      finally { stopListening(); }
      while (announced && !text.includes('"projects":true')) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      window.abort();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value, { stream: true });
      return text;
    };
    expect(await heard(owner.config)).toContain('"projects":true');
    expect(await heard(member.config)).toContain('"projects":true');
    // Let the rounds settle (the member's first round confirms its copy) and the copy's files age past
    // the settle time, then nothing changes anywhere: rounds are quiet.
    await heard(owner.config); await heard(member.config);
    await settleFiles(projectsOf(member.config)[0]);
    expect(await heard(owner.config)).not.toContain('"projects":true');
    expect(await heard(member.config)).not.toContain('"projects":true');
    // A change uploaded by the owner is announced where it arrives.
    await write(project, "a.txt", "two");
    await heard(owner.config);
    expect(await heard(member.config)).toContain('"projects":true');
    expect(await read(projectsOf(member.config)[0], "a.txt")).toBe("two");
  });

  test("a manual sync consumes its scheduled round without calling the real platform later", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Manual sync");
    const requests: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response("unavailable", { status: 503 });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
      expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(requests).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a change or poke while a round runs brings one more round after it", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna", null);
    let entered = () => {}, release = () => {};
    const listing = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow: ProjectSyncPlatform = { ...platform, listProjects: async (...args) => { entered(); await gate; return platform.listProjects(...args); } };
    const requests: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response("unavailable", { status: 503 });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      const round = runProjectSync(owner.config, { platform: slow });
      await listing;
      scheduleProjectSync(owner.config, 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(requests).toEqual([]);
      release();
      expect((await round).error).toBeNull();
      for (let waited = 0; requests.length === 0 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      // The round that follows is a background one, so it goes to the firm itself.
      expect(requests.some((url) => url.startsWith("https://platform.test/"))).toBe(true);
      await runProjectSync(owner.config);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("stopping a fixture cancels queued project writes before its files are removed", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const project = await localProject(owner.config, "Closing fixture");
    await saveProjectSyncSettings(owner.config, project, settings());
    await runProjectSync(owner.config, { platform });
    const requests: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response("unavailable", { status: 503 });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      await saveProjectSyncSettings(owner.config, project, settings({ scope: { ...ALL, tasks: false } }));
      owner.stopSync();
      await new Promise(resolve => setTimeout(resolve, 650));
      expect(requests).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("instructions arrive with a shared project, edits return, and clearing reaches both computers", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Writing preferences");
    await changePrompt(owner.config, akte, "Use formal English.");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect((await readProjectDetails(copy.path)).personalizationPrompt).toBe("Use formal English.");
    const previous = await readProjectDetails(akte.path);
    await changePrompt(member.config, copy, "Use short paragraphs.");
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect((await readProjectDetails(akte.path)).personalizationPrompt).toBe("Use short paragraphs.");
    expect((await readProjectDetails(akte.path)).fields).toEqual(previous.fields);
    await expect(updateProjectPersonalization(akte.path, { revision: previous.revision, customInstructions: "Stale draft" })).rejects.toMatchObject({ code: "project_changed" });
    await changePrompt(owner.config, akte, "");
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    for (const path of [akte.path, copy.path]) expect((await readProjectDetails(path)).personalizationPrompt).toBe("");
  });

  test("a failed upload keeps offline instructions while a newer remote prompt is pulled", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Offline preferences");
    await changePrompt(owner.config, akte, "Original instructions");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    await changePrompt(owner.config, akte, "Remote edit");
    await runProjectSync(owner.config, { platform });
    await changePrompt(member.config, copy, "Offline edit");
    const offline: ProjectSyncPlatform = { ...platform, patchProject: async (client, id, patch) => {
      if (patch.personalizationPrompt !== undefined) throw new ApiError(503, "temporarily_unavailable", "Try later");
      return platform.patchProject(client, id, patch);
    } };
    await runProjectSync(member.config, { platform: offline });
    const refused: ProjectSyncPlatform = { ...platform, patchProject: async (client, id, patch) => {
      if (patch.personalizationPrompt !== undefined) throw new ApiError(409, "retry_instruction_write", "Try later");
      return platform.patchProject(client, id, patch);
    } };
    expect((await runProjectSync(member.config, { platform: refused })).pulled).toBeGreaterThan(0);
    expect((await readProjectDetails(copy.path)).personalizationPrompt).toBe("Offline edit");
    expect((await projectSyncStore(member.config)).outbox().some((entry) => entry.op.kind === "personalization")).toBe(true);
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect((await readProjectDetails(akte.path)).personalizationPrompt).toBe("Offline edit");
  });

  test("Project details scope keeps instructions local when off and publishes them when enabled", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Private preferences");
    await changePrompt(owner.config, akte, "Private instructions");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org", scope: { ...ALL, metadata: false } }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect((await readProjectDetails(copy.path)).personalizationPrompt).toBeUndefined();
    await changePrompt(owner.config, akte, "Updated private instructions");
    expect((await projectSyncStore(owner.config)).outbox()).toEqual([]);
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect((await readProjectDetails(copy.path)).personalizationPrompt).toBe("Updated private instructions");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org", scope: { ...ALL, metadata: false } }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect([...projects.values()][0].record.personalizationPrompt).toBeNull();
    expect((await readProjectDetails(copy.path)).personalizationPrompt).toBe("Updated private instructions");
  });

  test("older services retain queued changes and do not erase local instructions", async () => {
    const { platform } = fakeFirm();
    const legacy: ProjectSyncPlatform = { ...platform,
      createProject: async (client, input) => { const result = await platform.createProject(client, input); delete result.personalizationPrompt; return result; },
      patchProject: async (client, id, patch) => { const result = await platform.patchProject(client, id, patch); if (result.project) delete result.project.personalizationPrompt; return result; },
      listProjects: async (client, params) => { const result = await platform.listProjects(client, params); for (const project of result.projects) delete project.personalizationPrompt; return result; },
    };
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Legacy service");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform: legacy });
    await changePrompt(owner.config, akte, "Keep these instructions");
    await runProjectSync(owner.config, { platform: legacy });
    expect((await readProjectDetails(akte.path)).personalizationPrompt).toBe("Keep these instructions");
    const pending = (await projectSyncStore(owner.config)).outbox();
    expect(pending).toHaveLength(1);
    expect(pending[0].op.kind).toBe("personalization");
    expect((await projectSyncStatus(owner.config, akte)).error).toContain("team service needs an update");
    await runProjectSync(owner.config, { platform });
    expect((await projectSyncStore(owner.config)).outbox()).toEqual([]);
    expect((await projectSyncStatus(owner.config, akte)).error).toBeNull();
  });

  test("an existing shared project's saved local instructions survive service rollout and are published", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Existing project");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    const stored = [...projects.values()][0];
    stored.record.personalizationPrompt = null;
    stored.record.updatedAt = new Date(Date.parse(stored.record.updatedAt) + 1000).toISOString();
    const details = await readProjectDetails(akte.path);
    await updateProjectPersonalization(akte.path, { revision: details.revision, customInstructions: "Previously saved instructions" });
    await runProjectSync(owner.config, { platform });
    expect((await readProjectDetails(akte.path)).personalizationPrompt).toBe("Previously saved instructions");
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect((await readProjectDetails(projectsOf(member.config)[0].path)).personalizationPrompt).toBe("Previously saved instructions");
  });

  test("a shared project and its documents reach a named member, and edits come back", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const outsider = await machine("user_cleo", "Cleo");

    const akte = await localProject(owner.config, "Müller ./. Schmidt");
    await write(akte, "Schriftsätze/Klage.pdf", "klage v1");
    await write(akte, "Notes/Termin.md", "# Termin");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });

    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect(copy?.name).toBe("Müller ./. Schmidt");
    expect(await read(copy, "Schriftsätze/Klage.pdf")).toBe("klage v1");
    expect(await read(copy, "Notes/Termin.md")).toBe("# Termin");
    // The copy knows which Akte it is, so it is never taken for a new one.
    expect((await readProjectDetails(copy.path)).syncProjectId).toBe((await readProjectDetails(akte.path)).syncProjectId);
    expect((await projectSyncStatus(member.config, copy)).role).toBe("member");
    expect((await projectSyncOverview(owner.config)).roles?.[akte.id]).toBe("owner");
    expect((await projectSyncOverview(member.config)).roles?.[copy.id]).toBe("member");

    await runProjectSync(outsider.config, { platform });
    expect(projectsOf(outsider.config)).toEqual([]);

    await write(copy, "Schriftsätze/Klage.pdf", "klage v2 (Ben)");
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect(await read(akte, "Schriftsätze/Klage.pdf")).toBe("klage v2 (Ben)");
    expect((await projectSyncStatus(owner.config, akte)).state).toBe("synced");
  });

  test("roles go to the firm and come back; a scope change sends nobody, and a colleague sends who has it but never the scope", async () => {
    const { platform } = fakeFirm();
    const patches: Parameters<ProjectSyncPlatform["patchProject"]>[2][] = [];
    const watched: ProjectSyncPlatform = { ...platform, patchProject: async (client, id, patch) => { patches.push(patch); return platform.patchProject(client, id, patch); } };
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Rollen");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], roles: { [member.userId]: "manager" } }));
    await runProjectSync(owner.config, { platform: watched });
    await runProjectSync(member.config, { platform: watched });
    const [copy] = projectsOf(member.config);
    expect((await projectSyncStatus(member.config, copy)).settings).toMatchObject({ memberIds: [member.userId], roles: { [member.userId]: "manager" } });

    // The owner changes only what is shared: no one's role goes with it.
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], roles: { [member.userId]: "manager" }, scope: { ...ALL, notes: false } }));
    await runProjectSync(owner.config, { platform: watched });
    expect(patches.at(-1)).toEqual({ scope: { ...ALL, notes: false, calendar: true } });

    // Ben, a manager, adds Cleo to view; what it syncs stays the owner's.
    const status = await projectSyncStatus(member.config, copy);
    await expect(saveProjectSyncSettings(member.config, copy, { ...status.settings, scope: { ...status.settings.scope, tasks: false } })).rejects.toMatchObject({ code: "project_sync_not_owner" });
    await saveProjectSyncSettings(member.config, copy, { ...status.settings, memberIds: [member.userId, "user_cleo"], roles: { [member.userId]: "manager", user_cleo: "viewer" } });
    await runProjectSync(member.config, { platform: watched });
    expect(patches.at(-1)).toEqual({ access: "members", memberIds: [member.userId, "user_cleo"], members: [{ userId: member.userId, role: "manager" }, { userId: "user_cleo", role: "viewer" }] });
  });

  test("a round on a server that does not list a synced project leaves it synced", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });

    // The same runtime DB and sign-in with another project list, as a test's server had.
    await runProjectSync({ ...owner.config, workspaces: [] }, { platform });
    expect((await projectSyncStatus(owner.config, akte)).mode).toBe("synced");
  });

  test("a note edited on both computers in different places ends up with both edits, and no copy", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    const note = "Notes/Termin-ee006b29.md";
    await write(akte, note, "# Termin\n\nDer Mandant kommt am Montag um zehn Uhr.\n");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);

    await write(akte, note, "# Termin\n\nDer Mandant kommt am Dienstag um zehn Uhr.\n");
    await write(copy, note, "# Termin\n\nDer Mandant kommt am Montag um zehn Uhr.\n\nVollmacht mitbringen.\n");
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });

    const both = "# Termin\n\nDer Mandant kommt am Dienstag um zehn Uhr.\n\nVollmacht mitbringen.\n";
    expect(await read(akte, note)).toBe(both);
    expect(await read(copy, note)).toBe(both);
    expect((await projectSyncStatus(member.config, copy)).conflicts).toEqual([]);
  });

  test("a Tabular Review goes with the documents, and a colleague's answers come back", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Vertrag.pdf", "vertrag");
    const reviews = new ReviewStore(akte.path);
    const column = { key: "assign", label: "Abtretung", question: "Ist eine Abtretung erlaubt?", kind: "yes_no" as const, options: [], hint: "" };
    const document = { id: "doc-1", path: "Vertrag.pdf", name: "Vertrag.pdf", sourceHash: null, status: "pending" as const, completedPages: 0, pageCount: 0, error: null };
    const review = await reviews.create({
      id: "5c0ffee0-1111-4222-8333-944445555666", name: "Prüfung", sessionId: "ses_anna", revision: 0, createdAt: 1, updatedAt: 1,
      settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } }, columns: [column], documents: [document],
      cells: [{ documentId: "doc-1", columnKey: "assign", status: "pending", result: null, error: null }], status: "draft", runId: null, error: null,
    });
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });

    const [copy] = projectsOf(member.config);
    const arrived = await new ReviewStore(copy.path).read(review.id);
    expect(arrived).toMatchObject({ name: "Prüfung", sessionId: null, documents: [{ path: "Vertrag.pdf" }] });

    await new ReviewStore(copy.path).update(review.id, (current) => {
      current.name = "Prüfung (Ben)";
    });
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect(await reviews.read(review.id)).toMatchObject({ name: "Prüfung (Ben)", sessionId: "ses_anna" });
    expect((await projectSyncStatus(owner.config, akte)).state).toBe("synced");

    // Without reviews in what is shared, they stay on each computer.
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], scope: { ...ALL, reviews: false } }));
    await reviews.update(review.id, (current) => {
      current.name = "Nur bei Anna";
    });
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect((await new ReviewStore(copy.path).read(review.id)).name).toBe("Prüfung (Ben)");
  });

  test("with reviews shared and documents not, only the documents a review reviews go with it", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Verträge/Kaufvertrag.pdf", "kaufvertrag");
    await write(akte, "Verträge/Entwurf.pdf", "entwurf");
    await write(akte, "Notes/Termin.md", "# Termin");
    const column = { key: "assign", label: "Abtretung", question: "Ist eine Abtretung erlaubt?", kind: "yes_no" as const, options: [], hint: "" };
    const document = { id: "doc-1", path: "Verträge/Kaufvertrag.pdf", name: "Kaufvertrag.pdf", sourceHash: null, status: "pending" as const, completedPages: 0, pageCount: 0, error: null };
    const review = await new ReviewStore(akte.path).create({
      id: "5c0ffee0-1111-4222-8333-944445555777", name: "Prüfung", sessionId: null, revision: 0, createdAt: 1, updatedAt: 1,
      settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } }, columns: [column], documents: [document],
      cells: [{ documentId: "doc-1", columnKey: "assign", status: "pending", result: null, error: null }], status: "draft", runId: null, error: null,
    });
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], scope: { ...ALL, documents: false, notes: false } }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });

    const [copy] = projectsOf(member.config);
    expect((await new ReviewStore(copy.path).read(review.id)).documents[0].path).toBe("Verträge/Kaufvertrag.pdf");
    expect(await read(copy, "Verträge/Kaufvertrag.pdf")).toBe("kaufvertrag");
    expect(await read(copy, "Verträge/Entwurf.pdf")).toBeNull();
    expect(await read(copy, "Notes/Termin.md")).toBeNull();
    expect((await projectSyncStatus(owner.config, akte)).state).toBe("synced");
  });

  test("renames and project details reach the other computer; each detail keeps the newer edit", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    const client: ProjectField = { id: "client", label: "Mandant", type: "text", value: "Müller GmbH" };
    await updateProjectDetails(akte.path, { revision: 0, fields: [client] });
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect((await readProjectDetails(copy.path)).fields).toEqual([client]);

    // Ben renames it and sets the status; Anna changes the client meanwhile.
    await noteProjectRenamed(member.config, copy.id, "Müller GmbH – Kündigung");
    const status: ProjectField = { id: "status", label: "Sachstand", type: "text", value: "Offen" };
    const before = (await readProjectDetails(copy.path)).fields;
    const saved = await updateProjectDetails(copy.path, { revision: (await readProjectDetails(copy.path)).revision, fields: [...before, status] });
    await noteProjectDetailsSaved(member.config, copy.id, before, saved.fields);
    const ownerBefore = (await readProjectDetails(akte.path)).fields;
    const renamedClient = { ...client, value: "Müller AG" };
    const ownerSaved = await updateProjectDetails(akte.path, { revision: (await readProjectDetails(akte.path)).revision, fields: [renamedClient] });
    await noteProjectDetailsSaved(owner.config, akte.id, ownerBefore, ownerSaved.fields);

    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });

    expect(projectsOf(owner.config)[0]?.name).toBe("Müller GmbH – Kündigung");
    for (const path of [akte.path, copy.path]) {
      expect((await readProjectDetails(path)).fields).toEqual([renamedClient, status]);
    }
  });

  test("Back Office metadata references round-trip between computers with custom targets and stable directory identity", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
    const project = await localProject(owner.config, "References");
    const reference: ProjectField = { id: "our_contact", label: "Our contacts", type: "backoffice", objectId: "customContacts", multiple: true,
      filters: { mode: "all", conditions: [{ fieldId: "category", operator: "is", values: ["Internal"] }] },
      value: { directoryId: "team:fixture-firm", recordIds: [crypto.randomUUID(), crypto.randomUUID()] } };
    await updateProjectDetails(project.path, { revision: 0, fields: [reference] });
    await saveProjectSyncSettings(owner.config, project, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config), before = await readProjectDetails(copy.path);
    expect(before.fields).toEqual([reference]);
    const updated = await updateProjectDetails(copy.path, { revision: before.revision, fields: [{ ...reference, value: null }] });
    await noteProjectDetailsSaved(member.config, copy.id, before.fields, updated.fields);
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect((await readProjectDetails(project.path)).fields).toEqual([{ ...reference, value: null }]);
  });

  test("an older version's edit to the firm's project details reaches the record, and the record's edits reach older versions", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    const subject = (value: string): ProjectField => ({ id: "subject", label: "Subject", type: "text", value });
    const custom: ProjectField = { id: "court_notes", label: "Court notes", type: "text", value: "Room 4" };
    // A project of this version (nothing to move) whose firm added a Subject field to the projects type on both computers.
    await finishProjectDetailsMove(akte.path, 0, [subject("Kündigung"), custom]);
    const local: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true };
    for (const computer of [owner, member]) {
      const model = (await backOfficeStore(computer.config)).model("local");
      (await backOfficeStore(computer.config)).saveModel("local", local, { ...model, objects: model.objects.map(object => object.id !== "projects" ? object : { ...object,
        fields: [...object.fields, { id: "subject", label: "Subject", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] }) }, model.revision);
    }
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    const id = (await readProjectDetails(akte.path)).projectId ?? "";
    const store = await backOfficeStore(owner.config);
    const record = () => store.raw("local", id);
    expect(projects.get(id)?.record.id).toBe(id);
    // Subject has a field of the type; Court notes has none and stays in project.json (docs/back-office.md, "Project records").
    expect(record()?.values).toEqual({ name: "Akte", subject: "Kündigung" });

    // An older LegalWork version (it knows no record) edits the firm's projects.fields.
    const stored = projects.get(id);
    if (!stored) throw new Error("The firm lacks the project.");
    stored.record = { ...stored.record, fields: [subject("Vergleich"), custom], updatedAt: new Date().toISOString() };
    await runProjectSync(owner.config, { platform });
    expect(record()?.values.subject).toBe("Vergleich");

    // The record is edited here: project.json and the firm's projects.fields follow, for older versions.
    store.saveRecord("local", local, { id, objectId: "projects", revision: record()?.revision ?? 0, values: { subject: "Urteil" } });
    await syncProjectRecord(owner.config, akte);
    await runProjectSync(owner.config, { platform });
    expect(projects.get(id)?.record.fields).toEqual([subject("Urteil"), custom]);

    // Settled: more rounds change nothing, on either side.
    const revision = record()?.revision;
    await runProjectSync(owner.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect(record()?.revision).toBe(revision ?? 0);
    expect((await projectSyncStore(owner.config)).pendingOps(id)).toEqual([]);

    // The shared project arriving on a colleague's computer (without team records) is one record there, with the same id.
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect((await readProjectDetails(copy.path)).projectId).toBe(id);
    const theirs = (await backOfficeStore(member.config)).records("local", { userId: "local", model: true, edit: true, finance: true }, "projects");
    expect(theirs.map(entry => [entry.id, entry.values.subject])).toEqual([[id, "Urteil"]]);
  });

  test("an older shared project's details move once, on its owner's computer; the colleague's copy follows and moves nothing", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    const objective: ProjectField = { id: "objective", label: "Objective", labelSource: "suggested", type: "text", value: "New intake form" };
    const priority: ProjectField = { id: "priority", label: "Priority", labelSource: "suggested", type: "select", options: ["Low", "Normal", "High"], value: "High" };
    // Shared by an older version: the firm and the colleague's copy have its details.
    await finishProjectDetailsMove(akte.path, 0, [objective, priority]);
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect((await readProjectDetails(copy.path)).fields).toEqual([objective, priority]);
    // The owner's computer updates: its details move, and the copy follows.
    const file = join(akte.path, ".legalwork", "project.json");
    const { detailsMoved: _moved, ...older } = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify(older));
    // The round that moves them sends the change with the next.
    await runProjectSync(owner.config, { platform });
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect((await readProjectDetails(copy.path)).fields).toEqual([]);
    const local: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true };
    // The owner's record links its row of the Internal project details; the colleague's computer made none.
    const id = (await readProjectDetails(akte.path)).projectId ?? "";
    const store = await backOfficeStore(owner.config);
    const [row] = store.records("local", local, "projectDetails_internal");
    expect(row?.values).toEqual({ name: "Akte", objective: "New intake form", priority: "High" });
    expect(store.raw("local", id)?.values).toMatchObject({ projectType: "Internal Project", projectDetails_internal: row?.id });
    expect((await backOfficeStore(member.config)).model("local").objects.some(object => object.id === "projectDetails_internal")).toBe(false);
  });

  test("keeps both versions when two members edit the same document", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Vertrag.docx", "base");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);

    await write(akte, "Vertrag.docx", "Anna's edit");
    await write(copy, "Vertrag.docx", "Ben's edit");
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });

    // What shows Ben's project reloads: its files changed on his computer.
    expect((await projectSyncOverview(member.config)).contents[copy.id]).toBeGreaterThan(0);
    const status = await projectSyncStatus(member.config, copy);
    // Not a state of the project: Home asks which version stays.
    expect(status.state).not.toBe("error");
    expect(status.conflicts).toHaveLength(1);
    const copyName = status.conflicts[0]?.copyPath ?? "";
    expect(copyName).toMatch(/^Vertrag \(Ben, \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\)\.docx$/);
    for (const workspace of [akte, copy]) {
      expect(await read(workspace, "Vertrag.docx")).toBe("Anna's edit");
      expect(await read(workspace, copyName)).toBe("Ben's edit");
    }
    await resolveProjectSync(member.config, copy, { action: "dismiss_conflict", copyPath: copyName });
    expect((await projectSyncStatus(member.config, copy)).conflicts).toEqual([]);
  });

  test("a firm server restored from an older backup does not overwrite newer files here: both are kept", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Klage.txt", "first");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    await write(akte, "Klage.txt", "second");
    await runProjectSync(owner.config, { platform });
    const [stored] = [...projects.values()];
    expect(stored.files.get("klage.txt")?.bytes.toString()).toBe("second");

    // The firm restores a backup from before the second version: its listing is behind the one kept here.
    stored.files.set("klage.txt", { path: "Klage.txt", bytes: Buffer.from("first") });
    stored.record = { ...stored.record, updatedAt: new Date(Date.parse(stored.record.updatedAt) + 1000).toISOString() };
    let behind = true;
    const restored: ProjectSyncPlatform = { ...platform, storage: (client, projectId, index) => {
      const remote = platform.storage(client, projectId, index);
      return { ...remote, listFiles: async (prefix, cursor) => {
        if (behind) { behind = false; index.rewound?.(); }
        return remote.listFiles!(prefix, cursor);
      } };
    } };
    await runProjectSync(owner.config, { platform: restored });
    // A conflict, as two edits are: the firm's version at its name, this computer's newer one beside it, sent too.
    const [kept] = (await projectSyncStatus(owner.config, akte)).conflicts;
    expect(await read(akte, "Klage.txt")).toBe("first");
    expect(await read(akte, kept?.copyPath ?? "")).toBe("second");
    expect(stored.files.get((kept?.copyPath ?? "").toLowerCase())?.bytes.toString()).toBe("second");
  });

  test("a new, empty database of the firm: the owner shares each project again and nothing is taken as deleted", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    // The firm keeps its data at its own data service, which names the database it holds.
    let datasetId = "0b6f4f43-3a52-4d6f-9d38-1f7a2f1a0a01";
    const realFetch = globalThis.fetch;
    const asked = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/api/sync/dataset" ? Response.json({ datasetId }) : realFetch(input, init)) as typeof fetch);
    cleanups.push(async () => { asked.mockRestore(); resetFirmDatasetCacheForTests(); });
    for (const each of [owner, member]) await writeEigenweltConnection(each.config, {
      platformToken: `tok_${each.userId}`,
      account: { userId: each.userId, userName: each.userId, userEmail: `${each.userId}@kanzlei.test`, orgId: ORG, orgName: "Kanzlei" },
      dataAccess: { url: "https://data.kanzlei.test", token: `tok_${each.userId}`, expiresAt: Date.now() + 3_600_000 },
    });

    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Klage.txt", "klage");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
    expect((await runProjectSync(member.config, { platform })).error).toBeNull();
    const [copy] = projectsOf(member.config);
    expect(await read(copy, "Klage.txt")).toBe("klage");
    const [before] = [...projects.keys()];

    // An operator connects a new, empty database: the firm's server knows no project.
    projects.clear();
    datasetId = "6d1c1a43-7c1e-4e57-8f0a-2b8e3c4d5e02";
    resetFirmDatasetCacheForTests();
    await write(copy, "Notizen.txt", "written by Ben meanwhile");
    await runProjectSync(member.config, { platform });
    expect(await read(copy, "Klage.txt")).toBe("klage");

    // The owner's computer shares it again under the same ID, with its files.
    await runProjectSync(owner.config, { platform });
    expect([...projects.keys()]).toEqual([before]);
    expect(projects.get(before)?.files.get("klage.txt")?.bytes.toString()).toBe("klage");
    // The member's copy is compared afresh: nothing is deleted, and what it has goes up too.
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect(await read(copy, "Klage.txt")).toBe("klage");
    expect(await read(akte, "Notizen.txt")).toBe("written by Ben meanwhile");
  });

  test("after a conflict, keeping mine puts it back for everyone, and taking theirs drops mine, both into the sync trash", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Vertrag.docx", "base");
    await write(akte, "Vollmacht.docx", "base");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);

    for (const name of ["Vertrag.docx", "Vollmacht.docx"]) {
      await write(akte, name, "Anna's edit");
      await write(copy, name, "Ben's edit");
    }
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const conflicts = (await projectSyncStatus(member.config, copy)).conflicts;
    const copyOf = (path: string) => conflicts.find((conflict) => conflict.path === path)?.copyPath ?? "";

    await resolveProjectSync(member.config, copy, { action: "keep_mine", copyPath: copyOf("Vertrag.docx") });
    await resolveProjectSync(member.config, copy, { action: "use_theirs", copyPath: copyOf("Vollmacht.docx") });
    expect((await projectSyncStatus(member.config, copy)).conflicts).toEqual([]);
    expect(await read(copy, "Vertrag.docx")).toBe("Ben's edit");
    expect(await read(copy, "Vollmacht.docx")).toBe("Anna's edit");
    expect(await read(copy, copyOf("Vertrag.docx"))).toBeNull();
    expect(await read(copy, copyOf("Vollmacht.docx"))).toBeNull();
    expect(await readdir(join(copy.path, ".legalwork", "sync-trash"))).not.toEqual([]);

    // The next rounds take the choice to the firm and to Anna, copies gone there too
    // (once the restored file has settled, as every file saved a moment ago waits).
    const past = new Date(Date.now() - 60_000);
    await utimes(join(workspaceContentPath(copy), "Vertrag.docx"), past, past);
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect(await read(akte, "Vertrag.docx")).toBe("Ben's edit");
    expect(await read(akte, "Vollmacht.docx")).toBe("Anna's edit");
    expect(await read(akte, copyOf("Vertrag.docx"))).toBeNull();
    expect(await read(akte, copyOf("Vollmacht.docx"))).toBeNull();
    await expect(resolveProjectSync(member.config, copy, { action: "keep_mine", copyPath: "../Vertrag.docx" })).rejects.toMatchObject({ code: "project_conflict_not_found" });
  });

  test("a member taken off the project loses the copy — or decides, when changes made there had not reached the firm", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "a");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);

    // Offline edit on Ben's computer, then Anna takes him off the Akte.
    await write(copy, "b.txt", "Ben's note");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform });
    const pull = await runProjectSync(member.config, { platform: { ...platform, storage: () => {
      throw new ApiError(502, "intake_unreachable", "offline for documents");
    } } });
    expect(pull.removed).toBe(0);
    expect(await projectSyncStatus(member.config, copy)).toMatchObject({ state: "revoked", pendingChanges: 1 });
    expect(await read(copy, "b.txt")).toBe("Ben's note");

    // Given access again, the held-back copy syncs again, changes included.
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await settleFiles(copy);
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect((await projectSyncStatus(member.config, copy)).state).toBe("synced");
    expect(await read(akte, "b.txt")).toBe("Ben's note");

    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform });
    await write(copy, "c.txt", "another offline note");
    await runProjectSync(member.config, { platform: { ...platform, storage: () => {
      throw new ApiError(502, "intake_unreachable", "offline for documents");
    } } });
    expect((await projectSyncStatus(member.config, copy)).state).toBe("revoked");
    await resolveProjectSync(member.config, copy, { action: "keep_local" });
    expect((await projectSyncStatus(member.config, copy)).mode).toBe("local");
    expect(await read(copy, "c.txt")).toBe("another offline note");

    // Without such changes the copy simply goes.
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const second = projectsOf(member.config).find((workspace) => workspace.id !== copy.id);
    expect(second).toBeDefined();
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(projectsOf(member.config).map((workspace) => workspace.id)).toEqual([copy.id]);
    expect(await readdir(second?.path ?? "").catch(() => null)).toBeNull();
    // The app's own list forgets it too.
    expect((await projectSyncOverview(member.config)).removed).toEqual([second?.id ?? ""]);
  });

  test("a file whose time alone moved is no change: without real changes, the copy goes when access ends", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "a");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    const touched = new Date(Date.now() - 30_000);
    await utimes(join(workspaceContentPath(copy), "a.txt"), touched, touched);

    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(projectsOf(member.config)).toEqual([]);
  });

  test("offline content retains local support and pending changes during removal and firm revocation", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Matter");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    const store = await projectSyncStore(member.config), link = store.linkByWorkspace(copy.id)!;
    await mkdir(join(copy.path, ".legalwork", "attachments"), { recursive: true });
    const attachment = join(copy.path, ".legalwork", "attachments", "retained.txt");
    await writeFile(attachment, "Retained local work");
    store.enqueue(link.projectId, { kind: "personalization", prompt: "Not yet uploaded", changedAt: new Date().toISOString() });
    await rm(workspaceContentPath(copy), { recursive: true });
    await expect(resolveProjectSync(member.config, copy, { action: "remove" })).rejects.toMatchObject({ code: "project_changes_pending" });
    expect(store.pendingOps(link.projectId)).toHaveLength(1);
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
    expect(await readFile(attachment, "utf8")).toBe("Retained local work");
    expect(store.linkByWorkspace(copy.id)?.state).toBe("revoked");
    expect(projectsOf(member.config).map(item => item.id)).toContain(copy.id);
  });

  test("stopping sync keeps the owner's project local and takes every copy away", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "a");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(projectsOf(member.config)).toHaveLength(1);

    await stopProjectSync(owner.config, akte);
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });

    expect(projectsOf(member.config)).toEqual([]);
    expect((await projectSyncOverview(member.config)).removed).toHaveLength(1);
    expect((await projectSyncOverview(owner.config)).removed).toEqual([]);
    expect(await read(akte, "a.txt")).toBe("a");
    expect((await projectSyncStatus(owner.config, akte)).mode).toBe("local");
    expect((await readProjectDetails(akte.path)).syncProjectId).toBeUndefined();
  });

  test("shared again after stopping, it is the same project: a copy held back takes it up again, with its changes and nothing lost", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "a");
    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    const firstId = (await readProjectDetails(akte.path)).syncProjectId;

    // Ben writes a note that has not reached the firm when Anna stops: his copy is held back.
    await write(copy, "Notes/Ben.md", "Ben's note");
    await stopProjectSync(owner.config, akte);
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform: { ...platform, storage: () => {
      throw new ApiError(502, "intake_unreachable", "offline for documents");
    } } });
    expect((await projectSyncStatus(member.config, copy)).state).toBe("revoked");

    await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
    await runProjectSync(owner.config, { platform });
    expect((await readProjectDetails(akte.path)).syncProjectId).toBe(firstId);
    expect(projects.size).toBe(1);

    await settleFiles(copy);
    await runProjectSync(member.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect(projectsOf(member.config).map((workspace) => workspace.id)).toEqual([copy.id]);
    expect((await projectSyncStatus(member.config, copy)).state).toBe("synced");
    expect((await projectSyncStatus(member.config, copy)).conflicts).toEqual([]);
    expect(await read(copy, "a.txt")).toBe("a");
    expect(await read(akte, "Notes/Ben.md")).toBe("Ben's note");
  });

  test("an arrival interrupted after its folder was made is picked up again, not duplicated", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "a");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);

    // Ben's computer loses its registry and sync state (a reinstall), but the folder stays.
    const fresh = { ...member.config, workspaces: [], authorizedRoots: [], configPath: join(member.dir, "fresh", "server.json") };
    await writeEigenweltConnection(fresh, {
      platformToken: "tok_user_ben",
      account: { userId: "user_ben", userName: "Ben", userEmail: "ben@kanzlei.test", orgId: ORG, orgName: "Kanzlei" },
    });
    await runProjectSync(fresh, { platform });

    expect(projectsOf(fresh).map((workspace) => workspace.path)).toEqual([copy.path]);
    expect(await readdir(member.config.projectsDirectory ?? "")).toEqual([copy.id]);
  });

  /** One folder both computers see (a shared drive), each has as its own project; the owner shares it. */
  async function sameFolderOnBoth() {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const folderPath = join(owner.dir, "Laufwerk", "Akte");
    await mkdir(folderPath, { recursive: true });
    const akte = (await registerLocalProject(owner.config, { folderPath, name: "Akte", preset: "starter" })).workspace;
    const own = (await registerLocalProject(member.config, { folderPath, name: "Akte", preset: "starter" })).workspace;
    await write(akte, "a.txt", "a");
    const tasks = await taskStore(member.config);
    const task = tasks.createTask({ title: "Privat", projectId: own.id }, { userId: "user_ben", name: "Ben", email: null });
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    // Both installations had the shared project's marker before their support
    // folders became private. Content folders no longer carry live metadata.
    await setProjectSyncId(own.path, (await readProjectDetails(akte.path)).syncProjectId!);
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const projectId = (await readProjectDetails(akte.path)).syncProjectId;
    return { platform, owner, member, akte, own, tasks, task, folderPath, projectId };
  }

  test("a member's own folder that already is the shared project is not taken over unasked; kept apart, the project gets its own", async () => {
    const { platform, member, own, tasks, task, folderPath } = await sameFolderOnBoth();

    // Nothing is taken over and nothing of Ben's is sent: he is asked.
    expect(await projectSyncStatus(member.config, own)).toMatchObject({
      mode: "local",
      state: "offered",
      offer: { name: "Akte", ownerUserId: "user_anna" },
    });
    expect((await projectSyncOverview(member.config)).states[own.id]).toBe("offered");
    expect((await projectSyncOverview(member.config)).roles?.[own.id]).toBeUndefined();
    expect(projectsOf(member.config).map((workspace) => workspace.id)).toEqual([own.id]);
    expect(tasks.getTask(task.id)?.sync).toMatchObject({ orgId: null, pending: false });
    await expect(saveProjectSyncSettings(member.config, own, settings())).rejects.toMatchObject({ code: "project_sync_offer_pending" });

    // Even a slow cloud/client inspection must finish before the immediate
    // background round is scheduled, so the explicit caller can consume it.
    const inspect = spyOn(cloudFolders, "isCloudFolder").mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return false;
    });
    try {
      await resolveProjectSync(member.config, own, { action: "keep_apart" });
      expect((await runProjectSync(member.config, { platform })).error).toBeNull();
    } finally { inspect.mockRestore(); }
    const copy = projectsOf(member.config).find((workspace) => workspace.id !== own.id);
    expect(copy?.path).toBeDefined();
    expect(copy?.path).not.toBe(folderPath);
    expect(copy ? await read(copy, "a.txt") : null).toBe("a");
    expect(await projectSyncStatus(member.config, own)).toMatchObject({ mode: "local", state: "local", offer: null });
    expect(tasks.getTask(task.id)?.sync).toMatchObject({ orgId: null, pending: false });
  });

  test("used as the member's copy, their own folder stays theirs when they are taken off or leave", async () => {
    const { platform, owner, member, akte, own, folderPath, projectId } = await sameFolderOnBoth();
    await resolveProjectSync(member.config, own, { action: "use_folder" });
    await runProjectSync(member.config, { platform });
    expect(await projectSyncStatus(member.config, own)).toMatchObject({ mode: "synced", role: "member", ownFolder: true });
    expect((await projectSyncOverview(member.config)).roles?.[own.id]).toBe("member");
    expect(projectsOf(member.config).map((workspace) => workspace.id)).toEqual([own.id]);

    // Taken off: the project stays Ben's own, and Anna's id in the shared folder is left alone.
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(projectsOf(member.config).map((workspace) => workspace.id)).toEqual([own.id]);
    expect((await projectSyncStatus(member.config, own)).mode).toBe("local");
    expect(await read(own, "a.txt")).toBe("a");
    expect((await readProjectDetails(own.path)).syncProjectId).toBe(projectId);

    // Given access again, he chose this folder before; leaving keeps it too.
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect((await projectSyncStatus(member.config, own)).mode).toBe("synced");
    await resolveProjectSync(member.config, own, { action: "remove", force: true });
    expect(projectsOf(member.config).map((workspace) => workspace.id)).toEqual([own.id]);
    expect(await read(own, "a.txt")).toBe("a");
    await runProjectSync(member.config, { platform });
    expect((await projectSyncStatus(member.config, own)).state).toBe("local");
  });

  test("recordings linked to the project reach colleagues when recordings are in the scope", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    const exported: string[] = [];
    const idle = { available: false, recordingActive: false, liveTranscriptActive: false, fileName: null, error: null };
    const recorder: RecorderBridge = {
      listProjectRecordings: async (projectId) =>
        projectId === akte.id
          ? [
              { id: "rec_done", title: "Mandantengespräch", durationMs: 1000, status: "complete", segmentCount: 1 },
              { id: "rec_live", title: "Läuft noch", durationMs: 0, status: "recording", segmentCount: 0 },
            ]
          : [],
      exportProjectRecording: async (_projectId, id, root) => {
        exported.push(id);
        await mkdir(join(root, "recordings", "2026-09-25-mandantengesprach"), { recursive: true });
        await writeFile(join(root, "recordings", "2026-09-25-mandantengesprach", "transcript.md"), "# Mandantengespräch");
        const past = new Date(Date.now() - 60_000);
        await utimes(join(root, "recordings", "2026-09-25-mandantengesprach", "transcript.md"), past, past);
        return true;
      },
      status: () => idle,
      setLiveTranscript: () => idle,
    };
    owner.config.recorder = recorder;

    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], scope: { ...ALL, recordings: false } }));
    await runProjectSync(owner.config, { platform });
    expect(exported).toEqual([]);

    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], scope: { ...ALL, recordings: true } }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(owner.config, { platform });
    // Only the finished recording, and only once.
    expect(exported).toEqual(["rec_done"]);

    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect(await read(copy, "recordings/2026-09-25-mandantengesprach/transcript.md")).toBe("# Mandantengespräch");
  });

  test("a project's sync leaves its tasks where the task directory is: here, while the firm's directory has no tasks", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    const tasks = await taskStore(owner.config);
    const actor = { userId: "user_anna", name: "Anna", email: null };
    const task = tasks.createTask({ title: "Frist prüfen", projectId: akte.id }, actor);
    expect(tasks.getTask(task.id)?.sync).toMatchObject({ orgId: null, pending: false });

    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    expect(tasks.getTask(task.id)).toMatchObject({ projectId: akte.id, sync: { orgId: null, pending: false } });
    await saveProjectSyncSettings(owner.config, akte, settings({ scope: { ...ALL, tasks: false } }));
    tasks.patchTask(task.id, { title: "Frist prüfen (lokal)" }, actor);
    expect(tasks.getTask(task.id)).toMatchObject({ title: "Frist prüfen (lokal)", sync: { orgId: null, pending: false } });
  });
});

describe("a matter's automatic project, opened", () => {
  test("by a colleague first: the firm makes it its record owner's, the colleague's copy is a member's, and the owner's own project of that id takes it up", async () => {
    const { platform, projects, owners } = fakeFirm();
    const owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
    const id = randomUUID();
    owners.set(id, owner.userId);
    // Ben opens it (POST /workspaces/open-project): its own folder here under the record's id, recorded at the firm as the record is shared.
    const opened = await layoutTwoProject(member.config, "Meyer ./. Schulz");
    await ensureProjectId(opened.path, id);
    await recordProject(member.config, opened, { access: "members", memberIds: [], roles: {} });
    expect((await runProjectSync(member.config, { platform })).error).toBeNull();
    expect(projects.get(id)?.record.ownerUserId).toBe(owner.userId);
    expect((await projectSyncStore(member.config)).linkByWorkspace(opened.id)).toMatchObject({ projectId: id, role: "member", ownerUserId: owner.userId, confirmed: true });
    // Anna had it here already under its id, not at the firm: that folder becomes hers at the firm, not a second one.
    const hers = await localProject(owner.config, "Meyer ./. Schulz");
    await ensureProjectId(hers.path, id);
    expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
    expect(projectsOf(owner.config).map((workspace) => workspace.id)).toEqual([hers.id]);
    expect((await projectSyncStore(owner.config)).linkByWorkspace(hers.id)).toMatchObject({ projectId: id, role: "owner", origin: "local" });
  });

  test.each(["off", "unsubscribed"] as const)("with sync %s: it is set up on this computer only", async (held) => {
    const owner = await machine("user_anna", "Anna");
    const sync = spyOn(orgPolicy, "recordSyncState").mockImplementation(async () => held);
    cleanups.push(async () => { sync.mockRestore(); });
    const opened = await layoutTwoProject(owner.config, "Meyer ./. Schulz");
    await recordProject(owner.config, opened, { access: "members", memberIds: [] });
    expect((await projectSyncStore(owner.config)).linkByWorkspace(opened.id)).toBeNull();
  });
});

describe("with the firm's record sync off, or without a subscription", () => {
  test.each(["off", "unsubscribed"] as const)("%s: projects stay here, usable and quiet; a project shared before keeps its copies; on again, sync resumes", async (held) => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const project = await localProject(owner.config, "Shared before");
    await write(project, "contract.txt", "Shared");
    await saveProjectSyncSettings(owner.config, project, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect(await read(copy, "contract.txt")).toBe("Shared");

    let state: "on" | typeof held = held;
    const sync = spyOn(orgPolicy, "recordSyncState").mockImplementation(async () => state);
    cleanups.push(async () => { sync.mockRestore(); });
    const listed = spyOn(platform, "listProjects");
    cleanups.push(async () => { listed.mockRestore(); });
    await write(project, "contract.txt", "Edited here");
    await changePrompt(owner.config, project, "Kept here");
    const draft = await layoutTwoProject(owner.config, "Private");
    for (const each of [owner, member]) expect(await runProjectSync(each.config, { platform })).toMatchObject({ error: null, pushed: 0, pulled: 0 });
    // Nothing went to the firm or was asked of it, and nothing left either computer.
    expect(listed).not.toHaveBeenCalled();
    expect([...projects.values()].map((each) => each.files.get("contract.txt")?.bytes.toString())).toEqual(["Shared"]);
    expect(await read(project, "contract.txt")).toBe("Edited here");
    expect(await read(registered(member.config, copy.id), "contract.txt")).toBe("Shared");
    expect((await projectSyncStore(owner.config)).linkByWorkspace(draft.id)).toBeNull();
    // Quiet: "only on this computer", no error.
    expect(await projectSyncStatus(owner.config, project)).toMatchObject({ state: "local", error: null });
    expect(await projectSyncStatus(member.config, registered(member.config, copy.id))).toMatchObject({ state: "local", error: null });
    expect((await projectSyncOverview(owner.config)).states).toMatchObject({ [project.id]: "local" });
    await expect(saveProjectSyncSettings(owner.config, draft, settings())).rejects.toMatchObject({
      status: 403, code: "org_policy_sharing_disabled", message: held === "off" ? "Your firm has turned off sync." : "Sharing needs a subscription.",
    });

    state = "on";
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(await read(registered(member.config, copy.id), "contract.txt")).toBe("Edited here");
    expect((await projectSyncStore(owner.config)).linkByWorkspace(draft.id)).toMatchObject({ role: "owner" });
    expect(await projectSyncStatus(owner.config, project)).toMatchObject({ state: "synced", error: null });
  });
});

describe("diffFields", () => {
  const a: ProjectField = { id: "a", label: "A", type: "text", value: "1" };
  const b: ProjectField = { id: "b", label: "B", type: "text", value: null };

  test("names changed, added and removed details, and the order only when it moved", () => {
    expect(diffFields([a, b], [a, { ...b, value: "2" }])).toEqual({ changes: [{ id: "b", field: { ...b, value: "2" } }], order: null });
    expect(diffFields([a], [a, b])).toEqual({ changes: [{ id: "b", field: b }], order: ["a", "b"] });
    expect(diffFields([a, b], [b])).toEqual({ changes: [{ id: "a", field: null }], order: null });
    expect(diffFields([a, b], [b, a])).toEqual({ changes: [], order: ["b", "a"] });
  });
});

test("team project configuration shares folder references and setup status even with document sync disabled", async () => {
  const { platform } = fakeFirm();
  const owner = await machine("user_anna", "Anna");
  const member = await machine("user_ben", "Ben");
  const akte = await localProject(owner.config, "Remote matter");
  const remote = { version: 1 as const, initialization: "ready" as const, folders: [{ id: crypto.randomUUID(), connectionId: `team:${crypto.randomUUID()}`, connectionName: "Team drive", organizationId: ORG, connectionFingerprint: "a".repeat(64), folder: { id: "100", namespace: "box", path: "Matter", name: "Matter" } }] };
  await updateProjectRemote(akte.path, remote);
  await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], scope: { documents: false, notes: false, tasks: false, recordings: false, metadata: false, reviews: false } }));
  await runProjectSync(owner.config, { platform });
  await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  expect((await readProjectDetails(copy.path)).remote).toEqual(remote);
  expect((await readProjectDetails(copy.path)).syncProjectId).toBe((await readProjectDetails(akte.path)).syncProjectId);
  await updateProjectRemote(copy.path, { ...remote, folders: [] });
  await noteProjectFoldersChanged(member.config, copy.id);
  await runProjectSync(member.config, { platform });
  await runProjectSync(owner.config, { platform });
  expect((await readProjectDetails(akte.path)).remote?.folders).toEqual([]);
  expect((await readProjectDetails(akte.path)).remote).not.toHaveProperty("context");
});

test("a project folder on a network drive shares where it is; a copy moves there once its drive is connected", async () => {
  const { platform, projects } = fakeFirm();
  const owner = await machine("user_anna", "Anna");
  const member = await machine("user_ben", "Ben");
  const akte = await localProject(owner.config, "Treasury matter");
  // Anna's project folder is on drive T: of the firm's file server. Ben connects the drive only later.
  const bensDrive = join(await realpath(member.dir), "T", "Clients", "Acme");
  const onShare = (path: string) => [workspaceContentPath(akte), bensDrive].some((folder) => resolve(path) === resolve(folder));
  const network = spyOn(folderLocations, "isNetworkFolder").mockImplementation(async (path) => onShare(path));
  const location = spyOn(folderLocations, "folderLocation").mockImplementation(async (path) => onShare(path)
    ? { kind: "network", server: "fs01", share: "treasury", path: "Clients/Acme", volume: "T:" } : { kind: "local" });
  cleanups.push(async () => { network.mockRestore(); location.mockRestore(); });
  await write(akte, "contract.txt", "On the file server");
  await write(akte, "Notes/meeting.md", "Note on the file server");

  await expect(saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }))).rejects.toMatchObject({ code: "project_sync_network_folder" });
  expect(await projectSyncStatus(owner.config, akte)).toMatchObject({ fileSharingDisabledReason: "network_folder", settings: { scope: { documents: false, notes: false } } });
  await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], scope: { ...ALL, documents: false } }));
  await runProjectSync(owner.config, { platform });
  const [shared] = [...projects.values()];
  expect(shared.files.size).toBe(0);
  expect(shared.record.remote?.folders).toMatchObject([{ connectionId: "legalwork:shared-folder", folder: { path: "Clients/Acme", name: "Acme", id: "main" } }]);
  expect((await readProjectDetails(akte.path)).remote).toBeUndefined();

  await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  const details = await readProjectDetails(copy.path);
  expect(details.sharedFolders).toMatchObject([{ kind: "network", main: true, server: "fs01", share: "treasury", path: "Clients/Acme", name: "Acme" }]);
  expect(details.remote).toBeUndefined();
  expect(await read(copy, "contract.txt")).toBeNull();
  // Ben's copy keeps its files off the firm too: the documents are on the share.
  await write(copy, "Notes/ben.md", "Ben's note");
  await runProjectSync(member.config, { platform });
  expect(shared.files.size).toBe(0);
  expect(await projectSyncStatus(member.config, copy)).toMatchObject({ fileSharingDisabledReason: "network_folder" });
  await runProjectSync(owner.config, { platform });
  expect((await readProjectDetails(akte.path)).sharedFolders).toEqual(details.sharedFolders);

  // Ben connects the drive. His copy's own folder holds his note, so it does not move; once empty, it moves once.
  await mkdir(bensDrive, { recursive: true });
  await writeFile(join(bensDrive, "contract.txt"), "On the file server");
  expect(await moveLocalProjectFolder(member.config, copy, bensDrive)).toBeUndefined();
  await rm(join(workspaceContentPath(copy), "Notes"), { recursive: true });
  const moved = await moveLocalProjectFolder(member.config, copy, bensDrive);
  expect(moved && workspaceContentPath(moved)).toBe(bensDrive);
  await noteProjectFolderMoved(member.config, copy.id);
  expect((await projectSyncStore(member.config)).linkByWorkspace(copy.id)?.origin).toBe("local");
  // The drive's folder is never sync's to delete: losing access keeps it and its files.
  await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [], scope: { ...ALL, documents: false } }));
  await runProjectSync(owner.config, { platform });
  await runProjectSync(member.config, { platform });
  expect(await readFile(join(bensDrive, "contract.txt"), "utf8")).toBe("On the file server");
});

test("a copy of a project in a firm-wide cloud folder is made on the colleague's own sync folder", async () => {
  const { platform, projects } = fakeFirm();
  const owner = await machine("user_anna", "Anna");
  const member = await machine("user_ben", "Ben");
  // Each computer has Google Drive in its own place, named after its account; the shared drive inside is the same.
  const drives = await realpath(await mkdtemp(join(tmpdir(), "legalwork-drive-")));
  cleanups.push(() => rm(drives, { recursive: true, force: true }));
  const roots = [{ service: "Google Drive", root: join(drives, "GoogleDrive-anna") }, { service: "Google Drive", root: join(drives, "GoogleDrive-ben") }];
  const annas = join(roots[0].root, "Shared drives", "Mandate", "Acme");
  const bens = join(roots[1].root, "Shared drives", "Mandate", "Acme");
  await mkdir(annas, { recursive: true });
  await mkdir(bens, { recursive: true });
  await writeFile(join(bens, "contract.txt"), "In the shared drive");
  const cloud = spyOn(cloudFolders, "isCloudFolder").mockImplementation(async (path) => resolve(path).startsWith(drives));
  // Both computers run in this one process: each phase sees only its own computer's sync folder.
  const listed = spyOn(cloudFolders, "cloudRoots").mockResolvedValue([roots[0]]);
  cleanups.push(async () => { cloud.mockRestore(); listed.mockRestore(); });
  const akte = (await registerLocalProject(owner.config, { folderPath: annas, name: "Acme", preset: "starter" })).workspace;
  await write(akte, "Notes/meeting.md", "Synced by Google Drive, not by the firm");

  await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId], scope: { ...ALL, documents: false } }));
  await runProjectSync(owner.config, { platform });
  const [shared] = [...projects.values()];
  expect(shared.files.size).toBe(0);
  expect(shared.record.remote?.folders).toMatchObject([{ connectionName: "Google Drive", folder: { path: "Shared drives/Mandate/Acme", id: "main" } }]);

  listed.mockResolvedValue([roots[1]]);
  await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  expect(workspaceContentPath(copy)).toBe(bens);
  expect(await read(copy, "contract.txt")).toBe("In the shared drive");
  expect((await projectSyncStore(member.config)).linkByWorkspace(copy.id)?.origin).toBe("local");
  expect(await projectSyncStatus(member.config, copy)).toMatchObject({ fileSharingDisabledReason: "cloud_folder" });
});

test("shared with the whole firm from a firm-wide cloud folder, a project arrives only where the folder opens", async () => {
  const { platform, projects } = fakeFirm();
  const owner = await machine("user_anna", "Anna");
  const member = await machine("user_ben", "Ben");
  const drives = await realpath(await mkdtemp(join(tmpdir(), "legalwork-drive-")));
  cleanups.push(() => rm(drives, { recursive: true, force: true }));
  const roots = [{ service: "Google Drive", root: join(drives, "GoogleDrive-anna") }, { service: "Google Drive", root: join(drives, "GoogleDrive-ben") }];
  const annas = join(roots[0].root, "Shared drives", "Mandate", "Acme");
  const bens = join(roots[1].root, "Shared drives", "Mandate", "Acme");
  await mkdir(annas, { recursive: true });
  const cloud = spyOn(cloudFolders, "isCloudFolder").mockImplementation(async (path) => resolve(path).startsWith(drives));
  const listed = spyOn(cloudFolders, "cloudRoots").mockResolvedValue([roots[0]]);
  cleanups.push(async () => { cloud.mockRestore(); listed.mockRestore(); });
  const akte = (await registerLocalProject(owner.config, { folderPath: annas, name: "Acme", preset: "starter" })).workspace;
  await saveProjectSyncSettings(owner.config, akte, settings({ access: "org", scope: { ...ALL, documents: false } }));
  await runProjectSync(owner.config, { platform });
  expect([...projects.values()]).toHaveLength(1);

  // Ben cannot open the shared drive's folder: the project does not come to him.
  listed.mockResolvedValue([roots[1]]);
  await runProjectSync(member.config, { platform });
  expect(projectsOf(member.config)).toHaveLength(0);
  await runProjectSync(member.config, { platform });
  expect(projectsOf(member.config)).toHaveLength(0);

  // Given access, his Google Drive brings the folder: the next round brings the project, on that folder.
  await mkdir(bens, { recursive: true });
  await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  expect(workspaceContentPath(copy)).toBe(bens);
  expect((await projectSyncStore(member.config)).waiting(ORG)).toEqual([]);
});

test("sign-out uploads local edits without pulling projects or downloading remote changes", async () => {
  const { platform } = fakeFirm(), owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
  const original = await localProject(owner.config, "Shared matter");
  await write(original, "contract.txt", "Original");
  await saveProjectSyncSettings(owner.config, original, settings({ access: "org" }));
  await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  await write(copy, "local.txt", "Unsent local work");
  await write(original, "remote.txt", "New remote document");
  await runProjectSync(owner.config, { platform });
  const lists = spyOn(platform, "listProjects"), storage = platform.storage;
  let downloads = 0;
  const uploadOnlyPlatform: ProjectSyncPlatform = { ...platform, storage: (...args) => {
    const remote = storage(...args);
    return { ...remote, read: async () => { downloads++; throw new Error("Unexpected download"); }, download: async () => { downloads++; throw new Error("Unexpected download"); } };
  } };
  try {
    expect(await signOutOfFirmProjects(member.config, { platform: uploadOnlyPlatform })).toEqual({ ok: true, removed: 1 });
    expect(lists).not.toHaveBeenCalled();
    expect(downloads).toBe(0);
    expect(projectsOf(member.config)).toEqual([]);
    await runProjectSync(owner.config, { platform });
    expect(await read(original, "local.txt")).toBe("Unsent local work");
  } finally { lists.mockRestore(); }
});

test("sign-out with nothing left to send asks the firm for nothing", async () => {
  const { platform } = fakeFirm(), owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
  const original = await localProject(owner.config, "Shared matter");
  await write(original, "contract.txt", "Original");
  await saveProjectSyncSettings(owner.config, original, settings({ access: "org" }));
  await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  let requests = 0;
  const counting: ProjectSyncPlatform = { ...platform, storage: (...args) => { requests++; return platform.storage(...args); } };
  expect(await signOutOfFirmProjects(member.config, { platform: counting })).toEqual({ ok: true, removed: 1 });
  expect(requests).toBe(0);
  expect(projectsOf(member.config)).toEqual([]);
  expect(await stat(copy.path).catch(() => null)).toBeNull();
});

test("sign-out removes every copy's folder first, then takes them all off the list in one step", async () => {
  const { platform } = fakeFirm(), owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
  for (const name of ["First matter", "Second matter"]) {
    const original = await localProject(owner.config, name);
    await write(original, "contract.txt", name);
    await saveProjectSyncSettings(owner.config, original, settings({ access: "org" }));
  }
  await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
  const copies = projectsOf(member.config);
  expect(copies).toHaveLength(2);
  const steps: Array<{ step: string; listed: number; folders: number }> = [];
  const lap = (step: string) => steps.push({ step, listed: projectsOf(member.config).length, folders: copies.filter((copy) => existsSync(copy.path)).length });
  expect(await signOutOfFirmProjects(member.config, { force: true, skipSync: true, lap })).toEqual({ ok: true, removed: 2 });
  expect(steps).toEqual([{ step: "project folders", listed: 2, folders: 0 }, { step: "project list", listed: 0, folders: 0 }]);
  expect((await projectSyncStore(member.config)).links(ORG)).toEqual([]);
});

test("sign-out preserves migrated content and support when download ownership is missing", async () => {
  const { platform } = fakeFirm(), owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
  const original = await localProject(owner.config, "Shared matter");
  await write(original, "contract.txt", "Preserved contract");
  await saveProjectSyncSettings(owner.config, original, settings({ access: "org" }));
  await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config), store = await projectSyncStore(member.config);
  const legacy = join(member.dir, "Documents", "LegalWork", "Projects", "Legacy matter");
  await mkdir(legacy, { recursive: true });
  await cp(workspaceContentPath(copy), legacy, { recursive: true });
  const home = copy.path;
  copy.contentPath = legacy;
  store.releaseCopy(copy.id);
  expect(await signOutOfFirmProjects(member.config, { platform })).toEqual({ ok: true, removed: 1 });
  expect(projectsOf(member.config)).toEqual([]);
  expect(await readFile(join(legacy, "contract.txt"), "utf8")).toBe("Preserved contract");
  expect((await stat(home)).isDirectory()).toBe(true);
  expect(store.ownedCopy(copy.id)).toBeNull();
  expect(store.linkByWorkspace(copy.id)).toBeNull();
});

test("sign-out cancels an in-flight download before cleanup and suppresses background rounds", async () => {
  const { platform } = fakeFirm(), owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
  const original = await localProject(owner.config, "Shared matter");
  await write(original, "contract.txt", "Original");
  await saveProjectSyncSettings(owner.config, original, settings({ access: "org" }));
  await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  await write(original, "new.txt", "Remote download");
  await runProjectSync(owner.config, { platform });
  let started = () => {}, cancelled = false;
  const downloading = new Promise<void>(resolve => { started = resolve; });
  const storage = platform.storage;
  const downloadingPlatform: ProjectSyncPlatform = { ...platform, storage: (client, ...args) => ({
    ...storage(client, ...args),
    download: async () => {
      started();
      const signal = client.signal;
      if (!signal) throw new Error("Missing download cancellation signal");
      await new Promise<never>((_, reject) => signal.addEventListener("abort", () => { cancelled = true; reject(signal.reason); }, { once: true }));
      throw new Error("Unreachable");
    },
  }) };
  const round = runProjectSync(member.config, { platform: downloadingPlatform });
  await downloading;
  await withSignOutSync(member.config, async () => {
    expect(await signOutOfFirmProjects(member.config, { platform })).toEqual({ ok: true, removed: 1 });
    expect(cancelled).toBe(true);
    expect(await runProjectSync(member.config, { platform })).toMatchObject({ ran: false });
    expect(projectsOf(member.config)).toEqual([]);
    expect(await stat(copy.path).catch(() => null)).toBeNull();
  });
  await round;
});

test("sign-out keeps an unowned copy and its unsent edits when an upload is refused", async () => {
  const { platform } = fakeFirm(), owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
  const original = await localProject(owner.config, "Shared matter");
  await write(original, "contract.txt", "Original");
  await saveProjectSyncSettings(owner.config, original, settings({ access: "org" }));
  await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  await write(copy, "contract.txt", "My unsent edit");
  await write(original, "contract.txt", "Colleague's edit");
  await runProjectSync(owner.config, { platform });
  const store = await projectSyncStore(member.config);
  store.releaseCopy(copy.id);
  expect(await signOutOfFirmProjects(member.config, { platform })).toEqual({ ok: false, pending: 1 });
  expect(await read(copy, "contract.txt")).toBe("My unsent edit");
  expect(store.linkByWorkspace(copy.id)).not.toBeNull();
  expect(projectsOf(member.config)).toContain(copy);
});

for (const retry of [false, true]) test(`removing a migrated downloaded copy cleans both owned locations despite a stale projects override (retry: ${retry})`, async () => {
  const { platform } = fakeFirm(), owner = await machine("user_anna", "Anna"), member = await machine("user_ben", "Ben");
  const akte = await localProject(owner.config, "Akte"); await write(akte, "contract.txt", "Retained contract");
  await saveProjectSyncSettings(owner.config, akte, settings({ access: "org" }));
  await runProjectSync(owner.config, { platform }); await runProjectSync(member.config, { platform });
  const copy = projectsOf(member.config)[0]!;
  const store = await projectSyncStore(member.config), legacy = join(member.config.projectsDirectory!, "Legacy downloaded matter");
  await mkdir(legacy); await cp(join(copy.path, ".legalwork"), join(legacy, ".legalwork"), { recursive: true });
  const contract = await read(copy, "contract.txt");
  if (contract === null) throw new Error("Downloaded fixture contract is missing");
  await writeFile(join(legacy, "contract.txt"), contract);
  await rm(copy.path, { recursive: true, force: true });
  store.releaseCopy(copy.id); copy.path = legacy; delete copy.contentPath; delete copy.previousPath;
  expect(await prepareLocalProjects(member.config)).toBe(true);
  const migrated = projectsOf(member.config)[0]!; await finishLocalProject(migrated);
  expect(store.ownedCopy(copy.id)?.contentPath).toBe(migrated.contentPath!);
  if (retry) {
    await rm(legacy, { recursive: true }); store.markCopyContentRemoved(copy.id);
  }
  const previous = process.env.LEGALWORK_PROJECTS_DIR;
  try {
    process.env.LEGALWORK_PROJECTS_DIR = join(member.dir, "Stale old override");
    await stopProjectSync(owner.config, akte); await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(projectsOf(member.config)).toEqual([]);
    expect(await stat(legacy).catch(() => null)).toBeNull();
    expect(await stat(migrated.path).catch(() => null)).toBeNull();
    expect(store.ownedCopy(copy.id)).toBeNull();
  } finally { if (previous === undefined) delete process.env.LEGALWORK_PROJECTS_DIR; else process.env.LEGALWORK_PROJECTS_DIR = previous; }
});

/**
 * The firm's batch protocol (sync v2) over the fake firm's documents: each
 * put and delete by the same revision rules, every batch recorded. `offered`
 * says whether the firm's server has it now (switched between rounds).
 */
function fakeBatch(platform: ProjectSyncPlatform, offered: () => boolean, hold?: (signal: AbortSignal | undefined) => Promise<void>) {
  const batches: { projectId: string; puts: string[]; deletes: string[] }[] = [];
  const index: RemoteFileIndex = { seq: () => null, files: () => [], replace: () => {}, apply: () => {}, clear: () => {} };
  const batch = async (client: IntakeClient, projectId: string): Promise<BatchRemote | null> => {
    if (!offered()) return null;
    const storage = platform.storage(client, projectId, index);
    return {
      apply: async (puts, deletes) => {
        batches.push({ projectId, puts: puts.map((put) => put.path), deletes: deletes.map((entry) => entry.path) });
        await hold?.(client.signal);
        const outcomes = new Map<string, BatchOutcome>();
        for (const put of puts) {
          try {
            await storage.upload(put.path, put.abs, put.contentType, put.ifMatch === null ? { createOnly: true } : { version: put.ifMatch });
            outcomes.set(put.key, { status: "synced" });
          } catch {
            outcomes.set(put.key, { status: "conflict" });
          }
        }
        for (const entry of deletes) {
          try {
            await storage.deleteFile?.(entry.path, { version: entry.ifMatch });
            outcomes.set(entry.key, { status: "deleted" });
          } catch {
            outcomes.set(entry.key, { status: "conflict" });
          }
        }
        return outcomes;
      },
    };
  };
  return { platform: { ...platform, batch }, batches };
}

describe("project sync with the batch protocol", () => {
  test("uses it while the firm's server offers it, one file at a time while it does not, and switches both ways", async () => {
    const { platform: base } = fakeFirm();
    let offered = true;
    const { platform, batches } = fakeBatch(base, () => offered);
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "A");
    await write(akte, "b.txt", "B");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
    expect(batches.map((entry) => entry.puts.sort())).toEqual([["a.txt", "b.txt"]]);
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect(await read(copy, "b.txt")).toBe("B");

    // The firm's server without it (a firm's own data service on an older release): one file at a time, as before.
    offered = false;
    await write(akte, "a.txt", "A2");
    await runProjectSync(owner.config, { platform });
    expect(batches).toHaveLength(1);
    await runProjectSync(member.config, { platform });
    expect(await read(copy, "a.txt")).toBe("A2");

    // And back: the member's edit and deletion go as one batch.
    offered = true;
    await write(copy, "a.txt", "A3");
    await rm(join(workspaceContentPath(copy), "b.txt"));
    await runProjectSync(member.config, { platform });
    expect(batches.at(-1)).toMatchObject({ puts: ["a.txt"], deletes: ["b.txt"] });
    await runProjectSync(owner.config, { platform });
    expect(await read(akte, "a.txt")).toBe("A3");
    expect(await read(akte, "b.txt")).toBeNull();
  });
});

describe("project sync rounds", () => {
  test("stopping sharing ends the round that is uploading the project at once", async () => {
    const { platform: base, projects } = fakeFirm();
    let entered = () => {};
    const uploading = new Promise<void>((resolve) => { entered = resolve; });
    const hold = (signal: AbortSignal | undefined) => new Promise<void>((_, reject) => {
      entered();
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    let holding = false;
    const { platform } = fakeBatch(base, () => true, (signal) => (holding ? hold(signal) : Promise.resolve()));
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    for (let i = 0; i < 20; i++) await write(akte, `Dok ${i}.txt`, `Inhalt ${i}`);
    const requests: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response("unavailable", { status: 503 });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      holding = true;
      const round = runProjectSync(owner.config, { platform });
      await uploading;
      const stopped = Date.now();
      await stopProjectSync(owner.config, akte);
      const result = await round;
      expect(Date.now() - stopped).toBeLessThan(1_000);
      expect(result.error).not.toBeNull();
      expect([...projects.values()][0].files.size).toBe(0);
      expect((await projectSyncStatus(owner.config, akte)).mode).toBe("local");
      await runProjectSync(owner.config, { platform });
      expect([...projects.values()][0].deleted).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("the server stopping ends the round in the middle of its upload; the next start sends it all", async () => {
    const { platform: base, projects } = fakeFirm();
    let entered = () => {};
    const uploading = new Promise<void>((resolve) => { entered = resolve; });
    const hold = (signal: AbortSignal | undefined) => new Promise<void>((_, reject) => {
      entered();
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    let holding = false;
    const { platform } = fakeBatch(base, () => true, (signal) => (holding ? hold(signal) : Promise.resolve()));
    const owner = await machine("user_anna", "Anna");
    openSyncRun(owner.config);
    cleanups.push(async () => { openSyncRun(owner.config); });
    const akte = await localProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    for (let i = 0; i < 5; i++) await write(akte, `Dok ${i}.txt`, `Inhalt ${i}`);
    holding = true;
    const round = runProjectSync(owner.config, { platform });
    await uploading;
    // As the server's stop does: the round is told to stop, and is not waited for longer than it takes.
    const stopped = Date.now();
    expect(await stopSyncWork(owner.config)).toEqual([]);
    expect(Date.now() - stopped).toBeLessThan(1_000);
    expect((await round).error).not.toBeNull();
    const [stored] = [...projects.values()];
    expect([...stored.files.keys()].filter((key) => key.startsWith("dok"))).toEqual([]);
    holding = false;
    // The next start: a run of its own.
    openSyncRun(owner.config);
    expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
    expect([...stored.files.keys()].filter((key) => key.startsWith("dok")).length).toBe(5);
    expect(await read(akte, "Dok 4.txt")).toBe("Inhalt 4");
  });

  test("an operation cut off by the server's run ending is no failed attempt: its count and error stay, and the next start sends it", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    openSyncRun(owner.config);
    cleanups.push(async () => { openSyncRun(owner.config); });
    const akte = await localProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    await changePrompt(owner.config, akte, "Neue Hinweise");
    let entered = () => {};
    const patching = new Promise<void>((resolve) => { entered = resolve; });
    const held: ProjectSyncPlatform = { ...platform, patchProject: (client) => new Promise((_, reject) => {
      entered();
      client.signal?.addEventListener("abort", () => reject(client.signal?.reason), { once: true });
    }) };
    const round = runProjectSync(owner.config, { platform: held });
    await patching;
    endSyncRun(owner.config);
    await round;
    const queued = () => {
      const db = new Database(runtimeDbPath(owner.config), { readonly: true });
      try { return db.query("SELECT attempts, last_error FROM project_outbox").all(); } finally { db.close(); }
    };
    expect(queued()).toEqual([{ attempts: 0, last_error: null }]);
    openSyncRun(owner.config);
    expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
    expect(queued()).toEqual([]);
  });

  test("a background round with nothing changed here or at the firm does not compare the files again", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "A");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    await runProjectSync(owner.config, { platform, tracked: true });
    const compared = spyOn(fileSync, "syncProjectFiles");
    try {
      await runProjectSync(owner.config, { platform, tracked: true });
      await runProjectSync(owner.config, { platform, tracked: true });
      expect(compared).not.toHaveBeenCalled();
      // A round someone asks for directly still looks.
      await runProjectSync(owner.config, { platform });
      expect(compared).toHaveBeenCalledTimes(1);
    } finally { compared.mockRestore(); }
  });

  test("an upload refused because someone wrote first is settled by a round right away, not by the next timer", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna", null);
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Notiz.txt", "eins");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    await write(copy, "Notiz.txt", "Ben");
    await runProjectSync(member.config, { platform });
    await write(akte, "Notiz.txt", "Anna");
    const requests: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response("unavailable", { status: 503 });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      // The owner's change goes up against the version it last saw, and is refused.
      await runProjectSync(owner.config, { platform, push: true });
      for (let waited = 0; requests.length === 0 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      // The reconcile round followed at once (without the fake platform it went to the firm itself).
      expect(requests.some((url) => url.startsWith("https://platform.test/"))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
    // The next round, here with the fake firm, settles it: theirs keeps the name, this computer's version is kept beside it.
    // The follow-up may still be running; a round started meanwhile would join it, so it ends first.
    await runProjectSync(owner.config, { platform });
    await runProjectSync(owner.config, { platform });
    expect(await read(akte, "Notiz.txt")).toBe("Ben");
    const status = await projectSyncStatus(owner.config, akte);
    expect(status.conflicts).toHaveLength(1);
    expect(await read(akte, status.conflicts[0].copyPath)).toBe("Anna");
  });

  test("a retry round takes only the projects it is for", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    const zweite = await localProject(owner.config, "Zweite");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await saveProjectSyncSettings(owner.config, zweite, settings());
    await runProjectSync(owner.config, { platform });
    await write(akte, "a.txt", "A");
    await write(zweite, "b.txt", "B");
    const atTheFirm = () => [...projects.values()].flatMap((project) => [...project.files.values()].map((file) => file.path)).sort();
    await runProjectSync(owner.config, { platform, push: true, only: new Set([akte.id]) });
    expect(atTheFirm()).toEqual(["a.txt"]);
    // The other project's change waits for a round of its own.
    await runProjectSync(owner.config, { platform, push: true });
    expect(atTheFirm()).toEqual(["a.txt", "b.txt"]);
  });

  test("a poke's round asks the firm's list and goes through only the project it says changed", async () => {
    const { platform: firm, projects } = fakeFirm();
    const through: string[] = [];
    const platform: ProjectSyncPlatform = { ...firm, storage: (client, projectId, index) => { through.push(projectId); return firm.storage(client, projectId, index); } };
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await localProject(owner.config, "Akte");
    const zweite = await localProject(owner.config, "Zweite");
    await write(akte, "a.txt", "eins");
    await write(zweite, "b.txt", "eins");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await saveProjectSyncSettings(owner.config, zweite, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    await runProjectSync(member.config, { platform });
    const copyOf = (name: string) => projectsOf(member.config).find((workspace) => workspace.name === name)!;
    expect(await read(copyOf("Akte"), "a.txt")).toBe("eins");
    const idOf = (name: string) => [...projects.values()].find((project) => project.record.name === name)?.record.id ?? "";
    const poke = () => runProjectSync(member.config, { platform, tracked: true, only: new Set(), changed: true });

    // Nothing changed at the firm: the list says so, and no project is gone through.
    through.length = 0;
    await poke();
    expect(through).toEqual([]);

    // One project changed there: only that one, and its change arrives.
    await write(akte, "a.txt", "zwei");
    await runProjectSync(owner.config, { platform, push: true });
    through.length = 0;
    await poke();
    expect([...new Set(through)]).toEqual([idOf("Akte")]);
    expect(await read(copyOf("Akte"), "a.txt")).toBe("zwei");
    through.length = 0;
    await poke();
    expect(through).toEqual([]);

    // A round through every project still takes both.
    await runProjectSync(member.config, { platform, tracked: true });
    expect(new Set(through)).toEqual(new Set([idOf("Akte"), idOf("Zweite")]));
  });

  test("while pokes come, the timer still goes through every project five minutes after the last round that did", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    setProjectSyncPoked(owner.config, true);
    const requests: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://platform.test/")) requests.push(String(input));
      return new Response("unavailable", { status: 503 });
    }, { preconnect: globalThis.fetch.preconnect }));
    const stopTimer = startProjectSyncTimer(owner.config, 25, 60_000);
    try {
      // A round went through every project just now: the timer leaves the firm alone.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(requests).toEqual([]);
      // Six minutes on, a poke's round has just run: it is not a round through every project, so the timer starts one.
      setSystemTime(new Date(Date.now() + 6 * 60_000));
      await runProjectSync(owner.config, { platform, tracked: true, only: new Set(), changed: true });
      for (let waited = 0; requests.length === 0 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(requests.length).toBeGreaterThan(0);
    } finally {
      stopTimer();
      setSystemTime();
      setProjectSyncPoked(owner.config, false);
      // The round that went to the firm itself ends before the folder is removed.
      await runProjectSync(owner.config, { platform });
      fetchSpy.mockRestore();
    }
  });

  test("after the firm said it is busy (429), background rounds wait the time it named", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna", null);
    const akte = await localProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    const requests: number[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://platform.test/")) requests.push(Date.now());
      return new Response("unavailable", { status: 503 });
    }, { preconnect: globalThis.fetch.preconnect }));
    try {
      const asked = Date.now();
      notePlatformBusy("https://platform.test/api/projects", "2");
      scheduleProjectSync(owner.config, 0);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(requests).toEqual([]);
      for (let waited = 0; requests.length === 0 && waited < 4_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
      expect((requests[0] ?? 0) - asked).toBeGreaterThanOrEqual(1_900);
    } finally {
      // The round that went to the firm itself ends before the folder is removed.
      await runProjectSync(owner.config, { platform });
      fetchSpy.mockRestore();
    }
  }, 15_000);
});

describe("what the app hears", () => {
  test("a round that changed nothing tells the app nothing", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "a.txt", "A");
    await saveProjectSyncSettings(owner.config, akte, settings());
    let announced = 0;
    const stop = onSyncChange(owner.config, (change) => { if (change === "projects") announced += 1; });
    try {
      await runProjectSync(owner.config, { platform });
      await runProjectSync(owner.config, { platform });
      announced = 0;
      await runProjectSync(owner.config, { platform });
      await runProjectSync(owner.config, { platform });
      expect(announced).toBe(0);
      const { platform: elsewhere } = fakeFirm();
      // A round that fails says so.
      await runProjectSync(owner.config, { platform: { ...elsewhere, listProjects: async () => { throw new ApiError(503, "intake_unreachable", "down"); } } });
      expect(announced).toBe(1);
    } finally { stop(); }
  });
});

/**
 * Legal storage at the firm and its mirrors on each computer, in memory: who
 * may open which folder (a grant reaches what is inside), and its files. A
 * mirror round copies what one side lacks to the other.
 */
function fakeLegalStorage() {
  type Folder = { id: string; name: string; parentId: string | null; ownerUserId: string; members: Map<string, DmsRole>; files: Map<string, string> };
  const folders = new Map<string, Folder>();
  const users = new Map<ServerConfig, string>();
  /** Mirrors not synced once yet, and why their last round failed. */
  const syncing = new Set<string>(), errors = new Map<string, string>();
  const roleOf = (folder: Folder | undefined, userId: string): DmsRole | null =>
    !folder ? null : folder.ownerUserId === userId ? "manager" : folder.members.get(userId) ?? roleOf(folder.parentId ? folders.get(folder.parentId) : undefined, userId);
  const wire = (folder: Folder, userId: string): DmsFolder => ({
    id: folder.id, parentId: folder.parentId, name: folder.name, ownerUserId: folder.ownerUserId, permission: roleOf(folder, userId) ?? "viewer",
    access: "members", orgRole: "editor", members: [...folder.members].map(([member, role]) => ({ userId: member, role })), record: null,
    shared: folder.members.size > 0, createdAt: "", updatedAt: "",
  });
  /** Whether folders made from now on wait for their first mirror round. */
  let newSyncing = false;
  const notUsed = async (): Promise<never> => {
    throw new Error("not used");
  };
  const addFolder = (input: { name: string; ownerUserId: string; parentId?: string | null; members?: Record<string, DmsRole> }) => {
    const id = crypto.randomUUID();
    folders.set(id, { id, name: input.name, parentId: input.parentId ?? null, ownerUserId: input.ownerUserId, members: new Map(Object.entries(input.members ?? {})), files: new Map() });
    return id;
  };
  const storageFor = (userId: string): legalStorageClient.LegalStorage => ({
    list: async (parentId) => ({ path: [], files: [], folders: [...folders.values()].filter((folder) => folder.parentId === parentId && roleOf(folder, userId)).map((folder) => wire(folder, userId)) }),
    folder: async (id) => {
      const folder = folders.get(id);
      if (!folder || !roleOf(folder, userId)) throw new ApiError(403, "forbidden", "no access");
      return { folder: wire(folder, userId), path: [{ id, name: folder.name, limited: false }], inherited: [] };
    },
    createFolder: async ({ parentId, name }) => {
      const id = addFolder({ name, ownerUserId: userId, parentId });
      if (newSyncing) syncing.add(id);
      return wire(folders.get(id)!, userId);
    },
    patchFolder: notUsed, share: notUsed, deleteFolder: notUsed, restoreFolder: notUsed, tree: notUsed,
    access: async (id, userIds) => ({ access: userIds.map((member) => ({ userId: member, role: roleOf(folders.get(id), member) })) }),
    file: notUsed, upload: notUsed, download: notUsed, patchFile: notUsed, deleteFile: notUsed, restoreFile: notUsed, restoreRevision: notUsed, trash: notUsed,
  });
  const mirrorPath = (config: ServerConfig, id: string) => join(dirname(config.configPath ?? ""), "Legal storage", id);
  const spies = [
    spyOn(legalStorageClient, "legalStorage").mockImplementation(async (config) => {
      const userId = users.get(config);
      return userId ? storageFor(userId) : null;
    }),
    spyOn(legalStorageMirrors, "resolveMirror").mockImplementation(async (config, id) => {
      const role = roleOf(folders.get(id), users.get(config) ?? "");
      if (!folders.has(id)) return { state: "missing" };
      if (!role) return { state: "no-access" };
      const error = errors.get(id);
      if (syncing.has(id)) return { state: "syncing", localPath: mirrorPath(config, id), readOnly: role === "viewer", ...(error ? { error } : {}) };
      // As a mirror that synced once: its folder is there.
      await mkdir(mirrorPath(config, id), { recursive: true });
      return { state: "ready", localPath: mirrorPath(config, id), readOnly: role === "viewer" };
    }),
    spyOn(legalStorageMirrors, "setMirrorDemand").mockImplementation(() => true),
    spyOn(legalStorageMirrors, "mirrorPending").mockImplementation(() => 0),
    spyOn(legalStorageMirrors, "syncMirrors").mockImplementation(async (config, ids) => {
      for (const id of ids ?? [...folders.keys()]) {
        const folder = folders.get(id);
        if (!folder || !roleOf(folder, users.get(config) ?? "")) continue;
        const root = mirrorPath(config, id);
        await mkdir(root, { recursive: true });
        for (const item of await readdir(root, { recursive: true, withFileTypes: true })) {
          const path = join(item.parentPath, item.name).slice(root.length + 1).split("\\").join("/");
          if (item.isFile() && !path.split("/").some(syncExcluded) && !folder.files.has(path)) folder.files.set(path, await readFile(join(item.parentPath, item.name), "utf8"));
        }
        for (const [path, text] of folder.files) {
          if (await stat(join(root, path)).catch(() => null)) continue;
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(join(root, path), text);
        }
      }
    }),
  ];
  cleanups.push(async () => { for (const spy of spies) spy.mockRestore(); });
  return { folders, addFolder, mirrorPath, syncing, errors, startSyncing: () => { newSyncing = true; }, signIn: (config: ServerConfig, userId: string) => users.set(config, userId) };
}

/** A new project as the app makes one now: a record with folder connections (layout 2). */
async function layoutTwoProject(config: ServerConfig, name: string, folders: ProjectFolderInput[] = []): Promise<WorkspaceInfo> {
  const { workspace } = await registerLocalProject(config, { ...await createLocalProjectFolder(config, name), name, preset: "starter" });
  return createProjectConnections(config, workspace, folders);
}

/** A new folder at the top of Legal storage, as the project's main folder. */
const inLegalStorage = (name: string): ProjectFolderInput[] => [{ kind: "legal-storage-new", parentId: null, name }];

const registered = (config: ServerConfig, id: string) => config.workspaces.find((workspace) => workspace.id === id)!;

type SharedConnection = { connectionId: BackOfficeValue; kind: BackOfficeValue; name: BackOfficeValue; position: BackOfficeValue; legalStorageFolder: BackOfficeValue; remote: unknown };
/** The records of a project's shared folder connections, as the owner's computer writes them (a cloud folder read from its JSON). */
async function sharedConnections(owner: WorkspaceInfo): Promise<SharedConnection[]> {
  const details = await readProjectDetails(owner.path);
  const values = await Promise.all((details.folders ?? []).map((folder, index) => connectionValues(folder, index, details.projectId ?? "")));
  return values.flatMap((entry) => entry?.shared ? [{ connectionId: entry.connectionId, kind: entry.kind, name: entry.name, position: entry.position,
    legalStorageFolder: entry.legalStorageFolder ?? null, remote: typeof entry.remote === "string" ? JSON.parse(entry.remote) : null }] : []);
}

/** What a colleague has of each copy's records so far, as the firm confirmed them. */
const delivered = new Map<string, Map<string, number | null>>();
/**
 * A project's shared folder connections reach a colleague's copy as their
 * records do, after a whole read (project-connection-records.test.ts syncs
 * the records themselves through a firm).
 */
async function shareConnections(config: ServerConfig, owner: WorkspaceInfo, copy: WorkspaceInfo, shared?: Awaited<ReturnType<typeof sharedConnections>>) {
  const records = (shared ?? await sharedConnections(owner)).map(({ remote, ...values }) => ({ values: { ...values, shared: true, remote: remote ? JSON.stringify(remote) : null }, archivedAt: null }));
  const removed = new Set((await readProjectDetails(copy.path)).removedSharedFolders ?? []);
  await updateProjectFolders(copy.path, (folders) => mergeConnections(folders, records, { removed, pending: new Set(), seen: delivered.get(copy.path) ?? new Map(), whole: true }));
  delivered.set(copy.path, new Map(records.map((record) => [String(record.values.connectionId), Number(record.values.position)])));
  await connectionsChanged(config, registered(config, copy.id));
}

async function writeNote(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}

describe("projects with folder connections (layout 2)", () => {
  test("an omitted sharing preference uses the storage default and an explicit private choice survives parsing", () => {
    for (const input of [
      { kind: "local", path: "/test" },
      { kind: "legal-storage", folderId: crypto.randomUUID() },
      { kind: "legal-storage-new", parentId: null, name: "Contracts" },
      { kind: "cloud", connectionId: "test", path: "Cases" },
    ]) {
      expect(projectFolderInputSchema.parse(input).private).toBeUndefined();
      expect(projectFolderInputSchema.parse({ ...input, private: true }).private).toBe(true);
    }
  });

  test("a new project without a chosen folder gets its own folder on this computer, signed in to a firm or not; one in Legal storage is its main folder", async () => {
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    const offline = await layoutTwoProject(owner.config, "Offline");
    expect(await readProjectDetails(offline.path)).toMatchObject({ layout: 2, folders: [{ kind: "local", name: "Offline", path: join(offline.path, "files"), shared: false }] });
    expect(workspaceContentPath(offline)).toBe(join(offline.path, "files"));

    legal.signIn(owner.config, owner.userId);
    const plain = await layoutTwoProject(owner.config, "Plain");
    expect(await readProjectDetails(plain.path)).toMatchObject({ folders: [{ kind: "local", path: join(plain.path, "files"), shared: false }] });
    expect(legal.folders.size).toBe(0);
    const akte = await layoutTwoProject(owner.config, "Akte", inLegalStorage("Akte"));
    const [main] = (await readProjectDetails(akte.path)).folders ?? [];
    expect(main).toMatchObject({ kind: "legal-storage", name: "Akte", shared: true });
    expect(legal.folders.get(main.folderId ?? "")).toMatchObject({ name: "Akte", parentId: null, ownerUserId: owner.userId });
    // Its content path is the folder's mirror; the project's own data stays in its home.
    expect(workspaceContentPath(registered(owner.config, akte.id))).toBe(await realpath(legal.mirrorPath(owner.config, main.folderId ?? "")));
    expect(registered(owner.config, akte.id).path).toBe(akte.path);
  });

  test("connections are added, made main (the content path follows) and taken off; the engine reads each, and only reads what the user may only read", async () => {
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    legal.signIn(owner.config, owner.userId);
    const akte = await layoutTwoProject(owner.config, "Akte", inLegalStorage("Akte"));
    const papers = join(owner.dir, "Unterlagen");
    await mkdir(papers);
    const precedents = legal.addFolder({ name: "Muster", ownerUserId: "user_carl", members: { [owner.userId]: "viewer" } });
    await addConnection(owner.config, akte, { kind: "local", path: papers });
    await addConnection(owner.config, registered(owner.config, akte.id), { kind: "legal-storage", folderId: precedents });
    // The same folder twice is one connection.
    await addConnection(owner.config, registered(owner.config, akte.id), { kind: "local", path: papers });
    const { layout, folders } = await projectFolderStatuses(owner.config, registered(owner.config, akte.id));
    expect(layout).toBe(2);
    expect(folders.map((folder) => [folder.kind, folder.name, folder.state, folder.readOnly ?? false])).toEqual([
      ["legal-storage", "Akte", "ready", false], ["local", "Unterlagen", "ready", false], ["legal-storage", "Muster", "ready", true],
    ]);
    expect(folders[1].location.at(-2)).toBe(owner.dir.split("/").at(-1));

    await makeMain(owner.config, registered(owner.config, akte.id), folders[1].id);
    expect(workspaceContentPath(registered(owner.config, akte.id))).toBe(await realpath(papers));
    const { configuration } = await buildLegalworkRuntimeSettings(owner.config, akte.id);
    const mirror = (id: string) => `${legal.mirrorPath(owner.config, id)}/*`;
    expect(configuration.permissions).toEqual(expect.arrayContaining([
      { action: "external_directory", resource: mirror(folders[0].folderId ?? ""), effect: "allow" },
      { action: "external_directory", resource: `${await realpath(papers)}/*`, effect: "allow" },
      { action: "external_directory", resource: mirror(precedents), effect: "allow" },
      { action: "edit", resource: mirror(precedents), effect: "deny" },
    ]));
    expect(configuration.permissions).not.toContainEqual({ action: "edit", resource: mirror(folders[0].folderId ?? ""), effect: "deny" });

    // A folder on this computer is never shared; taking the main one off makes the next main.
    await expect(setConnectionShared(owner.config, registered(owner.config, akte.id), folders[1].id, true)).rejects.toThrow("can't be shared");
    await removeConnection(owner.config, registered(owner.config, akte.id), folders[1].id);
    expect(workspaceContentPath(registered(owner.config, akte.id))).toBe(await realpath(legal.mirrorPath(owner.config, folders[0].folderId ?? "")));
    expect((await readProjectDetails(akte.path)).folders?.map((folder) => folder.name)).toEqual(["Akte", "Muster"]);
  });

  test("a legacy project's folders are shown as they are, and its folders can't be changed as connections", async () => {
    const owner = await machine("user_anna", "Anna");
    const legacy = await localProject(owner.config, "Alt");
    const other = join(owner.dir, "Weitere");
    await mkdir(other);
    await updateProjectLocalFolders(legacy.path, () => [{ id: crypto.randomUUID(), path: other }]);
    expect(await projectFolderStatuses(owner.config, legacy)).toMatchObject({ layout: "legacy", folders: [
      { kind: "local", name: "Alt", path: workspaceContentPath(legacy), state: "ready", shared: false },
      { kind: "local", name: "Weitere", path: other, state: "ready" },
    ] });
    await expect(addConnection(owner.config, legacy, { kind: "local", path: other })).rejects.toThrow("can't be changed here");
  });

  test("a project the firm moved to layout 2: each computer's copy follows once, the firm's folder first and its own folder kept; nothing is deleted or sent again", async () => {
    const { platform, projects } = fakeFirm();
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    legal.signIn(owner.config, owner.userId);
    legal.signIn(member.config, member.userId);
    const akte = await localProject(owner.config, "Akte Müller");
    await write(akte, "Vertrag.pdf", "vertrag");
    await write(akte, "Notes/Telefonat.md", "# Telefonat");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect(await read(copy, "Vertrag.pdf")).toBe("vertrag");
    const before = { owner: workspaceContentPath(akte), member: workspaceContentPath(copy) };

    // The firm moves it (data-service projects/layout-move.ts): its documents into Legal storage, its files out of the project.
    const [stored] = projects.values();
    const projectId = stored.record.id;
    const folderId = legal.addFolder({ name: "Akte Müller", ownerUserId: owner.userId, members: { [member.userId]: "editor" } });
    legal.folders.get(folderId)?.files.set("Vertrag.pdf", "vertrag");
    const connection = crypto.randomUUID();
    let asked = 0;
    platform.projectFolders = async (_client, id) => {
      asked += 1;
      expect(id).toBe(projectId);
      return [{ id: connection, kind: "legal-storage", name: "Akte Müller", folderId, shared: true }];
    };
    stored.files.clear();
    stored.record = { ...stored.record, layout: 2, scope: { ...stored.record.scope, documents: false }, updatedAt: new Date().toISOString() };

    for (const [machineOf, workspace] of [[owner, akte], [member, copy]] as const) {
      expect((await runProjectSync(machineOf.config, { platform })).error).toBeNull();
      const details = await readProjectDetails(workspace.path);
      expect(details).toMatchObject({ layout: 2, projectId });
      // The firm's folder is its main folder; its old folder stays, this computer's alone, with everything in it.
      expect(details.folders).toEqual([
        { id: connection, kind: "legal-storage", name: "Akte Müller", folderId, shared: true },
        { id: expect.any(String), kind: "local", name: expect.any(String), path: machineOf === owner ? before.owner : before.member, shared: false },
      ]);
      expect(await readFile(join(machineOf === owner ? before.owner : before.member, "Vertrag.pdf"), "utf8")).toBe("vertrag");
      // Its notes are where a layout 2 project keeps them, the old record beside the new one.
      expect(await readFile(join(workspace.path, "Notes", "Telefonat.md"), "utf8")).toBe("# Telefonat");
      expect(await stat(join(workspace.path, ".legalwork", "project.legacy.json")).then(() => true, () => false)).toBe(true);
      const store = await projectSyncStore(machineOf.config);
      expect(store.movedAtFirm(projectId)).toBe(false);
      expect([...store.fileBase(projectId).entries()].map(([key, entry]) => [key, entry.path])).toEqual([["telefonat.md", "Telefonat.md"]]);
    }
    // Once each; the older layout's sync sent nothing back.
    expect(asked).toBe(2);
    expect(stored.files.size).toBe(0);
    expect((await runProjectSync(owner.config, { platform })).error).toBeNull();
    expect(asked).toBe(2);
    expect(stored.files.size).toBe(0);
  }, 20_000);

  test("a moved project's copy whose firm cannot say its folders yet waits, and syncs nothing meanwhile", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    await write(akte, "Vertrag.pdf", "vertrag");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    const [stored] = projects.values();
    platform.projectFolders = async () => { throw new ApiError(503, "intake_unavailable", "The firm's server is not reachable."); };
    stored.files.clear();
    stored.record = { ...stored.record, layout: 2, scope: { ...stored.record.scope, documents: false }, updatedAt: new Date().toISOString() };
    await runProjectSync(owner.config, { platform });
    expect(await readProjectDetails(akte.path)).not.toHaveProperty("layout");
    expect((await projectSyncStore(owner.config)).movedAtFirm(stored.record.id)).toBe(true);
    // Nothing went to the sync trash, nothing went up again.
    expect(await read(akte, "Vertrag.pdf")).toBe("vertrag");
    expect(stored.files.size).toBe(0);
  }, 15_000);

  test("a colleague's copy arrives as a layout 2 project, and the project's own folder stays on this computer", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await layoutTwoProject(owner.config, "Akte");
    await write(akte, "contract.txt", "Only on Anna's computer");
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });

    // Its notes and reviews are Back Office records (project-item-records.test.ts): nothing of them goes through the project's storage.
    const [stored] = projects.values();
    expect(stored.record).toMatchObject({ scope: { documents: false, notes: true, reviews: true } });
    expect(stored.files.size).toBe(0);
    const [copy] = projectsOf(member.config);
    expect(await readProjectDetails(copy.path)).toMatchObject({ layout: 2, folders: [] });
    expect(await read(copy, "contract.txt")).toBeNull();
    expect((await projectSyncStatus(owner.config, akte)).state).toBe("synced");
  }, 15_000);
  test("shared connections reach colleagues, mirrored where they may open them; the Share dialog hears who can't", async () => {
    const { platform } = fakeFirm();
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    legal.signIn(owner.config, owner.userId);
    legal.signIn(member.config, member.userId);
    const akte = await layoutTwoProject(owner.config, "Akte", inLegalStorage("Akte"));
    const acme = legal.addFolder({ name: "Acme", ownerUserId: owner.userId, members: { [member.userId]: "editor" } });
    legal.folders.get(acme)?.files.set("engagement.txt", "Engagement letter");
    const papers = join(owner.dir, "Unterlagen");
    await mkdir(papers);
    await addConnection(owner.config, akte, { kind: "legal-storage", folderId: acme });
    await addConnection(owner.config, registered(owner.config, akte.id), { kind: "local", path: papers });
    await saveProjectSyncSettings(owner.config, registered(owner.config, akte.id), settings({ memberIds: [member.userId] }));
    const [main] = (await readProjectDetails(akte.path)).folders ?? [];
    expect(await projectAccessGaps(owner.config, registered(owner.config, akte.id))).toEqual([
      { folderConnectionId: main.id, folderId: main.folderId ?? "", name: "Akte", userIds: [member.userId] },
    ]);
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    await shareConnections(member.config, registered(owner.config, akte.id), copy);
    await legalStorageMirrors.syncMirrors(member.config, [acme]);

    const { folders } = await projectFolderStatuses(member.config, registered(member.config, copy.id));
    expect(folders.map((folder) => [folder.kind, folder.name, folder.state])).toEqual([["legal-storage", "Akte", "no-access"], ["legal-storage", "Acme", "ready"]]);
    expect(await readFile(join(folders[1].localPath ?? "", "engagement.txt"), "utf8")).toBe("Engagement letter");
    // Its main folder is out of reach for Ben: his copy works in its own folder until it is shared with him.
    expect(workspaceContentPath(registered(member.config, copy.id))).toBe(join(copy.path, "files"));

    // Shared no more, it leaves the colleague's copy; taken off there, it stays only on the owner's.
    await setConnectionShared(owner.config, registered(owner.config, akte.id), folders[1].id, false);
    await shareConnections(member.config, registered(owner.config, akte.id), copy);
    expect((await readProjectDetails(copy.path)).folders?.map((folder) => folder.name)).toEqual(["Akte"]);
    await removeConnection(member.config, registered(member.config, copy.id), folders[0].id);
    await shareConnections(member.config, registered(owner.config, akte.id), copy);
    expect((await readProjectDetails(copy.path)).folders).toEqual([]);
    expect((await readProjectDetails(akte.path)).folders?.map((folder) => folder.name)).toEqual(["Akte", "Acme", "Unterlagen"]);
  });

  test("a folder on this computer is copied into Legal storage: the connection keeps its place, the original stays", async () => {
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    legal.signIn(owner.config, owner.userId);
    const source = join(owner.dir, "Mandant");
    await mkdir(join(source, "Schriftsätze"), { recursive: true });
    for (const [path, text] of [["Vollmacht.txt", "Vollmacht"], ["Schriftsätze/Klage.txt", "Klage"], [".hidden", "x"], ["~$Klage.docx", "lock"], [".DS_Store", "x"]]) await writeFile(join(source, path), text);
    const akte = await layoutTwoProject(owner.config, "Akte", [{ kind: "local", path: source }]);
    const [local] = (await readProjectDetails(akte.path)).folders ?? [];
    await copyToLegalStorage(owner.config, akte, local.id, { parentId: null, name: "Mandant" });
    for (let tries = 0; tries < 50 && (await readProjectDetails(akte.path)).folders?.[0].path; tries++) await new Promise((done) => setTimeout(done, 20));

    const [copied] = (await readProjectDetails(akte.path)).folders ?? [];
    expect(copied).toMatchObject({ id: local.id, kind: "legal-storage", name: "Mandant", shared: false });
    expect(copied.path).toBeUndefined();
    expect(Object.fromEntries(legal.folders.get(copied.folderId ?? "")?.files ?? [])).toEqual({ "Vollmacht.txt": "Vollmacht", "Schriftsätze/Klage.txt": "Klage" });
    expect((await readdir(source)).sort()).toEqual([".DS_Store", ".hidden", "Schriftsätze", "Vollmacht.txt", "~$Klage.docx"]);
    expect(workspaceContentPath(registered(owner.config, akte.id))).toBe(await realpath(legal.mirrorPath(owner.config, copied.folderId ?? "")));
    expect((await projectFolderStatuses(owner.config, registered(owner.config, akte.id))).folders[0]).toMatchObject({ state: "ready", location: ["Mandant"], storagePath: "Mandant" });
  });

  test("a colleague's unshare stays on their computer: the connection stays the project's", async () => {
    const { platform } = fakeFirm();
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    legal.signIn(owner.config, owner.userId);
    legal.signIn(member.config, member.userId);
    const akte = await layoutTwoProject(owner.config, "Akte", inLegalStorage("Akte"));
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [main] = (await readProjectDetails(akte.path)).folders ?? [];
    const [copy] = projectsOf(member.config);
    await shareConnections(member.config, registered(owner.config, akte.id), copy);

    // Ben stops sharing the main folder: it stays the project's, and his own on his computer.
    await setConnectionShared(member.config, registered(member.config, copy.id), main.id, false);
    await shareConnections(member.config, registered(owner.config, akte.id), copy);
    expect((await sharedConnections(registered(owner.config, akte.id))).map((connection) => connection.connectionId)).toEqual([main.id]);
    expect((await readProjectDetails(copy.path)).folders?.find((folder) => folder.id === main.id)).toMatchObject({ name: "Akte", shared: false });
    expect((await readProjectDetails(akte.path)).folders?.find((folder) => folder.id === main.id)).toMatchObject({ shared: true });
  });

  test("a colleague's copy leaves only when nothing in it is only on their computer; otherwise its folder stays", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const kept = await layoutTwoProject(owner.config, "Kept");
    const clean = await layoutTwoProject(owner.config, "Clean");
    for (const project of [kept, clean]) await saveProjectSyncSettings(owner.config, project, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const copyOf = (name: string) => projectsOf(member.config).find((workspace) => workspace.name === name)!;
    const [keptCopy, cleanCopy] = [copyOf("Kept"), copyOf("Clean")];
    await writeNote(join(keptCopy.path, "files", "Entwurf.txt"), "Only on Ben's computer");
    await writeNote(join(keptCopy.path, "Notes", "Idee-ee006b31.md"), "# Idee\n");

    // Taken off the projects: the clean copy goes, the other waits for Ben, and kept as he says, its folder stays.
    for (const project of [kept, clean]) await saveProjectSyncSettings(owner.config, project, settings({ memberIds: [] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(await stat(cleanCopy.path).catch(() => null)).toBeNull();
    expect((await projectSyncStatus(member.config, keptCopy)).state).toBe("revoked");
    await resolveProjectSync(member.config, keptCopy, { action: "remove", force: true });
    expect(projectsOf(member.config).map((workspace) => workspace.name)).toEqual([]);
    expect(await readFile(join(keptCopy.path, "files", "Entwurf.txt"), "utf8")).toBe("Only on Ben's computer");
    expect(await readFile(join(keptCopy.path, "Notes", "Idee-ee006b31.md"), "utf8")).toBe("# Idee\n");
  });

  test("a colleague who leaves a copy with nothing of their own in it gets an answer, and the copy's folder is gone", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const project = await layoutTwoProject(owner.config, "Gone");
    await saveProjectSyncSettings(owner.config, project, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const copy = projectsOf(member.config).find((workspace) => workspace.name === "Gone")!;
    expect((await resolveProjectSync(member.config, copy, { action: "remove", force: true })).mode).toBe("local");
    expect(await stat(copy.path).catch(() => null)).toBeNull();
  });

  test("a copy into Legal storage stops when the server's run ends, at once and without counting as a try; the next start finishes it", async () => {
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    legal.signIn(owner.config, owner.userId);
    const source = join(owner.dir, "Mandant");
    await mkdir(source);
    await writeFile(join(source, "Vollmacht.txt"), "Vollmacht");
    const akte = await layoutTwoProject(owner.config, "Akte", [{ kind: "local", path: source }]);
    const [local] = (await readProjectDetails(akte.path)).folders ?? [];
    // Its upload does not get through: the copy tries again every 2 s.
    let pending = 1, tries = 0;
    const counting = spyOn(legalStorageMirrors, "mirrorPending").mockImplementation(() => { tries += 1; return pending; });
    cleanups.push(async () => { counting.mockRestore(); openSyncRun(owner.config); });
    await copyToLegalStorage(owner.config, akte, local.id, { parentId: null, name: "Mandant" });
    for (let wait = 0; wait < 100 && tries === 0; wait++) await new Promise((done) => setTimeout(done, 10));
    // As often as a copy is tried before it gives up: a stop is none of them.
    for (let stop = 0; stop < 6; stop++) {
      if (stop) {
        openSyncRun(owner.config);
        await resumeCopies(owner.config);
      }
      const ended = Date.now(), before = tries;
      endSyncRun(owner.config);
      await settleSyncWork(owner.config);
      expect(Date.now() - ended).toBeLessThan(1_000);
      expect(tries - before).toBeLessThanOrEqual(1);
    }
    const folder = async () => (await projectFolderStatuses(owner.config, registered(owner.config, akte.id))).folders[0];
    expect((await folder()).error).toBeUndefined();
    expect((await readProjectDetails(akte.path)).folders?.[0].path).toBe(await realpath(source));
    pending = 0;
    openSyncRun(owner.config);
    await resumeCopies(owner.config);
    await settleSyncWork(owner.config);
    expect((await readProjectDetails(akte.path)).folders?.[0].path).toBeUndefined();
  });

  test("copying into Legal storage: one folder for two requests, same files skipped, other content left and the copy not done", async () => {
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    legal.signIn(owner.config, owner.userId);
    const source = join(owner.dir, "Mandant");
    await mkdir(source);
    await writeFile(join(source, "Vollmacht.txt"), "Vollmacht");
    await writeFile(join(source, "Klage.txt"), "Klage");
    const akte = await layoutTwoProject(owner.config, "Akte", [{ kind: "local", path: source }]);
    const [local] = (await readProjectDetails(akte.path)).folders ?? [];
    await Promise.all([1, 2].map(() => copyToLegalStorage(owner.config, akte, local.id, { parentId: null, name: "Mandant" })));
    expect([...legal.folders.values()].filter((folder) => folder.name.startsWith("Mandant"))).toHaveLength(1);
    const done = async () => {
      for (let tries = 0; tries < 100 && (await projectFolderStatuses(owner.config, registered(owner.config, akte.id))).folders[0].state === "copying"; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    };
    await done();
    const [copied] = (await readProjectDetails(akte.path)).folders ?? [];
    expect(copied.path).toBeUndefined();

    // An interrupted copy again, while the firm's file changed: the firm's stays, the same one is skipped, and it is not done.
    const mirror = legal.mirrorPath(owner.config, copied.folderId ?? "");
    await writeFile(join(mirror, "Klage.txt"), "Klage, Fassung der Kanzlei");
    await updateProjectFolders(akte.path, (folders) => folders.map((folder) => folder.id === copied.id ? { ...folder, path: source } : folder));
    await copyToLegalStorage(owner.config, registered(owner.config, akte.id), copied.id, { parentId: null, name: "Mandant" });
    await done();
    expect(await readFile(join(mirror, "Klage.txt"), "utf8")).toBe("Klage, Fassung der Kanzlei");
    expect((await readdir(mirror)).sort()).toEqual(["Klage.txt", "Vollmacht.txt"]);
    expect((await readProjectDetails(akte.path)).folders?.[0].path).toBe(source);
    expect([...legal.folders.values()].filter((folder) => folder.name.startsWith("Mandant"))).toHaveLength(1);
  });

  test("files saved before the main Legal storage folder is ready move into it; a failed first round says why", async () => {
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    legal.signIn(owner.config, owner.userId);
    legal.startSyncing();
    const akte = await layoutTwoProject(owner.config, "Akte", inLegalStorage("Akte"));
    const [main] = (await readProjectDetails(akte.path)).folders ?? [];
    const folderId = main.folderId ?? "";
    expect(workspaceContentPath(registered(owner.config, akte.id))).toBe(join(akte.path, "files"));
    legal.errors.set(folderId, "Could not reach Legal storage.");
    await settleProjects(owner.config);
    expect((await projectFolderStatuses(owner.config, registered(owner.config, akte.id))).folders[0]).toMatchObject({ state: "offline", error: "Could not reach Legal storage." });

    await writeFile(join(akte.path, "files", "Entwurf.txt"), "Saved here");
    await mkdir(legal.mirrorPath(owner.config, folderId), { recursive: true });
    await writeFile(join(legal.mirrorPath(owner.config, folderId), "Entwurf.txt"), "At the firm");
    legal.syncing.delete(folderId);
    legal.errors.delete(folderId);
    await settleProjects(owner.config);
    const mirror = await realpath(legal.mirrorPath(owner.config, folderId));
    expect(workspaceContentPath(registered(owner.config, akte.id))).toBe(mirror);
    expect(await readFile(join(mirror, "Entwurf.txt"), "utf8")).toBe("At the firm");
    expect(await readFile(join(mirror, "Entwurf (from this computer).txt"), "utf8")).toBe("Saved here");
    expect(await stat(join(akte.path, "files")).catch(() => null)).toBeNull();
  });

  test("a layout 2 project's notes and reviews changed on disk start a pass of their records, not a round; its recordings still start a round", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await layoutTwoProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, akte, settings());
    await runProjectSync(owner.config, { platform });
    const passes = spyOn(itemRecords, "scheduleProjectItemSync").mockImplementation(() => undefined);
    const rounds = spyOn(globalThis, "setTimeout");
    cleanups.push(async () => { passes.mockRestore(); rounds.mockRestore(); });
    const roundsFor = (delay: number) => rounds.mock.calls.filter(([, ms]) => ms === delay).length;

    projectFolderChanged(owner.config, akte.id, join("Notes", "Termin-ee006b29.md"));
    projectFolderChanged(owner.config, akte.id, ".opencode/legalwork/reviews/5c0ffee0.json");
    expect(passes).toHaveBeenCalledTimes(2);
    expect(roundsFor(450)).toBe(0);
    projectFolderChanged(owner.config, akte.id, join("recordings", "Termin.m4a"));
    expect(passes).toHaveBeenCalledTimes(2);
    expect(roundsFor(450)).toBe(1);
    // The system could not say what changed: both.
    projectFolderChanged(owner.config, akte.id, null);
    expect(passes).toHaveBeenCalledTimes(3);
    expect(roundsFor(450)).toBe(2);
  });

  test("the timer passes over every layout 2 project's notes and reviews each tick, even while it leaves the firm's rounds alone", async () => {
    const owner = await machine("user_anna", "Anna");
    const passes = spyOn(itemRecords, "syncProjectItemRecords").mockResolvedValue(undefined);
    // The timer's own tick, called here: it is set an hour apart, so it never fires by itself.
    const interval = spyOn(globalThis, "setInterval");
    const stopTimer = startProjectSyncTimer(owner.config, 3_600_000, 3_600_000);
    const tick = interval.mock.calls.find(([, ms]) => ms === 3_600_000)?.[0];
    cleanups.push(async () => { stopTimer(); interval.mockRestore(); passes.mockRestore(); setProjectSyncPoked(owner.config, false); });
    setProjectSyncPoked(owner.config, true);
    if (typeof tick !== "function") throw new Error("no timer");
    tick();
    tick();
    expect(passes).toHaveBeenCalledTimes(2);
    expect(passes.mock.calls[0]?.[0]).toBe(owner.config);
  });

  test("a project is at the firm from the start, private: colleagues don't see it, and it isn't called shared", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const akte = await layoutTwoProject(owner.config, "Akte");
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    const [stored] = projects.values();
    expect(stored.record).toMatchObject({ name: "Akte", access: "members", memberIds: [], ownerUserId: owner.userId });
    expect(projectsOf(member.config)).toEqual([]);
    expect((await projectSyncOverview(owner.config)).shared).toEqual({ [akte.id]: false });

    // A first round longer than 500 ms is followed by another in the background: a round asked for during it would only share it.
    await settleSyncWork(owner.config);
    // Sharing it changes only who sees it: the same record reaches Ben.
    await saveProjectSyncSettings(owner.config, akte, settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    expect(projects.size).toBe(1);
    expect((await projectSyncOverview(owner.config)).shared).toEqual({ [akte.id]: true });
    expect(projectsOf(member.config).map((workspace) => workspace.name)).toEqual(["Akte"]);
  });

  test("a connected storage folder stays online: nothing is copied here, the agent reaches it through the connection, and it copies into Legal storage", async () => {
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    legal.signIn(owner.config, owner.userId);
    const copied: { connectionId: string; path: string; target: string }[] = [];
    const spies = [
      spyOn(cloudConnections, "openCloudConnection").mockImplementation(async (_config, connectionId) => {
        if (connectionId !== "sharepoint") throw new ApiError(404, "storage_not_found", "This connection is not set up on this computer.");
        return { name: "SharePoint", readOnly: false, enabled: true, config: { kind: "webdav", endpoint: "https://dav.example.test", username: "anna" }, secrets: {} };
      }),
      spyOn(cloudConnections, "copyCloudFolder").mockImplementation(async (_config, ref, target) => {
        copied.push({ ...ref, target });
        await mkdir(target, { recursive: true });
        await writeFile(join(target, "Vertrag.txt"), "Vertrag");
        return 0;
      }),
    ];
    cleanups.push(async () => { for (const spy of spies) spy.mockRestore(); });
    const remote: ProjectRemoteFolder = { id: crypto.randomUUID(), connectionId: "sharepoint", connectionName: "SharePoint", connectionFingerprint: "a".repeat(64), folder: { path: "Akten", name: "Akten" } };
    const { workspace } = await registerLocalProject(owner.config, { ...await createLocalProjectFolder(owner.config, "Akte"), name: "Akte", preset: "starter" });
    const akte = await createProjectConnections(owner.config, workspace, [{ kind: "cloud", connectionId: "sharepoint", path: "Akten" }], async () => remote);
    // The project works in its own folder; the cloud folder has no path here.
    expect(workspaceContentPath(registered(owner.config, akte.id))).toBe(await realpath(join(akte.path, "files")));
    const [online] = (await projectFolderStatuses(owner.config, registered(owner.config, akte.id))).folders;
    expect(online).toMatchObject({ kind: "cloud", state: "online", shared: false });
    expect(online.localPath).toBeUndefined();
    expect(copied).toEqual([]);
    // A computer without that connection has no access to it.
    await updateProjectFolders(akte.path, (folders) => folders.map((folder) => folder.remote ? { ...folder, remote: { ...folder.remote, connectionId: "elsewhere" } } : folder));
    const elsewhere = (await projectFolderStatuses(owner.config, registered(owner.config, akte.id))).folders[0];
    expect(elsewhere).toMatchObject({ state: "no-access", notConnected: "service" });
    expect(elsewhere.error).toBeUndefined();
    await updateProjectFolders(akte.path, (folders) => folders.map((folder) => folder.remote ? { ...folder, remote } : folder));

    await copyToLegalStorage(owner.config, registered(owner.config, akte.id), remote.id, { parentId: null, name: "Akten" });
    for (let tries = 0; tries < 100 && (await readProjectDetails(akte.path)).folders?.[0].remote; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    const [moved] = (await readProjectDetails(akte.path)).folders ?? [];
    expect(moved).toMatchObject({ id: remote.id, kind: "legal-storage", name: "Akten", shared: false });
    expect(moved.remote).toBeUndefined();
    expect(copied).toHaveLength(1);
    expect(copied[0]).toMatchObject({ connectionId: "sharepoint", path: "Akten" });
    expect(Object.fromEntries(legal.folders.get(moved.folderId ?? "")?.files ?? [])).toEqual({ "Vertrag.txt": "Vertrag" });
  });

  test("a review's documents travel by folder connection: made on one computer, it opens them on another whose mirrors are elsewhere", async () => {
    const { platform } = fakeFirm();
    const legal = fakeLegalStorage();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    legal.signIn(owner.config, owner.userId);
    legal.signIn(member.config, member.userId);

    const akte = await layoutTwoProject(owner.config, "Akte", inLegalStorage("Akte"));
    const [main] = (await readProjectDetails(akte.path)).folders ?? [];
    legal.folders.get(main.folderId ?? "")?.members.set(member.userId, "editor");
    const acme = legal.addFolder({ name: "Acme", ownerUserId: owner.userId, members: { [member.userId]: "editor" } });
    await addConnection(owner.config, registered(owner.config, akte.id), { kind: "legal-storage", folderId: acme });
    await saveProjectSyncSettings(owner.config, registered(owner.config, akte.id), settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    await runProjectSync(member.config, { platform });
    await shareConnections(member.config, registered(owner.config, akte.id), projectsOf(member.config)[0]);

    // A review's record carries its documents by connection (project-item-records.ts): on Ben's computer where his mirrors are.
    const paths = (...documents: string[]) => JSON.stringify({ documents: documents.map((path) => ({ path })) });
    const listed = (json: string) => z.object({ documents: z.array(z.object({ path: z.string() })) }).parse(JSON.parse(json)).documents.map((entry: { path: string }) => entry.path);
    const atFirm = (await reviewDocumentPaths(owner.config, registered(owner.config, akte.id))).toFirm(paths("Vertrag.pdf", join(legal.mirrorPath(owner.config, acme), "Brief.pdf"), "/elsewhere/Notiz.pdf"));
    const acmeConnection = (await readProjectDetails(akte.path)).folders?.[1].id;
    expect(listed(atFirm)).toEqual([`lw-folder:${main.id}/Vertrag.pdf`, `lw-folder:${acmeConnection}/Brief.pdf`, "/elsewhere/Notiz.pdf"]);
    const [copy] = projectsOf(member.config);
    expect(listed((await reviewDocumentPaths(member.config, registered(member.config, copy.id))).fromFirm(atFirm)))
      .toEqual(["Vertrag.pdf", join(legal.mirrorPath(member.config, acme), "Brief.pdf"), "/elsewhere/Notiz.pdf"]);
    expect(legal.mirrorPath(member.config, acme)).not.toBe(legal.mirrorPath(owner.config, acme));
  });
  test("a folder in a sync app goes to colleagues as where it is, unless switched off, and each opens it in their own; the owner chooses what else goes", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    // Each computer has Nextcloud in its own place; the folder inside is the same.
    const drives = await realpath(await mkdtemp(join(tmpdir(), "legalwork-drive-")));
    cleanups.push(() => rm(drives, { recursive: true, force: true }));
    const roots = [{ service: "Nextcloud", root: join(drives, "Nextcloud-anna") }, { service: "Nextcloud", root: join(drives, "Nextcloud-ben") }];
    const annas = join(roots[0].root, "Mandate", "Acme");
    const bens = join(roots[1].root, "Mandate", "Acme");
    await mkdir(annas, { recursive: true });
    await mkdir(bens, { recursive: true });
    const cloud = spyOn(cloudFolders, "isCloudFolder").mockImplementation(async (path) => resolve(path).startsWith(drives));
    const listed = spyOn(cloudFolders, "cloudRoots").mockResolvedValue([roots[0]]);
    cleanups.push(async () => { cloud.mockRestore(); listed.mockRestore(); });
    const papers = join(owner.dir, "Unterlagen");
    await mkdir(papers);
    const akte = await layoutTwoProject(owner.config, "Akte", [{ kind: "local", path: annas }, { kind: "local", path: papers }]);
    const [acme, unterlagen] = (await readProjectDetails(akte.path)).folders ?? [];
    // One in Nextcloud goes with the project from the start, as where it is; one only on this computer can't.
    expect([acme.shared, unterlagen.shared]).toEqual([true, false]);
    await expect(setConnectionShared(owner.config, registered(owner.config, akte.id), unterlagen.id, true)).rejects.toMatchObject({ code: "project_folder_local" });
    await saveProjectSyncSettings(owner.config, registered(owner.config, akte.id), settings({ memberIds: [member.userId], scope: { ...ALL, notes: false, tasks: false } }));
    await runProjectSync(owner.config, { platform });
    const [stored] = projects.values();
    expect(stored.record.scope).toMatchObject({ documents: false, recordings: false, notes: false, tasks: false, reviews: true, metadata: true });
    let shared = await sharedConnections(registered(owner.config, akte.id));
    expect(shared).toMatchObject([{ connectionId: acme.id, kind: "Cloud storage", name: "Acme",
      remote: { connectionId: "legalwork:shared-folder", connectionName: "Nextcloud", folder: { path: "Mandate/Acme" } } }]);
    // On Anna's computer it stays her own folder, marked for her colleagues' computers.
    expect((await readProjectDetails(akte.path)).folders?.[0]).toMatchObject({ kind: "local", path: annas, shared: true });
    expect(JSON.parse(await readFile(join(annas, FOLDER_MARKER), "utf8"))).toMatchObject({ connections: [acme.id] });

    listed.mockResolvedValue([roots[1]]);
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    await shareConnections(member.config, akte, copy, shared);
    // Nextcloud is a personal area: a folder at the same place may be someone else's, so it is offered, and Ben confirms it.
    const { folders } = await projectFolderStatuses(member.config, registered(member.config, copy.id));
    expect(folders.map((folder) => [folder.kind, folder.name, folder.state, folder.found])).toEqual([["cloud", "Acme", "missing", bens]]);
    await chooseConnectionFolder(member.config, registered(member.config, copy.id), acme.id, bens);
    expect((await projectFolderStatuses(member.config, registered(member.config, copy.id))).folders.map((folder) => [folder.state, folder.localPath])).toEqual([["ready", bens]]);
    expect(await stat(join(copy.path, "Notes", "Idee-ee006b31.md")).catch(() => null)).toBeNull();

    // Anna renames her folder: she says where it is now, and colleagues get its new place; one only on her computer can't take its place.
    listed.mockResolvedValue([roots[0]]);
    const moved = join(roots[0].root, "Mandate", "Acme 2024");
    await rename(annas, moved);
    expect((await projectFolderStatuses(owner.config, registered(owner.config, akte.id))).folders[0]).toMatchObject({ kind: "local", state: "missing" });
    await expect(chooseConnectionFolder(owner.config, registered(owner.config, akte.id), acme.id, papers)).rejects.toMatchObject({ code: "project_folder_connected" });
    const elsewhere = join(owner.dir, "Elsewhere");
    await mkdir(elsewhere);
    await expect(chooseConnectionFolder(owner.config, registered(owner.config, akte.id), acme.id, elsewhere)).rejects.toMatchObject({ code: "project_folder_local" });
    await chooseConnectionFolder(owner.config, registered(owner.config, akte.id), acme.id, moved);
    await runProjectSync(owner.config, { platform });
    shared = await sharedConnections(registered(owner.config, akte.id));
    expect(shared).toMatchObject([{ connectionId: acme.id, name: "Acme 2024", remote: { folder: { path: "Mandate/Acme 2024" } } }]);
    expect(await readFile(join(moved, FOLDER_MARKER), "utf8")).toContain(acme.id);
    // Ben's copy names it as it is called now.
    listed.mockResolvedValue([roots[1]]);
    await shareConnections(member.config, akte, copy, shared);
    expect((await readProjectDetails(copy.path)).folders?.[0]).toMatchObject({ id: acme.id, name: "Acme 2024" });
    listed.mockResolvedValue([roots[0]]);

    // Shared no more, it leaves Ben's copy and stays on Anna's computer.
    await setConnectionShared(owner.config, registered(owner.config, akte.id), acme.id, false);
    shared = await sharedConnections(registered(owner.config, akte.id));
    expect(shared).toEqual([]);
    listed.mockResolvedValue([roots[1]]);
    await shareConnections(member.config, akte, copy, shared);
    expect((await readProjectDetails(copy.path)).folders).toEqual([]);
    expect((await readProjectDetails(akte.path)).folders?.map((folder) => [folder.name, folder.shared])).toEqual([["Acme 2024", false], ["Unterlagen", false]]);
  });

  test("a colleague's folder in a sync app found elsewhere there is offered; one chosen by hand must be that folder and stays this computer's", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    const drives = await realpath(await mkdtemp(join(tmpdir(), "legalwork-drive-")));
    cleanups.push(() => rm(drives, { recursive: true, force: true }));
    const roots = [{ service: "Nextcloud", root: join(drives, "Nextcloud-anna") }, { service: "Nextcloud", root: join(drives, "Nextcloud-ben") }];
    const annas = join(roots[0].root, "Mandate", "Acme");
    // Shared with Ben on its own, Nextcloud puts the folder at the top of his.
    const bens = join(roots[1].root, "Acme");
    const other = join(roots[1].root, "Other");
    const outside = join(member.dir, "Acme");
    for (const path of [annas, bens, other, outside]) await mkdir(path, { recursive: true });
    const cloud = spyOn(cloudFolders, "isCloudFolder").mockImplementation(async (path) => resolve(path).startsWith(drives));
    const listed = spyOn(cloudFolders, "cloudRoots").mockResolvedValue([roots[0]]);
    cleanups.push(async () => { cloud.mockRestore(); listed.mockRestore(); });
    const akte = await layoutTwoProject(owner.config, "Akte", [{ kind: "local", path: annas }]);
    await saveProjectSyncSettings(owner.config, registered(owner.config, akte.id), settings({ memberIds: [member.userId] }));
    await runProjectSync(owner.config, { platform });
    const shared = await sharedConnections(registered(owner.config, akte.id));

    listed.mockResolvedValue([roots[1]]);
    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    await shareConnections(member.config, akte, copy, shared);
    const [missing] = (await projectFolderStatuses(member.config, registered(member.config, copy.id))).folders;
    expect(missing).toMatchObject({ kind: "cloud", name: "Acme", state: "missing", found: bens });
    expect(missing.localPath).toBeUndefined();
    for (const wrong of [other, outside]) {
      await expect(chooseConnectionFolder(member.config, registered(member.config, copy.id), missing.id, wrong)).rejects.toMatchObject({ code: "project_shared_folder_mismatch" });
    }
    // Renamed by someone since, it is still that folder by the marker Anna's computer wrote, which Nextcloud carried along.
    const renamed = join(roots[1].root, "Acme (alt)");
    await mkdir(renamed);
    await copyFile(join(annas, FOLDER_MARKER), join(renamed, FOLDER_MARKER));
    await chooseConnectionFolder(member.config, registered(member.config, copy.id), missing.id, renamed);
    expect((await readProjectDetails(copy.path)).folders?.[0]).toMatchObject({ path: renamed });
    await chooseConnectionFolder(member.config, registered(member.config, copy.id), missing.id, bens);
    expect((await projectFolderStatuses(member.config, registered(member.config, copy.id))).folders).toMatchObject([{ state: "ready", localPath: bens }]);
    // The next records keep Ben's choice; the firm never hears where his folder is.
    await shareConnections(member.config, akte, copy, shared);
    const [chosen] = (await readProjectDetails(copy.path)).folders ?? [];
    expect(chosen).toMatchObject({ kind: "cloud", path: bens });
    expect(JSON.stringify(await connectionValues(chosen, 0, (await readProjectDetails(copy.path)).projectId ?? ""))).not.toContain("Nextcloud-ben");
  });

  test("a project's recordings go as its own through the firm, never through a folder, only while Recordings is on", async () => {
    const { platform, projects } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const member = await machine("user_ben", "Ben");
    // Each computer's recorder: Anna's hands over her finished recording; Ben's takes in what arrived.
    const calls: { who: string; folder: string; known: string[]; by: string | null; there: string[] }[] = [];
    const recorder = (who: string, own: string[]) => ({
      status: () => ({ enabled: false }), setLiveTranscript: () => ({ enabled: false }),
      shareProjectRecordings: async (_projectId: string, folder: string, known: string[], by: string | null) => {
        for (const id of own) {
          await mkdir(join(folder, id), { recursive: true });
          await writeFile(join(folder, id, "recording.json"), JSON.stringify({ title: "Kickoff", sharedBy: by }));
          await writeFile(join(folder, id, "audio.webm"), "audio");
          const past = new Date(Date.now() - 60_000);
          for (const file of ["recording.json", "audio.webm"]) await utimes(join(folder, id, file), past, past);
        }
        const there = await readdir(folder).catch(() => []);
        calls.push({ who, folder, known, by, there });
        return there;
      },
    });
    Object.assign(owner.config, { recorder: recorder("anna", ["rec_kickoff"]) });
    Object.assign(member.config, { recorder: recorder("ben", []) });
    const akte = await layoutTwoProject(owner.config, "Akte");
    await saveProjectSyncSettings(owner.config, registered(owner.config, akte.id), settings({ memberIds: [member.userId], scope: { ...ALL, recordings: false } }));
    await runProjectSync(owner.config, { platform });
    expect(calls).toEqual([]);

    await saveProjectSyncSettings(owner.config, registered(owner.config, akte.id), settings({ memberIds: [member.userId], scope: { ...ALL, recordings: true } }));
    await runProjectSync(owner.config, { platform });
    const [stored] = projects.values();
    expect(stored.record.scope).toMatchObject({ recordings: true, documents: false });
    expect([...stored.files.values()].map((file) => file.path).sort()).toEqual(["recordings/rec_kickoff/audio.webm", "recordings/rec_kickoff/recording.json"]);
    expect(calls.find((call) => call.who === "anna")).toMatchObject({ folder: join(akte.path, "recordings"), by: "Anna" });

    await runProjectSync(member.config, { platform });
    const [copy] = projectsOf(member.config);
    expect(await readFile(join(copy.path, "recordings", "rec_kickoff", "audio.webm"), "utf8")).toBe("audio");
    expect(calls.filter((call) => call.who === "ben").at(-1)).toMatchObject({ folder: join(copy.path, "recordings"), there: ["rec_kickoff"] });
    expect([...(await projectSyncStore(member.config)).exportedRecordings((await projectSyncStore(member.config)).linkByWorkspace(copy.id)?.projectId ?? "")]).toEqual(["rec_kickoff"]);
    // Nothing of it went into a folder of the project.
    expect(await stat(join(workspaceContentPath(registered(member.config, copy.id)), "recordings")).catch(() => null)).toBeNull();
  });
});
