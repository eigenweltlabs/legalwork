import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectDetails, ProjectFolder, ProjectFolderAccessGap, ProjectFolderInput, ProjectFolderStatus, ProjectRemoteFolder } from "@legalwork/types/workspace";

import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { ApiError } from "./errors.js";
import { canonicalFilePath } from "./file-write-lock.js";
import { legalStorage } from "./legal-storage/client.js";
import { mirrorPending, resolveMirror, setMirrorDemand, syncMirrors } from "./legal-storage/mirrors.js";
import { commitRegisteredEngineProjects } from "./project-engine-registration.js";
import { syncExcluded } from "./project-file-sync.js";
import { workspaceContentPath } from "./project-storage.js";
import { projectLinkedFolders, readProjectDetails, updateProjectFolders, updateProjectRemovedSharedFolders } from "./project-store.js";
import { projectSyncStore } from "./project-sync-store.js";
import { noteProjectConnectionsChanged } from "./project-sync.js";
import { relocateLocalProject } from "./routes/workspaces.js";
import { taskStore } from "./task-store.js";
import { connectedTaskOrgId } from "./tasks-api.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * A layout 2 project's folder connections on this computer
 * (docs/projects-and-legal-storage.md §3, §6). Each connection resolves to a
 * folder here: a local folder is itself, a Legal storage folder its mirror.
 * The main connection's folder is the project's content path, so everything
 * that works with a project's folder keeps working.
 */

/** Builds a cloud connection's reference, as linking a remote folder does (routes/project-folders.ts). */
export type CloudReference = (workspace: WorkspaceInfo, connectionId: string, path: string) => Promise<ProjectRemoteFolder>;
type Resolved = { state: ProjectFolderStatus["state"]; localPath?: string; readOnly?: boolean };

const notFound = () => new ApiError(404, "project_folder_not_found", "This folder is no longer connected to the project.");
const isDirectory = (path: string) => stat(path).then((info) => info.isDirectory(), () => false);
const within = (root: string, path: string) => {
  const suffix = relative(root, path);
  return !suffix || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
};

export async function layoutTwo(workspace: WorkspaceInfo): Promise<ProjectDetails | null> {
  const details = await readProjectDetails(workspace.path).catch(() => null);
  return details?.layout === 2 ? details : null;
}

/** Copies into Legal storage still running, by connection. */
const copies = new Map<string, Promise<void>>();
/** Mirrors as last resolved: the agent's reminder asks on every tool call, the firm need not hear each time. */
const mirrors = new WeakMap<ServerConfig, Map<string, { at: number; mirror: Awaited<ReturnType<typeof resolveMirror>> }>>();

async function mirrorOf(config: ServerConfig, folderId: string) {
  const resolved = mirrors.get(config) ?? new Map<string, { at: number; mirror: Awaited<ReturnType<typeof resolveMirror>> }>();
  mirrors.set(config, resolved);
  const known = resolved.get(folderId);
  if (known && Date.now() - known.at < 30_000) return known.mirror;
  const mirror = await resolveMirror(config, folderId);
  resolved.set(folderId, { at: Date.now(), mirror });
  return mirror;
}

async function resolveConnection(config: ServerConfig, folder: ProjectFolder): Promise<Resolved> {
  if (folder.kind === "local") return folder.path && await isDirectory(folder.path) ? { state: "ready", localPath: folder.path } : { state: "missing" };
  // Cloud folders are read with the online storage tools until they get a mirror.
  if (folder.kind === "cloud" || !folder.folderId) return { state: "ready" };
  const mirror = await mirrorOf(config, folder.folderId);
  const state = copies.has(folder.id) || folder.path ? "copying" : mirror.state;
  return "localPath" in mirror ? { state, localPath: mirror.localPath, ...(mirror.readOnly ? { readOnly: true } : {}) } : { state };
}

/** Each connection's folder on this computer, for the engine's rules and the agent's reminder. */
export async function projectConnectionFolders(config: ServerConfig, workspace: WorkspaceInfo): Promise<(ProjectFolder & Resolved)[]> {
  const details = await layoutTwo(workspace);
  return Promise.all((details?.folders ?? []).map(async (folder) => ({ ...folder, ...await resolveConnection(config, folder) })));
}

