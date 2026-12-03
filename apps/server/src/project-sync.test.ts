import { finishLocalProject, prepareLocalProjects, workspaceFileRoot, workspaceContentPath } from "./project-storage.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as os from "node:os";
import { join, resolve } from "node:path";
import type { ProjectField, ProjectSyncSettings } from "@legalwork/types/workspace";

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
import type { FolderRole, RemoteFolder } from "./eigenwelt-drive.js";
import { isLimitedFolder, legalworkDriveRoot } from "./file-storage/disk-drive.js";
import { ApiError } from "./errors.js";
import { syncEventStream } from "./app-sync-events.js";
import { checkCondition, conflict, entry, type StorageAdapter } from "./file-storage/common.js";
import { readProjectDetails, setProjectSyncId, updateProjectDetails, updateProjectPersonalization, updateProjectRemote } from "./project-store.js";
import { projectSyncStore } from "./project-sync-store.js";
import {
  diffFields,
  noteProjectDetailsSaved,
  noteProjectPersonalizationSaved,
  noteProjectFoldersChanged,
  noteProjectFolderMoved,
  noteProjectRenamed,
  moveProjectToStorage,
  projectSyncOverview,
  projectSyncStatus,
  resolveProjectSync,
  runProjectSync,
  saveProjectSyncSettings,
  scheduleProjectSync,
  signOutOfFirmProjects,
  startProjectSyncTimer,
  stopProjectSync,
  type ProjectSyncPlatform,
} from "./project-sync.js";
import { ReviewStore } from "./reviews/storage.js";
import { createLocalProjectFolder, moveLocalProjectFolder, registerLocalProject } from "./routes/workspaces.js";
import { taskStore } from "./task-store.js";
import * as taskSync from "./task-sync.js";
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
});
beforeEach(() => {
  // These tests use a fake project platform. Record the handoff to task sync
  // without starting a real HTTP round after this fixture has been removed.
  const scheduled = spyOn(taskSync, "scheduleTaskSync").mockImplementation(() => {});
  cleanups.push(async () => { scheduled.mockRestore(); });
});

const ALL = { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true };

