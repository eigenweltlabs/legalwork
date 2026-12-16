import { randomUUID } from "node:crypto";
import { pauseFor, syncWork, syncWorkSignal } from "./sync-work.js";
import { copyFile, mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DmsFile } from "@legalwork/types/legal-storage";
import { portableFolderConnection } from "./project-schema.js";
import type { ProjectDetails, ProjectFolder, ProjectFolderAccessGap, ProjectFolderInput, ProjectFolderStatus, ProjectRemoteFolder } from "@legalwork/types/workspace";

import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { ApiError } from "./errors.js";
import { canonicalFilePath } from "./file-write-lock.js";
import { legalStorage } from "./legal-storage/client.js";
import { allowMirrorDeletions, mirrorHeldDeletions, mirrorPending, noteOpenedFolder, onMirrorReady, openedFolders, resolveMirror, setMirrorDemand, syncMirrors } from "./legal-storage/mirrors.js";
import { commitRegisteredEngineProjects } from "./project-engine-registration.js";
import { activeEngineProjects } from "./legalwork-runtime-config.js";
import { hashFile, syncExcluded } from "./project-file-sync.js";
import { moveFileAcrossVolumes } from "./project-storage-file-move.js";
import { copyCloudFolder, openCloudConnection } from "./file-storage/cloud-connections.js";
import { nativeDisplayPath } from "./file-storage/native-drive.js";
import { workspaceContentPath } from "./project-storage.js";
import { projectLinkedFolders, readProjectDetails, updateProjectFolders, updateProjectRemovedSharedFolders } from "./project-store.js";
import { projectSyncStore } from "./project-sync-store.js";
import { noteConnectionChanges } from "./project-connection-records.js";
import { syncProjectItemRecords } from "./project-item-records.js";
import { driveReference, folderMarker, hideFolderMarker, isSharedFolderRemote, locateSharedFolder, sameSharedFolder, sharedAddress, sharedFolderOf } from "./shared-folders.js";
import { folderLocation } from "./folder-location.js";
import { cloudPlace, cloudRoots } from "./cloud-folder.js";
import { relocateLocalProject } from "./routes/workspaces.js";
import { taskStore } from "./task-store.js";
import { connectedTaskOrgId } from "./tasks-api.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * A layout 2 project's folder connections on this computer
 * (docs/projects-and-legal-storage.md §3, §6). Each connection resolves to a
 * folder here: a local folder is itself, a Legal storage folder its mirror.
 * A folder of connected storage has none: the agent reaches it through the
 * connection. The main connection's folder is the project's content path, so
 * everything that works with a project's folder keeps working.
 */

/** Builds a cloud connection's reference, as linking a remote folder does (routes/project-folders.ts). */
export type CloudReference = (workspace: WorkspaceInfo, connectionId: string, path: string) => Promise<ProjectRemoteFolder>;
type Resolved = Pick<ProjectFolderStatus, "state" | "localPath" | "readOnly" | "error" | "heldDeletions" | "found" | "notConnected">;

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms).unref?.());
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

/**
 * A mirror as the firm says, asked at most every 30 s. Nothing waits on a
 * slow firm: what was last known answers at once while it is asked again,
 * and a first answer slower than 2 s is this computer's own knowledge.
 */
async function mirrorOf(config: ServerConfig, folderId: string) {
  const resolved = mirrors.get(config) ?? new Map<string, { at: number; mirror: Awaited<ReturnType<typeof resolveMirror>> }>();
  mirrors.set(config, resolved);
  const known = resolved.get(folderId);
  if (known && Date.now() - known.at < 30_000) return known.mirror;
  // Answered after the 2 s: it still goes on, as the server's work (sync-work.ts).
  const asked = syncWork(config, "Legal storage folder lookup", resolveMirror(config, folderId).then((mirror) => {
    resolved.set(folderId, { at: Date.now(), mirror });
    return mirror;
  }));
  if (known) {
    known.at = Date.now();
    void asked.catch(() => undefined);
    return known.mirror;
  }
  // Slower than 2 s: this computer's own knowledge. Answered sooner, nothing more is looked up.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((done) => { timer = setTimeout(done, 2_000); });
  return Promise.race([asked.finally(() => clearTimeout(timer)), late.then(() => resolveMirror(config, folderId, { offline: true }))]);
}

/** A connected storage folder: its connection and the folder's path there. */
const cloudRef = (remote: ProjectRemoteFolder) => ({ connectionId: remote.connectionId, path: remote.folder.path });

/**
 * Where this computer has a colleague's folder on a network drive or in a
 * sync app (`at`, surely that folder), or else a folder that may be it
 * (`maybe`, only offered), asked at most every 30 s.
 */
