import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { StorageAdapter } from "./file-storage/common.js";
import { cleanFolderName, legalworkDriveRoot, readFolderId, within, writeFolderId } from "./file-storage/disk-drive.js";
import type { RemoteFileIndex } from "./eigenwelt-project-storage.js";
import type { IntakeClient } from "./eigenwelt-intake.js";
import { createRemoteFolder, deleteRemoteFolder, listRemoteFolders, patchRemoteFolder, type LimitedFolder, type RemoteFolder } from "./eigenwelt-drive.js";
import { PROJECT_MAX_FILE_BYTES } from "./eigenwelt-projects.js";
import { ApiError } from "./errors.js";
import { syncExcluded, syncProjectFiles } from "./project-file-sync.js";
import type { DriveFolderState, ProjectSyncStore } from "./project-sync-store.js";
import { workspaceContentPath } from "./project-storage.js";
import { runtimeDbPath } from "./runtime-db.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * Legal storage at the firm. Every folder in it is a folder at the
 * firm's data service, known by the id in its `.legalwork-folder.json`, with
 * its own files; a project in it is a synced project placed in that folder
 * (project-sync.ts). A new folder is its maker's alone until it, or a folder
 * it is in, is shared: the data service decides who sees what, and every
 * computer keeps the folders its user sees, where they are at the firm.
 *
 * A round: read the folders changed at the firm and apply them here (new,
 * renamed, moved, no longer in view), then send what changed here (new,
 * renamed, moved, removed), then each folder's own files both ways.
 * Changed on both sides, the name and place here win.
 *
 * As in SharePoint, everyone has the same tree: what is shared with someone
 * sits at its path, and the folders above it that they do not see are there
 * by name only (limited access). Those are the firm's to name and place:
 * nothing goes into them from here, and changed here they go back.
 */
export type DrivePlatform = {
  listFolders: typeof listRemoteFolders;
  createFolder: typeof createRemoteFolder;
  patchFolder: typeof patchRemoteFolder;
  deleteFolder: typeof deleteRemoteFolder;
  storage: (client: IntakeClient, id: string, index: RemoteFileIndex) => StorageAdapter;
};

export const REAL_DRIVE: Omit<DrivePlatform, "storage"> = {
  listFolders: listRemoteFolders, createFolder: createRemoteFolder, patchFolder: patchRemoteFolder, deleteFolder: deleteRemoteFolder,
};

type LocalFolder = { id: string; path: string; name: string; parentId: string | null; depth: number };
/** A folder from the firm: one this user sees, or one above it by name only. */
type Incoming = Pick<RemoteFolder, "id" | "name" | "parentId" | "ownerUserId"> & { permission: DriveFolderState["permission"]; access?: RemoteFolder["access"]; members?: RemoteFolder["members"] };
/** Shared with anyone besides its owner: the whole firm, or someone named. */
const sharedOf = (folder: Incoming) => folder.access === "org" || (folder.members?.length ?? 0) > 0;
export type DriveSyncResult = { created: number; arrived: number; removed: number; files: number };

const exists = (path: string) => stat(path).then(() => true, () => false);
/** Whether a path is free for a folder to go to: nothing there, or the folder itself with its name cased otherwise. */
const freeFor = async (path: string, folder: string) => {
  const [there, it] = await Promise.all([stat(path).catch(() => null), stat(folder).catch(() => null)]);
  return !there || (it !== null && there.ino === it.ino && there.dev === it.dev);
};
const notFound = (error: unknown) => error instanceof ApiError && error.status === 404;
const refused = (error: unknown) => error instanceof ApiError && (error.status === 403 || error.status === 409);

/** Where this installation keeps drive sync's own state: each folder's sync files, and folders taken out of view. */
const stateDirectory = (config: ServerConfig) => join(dirname(runtimeDbPath(config)), "drive-sync");

/** The content folders of this computer's projects: no folder of Legal storage is in one. */
async function projectRoots(config: ServerConfig): Promise<string[]> {
  return Promise.all(config.workspaces.filter((workspace) => workspace.workspaceType === "local")
    .map((workspace) => realpath(workspaceContentPath(workspace)).catch(() => resolve(workspaceContentPath(workspace)))));
}