/**
 * The firm's platform, in memory: who sees which project, as the real access
 * rule has it (owner, listed members, or everyone for `org`), and each
 * project's documents with their sha256 as version.
 */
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
  // Legal storage's folders: a grant on a folder reaches what is in it.
  type Folder = { id: string; name: string; ownerUserId: string; parentId: string | null; access: "org" | "members"; members: { userId: string; role: FolderRole }[]; deleted: boolean; updatedAt: string; files: Map<string, { path: string; bytes: Buffer }> };
  const folders = new Map<string, Folder>();
  const userOf = (client: IntakeClient) => client.platformToken.replace(/^tok_/, "");
  const ranks: Record<FolderRole, number> = { viewer: 1, editor: 2, manager: 3 };
  const folderRank = (id: string | null | undefined, userId: string): number => {
    const folder = id ? folders.get(id) : undefined;
    if (!folder || folder.deleted) return 0;
    const own = folder.ownerUserId === userId ? 3 : Math.max(folder.access === "org" ? 2 : 0, ...folder.members.filter((member) => member.userId === userId).map((member) => ranks[member.role]));
    return Math.max(own, folderRank(folder.parentId, userId));
  };
  const visible = (stored: Stored, userId: string) =>
    !stored.deleted &&
    (stored.record.access === "org" || stored.record.ownerUserId === userId || stored.record.memberIds.includes(userId) || folderRank(stored.record.parentId, userId) > 0);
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
        record: { ...input, ownerUserId: userOf(client), createdAt: now, updatedAt: now },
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
        memberIds: patch.memberIds ?? stored.record.memberIds,
        parentId: patch.parentId === undefined ? stored.record.parentId : patch.parentId,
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
    drive: {
      listFolders: async (client, params) => {
        const userId = userOf(client);
        const since = params.updatedSince ?? "";
        const changed = [...folders.values()].filter((folder) => folder.updatedAt > since);
        const seen = (folder: Folder) => !folder.deleted && folderRank(folder.id, userId) > 0;
        // The folders above what this user sees, that they do not see themselves: by name only.
        const seenIds = new Set([...folders.values()].filter(seen).map((folder) => folder.id));
        const limited = new Map<string, { id: string; name: string; parentId: string | null }>();
        const above = [...[...folders.values()].filter(seen).map((folder) => folder.parentId), ...[...projects.values()].filter((stored) => visible(stored, userId)).map((stored) => stored.record.parentId)];
        for (let id of above) {
          for (let folder = id ? folders.get(id) : undefined; folder && !folder.deleted && !seenIds.has(folder.id) && !limited.has(folder.id); folder = id ? folders.get(id) : undefined) {
            limited.set(folder.id, { id: folder.id, name: folder.name, parentId: folder.parentId });
            id = folder.parentId;
          }
        }
        return {
          folders: changed.filter(seen).map((folder) => folderWire(folder, userId)),
          nextCursor: null,
          hidden: params.updatedSince ? changed.filter((folder) => !seen(folder)).map((folder) => folder.id) : [],
          limited: [...limited.values()],
        };
      },
      createFolder: async (client, input) => {
        const userId = userOf(client);
        if (input.parentId && folderRank(input.parentId, userId) < 2) throw new ApiError(403, "forbidden", "may not add to that folder");
        const folder: Folder = { ...input, ownerUserId: userId, access: "members", members: [], deleted: false, updatedAt: tick(), files: new Map() };
        folders.set(input.id, folder);
        return folderWire(folder, userId);
      },
      patchFolder: async (client, id, patch) => {
        const userId = userOf(client);
        const folder = folders.get(id);
        if (!folder || folderRank(id, userId) === 0) throw new ApiError(404, "intake_not_found", "no such folder");
        if (folderRank(id, userId) < 2) throw new ApiError(403, "forbidden", "read only");
        Object.assign(folder, { ...(patch.name ? { name: patch.name } : {}), ...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}), updatedAt: tick() });
        return folderWire(folder, userId);
      },
      deleteFolder: async (client, id) => {
        const folder = folders.get(id);
        if (!folder || folderRank(id, userOf(client)) < 2) throw new ApiError(404, "intake_not_found", "no such folder");
        Object.assign(folder, { deleted: true, updatedAt: tick() });
      },
    },
    storage: (client, projectId): StorageAdapter => {
      const folderId = projectId.startsWith("folder:") ? projectId.slice("folder:".length) : null;
      const files = () => {
        if (folderId === null) return lookup(client, projectId).files;
        const folder = folders.get(folderId);
        if (!folder || folderRank(folderId, userOf(client)) === 0) throw new ApiError(404, "intake_not_found", "no such folder");
        return folder.files;
      };
      const touch = () => {
        if (folderId !== null) {
          const folder = folders.get(folderId);
          if (folder) folder.updatedAt = tick();
          return;
        }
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
  /** Shares a folder as its owner would: everything in it counts as changed, as the data service does. */
  const shareFolder = (id: string, members: { userId: string; role: FolderRole }[]) => {
    const folder = folders.get(id);
    if (!folder) throw new Error("no such folder");
    folder.members = members;
    const touchInside = (parentId: string) => {
      for (const inside of folders.values()) if (inside.parentId === parentId) { inside.updatedAt = tick(); touchInside(inside.id); }
      for (const stored of projects.values()) if (stored.record.parentId === parentId) stored.record = { ...stored.record, updatedAt: tick() };
    };
    folder.updatedAt = tick();
    touchInside(id);
  };
  function folderWire(folder: Folder, userId: string): RemoteFolder {
    const rank = folderRank(folder.id, userId);
    return {
      id: folder.id, name: folder.name, ownerUserId: folder.ownerUserId, access: folder.access, orgRole: "editor", members: folder.members,
      permission: rank >= 3 ? "manager" : rank === 2 ? "editor" : "viewer",
      parentId: folder.parentId, updatedAt: folder.updatedAt,
    };
  }
  return { platform, projects, folders, shareFolder };
}

/** One member's computer: its own server config, runtime DB and projects folder. */
async function machine(userId: string, userName: string) {
  const dir = await mkdtemp(join(tmpdir(), `legalwork-${userId}-`));
  const config = {
    configPath: join(dir, "server.json"),
    workspaces: [],
    authorizedRoots: [],
    projectsDirectory: join(dir, "Projects"),
  } as unknown as ServerConfig;
  // Rounds use the fake platform explicitly. Own their background lifecycle
  // too, so pending writes and file watchers cannot escape this fixture.
  const stopSync = startProjectSyncTimer(config, 60_000, 60_000);
  cleanups.push(async () => { stopSync(); await rm(dir, { recursive: true, force: true }); });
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
    } finally { profile.mockRestore(); }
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
    const heard = async (config: ServerConfig) => {
      const window = new AbortController();
      const response = syncEventStream(config, window.signal);
      expect((await runProjectSync(config, { platform })).error).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 400));
      window.abort();
      return response.text();
    };
    expect(await heard(owner.config)).toContain('"projects":true');
    expect(await heard(member.config)).toContain('"projects":true');
    // Let the rounds settle (the member's first round confirms its copy), then nothing changes anywhere: rounds are quiet.
    await heard(owner.config); await heard(member.config);
    await new Promise((resolve) => setTimeout(resolve, 600));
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
    const owner = await machine("user_anna", "Anna");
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
    expect(tasks.listOutbox().filter((entry) => entry.taskId === task.id)).toEqual([]);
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
    expect(tasks.listOutbox().filter((entry) => entry.taskId === task.id)).toEqual([]);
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

  test("tasks of a local project stay on this computer; turning sync on sends them", async () => {
    const { platform } = fakeFirm();
    const owner = await machine("user_anna", "Anna");
    const akte = await localProject(owner.config, "Akte");
    const tasks = await taskStore(owner.config);
    const actor = { userId: "user_anna", name: "Anna", email: null };
    const task = tasks.createTask({ title: "Frist prüfen", projectId: akte.id }, actor);
    expect(tasks.listOutbox().filter((entry) => entry.taskId === task.id)).toEqual([]);

    await saveProjectSyncSettings(owner.config, akte, settings());
    expect(tasks.listOutbox().filter((entry) => entry.taskId === task.id).map((entry) => entry.op.kind)).toEqual(["create"]);

    // Taking tasks out of the scope keeps them here again.
    await runProjectSync(owner.config, { platform });
    expect(taskSync.scheduleTaskSync).toHaveBeenCalledWith(owner.config);
    await saveProjectSyncSettings(owner.config, akte, settings({ scope: { ...ALL, tasks: false } }));
    expect(tasks.getTask(task.id)?.sync.orgId).toBeNull();
    tasks.patchTask(task.id, { title: "Frist prüfen (lokal)" }, actor);
    expect(tasks.listOutbox().filter((entry) => entry.taskId === task.id)).toEqual([]);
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
    const owner = await machine("user_anna", "Anna");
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
    // That round, here with the fake firm, settles it: theirs keeps the name, this computer's version is kept beside it.
    await runProjectSync(owner.config, { platform });
    expect(await read(akte, "Notiz.txt")).toBe("Ben");
    const status = await projectSyncStatus(owner.config, akte);
    expect(status.conflicts).toHaveLength(1);
    expect(await read(akte, status.conflicts[0].copyPath)).toBe("Anna");
  });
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