/** The project's content path follows its main connection: its folder here, or `<home>/files` until it has one. */
export async function settleContentPath(config: ServerConfig, workspace: WorkspaceInfo): Promise<WorkspaceInfo> {
  const details = await layoutTwo(workspace);
  if (!details) return workspace;
  const main = details.folders?.[0];
  const target = (main && (await resolveConnection(config, main)).localPath) || join(workspace.path, "files");
  await mkdir(target, { recursive: true });
  if (workspace.contentPath && resolve(workspace.contentPath) === resolve(target)) return workspace;
  return relocateLocalProject(config, workspace, target);
}

/** Where each project's folders were last published to the engine. */
const published = new Map<string, string>();

/** Mirrors come and go (synced first, access given or ended): each project's content path and engine rules follow. */
export async function settleProjects(config: ServerConfig): Promise<void> {
  mirrors.delete(config);
  for (const workspace of config.workspaces) {
    const folders = await projectConnectionFolders(config, workspace);
    if (!folders.length) continue;
    const paths = JSON.stringify(folders.map((folder) => [folder.localPath, folder.readOnly]));
    const settled = await settleContentPath(config, workspace);
    if (settled === workspace && published.has(workspace.id) && published.get(workspace.id) !== paths) await commitRegisteredEngineProjects(config, async () => undefined, workspace);
    published.set(workspace.id, paths);
  }
}

/** What each server last asked to mirror: asked again only when it changes. */
const demands = new WeakMap<ServerConfig, string>();

/** The Legal storage folders layout 2 projects on this computer connect: their mirrors are kept. */
export async function refreshMirrorDemand(config: ServerConfig): Promise<void> {
  const ids = new Set<string>();
  for (const workspace of config.workspaces) {
    for (const folder of (await layoutTwo(workspace))?.folders ?? []) if (folder.kind === "legal-storage" && folder.folderId) ids.add(folder.folderId);
  }
  const demand = JSON.stringify([...ids].sort());
  if (demand === (demands.get(config) ?? "[]")) return;
  demands.set(config, demand);
  setMirrorDemand(config, [...ids]);
  mirrors.delete(config);
}

/** After any change of a project's connections: mirrors, content path, engine rules. */
export async function connectionsChanged(config: ServerConfig, workspace: WorkspaceInfo): Promise<WorkspaceInfo> {
  await refreshMirrorDemand(config);
  const settled = await settleContentPath(config, workspace);
  // The engine's folder rules are derived from the connections (legalwork-runtime-config.ts).
  if (settled === workspace) await commitRegisteredEngineProjects(config, async () => undefined, workspace);
  return settled;
}

async function requireLegalStorage(config: ServerConfig) {
  const storage = await legalStorage(config);
  if (!storage) throw new ApiError(409, "legal_storage_unavailable", "Sign in to your firm to use Legal storage.");
  return storage;
}

/** A local folder: an existing folder on this computer, outside the project's own data. */
async function localFolder(workspace: WorkspaceInfo, input: string): Promise<string> {
  const path = await canonicalFilePath(input.trim()).catch(() => "");
  if (!isAbsolute(path) || !(await isDirectory(path))) throw new ApiError(400, "project_folder_unavailable", "Choose an existing folder on this computer.");
  const home = await canonicalFilePath(workspace.path);
  const own = await canonicalFilePath(join(workspace.path, "files")).catch(() => join(home, "files"));
  if (path !== own && (within(home, path) || within(path, home)))
    throw new ApiError(400, "project_folder_overlaps", "This folder holds the project's own data. Choose another folder.");
  return path;
}

/** A connection for what the user chose. */
export async function resolveFolderInput(config: ServerConfig, workspace: WorkspaceInfo, input: ProjectFolderInput, cloud?: CloudReference): Promise<ProjectFolder> {
  switch (input.kind) {
    case "local": {
      const path = await localFolder(workspace, input.path);
      const name = resolve(path) === resolve(workspace.path, "files") ? workspace.displayName?.trim() || workspace.name : basename(path);
      return { id: randomUUID(), kind: "local", name, path, shared: false };
    }
    case "legal-storage": {
      const { folder } = await (await requireLegalStorage(config)).folder(input.folderId);
      return { id: randomUUID(), kind: "legal-storage", name: folder.name, folderId: folder.id, shared: true };
    }
    case "legal-storage-new": {
      const folder = await (await requireLegalStorage(config)).createFolder({ parentId: input.parentId, name: input.name, unique: true });
      return { id: randomUUID(), kind: "legal-storage", name: folder.name, folderId: folder.id, shared: true };
    }
    case "cloud": {
      if (!cloud) throw new ApiError(400, "project_folder_unavailable", "Cloud folders can't be connected here.");
      const remote = await cloud(workspace, input.connectionId, input.path);
      return { id: remote.id, kind: "cloud", name: remote.folder.name, remote, shared: true };
    }
  }
}