type Found = { at?: string; maybe?: string };
const drivesFound = new Map<string, { at: number; found: Found }>();
async function foundHere(remote: ProjectRemoteFolder): Promise<Found> {
  const reference = sharedFolderOf(remote);
  if (!reference) return {};
  const key = JSON.stringify(reference);
  const known = drivesFound.get(key);
  if (known && Date.now() - known.at < 30_000) return known.found;
  const found: Found = await locateSharedFolder(reference).catch(() => ({}));
  drivesFound.set(key, { at: Date.now(), found });
  return found;
}

async function resolveConnection(config: ServerConfig, folder: ProjectFolder): Promise<Resolved> {
  if (folder.kind === "local") return folder.path && await isDirectory(folder.path) ? { state: "ready", localPath: folder.path } : { state: "missing" };
  // A colleague's folder on a network drive or in a sync app opens where this computer has it, their drive's, never a mirror:
  // the folder chosen here, else at its place; one that may be it elsewhere is only offered.
  if (folder.kind === "cloud" && isSharedFolderRemote(folder.remote)) {
    const at = folder.path && await isDirectory(folder.path) ? folder.path : undefined;
    const found = at ? {} : await foundHere(folder.remote);
    const localPath = at ?? found.at;
    // Its marker arrives from a Mac, or from Windows through a sync app, as a plain file: out of sight here too.
    if (localPath) hideFolderMarker(localPath);
    return localPath ? { state: "ready", localPath } : { state: "missing", ...(found.maybe ? { found: found.maybe } : {}) };
  }
  // Connected storage stays where it is, reached through its connection: online, when this computer has that connection.
  if (folder.kind === "cloud" && folder.remote) {
    try {
      const connection = await openCloudConnection(config, folder.remote.connectionId);
      return { state: "online", ...(connection.readOnly ? { readOnly: true } : {}) };
    } catch (error) {
      // No connection here to open it through: no sync problem, a service to connect, or another account of it.
      if (error instanceof ApiError && error.code === "storage_other_account") return { state: "no-access", notConnected: "account" };
      if (error instanceof ApiError && (error.code === "storage_not_found" || error.code === "storage_disconnected")) return { state: "no-access", notConnected: "service" };
      return { state: "no-access", error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!folder.folderId) return { state: "ready" };
  const mirror = await mirrorOf(config, folder.folderId);
  const error = copyErrors.get(folder.id) ?? ("error" in mirror ? mirror.error : undefined);
  // A first round that failed is no sync under way: it says why.
  const state = copies.has(folder.id) ? "copying" : mirror.state === "syncing" && error ? "offline" : mirror.state;
  const held = mirrorHeldDeletions(config, folder.folderId);
  return { state, ...("localPath" in mirror ? { localPath: mirror.localPath, ...(mirror.readOnly ? { readOnly: true } : {}) } : {}), ...(error ? { error } : {}), ...(held ? { heldDeletions: held } : {}) };
}

/** Each connection's folder on this computer, for the engine's rules and the agent's reminder. */
export async function projectConnectionFolders(config: ServerConfig, workspace: WorkspaceInfo): Promise<(ProjectFolder & Resolved)[]> {
  const details = await layoutTwo(workspace);
  return Promise.all((details?.folders ?? []).map(async (folder) => ({ ...folder, ...await resolveConnection(config, folder) })));
}

/**
 * The project's content path follows its main connection: its folder here
 * once it is ready, else `<home>/files` (a cloud main folder, a mirror not
 * synced yet, a firm out of reach). That stand-in goes again while empty.
 */
export async function settleContentPath(config: ServerConfig, workspace: WorkspaceInfo): Promise<WorkspaceInfo> {
  const details = await layoutTwo(workspace);
  if (!details) return workspace;
  const main = details.folders?.[0];
  const resolved = main ? await resolveConnection(config, main) : null;
  const own = join(workspace.path, "files");
  const target = resolved?.state === "ready" && resolved.localPath ? resolved.localPath : own;
  if (target === own) await mkdir(own, { recursive: true });
  const settled = workspace.contentPath && resolve(workspace.contentPath) === resolve(target) ? workspace : await relocateLocalProject(config, workspace, target);
  // What was saved in the stand-in meanwhile goes into the main folder, then the stand-in goes.
  // A main folder that holds the project's own data (a folder once chosen as the project) has no stand-in: its `files` is the user's.
  if (target !== own && !within(target, own) && !resolved?.readOnly && !details.folders?.some((folder) => folder.path && resolve(folder.path) === resolve(own))) {
    await moveInto(own, target).catch((error: unknown) => console.warn("[project-folders] Files saved before the main folder was ready could not be moved there yet.", error instanceof Error ? error.message : error));
    await rmdir(own).catch(() => undefined);
  }
  return settled;
}

/** Moves a folder's files into another; a name taken there gets " (from this computer)". Empty folders left behind go. */
async function moveInto(source: string, target: string): Promise<void> {
  for (const item of await readdir(source, { withFileTypes: true }).catch(() => [])) {
    const from = join(source, item.name);
    if (item.isDirectory()) {
      await moveInto(from, join(target, item.name));
      await rmdir(from).catch(() => undefined);
    } else if (item.isFile()) {
      const extension = extname(item.name), stem = item.name.slice(0, item.name.length - extension.length);
      let to = join(target, item.name);
      for (let index = 1; await stat(to).then(() => true, () => false); index++) to = join(target, `${stem} (from this computer${index > 1 ? ` ${index}` : ""})${extension}`);
      await mkdir(target, { recursive: true });
      await moveFileAcrossVolumes(from, to);
    }
  }
}

/** Where each project's folders were last published to the engine. */
const published = new Map<string, string>();

/**
 * Whether a project's engine rules are published now: always, unless the
 * engine takes projects on demand and this one is not in use yet; it reads
 * its folders as they are then on its first use.
 */
const engineHas = (config: ServerConfig, workspace: WorkspaceInfo) => !config.engineProjectsOnDemand || activeEngineProjects(config).some((item) => item.id === workspace.id);

/** Mirrors come and go (synced first, access given or ended): each project's content path and engine rules follow. */
export async function settleProjects(config: ServerConfig): Promise<void> {
  mirrors.delete(config);
  for (const workspace of config.workspaces) {
    const folders = await projectConnectionFolders(config, workspace);
    if (!folders.length) continue;
    const paths = JSON.stringify(folders.map((folder) => [folder.localPath, folder.readOnly]));
    const settled = await settleContentPath(config, workspace);
    if (settled === workspace && published.has(workspace.id) && published.get(workspace.id) !== paths && engineHas(config, workspace)) await commitRegisteredEngineProjects(config, async () => undefined, workspace);
    published.set(workspace.id, paths);
  }
}

// A project whose main folder's mirror is now ready works in it at once, not from the next sync round.
onMirrorReady((config) => void syncWork(config, "Legal storage project folders", settleProjects(config)).catch((error: unknown) => console.warn("[legal-storage] Projects could not move into their folders.", error instanceof Error ? error.message : error)));

/** The Legal storage folders layout 2 projects on this computer connect: their mirrors are kept. */
export async function refreshMirrorDemand(config: ServerConfig): Promise<void> {
  const ids = new Set<string>(await openedFolders(config));
  for (const workspace of config.workspaces) {
    for (const folder of (await layoutTwo(workspace))?.folders ?? []) if (folder.kind === "legal-storage" && folder.folderId) ids.add(folder.folderId);
  }
  // Arranged again when it changed, after the mirrors stopped, or while a folder is out of reach.
  if (setMirrorDemand(config, [...ids])) mirrors.delete(config);
}

/**
 * A Legal storage file to open in its own app, as from a shared drive: its
 * folder is synced here like a project's (until two weeks after it was last
 * opened; one a project syncs already is used), so saving the file there
 * makes a new version. Resolves with the file there once the folder synced.
 */
export async function openLegalStorageFile(config: ServerConfig, file: DmsFile): Promise<{ localPath: string; readOnly: boolean }> {
  await noteOpenedFolder(config, file.folderId);
  await refreshMirrorDemand(config);
  await syncMirrors(config, [file.folderId]);
  const mirror = await resolveMirror(config, file.folderId);
  if (mirror.state !== "ready") throw new ApiError(503, "legal_storage_not_synced", "This folder is still syncing to this computer. Try again in a moment.");
  const localPath = join(mirror.localPath, file.name);
  if (!(await stat(localPath).then((info) => info.isFile(), () => false)))
    throw new ApiError(409, "legal_storage_file_not_here", "This file can't be synced to this computer. Open it in LegalWork instead.");
  return { localPath, readOnly: mirror.readOnly };
}

/** After any change of a project's connections: mirrors, content path, engine rules. */
export async function connectionsChanged(config: ServerConfig, workspace: WorkspaceInfo): Promise<WorkspaceInfo> {
  await refreshMirrorDemand(config);
  const settled = await settleContentPath(config, workspace);
  // The engine's folder rules are derived from the connections (legalwork-runtime-config.ts).
  if (settled === workspace && engineHas(config, workspace)) await commitRegisteredEngineProjects(config, async () => undefined, workspace);
  return settled;
}

async function requireLegalStorage(config: ServerConfig) {
  const storage = await legalStorage(config);
  if (!storage) throw new ApiError(409, "legal_storage_unavailable", "Sign in to your firm to use LegalStorage.");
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

/** A folder on this computer by its own name; the project's own files folder by the project's. */
function localName(workspace: WorkspaceInfo, path: string): string {
  return resolve(path) === resolve(workspace.path, "files") ? workspace.displayName?.trim() || workspace.name : basename(path);
}

export async function projectDriveReference(folder: ProjectFolder) {
  return folder.kind === "local" && folder.path ? driveReference(folder.path, folder.id, false).catch(() => undefined) : undefined;
}

/** A connection for what the user chose. */
export async function resolveFolderInput(config: ServerConfig, workspace: WorkspaceInfo, input: ProjectFolderInput, cloud?: CloudReference): Promise<ProjectFolder> {
  switch (input.kind) {
    case "local": {
      const path = await localFolder(workspace, input.path);
      // One on a network drive or in a sync app goes with the project, as where it is, like the other connections.
      const id = randomUUID();
      return { id, kind: "local", name: localName(workspace, path), path, shared: !input.private && Boolean(await driveReference(path, id, false).catch(() => undefined)) };
    }
    case "legal-storage": {
      const { folder } = await (await requireLegalStorage(config)).folder(input.folderId);
      return { id: randomUUID(), kind: "legal-storage", name: folder.name, folderId: folder.id, shared: !input.private };
    }
    case "legal-storage-new": {
      const folder = await (await requireLegalStorage(config)).createFolder({ parentId: input.parentId, name: input.name, unique: true });
      return { id: randomUUID(), kind: "legal-storage", name: folder.name, folderId: folder.id, shared: !input.private };
    }
    case "cloud": {
      if (!cloud) throw new ApiError(400, "project_folder_unavailable", "Cloud folders can't be connected here.");
      const remote = await cloud(workspace, input.connectionId, input.path);
      return { id: remote.id, kind: "cloud", name: remote.folder.name, remote, shared: !input.private && portableFolderConnection(remote.connectionId) };
    }
  }
}

const sameFolder = (a: ProjectFolder, b: ProjectFolder) => a.kind === b.kind && (a.kind === "local" ? a.path === b.path
  : a.kind === "legal-storage" ? a.folderId === b.folderId
  : a.remote?.connectionId === b.remote?.connectionId && (a.remote?.folder.id ? a.remote.folder.id === b.remote?.folder.id : a.remote?.folder.path === b.remote?.folder.path));

/** The project's own folder on this computer, `<home>/files`: a plain folder, as before connections. */
async function defaultConnection(workspace: WorkspaceInfo): Promise<ProjectFolder> {
  const own = join(workspace.path, "files");
  await mkdir(own, { recursive: true });
  return { id: randomUUID(), kind: "local", name: workspace.displayName?.trim() || workspace.name, path: await canonicalFilePath(own), shared: false };
}

/** A new project's connections: those chosen, or its own folder on this computer. */
export async function createProjectConnections(config: ServerConfig, workspace: WorkspaceInfo, inputs: ProjectFolderInput[], cloud?: CloudReference): Promise<WorkspaceInfo> {
  const folders: ProjectFolder[] = inputs.length ? [] : [await defaultConnection(workspace)];
  for (const input of inputs) {
    const folder = await resolveFolderInput(config, workspace, input, cloud);
    if (!folders.some((other) => sameFolder(other, folder))) folders.push(folder);
  }
  await updateProjectFolders(workspace.path, () => folders);
  return connectionsChanged(config, workspace);
}

/**
 * A change of the project's connections. Each connection it changes, adds or
 * takes off (`changed`) goes into its record (project-connection-records.ts);
 * what a colleague changes of the project's own stays on their computer.
 */
async function change(config: ServerConfig, workspace: WorkspaceInfo, update: (folders: ProjectFolder[]) => ProjectFolder[], changed: string[] = []): Promise<WorkspaceInfo> {
  const details = await layoutTwo(workspace);
  if (!details) throw new ApiError(409, "project_layout_legacy", "This project's folder is the project itself. Its folders can't be changed here.");
  // Noted first: a pass meanwhile leaves these connections in project.json as they are.
  await noteConnectionChanges(config, details.projectId, changed);
  await updateProjectFolders(workspace.path, update);
  // And again once project.json has the change: a pass that read the first note with the folders as they were forgets only that one.
  await noteConnectionChanges(config, details.projectId, changed);
  const settled = await connectionsChanged(config, workspace);
  if (changed.length) void syncProjectItemRecords(config, { workspaceId: workspace.id }).catch(() => undefined);
  return settled;
}

const isMember = async (config: ServerConfig, workspace: WorkspaceInfo) => (await projectSyncStore(config)).linkByWorkspace(workspace.id)?.role === "member";

export async function addConnection(config: ServerConfig, workspace: WorkspaceInfo, input: ProjectFolderInput, cloud?: CloudReference) {
  const folder = await resolveFolderInput(config, workspace, input, cloud);
  const known = (await layoutTwo(workspace))?.folders?.some((other) => sameFolder(other, folder));
  return change(config, workspace, (folders) => folders.some((other) => sameFolder(other, folder)) ? folders : [...folders, folder], known ? [] : [folder.id]);
}

/** Takes a shared folder off this computer only: the project keeps it, and the next pull does not bring it back. */
const removedHere = (workspace: WorkspaceInfo, id: string) => updateProjectRemovedSharedFolders(workspace.path, (ids) => [...ids, id]);

export async function removeConnection(config: ServerConfig, workspace: WorkspaceInfo, id: string) {
  const folder = (await layoutTwo(workspace))?.folders?.find((entry) => entry.id === id);
  if (!folder) throw notFound();
  const member = await isMember(config, workspace);
  if (member && folder.shared) await removedHere(workspace, id);
  return change(config, workspace, (folders) => folders.filter((entry) => entry.id !== id), member && folder.shared ? [] : [id]);
}

export async function moveConnection(config: ServerConfig,workspace: WorkspaceInfo,id:string,direction:"up"|"down") {
  const folders = (await layoutTwo(workspace))?.folders ?? [];
  const index = folders.findIndex(folder => folder.id===id);
  const target = direction==="up" ? index-1 : index+1;
  if (index<=0 || target<=0 || target>=folders.length) return workspace;
  const next = [...folders];
  next.splice(target,0,...next.splice(index,1));
  return change(config,workspace,()=>next,await isMember(config,workspace)?[]:next.map(folder=>folder.id));
}

export async function makeMain(config: ServerConfig, workspace: WorkspaceInfo, id: string) {
  const folders = (await layoutTwo(workspace))?.folders ?? [];
  const main = folders.find((folder) => folder.id === id);
  if (!main) throw notFound();
  const next = [main, ...folders.filter((folder) => folder.id !== id)];
  // The order is the project's: a colleague's is their own.
  return change(config, workspace, () => next, await isMember(config, workspace) ? [] : next.map((folder) => folder.id));
}

export async function setConnectionShared(config: ServerConfig, workspace: WorkspaceInfo, id: string, shared: boolean) {
  const folder = (await layoutTwo(workspace))?.folders?.find((entry) => entry.id === id);
  if (!folder) throw notFound();
  // A folder on a network drive or in a sync app is shared as where it is; one only here can't be.
  if (folder.kind === "local" && shared && !(folder.path && await driveReference(folder.path, id, false)))
    throw new ApiError(400, "project_folder_local", "A folder only on this computer can't be shared. Copy it into LegalStorage first.");
  if (folder.shared === shared) return workspace;
  if (shared && folder.kind === "cloud" && (!folder.remote || !portableFolderConnection(folder.remote.connectionId)))
    throw new ApiError(400, "project_folder_personal", "Choose a team connection to share this folder.");
  // A colleague who stops sharing one keeps it as their own, on this computer only; the owner's own goes on all their computers.
  const member = await isMember(config, workspace);
  if (member && !shared) await removedHere(workspace, id);
  return change(config, workspace, (folders) => folders.map((entry) => entry.id === id ? { ...entry, shared } : entry), member && !shared ? [] : [id]);
}

/**
 * A colleague's folder on a network drive or in a sync app, on this computer:
 * the folder the user chose or confirmed, kept here only. It must be that
 * folder: by where it is in the drive or the sync app, or by its marker
 * (shared-folders.ts), which a folder moved or renamed since still has.
 */
export async function chooseConnectionFolder(config: ServerConfig, workspace: WorkspaceInfo, id: string, input: string): Promise<WorkspaceInfo> {
  const folder = (await layoutTwo(workspace))?.folders?.find((entry) => entry.id === id);
  if (folder?.kind === "local") return moveLocalConnection(config, workspace, folder, input);
  const reference = folder?.kind === "cloud" ? sharedFolderOf(folder.remote) : undefined;
  if (!reference) throw notFound();
  const path = await canonicalFilePath(input.trim()).catch(() => "");
  if (!isAbsolute(path) || !(await isDirectory(path))) throw new ApiError(400, "project_folder_unavailable", "Choose an existing folder on this computer.");
  if (!sameSharedFolder(reference, await folderLocation(path)) && !(await folderMarker(path)).includes(id))
    throw new ApiError(400, "project_shared_folder_mismatch", `This is another folder. Choose ${sharedAddress(reference)} on this computer.`);
  return change(config, workspace, (folders) => folders.map((entry) => entry.id === id ? { ...entry, path } : entry));
}

/**
 * A folder of this computer's own that was moved or renamed: the connection
 * takes it where it is now, same id, and its name now. Shared, it must still be on a drive or
 * in a sync app, and colleagues get its new place (and it its marker).
 */
async function moveLocalConnection(config: ServerConfig, workspace: WorkspaceInfo, folder: ProjectFolder, input: string): Promise<WorkspaceInfo> {
  const path = await localFolder(workspace, input);
  const folders = (await layoutTwo(workspace))?.folders ?? [];
  if (folders.some((entry) => entry.id !== folder.id && entry.kind === "local" && entry.path === path))
    throw new ApiError(409, "project_folder_connected", "This folder is already connected to the project.");
  if (folder.shared && !await driveReference(path, folder.id, false))
    throw new ApiError(400, "project_folder_local", "A folder only on this computer can't be shared. Choose the folder on its drive or in its sync app, or stop sharing it first.");
  return change(config, workspace, (current) => current.map((entry) => entry.id === folder.id ? { ...entry, path, name: localName(workspace, path) } : entry), [folder.id]);
}

/** The user confirmed the many deletions a Legal storage folder's mirror held back: they go to the firm's trash now. */
export async function allowConnectionDeletions(config: ServerConfig, workspace: WorkspaceInfo, id: string): Promise<WorkspaceInfo> {
  const folder = (await layoutTwo(workspace))?.folders?.find((entry) => entry.id === id);
  if (!folder?.folderId) throw notFound();
  await allowMirrorDeletions(config, folder.folderId);
  return workspace;
}

/** Before a chat turn: the project's mirrors catch up, for at most 5 s, so a slow firm never holds up the chat. */
export async function syncBeforeTurn(config: ServerConfig, workspace: WorkspaceInfo): Promise<void> {
  await Promise.race([syncProjectMirrors(config, workspace).catch(() => undefined), pause(5_000)]);
}

/** Brings this computer's mirrors of the project's Legal storage folders up to date, now. */
export async function syncProjectMirrors(config: ServerConfig, workspace: WorkspaceInfo): Promise<void> {
  const folders = (await layoutTwo(workspace))?.folders ?? [];
  const ids = folders.flatMap((folder) => folder.kind === "legal-storage" && folder.folderId ? [folder.folderId] : []);
  if (ids.length) await syncMirrors(config, ids);
}

// --- Copy into Legal storage ------------------------------------------------------------

/**
 * Copies what the mirror lacks, by path, each file through a hidden
 * temporary one; a file already there with the same content is skipped,
 * one there with other content is left as it is and counted. Hidden and
 * temporary files stay behind.
 */
async function copyMissing(source: string, target: string): Promise<number> {
  let differing = 0;
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (syncExcluded(item.name)) continue;
    const from = join(source, item.name), to = join(target, item.name);
    if (item.isDirectory()) differing += await copyMissing(from, to);
    if (!item.isFile()) continue;
    if (await stat(to).then(() => true, () => false)) {
      if (await hashFile(to) !== await hashFile(from)) differing += 1;
      continue;
    }
    await mkdir(target, { recursive: true });
    const temporary = join(target, `.${item.name}.${randomUUID()}.copying`);
    try {
      await copyFile(from, temporary);
      await rename(temporary, to);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  return differing;
}

/** Copies that failed, by connection, and why: they wait for the user to copy again. */
const copyErrors = new Map<string, string>();
/** Runs of each copy that ended with something still on its way: a copy that never gets there stops after a few. */
const copyRuns = new Map<string, number>();
const COPY_RUNS = 5;

/**
 * The copy of a local or connected storage folder into the Legal storage
 * folder that replaced its connection: into the mirror, which uploads it. A
 * connected folder is read through its connection, once per run. The
 * connection keeps where it copies from until everything arrived at the
 * firm, so an interrupted copy resumes (`resumeCopies`); it is done only when
 * nothing was left over and the connection is still that folder.
 */
function runCopy(config: ServerConfig, workspace: WorkspaceInfo, folder: ProjectFolder, stopping: AbortSignal): Promise<void> {
  const running = copies.get(folder.id);
  if (running || !folder.folderId || (!folder.path && !folder.remote)) return running ?? Promise.resolve();
  const { folderId, path, remote } = folder;
  if (copyErrors.has(folder.id)) return Promise.resolve();
  const job = (async () => {
    let downloaded = false;
    // The server's run ended: the copy goes on at its next start (resumeCopies), from what it holds now, and this does not count as a try.
    for (let attempt = 0; attempt < 30 && !stopping.aborted; attempt++) {
      const mirror = await resolveMirror(config, folderId);
      if (mirror.state === "no-access" || mirror.state === "missing" || ("readOnly" in mirror && mirror.readOnly)) break;
      if ("localPath" in mirror) {
        await mkdir(mirror.localPath, { recursive: true });
        // From the folder on this computer each time; from connected storage once, then it waits for the upload.
        const differing = path ? await copyMissing(path, mirror.localPath) : downloaded || !remote ? 0 : await copyCloudFolder(config, cloudRef(remote), mirror.localPath);
        downloaded = true;
        await syncMirrors(config, [folderId]);
        if (differing === 0 && mirrorPending(config, folderId) === 0) {
          await updateProjectFolders(workspace.path, (folders) => folders.map((entry) =>
            entry.id === folder.id && entry.folderId === folderId && entry.path === path && entry.remote?.id === remote?.id ? { ...entry, path: undefined, remote: undefined } : entry));
          copyRuns.delete(folder.id);
          return;
        }
        if (differing > 0) {
          copyErrors.set(folder.id, `${differing} file(s) are already in LegalStorage with other content and were not copied. Compare them, then copy again.`);
          return;
        }
      }
      await pauseFor(2_000, stopping);
    }
    if (stopping.aborted) return;
    // Still on its way: the next rounds go on, a few times.
    const runs = (copyRuns.get(folder.id) ?? 0) + 1;
    copyRuns.set(folder.id, runs);
    if (runs >= COPY_RUNS) copyErrors.set(folder.id, "The copy did not finish: files kept changing, or LegalStorage could not take them. Copy again to retry.");
  })().catch((error: unknown) => {
    if (stopping.aborted) return;
    const runs = (copyRuns.get(folder.id) ?? 0) + 1;
    copyRuns.set(folder.id, runs);
    if (runs >= COPY_RUNS) copyErrors.set(folder.id, `The copy failed: ${error instanceof Error ? error.message : String(error)}`);
  }).finally(() => copies.delete(folder.id));
  copies.set(folder.id, job);
  return job;
}

/** One copy request per connection at a time: a second one waits, and then finds the folder made. */
const copyLocks = new Map<string, Promise<unknown>>();

/** Copies a local connection's folder into a new Legal storage folder, which takes its place (same id and position). The original stays as it is. */
export function copyToLegalStorage(config: ServerConfig, workspace: WorkspaceInfo, id: string, input: { parentId: string | null; name: string }): Promise<WorkspaceInfo> {
  const previous = copyLocks.get(id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const current = (await layoutTwo(workspace))?.folders?.find((folder) => folder.id === id);
    if (!current) throw notFound();
    // Copying already: once more, it copies only what is still missing.
    if (current.kind === "legal-storage" && (current.path || current.remote)) {
      copyErrors.delete(id);
      copyRuns.delete(id);
      copyNow(config, workspace, current);
      return workspace;
    }
    if (current.kind === "legal-storage" || (current.kind === "local" ? !current.path : !current.remote))
      throw new ApiError(400, "project_folder_not_copyable", "Only folders on this computer or in a cloud storage can be copied into LegalStorage.");
    const created = await (await requireLegalStorage(config)).createFolder({ parentId: input.parentId, name: input.name, unique: true });
    // While it copies, the connection keeps where it copies from: the folder here, or the connected storage folder.
    // Copying changes the storage location, preserving the connection’s sharing choice.
    const replaced: ProjectFolder = { id, kind: "legal-storage", name: created.name, folderId: created.id, ...(current.path ? { path: current.path } : {}), ...(current.remote ? { remote: current.remote } : {}), shared: current.shared };
    const settled = await change(config, workspace, (folders) => folders.map((folder) => folder.id === id ? replaced : folder), [id]);
    copyNow(config, settled, replaced);
    return settled;
  });
  copyLocks.set(id, next);
  void next.finally(() => { if (copyLocks.get(id) === next) copyLocks.delete(id); }).catch(() => undefined);
  return next;
}

/** Each round, unfinished copies go on (a restart's too); a failed one waits for the user to copy again. */
export async function resumeCopies(config: ServerConfig, signal?: AbortSignal): Promise<void> {
  for (const workspace of config.workspaces) {
    for (const folder of (await layoutTwo(workspace))?.folders ?? []) if (folder.kind === "legal-storage" && (folder.path || folder.remote)) copyNow(config, workspace, folder, signal);
  }
}

/** A copy of this server run (sync-work.ts): none once it ended. */
function copyNow(config: ServerConfig, workspace: WorkspaceInfo, folder: ProjectFolder, signal?: AbortSignal): void {
  const run = syncWorkSignal(config, signal);
  if (!run.aborted) void syncWork(config, "copy into Legal storage", runCopy(config, workspace, folder, run));
}

// --- Review documents between computers ------------------------------------------------

/** How a review names a document at the firm: the connection and the path inside its folder. */
export const PORTABLE_DOCUMENT_PREFIX = "lw-folder:";

/**
 * A review's documents are this computer's paths (relative ones in the main
 * folder). At the firm they are `lw-folder:<connectionId>/<path inside that
 * folder>`, so a colleague finds them in the same connection's folder on
 * their computer; one in no connection goes as it is, and a reference to a
 * folder a computer lacks stays as it is there (shown unavailable).
 */
export async function reviewDocumentPaths(config: ServerConfig, workspace: WorkspaceInfo): Promise<{ toFirm(json: string): string; fromFirm(json: string): string }> {
  // Each folder by its path as given and as the disk has it (a link such as /var → /private/var).
  const folders = await Promise.all((await projectConnectionFolders(config, workspace)).flatMap((folder) => folder.localPath ? [{ id: folder.id, root: resolve(folder.localPath) }] : [])
    .map(async (folder) => ({ ...folder, roots: [...new Set([folder.root, await canonicalFilePath(folder.root)])] })));
  const content = await canonicalFilePath(workspaceContentPath(workspace));
  const main = folders.find((folder) => folder.roots.includes(content));
  const toFirm = (path: string) => {
    if (path.startsWith(PORTABLE_DOCUMENT_PREFIX)) return path;
    const absolute = isAbsolute(path) ? resolve(path) : main ? join(main.root, path) : null;
    const found = absolute ? folders.flatMap((folder) => folder.roots.filter((root) => within(root, absolute)).map((root) => ({ id: folder.id, root })))
      .sort((a, b) => b.root.length - a.root.length)[0] : undefined;
    return found && absolute ? `${PORTABLE_DOCUMENT_PREFIX}${found.id}/${relative(found.root, absolute).split(sep).join("/")}` : path;
  };
  const fromFirm = (path: string) => {
    const match = new RegExp(`^${PORTABLE_DOCUMENT_PREFIX}([^/]+)/(.*)$`).exec(path);
    const folder = match && folders.find((entry) => entry.id === match[1]);
    if (!match || !folder) return path;
    return folder === main ? match[2] : join(folder.root, ...match[2].split("/"));
  };
  const documents = (json: string, change: (path: string) => string) => {
    try {
      const review: unknown = JSON.parse(json);
      if (!review || typeof review !== "object" || !("documents" in review) || !Array.isArray(review.documents)) return json;
      const changed = review.documents.map((document: unknown) => document && typeof document === "object" && "path" in document && typeof document.path === "string"
        ? { ...document, path: change(document.path) } : document);
      return JSON.stringify({ ...review, documents: changed });
    } catch {
      return json;
    }
  };
  return { toFirm: (json) => documents(json, toFirm), fromFirm: (json) => documents(json, fromFirm) };
}

// --- What the app sees ----------------------------------------------------------------

type Place = { location: string[]; storagePath?: string; service?: string };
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
  // A Google Drive or Microsoft folder's path carries each folder's identity: shown by their names.
  if (folder.kind === "cloud") return { location: nativeDisplayPath(folder.remote?.folder.path ?? "") };
  const path = resolve(folder.path ?? "");
  // The project's own folder in the app's data: just "On this computer".
  if (config.projectsDirectory && within(resolve(config.projectsDirectory), path)) return { location: [] };
  // In a folder a sync app syncs on its own, not in a drive of its own here (a tresor synced to a folder of its choice): where it is in that app.
  const synced = cloudPlace(path, (await cloudRoots().catch(() => [])).filter((root) => root.partial && root.path));
  if (synced) return { location: synced.path.split("/").filter(Boolean), service: synced.service };
  // Below the user's own folder, as people know it (the dev app runs with another HOME); elsewhere from the top of the drive.
  const userHome = process.env.LEGALWORK_PLUGIN_DISCOVERY_HOME?.trim() || homedir();
  const below = within(userHome, path) ? relative(userHome, path) : path;
  return { location: below.split(/[\\/]/).filter(Boolean) };
}

/** The project's folders as the app shows them; a legacy project's are derived from its folder, read-only. */
export async function projectFolderStatuses(config: ServerConfig, workspace: WorkspaceInfo): Promise<{ layout: 2 | "legacy"; folders: ProjectFolderStatus[] }> {
  const details = await readProjectDetails(workspace.path).catch((): ProjectDetails => ({ version: 1, revision: 0, fields: [] }));
  if (details.layout === 2) {
    const folders = await projectConnectionFolders(config, workspace);
    return { layout: 2, folders: await Promise.all(folders.map(async (folder) => ({
      ...folder, ...await placeOf(config, folder),
      ...(folder.kind === "local" && !folder.shared ? { deviceOnly: !await projectDriveReference(folder) } : {}),
    }))) };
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
    // One folder out of reach (deleted, no longer this user's to see) says nothing about the others.
    const access = await storage.access(folderId, asked).then((answer) => answer.access, () => []);
    const missing = access.filter((entry) => entry.role === null).map((entry) => entry.userId);
    if (missing.length) gaps.push({ folderConnectionId: folder.id, folderId, name: folder.name, userIds: missing });
  }
  return gaps;
}