test("Legal storage syncs with the firm: a shared folder brings what is in it, and its projects go where it is", async () => {
  const { platform, folders, shareFolder } = fakeFirm();
  const owner = await machine("user_anna", "Anna");
  const member = await machine("user_ben", "Ben");
  const annas = legalworkDriveRoot(owner.config), bens = legalworkDriveRoot(member.config);
  await mkdir(join(annas, "Clients", "Acme"), { recursive: true });
  await writeFile(join(annas, "Clients", "Acme", "engagement.txt"), "Engagement letter");
  const past = new Date(Date.now() - 60_000);
  await utimes(join(annas, "Clients", "Acme", "engagement.txt"), past, past);
  await runProjectSync(owner.config, { platform });
  const byName = (name: string) => [...folders.values()].find((folder) => folder.name === name);
  expect(byName("Acme")?.parentId).toBe(byName("Clients")?.id);
  expect(byName("Acme")?.files.get("engagement.txt")?.bytes.toString()).toBe("Engagement letter");

  // A new folder is its maker's alone.
  await runProjectSync(member.config, { platform });
  expect(await readdir(bens).catch(() => [])).toEqual([]);

  // Shared, it comes to Ben with what is in it, at the same place.
  shareFolder(byName("Clients")!.id, [{ userId: member.userId, role: "editor" }]);
  await runProjectSync(member.config, { platform });
  expect(await readFile(join(bens, "Clients", "Acme", "engagement.txt"), "utf8")).toBe("Engagement letter");

  // A project made in the folder is synced in it, and goes there on Ben's computer.
  const claim = (await registerLocalProject(owner.config, { folderPath: join(annas, "Clients", "Acme", "Claim"), name: "Claim", preset: "starter" })).workspace;
  await write(claim, "statement.txt", "Statement of claim");
  await runProjectSync(owner.config, { platform });
  await runProjectSync(owner.config, { platform });
  await runProjectSync(member.config, { platform });
  const [copy] = projectsOf(member.config);
  expect(workspaceContentPath(copy)).toBe(join(await realpath(bens), "Clients", "Acme", "Claim"));
  expect(await read(copy, "statement.txt")).toBe("Statement of claim");

  // Renamed on one computer, renamed on the other.
  await rename(join(bens, "Clients", "Acme"), join(bens, "Clients", "Acme GmbH"));
  await runProjectSync(member.config, { platform });
  await runProjectSync(owner.config, { platform });
  expect((await readdir(join(annas, "Clients"))).filter((name) => !name.startsWith("."))).toEqual(["Acme GmbH"]);
  // The projects in a folder move with it, on both computers.
  const registered = (config: ServerConfig, id: string) => workspaceContentPath(config.workspaces.find((workspace) => workspace.id === id)!);
  expect(registered(owner.config, claim.id)).toBe(join(await realpath(annas), "Clients", "Acme GmbH", "Claim"));
  expect(registered(member.config, copy.id)).toBe(join(await realpath(bens), "Clients", "Acme GmbH", "Claim"));

  // Access ended: Ben's copy of the folder goes to drive sync's trash, nothing is deleted.
  shareFolder(byName("Clients")!.id, []);
  await runProjectSync(member.config, { platform });
  expect(await readdir(bens)).toEqual([]);
});