const sameFolder = (a: ProjectFolder, b: ProjectFolder) => a.kind === b.kind && (a.kind === "local" ? a.path === b.path
  : a.kind === "legal-storage" ? a.folderId === b.folderId
  : a.remote?.connectionId === b.remote?.connectionId && (a.remote?.folder.id ? a.remote.folder.id === b.remote?.folder.id : a.remote?.folder.path === b.remote?.folder.path));

/**
 * A new project's connections: those chosen, or the default — a new Legal
 * storage folder named after the project, private to its owner, when this
 * computer is signed in to a firm with Legal storage; else `<home>/files`.
 */
export async function createProjectConnections(config: ServerConfig, workspace: WorkspaceInfo, inputs: ProjectFolderInput[], cloud?: CloudReference): Promise<WorkspaceInfo> {
  const name = workspace.displayName?.trim() || workspace.name;
  const chosen = inputs.length ? inputs
    // Offline, the firm's Legal storage can't take it now: the project starts on this computer.
    : [await legalStorage(config).catch(() => null) ? { kind: "legal-storage-new" as const, parentId: null, name } : { kind: "local" as const, path: join(workspace.path, "files") }];
  const folders: ProjectFolder[] = [];
  for (const input of chosen) {
    const folder = await resolveFolderInput(config, workspace, input, cloud);
    if (!folders.some((other) => sameFolder(other, folder))) folders.push(folder);
  }
  await updateProjectFolders(workspace.path, () => folders);
  return connectionsChanged(config, workspace);
}

/** A change of the project's connections; the firm hears of it unless it stays on this computer (`here`). */
async function change(config: ServerConfig, workspace: WorkspaceInfo, update: (folders: ProjectFolder[]) => ProjectFolder[], here = false): Promise<WorkspaceInfo> {
  if (!await layoutTwo(workspace)) throw new ApiError(409, "project_layout_legacy", "This project's folder is the project itself. Its folders can't be changed here.");
  await updateProjectFolders(workspace.path, update);
  const settled = await connectionsChanged(config, workspace);
  if (!here) await noteProjectConnectionsChanged(config, workspace.id);
  return settled;
}

export async function addConnection(config: ServerConfig, workspace: WorkspaceInfo, input: ProjectFolderInput, cloud?: CloudReference) {
  const folder = await resolveFolderInput(config, workspace, input, cloud);
  return change(config, workspace, (folders) => folders.some((other) => sameFolder(other, folder)) ? folders : [...folders, folder]);
}

export async function removeConnection(config: ServerConfig, workspace: WorkspaceInfo, id: string) {
  const details = await layoutTwo(workspace);
  if (!details?.folders?.some((folder) => folder.id === id)) throw notFound();
  // A colleague takes a shared folder off only on this computer; the project keeps it.
  const member = (await projectSyncStore(config)).linkByWorkspace(workspace.id)?.role === "member";
  if (member && details.folders.find((folder) => folder.id === id)?.shared) await updateProjectRemovedSharedFolders(workspace.path, (ids) => [...ids, id]);
  return change(config, workspace, (folders) => folders.filter((folder) => folder.id !== id), member);
}

export async function makeMain(config: ServerConfig, workspace: WorkspaceInfo, id: string) {
  const main = (await layoutTwo(workspace))?.folders?.find((folder) => folder.id === id);
  if (!main) throw notFound();
  return change(config, workspace, (folders) => [main, ...folders.filter((folder) => folder.id !== id)]);
}

export async function setConnectionShared(config: ServerConfig, workspace: WorkspaceInfo, id: string, shared: boolean) {
  const folder = (await layoutTwo(workspace))?.folders?.find((entry) => entry.id === id);
  if (!folder) throw notFound();
  if (folder.kind === "local" && shared) throw new ApiError(400, "project_folder_local", "A folder on this computer can't be shared. Copy it into Legal storage first.");
  return change(config, workspace, (folders) => folders.map((entry) => entry.id === id ? { ...entry, shared } : entry));
}

/** Brings this computer's mirrors of the project's Legal storage folders up to date, now (before a chat turn). */
export async function syncProjectMirrors(config: ServerConfig, workspace: WorkspaceInfo): Promise<void> {
  const ids = ((await layoutTwo(workspace))?.folders ?? []).flatMap((folder) => folder.kind === "legal-storage" && folder.folderId ? [folder.folderId] : []);
  if (ids.length) await syncMirrors(config, ids);
}