/**
 * Legal storage's folders here, each with its id; a folder without one, or a
 * copy of another's, gets an id of its own (unless only looked at).
 */
async function scanDrive(root: string, projects: string[], assign = true): Promise<Map<string, LocalFolder>> {
  const folders = new Map<string, LocalFolder>();
  const queue: { path: string; parentId: string | null; depth: number }[] = [{ path: root, parentId: null, depth: 0 }];
  for (let next = queue.shift(); next; next = queue.shift()) {
    for (const item of await readdir(next.path, { withFileTypes: true }).catch(() => [])) {
      if (!item.isDirectory() || item.name.startsWith(".") || syncExcluded(item.name)) continue;
      const path = join(next.path, item.name);
      // A project's folder and what is in it are the project's.
      if (projects.some((project) => within(project, path))) continue;
      let id = await readFolderId(path);
      if (!id || folders.has(id)) {
        if (!assign) {
          queue.push({ path, parentId: next.parentId, depth: next.depth + 1 });
          continue;
        }
        id = randomUUID();
        await writeFolderId(path, id);
      }
      folders.set(id, { id, path, name: item.name, parentId: next.parentId, depth: next.depth + 1 });
      queue.push({ path, parentId: id, depth: next.depth + 1 });
    }
  }
  return folders;
}

/** Moves a folder, on to another drive too. */
async function moveFolder(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EXDEV") throw error;
    await cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true });
  });
}

/** The folder a project is in, in Legal storage: null at its top, undefined outside it. */
export async function driveParentOf(config: ServerConfig, workspace: WorkspaceInfo): Promise<string | null | undefined> {
  const root = await realpath(legalworkDriveRoot(config)).catch(() => null);
  const content = await realpath(workspaceContentPath(workspace)).catch(() => resolve(workspaceContentPath(workspace)));
  if (!root || content === root || !within(root, content)) return undefined;
  const parent = dirname(content);
  return parent === root ? null : await readFolderId(parent) ?? undefined;
}