test("Legal storage is the same tree for everyone: the folders above what is shared come by name only", async () => {
  const { platform, folders, shareFolder } = fakeFirm();
  const owner = await machine("user_anna", "Anna");
  const member = await machine("user_ben", "Ben");
  const annas = legalworkDriveRoot(owner.config), bens = legalworkDriveRoot(member.config);
  const own = async (folder: string) => (await readdir(folder)).filter((name) => !name.startsWith(".")).sort();
  await mkdir(join(annas, "Clients", "Acme", "Claims"), { recursive: true });
  await mkdir(join(annas, "Clients", "Beta"), { recursive: true });
  const past = new Date(Date.now() - 60_000);
  for (const [path, text] of [[join(annas, "Clients", "Acme", "engagement.txt"), "Engagement letter"], [join(annas, "Clients", "Acme", "Claims", "claim.txt"), "Statement of claim"]]) {
    await writeFile(path, text);
    await utimes(path, past, past);
  }
  const beta = (await registerLocalProject(owner.config, { folderPath: join(annas, "Clients", "Beta", "Dispute"), name: "Dispute", preset: "starter" })).workspace;
  await runProjectSync(owner.config, { platform });
  await runProjectSync(owner.config, { platform });
  const byName = (name: string) => [...folders.values()].find((folder) => folder.name === name && !folder.deleted);

  // A folder deep in, and a project in another, shared with Ben: each where it is at the firm, the folders above by name only.
  shareFolder(byName("Claims")!.id, [{ userId: member.userId, role: "editor" }]);
  await saveProjectSyncSettings(owner.config, beta, settings({ memberIds: [member.userId] }));
  await runProjectSync(owner.config, { platform });
  await runProjectSync(member.config, { platform });
  expect(await readFile(join(bens, "Clients", "Acme", "Claims", "claim.txt"), "utf8")).toBe("Statement of claim");
  expect(await own(join(bens, "Clients"))).toEqual(["Acme", "Beta"]);
  expect(await own(join(bens, "Clients", "Acme"))).toEqual(["Claims"]);
  expect(await isLimitedFolder(join(bens, "Clients"))).toBe(true);
  expect(await isLimitedFolder(join(bens, "Clients", "Acme"))).toBe(true);
  expect(await isLimitedFolder(join(bens, "Clients", "Acme", "Claims"))).toBe(false);
  // Shared folders say so on both computers, for the Files page; a folder above by name only does not.
  const sharedMark = async (folder: string) => JSON.parse(await readFile(join(folder, ".legalwork-folder.json"), "utf8")).shared === true;
  await runProjectSync(owner.config, { platform });
  expect(await sharedMark(join(bens, "Clients", "Acme", "Claims"))).toBe(true);
  expect(await sharedMark(join(annas, "Clients", "Acme", "Claims"))).toBe(true);
  expect(await sharedMark(join(bens, "Clients", "Acme"))).toBe(false);
  const [copy] = projectsOf(member.config);
  expect(workspaceContentPath(copy)).toBe(join(await realpath(bens), "Clients", "Beta", "Dispute"));

  // Nothing goes into a folder Ben sees by name only, and changed there, it goes back.
  await mkdir(join(bens, "Clients", "Mine"));
  await rename(join(bens, "Clients", "Acme"), join(bens, "Clients", "ACME"));
  await runProjectSync(member.config, { platform });
  expect(byName("Mine")).toBeUndefined();
  expect(byName("Acme")?.parentId).toBe(byName("Clients")?.id);
  expect(await own(join(bens, "Clients"))).toEqual(["Acme", "Beta", "Mine"]);
  expect(await readFile(join(bens, "Clients", "Acme", "Claims", "claim.txt"), "utf8")).toBe("Statement of claim");

  // What Ben adds in what is shared with him goes to Anna at the same path.
  await mkdir(join(bens, "Clients", "Acme", "Claims", "Drafts"));
  await runProjectSync(member.config, { platform });
  await runProjectSync(owner.config, { platform });
  expect(await own(join(annas, "Clients", "Acme", "Claims"))).toEqual(["Drafts", "claim.txt"]);

  // Shared from the top, the folders are Ben's to see, with their files.
  shareFolder(byName("Clients")!.id, [{ userId: member.userId, role: "viewer" }]);
  await runProjectSync(member.config, { platform });
  expect(await isLimitedFolder(join(bens, "Clients", "Acme"))).toBe(false);
  expect(await readFile(join(bens, "Clients", "Acme", "engagement.txt"), "utf8")).toBe("Engagement letter");

  // And taken away again: only the names above what stays shared remain, nothing is deleted.
  shareFolder(byName("Clients")!.id, []);
  await runProjectSync(member.config, { platform });
  expect(await isLimitedFolder(join(bens, "Clients", "Acme"))).toBe(true);
  expect(await own(join(bens, "Clients", "Acme"))).toEqual(["Claims"]);
  expect(await readFile(join(bens, "Clients", "Acme", "Claims", "claim.txt"), "utf8")).toBe("Statement of claim");
});