// --- Copy into Legal storage ------------------------------------------------------------

/** Copies what the mirror lacks, by path; hidden and temporary files stay behind. */
async function copyMissing(source: string, target: string): Promise<void> {
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (syncExcluded(item.name)) continue;
    const from = join(source, item.name), to = join(target, item.name);
    if (item.isDirectory()) await copyMissing(from, to);
    else if (item.isFile() && !(await stat(to).then(() => true, () => false))) {
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
    }
  }
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms).unref?.());

/**
 * The copy of a local folder into the Legal storage folder that replaced its
 * connection: into the mirror, which uploads it. While it runs the connection
 * keeps the folder's path, so an interrupted copy resumes (`resumeCopies`).
 */
function runCopy(config: ServerConfig, workspace: WorkspaceInfo, folder: ProjectFolder): Promise<void> {
  const running = copies.get(folder.id);
  if (running || !folder.folderId || !folder.path) return running ?? Promise.resolve();
  const { folderId, path } = folder;
  const job = (async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const mirror = await resolveMirror(config, folderId);
      if (mirror.state === "no-access") return;
      if ("localPath" in mirror && !mirror.readOnly) {
        await mkdir(mirror.localPath, { recursive: true });
        await copyMissing(path, mirror.localPath);
        await syncMirrors(config, [folderId]);
        if (await mirrorPending(config, folderId) === 0) {
          await updateProjectFolders(workspace.path, (folders) => folders.map((entry) => entry.id === folder.id ? { ...entry, path: undefined } : entry));
          return;
        }
      }
      await pause(2_000);
    }
  })().catch((error: unknown) => console.warn("[project-folders] A folder could not be copied into Legal storage yet.", error instanceof Error ? error.message : error))
    .finally(() => copies.delete(folder.id));
  copies.set(folder.id, job);
  return job;
}

/** Copies a local connection's folder into a new Legal storage folder, which takes its place (same id and position). The original stays as it is. */
export async function copyToLegalStorage(config: ServerConfig, workspace: WorkspaceInfo, id: string, input: { parentId: string | null; name: string }) {
  const current = (await layoutTwo(workspace))?.folders?.find((folder) => folder.id === id);
  if (!current) throw notFound();
  // Copying already: once more, it copies only what is still missing.
  if (current.kind === "legal-storage" && current.path) {
    void runCopy(config, workspace, current);
    return workspace;
  }
  if (current.kind !== "local" || !current.path) throw new ApiError(400, "project_folder_not_local", "Only folders on this computer can be copied into Legal storage.");
  const created = await (await requireLegalStorage(config)).createFolder({ parentId: input.parentId, name: input.name, unique: true });
  const replaced: ProjectFolder = { id, kind: "legal-storage", name: created.name, folderId: created.id, path: current.path, shared: current.shared };
  const settled = await change(config, workspace, (folders) => folders.map((folder) => folder.id === id ? replaced : folder));
  void runCopy(config, settled, replaced);
  return settled;
}

/** Copies a restart interrupted go on. */
export async function resumeCopies(config: ServerConfig): Promise<void> {
  for (const workspace of config.workspaces) {
    for (const folder of (await layoutTwo(workspace))?.folders ?? []) if (folder.kind === "legal-storage" && folder.path) void runCopy(config, workspace, folder);
  }
}

// --- What the app sees ----------------------------------------------------------------

type Place = { location: string[]; storagePath?: string };
const places = new Map<string, { place: Place; at: number }>();

/**
 * A Legal storage folder's names from the top, and its path on the Files
 * page: names from the top, a top folder whose name another top folder the
 * user sees shares (not their own) with its id's first 8 characters, as
 * legal-storage/adapter.ts names it.
 */