export async function runDriveSync(input: {
  config: ServerConfig; platform: DrivePlatform; client: IntakeClient; store: ProjectSyncStore;
  orgId: string; label: string;
  /** A folder moved here (renamed or moved, here or at the firm): the projects in it moved with it. */
  moved: (from: string, to: string) => Promise<void>;
}): Promise<DriveSyncResult> {
  const { config, platform, client, store, orgId, label, moved } = input;
  const result: DriveSyncResult = { created: 0, arrived: 0, removed: 0, files: 0 };
  await mkdir(legalworkDriveRoot(config), { recursive: true });
  const root = await realpath(legalworkDriveRoot(config));
  // Folders moved here since the last round (in Finder or File Explorer too): their projects go along first, so none is taken for a folder.
  for (const folder of [...(await scanDrive(root, await projectRoots(config), false)).values()].sort((left, right) => left.depth - right.depth)) {
    const stored = store.driveFolder(folder.id);
    if (stored && stored.localPath !== folder.path) await moved(stored.localPath, folder.path);
  }
  let local = await scanDrive(root, await projectRoots(config));
  const save = (folder: Incoming, localPath: string) => store.saveDriveFolder({
    folderId: folder.id, orgId, name: folder.name, parentId: folder.parentId, localPath, permission: folder.permission, ownerUserId: folder.ownerUserId,
  });
  /**
   * A folder placed here this round: what is in it goes into it. Its folder
   * is the one it is in here, so a folder whose own could not be placed is
   * never moved at the firm for that.
   */
  const placed = async (folder: Incoming, path: string) => {
    const parent = [...local.values()].find((other) => other.path === dirname(path));
    const parentId = parent?.id ?? null;
    local.set(folder.id, { id: folder.id, path, name: basename(path), parentId, depth: (parent?.depth ?? 0) + 1 });
    await writeFolderId(path, folder.id, { limited: folder.permission === "limited", shared: sharedOf(folder) });
    save({ ...folder, parentId }, path);
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  /** Out of this user's view: kept in drive sync's trash, never deleted. */
  const trash = (id: string, name: string) => join(stateDirectory(config), "trash", stamp, id, name);

  // --- From the firm ---------------------------------------------------------------
  const changed: RemoteFolder[] = [];
  const hidden = new Set<string>();
  let limited: LimitedFolder[] | undefined;
  let cursor: string | null = null, newest: string | null = null;
  const since = store.driveCursor(orgId);
  do {
    const page = await platform.listFolders(client, { updatedSince: since, cursor });
    changed.push(...page.folders);
    for (const id of page.hidden) hidden.add(id);
    if (page.limited) limited = page.limited;
    for (const folder of page.folders) if (newest === null || folder.updatedAt > newest) newest = folder.updatedAt;
    cursor = page.nextCursor;
  } while (cursor !== null);
  const limitedIds = new Set((limited ?? []).map((folder) => folder.id));
  /** Limited folders that were gone here and came back this round, with what is in them. */
  const restored = new Set<string>();

  // Parents first: a folder goes where its folder is here, or at the top when this user does not see that one.
  const placeOf = (parentId: string | null) => parentId === null ? root : local.get(parentId)?.path;
  const incoming: Incoming[] = [...(limited ?? []).map((folder) => ({ ...folder, permission: "limited" as const, ownerUserId: "" })), ...changed];
  for (let pending = incoming, progress = true; pending.length > 0 && progress;) {
    progress = false;
    const later: Incoming[] = [];
    for (const folder of pending) {
      const waits = folder.parentId !== null && !local.has(folder.parentId) && pending.some((other) => other.id === folder.parentId);
      if (waits) { later.push(folder); continue; }
      progress = true;
      const parentPath = placeOf(folder.parentId) ?? root;
      const stored = store.driveFolder(folder.id);
      const here = local.get(folder.id);
      const target = join(parentPath, cleanFolderName(folder.name) || "Folder");
      if (here) {
        // A limited folder's name and place are the firm's: changed here, they go back.
        const changedHere = folder.permission !== "limited" && stored !== null && stored.permission !== "limited" && (here.name !== stored.name || here.parentId !== stored.parentId);
        if (changedHere) {
          // Renamed or moved here meanwhile: that goes to the firm below; only the role, owner and sharing come back.
          store.saveDriveFolder({ ...stored, permission: folder.permission, ownerUserId: folder.ownerUserId });
          await writeFolderId(here.path, folder.id, { shared: sharedOf(folder) });
          continue;
        }
        // Renamed or moved at the firm: here too, unless a folder of that name is in the way.
        const moves = here.path !== target && await freeFor(target, here.path);
        if (moves) {
          await moveFolder(here.path, target);
          await moved(here.path, target);
        }
        const path = moves ? target : here.path;
        // Seen by name only now: its own files are no longer this user's.
        if (folder.permission === "limited" && stored && stored.permission !== "limited") {
          for (const item of await readdir(path, { withFileTypes: true }).catch(() => [])) {
            if (item.isFile() && !item.name.startsWith(".")) await moveFolder(join(path, item.name), trash(folder.id, item.name));
          }
          store.clearFileBase(folder.id);
        }
        await placed(folder, path);
      } else if (!stored || folder.permission === "limited") {
        // A folder of that name here without an id is taken as this one; one with another id stays apart.
        if (await exists(target)) {
          if (await readFolderId(target)) continue;
        } else await mkdir(target, { recursive: true });
        await placed(folder, target);
        if (stored) restored.add(folder.id);
        else result.arrived += 1;
      }
      // Removed here, but still at the firm: the push below removes it there, or brings it back.
    }
    pending = later;
  }
  if (newest !== null) store.setDriveCursor(orgId, new Date(Date.parse(newest) - 1).toISOString());

  // Limited folders above nothing in view any more go too, unless now in view themselves.
  if (limited) {
    const seen = new Set(changed.map((folder) => folder.id));
    for (const stored of store.driveFolders(orgId)) {
      if (stored.permission === "limited" && !limitedIds.has(stored.folderId) && !seen.has(stored.folderId)) hidden.add(stored.folderId);
    }
  }
  // Out of view now (access ended, or removed at the firm): kept in drive sync's trash, never deleted.
  for (const id of hidden) {
    // Seen by name only now: placed above.
    if (limitedIds.has(id)) continue;
    const stored = store.driveFolder(id);
    const here = local.get(id) ?? (stored && await exists(stored.localPath) ? { path: stored.localPath, name: stored.name } : undefined);
    if (here && await exists(here.path)) {
      await moveFolder(here.path, trash(id, here.name));
      result.removed += 1;
    }
    store.dropDriveFolder(id);
  }
  // Again, with the projects where they are now.
  local = await scanDrive(root, await projectRoots(config));

  // --- To the firm -------------------------------------------------------------------
  for (const folder of [...local.values()].sort((left, right) => left.depth - right.depth)) {
    const stored = store.driveFolder(folder.id);
    // Renamed or moved here (in Finder or File Explorer too): its projects go along before anything else.
    if (stored && stored.localPath !== folder.path) await moved(stored.localPath, folder.path);
    // A limited folder is the firm's: nothing of it goes there.
    if (stored?.permission === "limited") {
      if (stored.localPath !== folder.path) store.saveDriveFolder({ ...stored, localPath: folder.path });
      continue;
    }
    try {
      if (!stored) {
        // Its folder must be at the firm first, and not one this user sees by name only.
        const parent = folder.parentId === null ? null : store.driveFolder(folder.parentId);
        if (folder.parentId !== null && (!parent || parent.permission === "limited")) continue;
        save(await platform.createFolder(client, { id: folder.id, name: folder.name, parentId: folder.parentId }), folder.path);
        result.created += 1;
      } else if (stored.name !== folder.name || stored.parentId !== folder.parentId) {
        const updated = await platform.patchFolder(client, folder.id, {
          ...(stored.name !== folder.name ? { name: folder.name } : {}),
          ...(stored.parentId !== folder.parentId ? { parentId: folder.parentId } : {}),
        });
        if (updated) save(updated, folder.path);
      } else if (stored.localPath !== folder.path) store.saveDriveFolder({ ...stored, localPath: folder.path });
    } catch (error) {
      // Not this user's to change (a viewer's, or a folder they may not add to): the firm's stays as it is.
      if (!refused(error)) throw error;
      if (stored) store.saveDriveFolder({ ...stored, localPath: folder.path });
    }
  }
  /** Whether a folder was in a limited folder that was gone here: it went with that one, not on purpose. */
  const wentWithLimited = (stored: DriveFolderState) => {
    for (let parent = stored.parentId, depth = 0; parent !== null && depth < 64; depth++) {
      if (restored.has(parent)) return true;
      parent = store.driveFolder(parent)?.parentId ?? null;
    }
    return false;
  };
  // Removed here: removed at the firm, innermost first, while the folder holding it is still here.
  const gone = store.driveFolders(orgId).filter((stored) => !local.has(stored.folderId))
    .sort((left, right) => right.localPath.length - left.localPath.length);
  for (const stored of gone) {
    if (!await exists(dirname(stored.localPath))) continue;
    if (stored.permission === "viewer" || stored.permission === "limited" || wentWithLimited(stored)) {
      // Not this user's to remove: it comes back with the next whole listing.
      store.dropDriveFolder(stored.folderId);
      store.setDriveCursor(orgId, null);
      continue;
    }
    try {
      await platform.deleteFolder(client, stored.folderId);
    } catch (error) {
      if (!notFound(error) && !refused(error)) throw error;
    }
    store.dropDriveFolder(stored.folderId);
  }

  // --- Each folder's own files ---------------------------------------------------------
  for (const folder of local.values()) {
    const stored = store.driveFolder(folder.id);
    if (!stored || stored.permission === "limited") continue;
    const files = await syncProjectFiles({
      root: folder.path,
      shallow: true,
      stateRoot: join(stateDirectory(config), "folders", folder.id),
      remote: platform.storage(client, `folder:${folder.id}`, store.remoteIndex(folder.id)),
      base: store.fileBase(folder.id),
      includes: (path) => !path.includes("/"),
      reconcile: true,
      signal: client.signal,
      allowDeletions: false,
      label,
      maxFileBytes: PROJECT_MAX_FILE_BYTES,
    });
    result.files += files.uploaded + files.downloaded + files.removedLocal + files.removedRemote;
  }
  return result;
}

export type { DriveFolderState };