test("Sharing a project of Local projects moves it into Legal storage: its files go, its own data stays", async () => {
  const { platform, projects, folders } = fakeFirm();
  const owner = await machine("user_anna", "Anna");
  const drive = legalworkDriveRoot(owner.config);
  const akte = (await registerLocalProject(owner.config, { ...await createLocalProjectFolder(owner.config, "Akte"), name: "Akte", preset: "starter" })).workspace;
  await write(akte, "contract.txt", "Retained contract");
  expect((await projectSyncStatus(owner.config, akte)).localProject).toBe(true);
  await mkdir(join(drive, "Clients"), { recursive: true });
  await mkdir(join(drive, "Clients", "Akte"));
  await expect(moveProjectToStorage(owner.config, akte, "Clients")).rejects.toThrow("already there");
  await rm(join(drive, "Clients", "Akte"), { recursive: true });

  const status = await moveProjectToStorage(owner.config, akte, "Clients");
  expect(status.localProject).toBe(false);
  const moved = owner.config.workspaces.find((workspace) => workspace.id === akte.id)!;
  expect(moved.path).toBe(akte.path);
  expect(workspaceContentPath(moved)).toBe(join(await realpath(drive), "Clients", "Akte"));
  expect(await read(moved, "contract.txt")).toBe("Retained contract");

  // In Legal storage it is at the firm at once, yet its owner's alone: synced, not shared.
  await runProjectSync(owner.config, { platform });
  await runProjectSync(owner.config, { platform });
  expect((await projectSyncStatus(owner.config, moved)).storagePath).toBe("Clients/Akte");
  expect((await projectSyncOverview(owner.config)).shared).toEqual({ [akte.id]: false });

  // Shared there, it is at the firm in its folder.
  await saveProjectSyncSettings(owner.config, moved, settings({ access: "org" }));
  expect((await projectSyncOverview(owner.config)).shared).toEqual({ [akte.id]: true });
  await runProjectSync(owner.config, { platform });
  await runProjectSync(owner.config, { platform });
  const clients = [...folders.values()].find((folder) => folder.name === "Clients");
  expect([...projects.values()].map((stored) => [stored.record.name, stored.record.parentId])).toEqual([["Akte", clients?.id]]);
});