async function legalStoragePlace(config: ServerConfig, folder: ProjectFolder): Promise<Place> {
  const id = folder.folderId ?? "";
  const known = places.get(id);
  if (known && Date.now() - known.at < 60_000) return known.place;
  try {
    const storage = await legalStorage(config);
    if (!storage) return { location: [folder.name] };
    const [info, top, userId] = await Promise.all([storage.folder(id), storage.list(null), readEigenweltConnection(config).then((connection) => connection.account?.userId ?? null)]);
    const chain = info.path.at(-1)?.id === id ? info.path : [...info.path, { id, name: info.folder.name, limited: false }];
    const first = top.folders.find((entry) => entry.id === chain[0]?.id);
    const same = top.folders.filter((entry) => entry.name.normalize("NFC").toLowerCase() === first?.name.normalize("NFC").toLowerCase());
    const own = first && first.permission !== "limited" && first.ownerUserId === userId;
    const segment = first && same.length > 1 && !own ? `${first.name} (${first.id.slice(0, 8)})` : chain[0]?.name ?? "";
    const place = { location: chain.map((crumb) => crumb.name), storagePath: [segment, ...chain.slice(1).map((crumb) => crumb.name)].join("/") };
    places.set(id, { place, at: Date.now() });
    return place;
  } catch {
    return { location: [folder.name] };
  }
}

async function placeOf(config: ServerConfig, folder: ProjectFolder): Promise<Place> {
  if (folder.kind === "legal-storage") return legalStoragePlace(config, folder);
  if (folder.kind === "cloud") return { location: (folder.remote?.folder.path ?? "").split("/").filter(Boolean) };
  // Below the user's own folder, as people know it; elsewhere from the top of the drive.
  const path = resolve(folder.path ?? "");
  const below = within(homedir(), path) ? relative(homedir(), path) : path;
  return { location: below.split(/[\\/]/).filter(Boolean) };
}

/** The project's folders as the app shows them; a legacy project's are derived from its folder, read-only. */
export async function projectFolderStatuses(config: ServerConfig, workspace: WorkspaceInfo): Promise<{ layout: 2 | "legacy"; folders: ProjectFolderStatus[] }> {
  const details = await readProjectDetails(workspace.path).catch((): ProjectDetails => ({ version: 1, revision: 0, fields: [] }));
  if (details.layout === 2) {
    const folders = await projectConnectionFolders(config, workspace);
    return { layout: 2, folders: await Promise.all(folders.map(async (folder) => ({ ...folder, ...await placeOf(config, folder) }))) };
  }
  const main = workspaceContentPath(workspace);
  const local = async (id: string, path: string, name: string): Promise<ProjectFolderStatus> => {
    const folder: ProjectFolder = { id, kind: "local", name, path, shared: false };
    return { ...folder, ...(await isDirectory(path) ? { state: "ready", localPath: path } : { state: "missing" }), ...await placeOf(config, folder) };
  };
  return { layout: "legacy", folders: [
    await local(workspace.id, main, within(workspace.path, main) ? workspace.displayName?.trim() || workspace.name : basename(main)),
    ...await Promise.all((details.localFolders ?? []).map((folder) => local(folder.id, folder.path, basename(folder.path)))),
    ...await Promise.all(projectLinkedFolders(details).map(async (remote): Promise<ProjectFolderStatus> => {
      const folder: ProjectFolder = { id: remote.id, kind: "cloud", name: remote.folder.name, remote, shared: true };
      return { ...folder, state: "ready", ...await placeOf(config, folder) };
    })),
  ] };
}

/**
 * Who of the project's people cannot open its shared Legal storage folders:
 * its members (or everyone in the firm), or `userIds` when the Share dialog
 * asks about people not saved yet.
 */
export async function projectAccessGaps(config: ServerConfig, workspace: WorkspaceInfo, userIds?: string[]): Promise<ProjectFolderAccessGap[]> {
  const shared = ((await layoutTwo(workspace))?.folders ?? []).filter((folder) => folder.kind === "legal-storage" && folder.shared && folder.folderId);
  const storage = shared.length ? await legalStorage(config) : null;
  if (!storage) return [];
  const connection = await readEigenweltConnection(config);
  const orgId = connectedTaskOrgId(connection);
  const link = (await projectSyncStore(config)).linkByWorkspace(workspace.id);
  const people = userIds ?? (!link ? [] : link.settings.access === "org"
    ? (await taskStore(config)).listMembers(orgId).map((member) => member.userId)
    : [link.ownerUserId, ...link.settings.memberIds].flatMap((id) => id ? [id] : []));
  const asked = [...new Set(people)].filter((id) => id !== connection.account?.userId);
  if (!asked.length) return [];
  const gaps: ProjectFolderAccessGap[] = [];
  for (const folder of shared) {
    const folderId = folder.folderId ?? "";
    const { access } = await storage.access(folderId, asked);
    const missing = access.filter((entry) => entry.role === null).map((entry) => entry.userId);
    if (missing.length) gaps.push({ folderConnectionId: folder.id, folderId, name: folder.name, userIds: missing });
  }
  return gaps;
}
