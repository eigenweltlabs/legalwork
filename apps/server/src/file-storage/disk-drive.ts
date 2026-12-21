import { createReadStream, type Stats } from "node:fs";
import { copyFile, cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FolderLink, StorageEntry, StorageFolder, StoragePage } from "@legalwork/types/file-storage";
import { folderLinkSchema } from "./schema.js";
import { FOLDER_MARKER, writeRecordMarker } from "../shared-folders.js";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import { ApiError } from "../errors.js";
import { moveDeviceFolders } from "../back-office/folder-directory.js";
import { projectReferenceDirectory } from "../back-office/project-references.js";
import { cloudRoots, isLegalStorageMount } from "../cloud-folder.js";
import { networkMounts } from "../folder-location.js";
import { workspaceContentPath } from "../project-storage.js";
import { openSqlite, runtimeDbPath, type SqliteHandle } from "../runtime-db.js";
import { isTimekeepingProject } from "../time-capture/profile.js";
import type { ServerConfig } from "../types.js";
import { conflict, ensureFileSize, pageEntries, receiveFile, type DownloadedFile, type FileData, type FileInfo, type StorageAdapter, type WriteCondition } from "./common.js";

/**
 * The drives on this computer, browsed like a DMS on the Files page: network
 * drives and sync apps' folders (SharePoint, Google Drive, Tresorit…).
 * Legal storage (`firm`) is the firm's DMS (legal-storage/adapter.ts), not a
 * folder here. A folder can name a Back Office client or matter (in
 * `.legalwork-folder.json`).
 */
export const LEGALWORK_DRIVE_ID = "firm";
const DISK_PREFIX = "disk:";


export type DiskLocation = { id: string; name: string; service: string; root: string };
export type RecordDirectory = { directoryId: string; records: Pick<Map<string, BackOfficeRecord>, "get"> } | null;

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const ids = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : typeof value === "string" && value ? [value] : [];
const version = (info: { mtimeMs: number; size: number }) => `${Math.trunc(info.mtimeMs)}-${info.size}`;
const missing = () => new ApiError(404, "storage_not_found", "File or folder not found. Refresh and try again.");
const holdsProject = () => new ApiError(409, "drive_folder_has_project", "This folder is or holds a project's files. Move or remove the project first.");
const within = (root: string, path: string) => {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};
const real = (path: string) => realpath(path).catch(() => resolve(path));
const isFolder = (path: string) => stat(path).then((info) => info.isDirectory(), () => false);

/**
 * In the drive, or in another folder of its sync app here that a link in the
 * drive leads to: Tresorit Drive shows a tresor synced to this computer as a
 * link to its sync folder, wherever that is.
 */
async function reachable(root: string, path: string, service: string | undefined): Promise<boolean> {
  if (isLegalStorageMount(path)) return false;
  if (within(root, path)) return true;
  if (!service) return false;
  const folders = await Promise.all((await cloudRoots().catch(() => [])).filter((cloud) => cloud.service === service).map((cloud) => real(cloud.root)));
  return folders.some((folder) => within(folder, path));
}

/**
 * A path in a drive. Tresorit Drive on a Mac shows a tresor synced to this
 * computer twice: its online folder, and beside it a link to its sync folder,
 * named like it with a space added. The link stands for the tresor: its files
 * are here already.
 */
async function inDrive(root: string, path: string, service: string | undefined): Promise<string> {
  const [top, ...rest] = path.split("/").filter(Boolean);
  if (!top) return root;
  const link = join(root, `${top} `);
  const synced = await lstat(link).then((info) => info.isSymbolicLink(), () => false)
    && await realpath(link).then((target) => reachable(root, target, service), () => false);
  return join(root, synced ? `${top} ` : top, ...rest);
}

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".eml": "message/rfc822", ".msg": "application/vnd.ms-outlook", ".zip": "application/zip",
};
export const contentTypeOf = (path: string) => CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

// --- Drives on this computer ----------------------------------------------------

let locations: { at: number; value: Promise<DiskLocation[]> } | null = null;
const NETWORK_DRIVE = "Network drive";

/** Network drives and sync apps' folders here. */
export function diskLocations(): Promise<DiskLocation[]> {
  if (!locations || Date.now() - locations.at > 30_000) locations = { at: Date.now(), value: findDiskLocations() };
  return locations.value;
}

async function findDiskLocations(): Promise<DiskLocation[]> {
  const found: DiskLocation[] = [];
  const add = async (root: string, name: string, service: string) => {
    if (!(await isFolder(root))) return;
    const path = await real(root);
    if (isLegalStorageMount(path)) return;
    if (!found.some((item) => item.root === path)) found.push({ id: `${DISK_PREFIX}${Buffer.from(path).toString("base64url")}`, name, service, root: path });
  };
  for (const mount of await networkMounts()) await add(mount.root, mount.service ?? mount.volume, mount.service ?? NETWORK_DRIVE);
  // Not a sync folder with only some of the service's folders (Tresorit's), nor a drive's address: it is listed by its letter.
  const clouds = (await cloudRoots()).filter((cloud) => !cloud.partial && !cloud.root.startsWith("\\\\"));
  for (const cloud of clouds) await add(cloud.root, clouds.filter((item) => item.service === cloud.service).length > 1 ? `${cloud.service} (${basename(cloud.root)})` : cloud.service, cloud.service);
  return found;
}

/** The drive an id names, found here now. */
export async function driveLocation(id: string): Promise<DiskLocation | null> {
  return id.startsWith(DISK_PREFIX) ? (await diskLocations()).find((item) => item.id === id) ?? null : null;
}

// --- Projects and records ---------------------------------------------------------

const localProjects = (config: ServerConfig) => config.workspaces
  .filter((workspace) => workspace.workspaceType === "local" && workspace.preset !== "wiki" && workspace.preset !== "main-assistant" && !isTimekeepingProject(workspace));
const projectRoots = (config: ServerConfig) => Promise.all(localProjects(config).map((workspace) => real(workspaceContentPath(workspace))));

/** The firm's Back Office clients and matters, to name the records folders link to. */
export async function recordDirectory(config: ServerConfig): Promise<RecordDirectory> {
  const found = await projectReferenceDirectory(config).catch(() => null);
  return found ? { directoryId: found.directoryId, records: { get: (id: string) => found.records([id])[0] } } : null;
}

const recordName = (records: RecordDirectory, id: string) => text(records?.records.get(id)?.values.name);

function recordDetails(records: RecordDirectory, matterIds: string[], clientIds: string[]): StorageEntry["details"] {
  const matter = matterIds.map((id) => records?.records.get(id)).find(Boolean);
  const clients = matter ? ids(matter.values.clients) : clientIds;
  const details = {
    ...(matter ? { matter: text(matter.values.fileNumber) || text(matter.values.name) } : {}),
    ...(clients.length ? { client: clients.map((id) => recordName(records, id)).filter(Boolean).join(", ") } : {}),
    ...(matter && text(matter.values.practiceArea) ? { practiceArea: text(matter.values.practiceArea) } : {}),
  };
  return Object.values(details).some(Boolean) ? details : undefined;
}

/** A folder's record as the Files page shows it: a badge with its name, and its client and matter columns. */
export function linkedRecord(records: RecordDirectory, link: FolderLink | null): Pick<StorageEntry, "link" | "details"> {
  if (!link) return {};
  const name = recordName(records, link.recordId);
  const details = recordDetails(records, link.objectId === "matters" ? [link.recordId] : [], link.objectId === "clients" ? [link.recordId] : []);
  return { ...(name ? { link: { ...link, name } } : {}), ...(details ? { details } : {}) };
}

// --- Folder links -------------------------------------------------------------------

/** What LegalWork keeps in a folder: the client or matter it names. */
const markerSchema = z.object({ version: z.literal(1), record: folderLinkSchema.optional() });

async function readFolderLink(folder: string): Promise<FolderLink | null> {
  const parsed = markerSchema.safeParse(await readFile(join(folder, FOLDER_MARKER), "utf8").then(JSON.parse, () => null));
  return parsed.success ? parsed.data.record ?? null : null;
}

export async function writeFolderLink(config: ServerConfig, folder: string, link: FolderLink | null): Promise<void> {
  await writeRecordMarker(folder, link);
  await noteFolderLink(config, folder, link);
}

/**
 * The folders on drives here that name a client or matter, as this computer
 * linked them or saw them in a listing (runtime.sqlite): found again for a new
 * project of that record without searching the drives.
 */
const linkIndexes = new Map<string, Promise<SqliteHandle>>();
function linkIndex(config: ServerConfig): Promise<SqliteHandle> {
  const path = runtimeDbPath(config);
  let index = linkIndexes.get(path);
  if (!index) {
    index = mkdir(dirname(path), { recursive: true }).then(() => openSqlite(path)).then((db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS drive_folder_links (folder TEXT PRIMARY KEY, directory_id TEXT NOT NULL, object_id TEXT NOT NULL, record_id TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS drive_folder_links_record ON drive_folder_links (directory_id, object_id, record_id);`);
      return db;
    });
    index.catch(() => linkIndexes.delete(path));
    linkIndexes.set(path, index);
  }
  return index;
}

/** Kept in the index, or taken out of it; the folder's link file is what counts, so a failure here is no failure. */
async function noteFolderLink(config: ServerConfig, folder: string, link: FolderLink | null): Promise<void> {
  try {
    const db = await linkIndex(config);
    if (!link) db.run("DELETE FROM drive_folder_links WHERE folder = ?", [folder]);
    else db.run(`INSERT INTO drive_folder_links VALUES (?, ?, ?, ?) ON CONFLICT(folder) DO UPDATE SET directory_id = excluded.directory_id, object_id = excluded.object_id, record_id = excluded.record_id
      WHERE directory_id <> excluded.directory_id OR object_id <> excluded.object_id OR record_id <> excluded.record_id`, [folder, link.directoryId, link.objectId, link.recordId]);
  } catch {
    // The index is only a way to find folders again.
  }
}

/** The folders here known to name the record whose link file still names it; the others leave the index. */
export async function recordDriveFolders(config: ServerConfig, record: FolderLink): Promise<string[]> {
  const rows = (await linkIndex(config)).all("SELECT folder FROM drive_folder_links WHERE directory_id = ? AND object_id = ? AND record_id = ? ORDER BY folder LIMIT 100",
    [record.directoryId, record.objectId, record.recordId]);
  const found: string[] = [];
  for (const folder of rows.map((row) => String(row.folder))) {
    const link = await readFolderLink(folder);
    if (link?.directoryId === record.directoryId && link.objectId === record.objectId && link.recordId === record.recordId) found.push(folder);
    else await noteFolderLink(config, folder, link);
  }
  return found;
}

/** The nearest matter and the nearest client the folder or the folders above it name: a project there gets both. */
export async function folderRecords(folder: string): Promise<{ matter?: FolderLink; client?: FolderLink }> {
  const found: { matter?: FolderLink; client?: FolderLink } = {};
  for (let current = resolve(folder), depth = 0; depth < 64 && !(found.matter && found.client); current = dirname(current), depth++) {
    const link = await readFolderLink(current);
    if (link?.objectId === "matters") found.matter ??= link;
    if (link?.objectId === "clients") found.client ??= link;
    if (dirname(current) === current) break;
  }
  return found;
}

/** A folder on a drive here by its path there, for folder links. */
export async function driveFolder(storageId: string, path: string): Promise<string> {
  const drive = await driveLocation(storageId);
  return folderInside(drive?.root, path, drive?.service);
}

/** A folder in a drive's folder here (a found drive's or a drive connection's), never outside it or its sync app's folders. */
export async function folderInside(root: string | null | undefined, path: string, service?: string): Promise<string> {
  if (!root) throw new ApiError(404, "storage_not_found", "This drive is not available on this computer.");
  const folder = await real(await inDrive(root, path, service));
  if (!(await reachable(root, folder, service)) || !(await isFolder(folder))) throw missing();
  return folder;
}

// --- The drive --------------------------------------------------------------------

/**
 * A sync app's online-only file (macOS File Provider, Windows placeholders):
 * nothing of it is on this computer, and reading it failed because the app
 * that fetches it is not running or offline. Named by that app (the drive's
 * service) where known. Other failures keep their cause.
 */
export function readFailure(path: string, info: Pick<Stats, "size" | "blocks">, error: unknown, service?: string): unknown {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  if (error instanceof ApiError || info.size === 0 || info.blocks !== 0 || ["ENOENT", "EACCES", "EPERM"].includes(code)) return error;
  const app = service && service !== NETWORK_DRIVE ? service : null;
  return new ApiError(409, "storage_file_online_only", app
    ? `“${basename(path)}” is only online in ${app} and not on this computer yet. Start ${app}, or make the file available offline in ${app}, then try again.`
    : `“${basename(path)}” is only online and not on this computer yet. Start the app that syncs this folder, or make the file available offline there, then try again.`);
}

export function diskDriveAdapter(config: ServerConfig, drive: string, service?: string): StorageAdapter {
  const driveRoot = () => realpath(drive).catch(() => {
    throw new ApiError(404, "storage_not_found", "This folder is not available on this computer. Reconnect its drive or check the folder.");
  });

  /** The file or folder on disk, never outside its drive (links included) or its sync app's folders. */
  async function onDisk(path: string): Promise<string> {
    const root = await driveRoot();
    const local = await inDrive(root, path, service);
    const existing = await realpath(local).catch(() => realpath(dirname(local)).catch(() => root));
    if (!(await reachable(root, existing, service))) throw new ApiError(403, "storage_outside_drive", "This file is outside the drive.");
    return local;
  }

  async function list(path: string, cursor?: string): Promise<StoragePage> {
    const records = await recordDirectory(config);
    const directoryPath = await onDisk(path);
    const root = await driveRoot();
    const names = await readdir(directoryPath, { withFileTypes: true }).catch(() => { throw missing(); });
    const here = await real(directoryPath);
    const listed = new Set(names.map((item) => item.name));
    const entries = (await Promise.all(names
      // What sync apps, Windows, macOS and Office leave beside documents (a folder's icon: desktop.ini, "Icon\r"), and LegalWork's own notes, are not documents.
      .filter((item) => !item.name.startsWith(".") && !item.name.startsWith("~$") && !["desktop.ini", "icon\r"].includes(item.name.toLowerCase()) && (item.isFile() || item.isDirectory() || item.isSymbolicLink()))
      .map(async (item): Promise<StorageEntry | null> => {
        const local = join(directoryPath, item.name);
        if (item.isDirectory() && /^legal/i.test(item.name) && isLegalStorageMount(join(here, item.name))) return null;
        // A link shows as what it leads to, when that is where the drive may go (a synced tresor in Tresorit Drive).
        const target = item.isSymbolicLink() ? await realpath(local).catch(() => null) : null;
        if (item.isSymbolicLink() && !(target && await reachable(root, target, service))) return null;
        // A tresor synced here shows once: as its link, by the tresor's name, and where its files are (Finder opens its sync folder).
        if (!path && !item.isSymbolicLink() && listed.has(`${item.name} `) && await inDrive(root, item.name, service) !== local) return null;
        const name = !path && target && item.name.endsWith(" ") ? item.name.slice(0, -1) : item.name;
        const info = await stat(local);
        const entryPath = path ? `${path}/${name}` : name;
        const localPath = target ?? join(here, item.name);
        if (info.isFile()) return { path: entryPath, name, kind: "file", size: info.size, modifiedAt: info.mtime.toISOString(), version: version(info), localPath };
        if (!info.isDirectory()) return null;
        const link = await readFolderLink(local);
        if (link) await noteFolderLink(config, localPath, link);
        return { path: entryPath, name, kind: "folder", size: null, modifiedAt: info.mtime.toISOString(), localPath, ...linkedRecord(records, link) };
      }))).filter((entry): entry is StorageEntry => entry !== null);
    const inherited = await folderRecords(here);
    const { link } = linkedRecord(records, await readFolderLink(here));
    const info: StorageFolder = {
      localPath: here,
      ...(link ? { link } : {}),
      records: {
        ...(inherited.matter ? { matter: { ...inherited.matter, name: recordName(records, inherited.matter.recordId) } } : {}),
        ...(inherited.client ? { client: { ...inherited.client, name: recordName(records, inherited.client.recordId) } } : {}),
      },
    };
    return { ...pageEntries(entries, cursor), folder: info };
  }

  /** A folder that is or holds a project's files stays where it is: the project's registration names it. */
  async function keepProjects(local: string) {
    const path = await real(local);
    if ((await projectRoots(config)).some((root) => within(path, root))) throw holdsProject();
  }

  async function writeTo(path: string, condition: WriteCondition, write: (temporary: string) => Promise<void>) {
    const local = await onDisk(path);
    const current = await stat(local).catch(() => null);
    if (current?.isDirectory()) conflict();
    if (current && (condition.createOnly || (condition.version !== undefined && condition.version !== version(current)))) conflict();
    if (!current && condition.version) conflict();
    await mkdir(dirname(local), { recursive: true });
    const temporary = join(dirname(local), `.legalwork-${randomUUID()}.tmp`);
    try {
      await write(temporary);
      await rename(temporary, local);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async function fileOnDisk(path: string) {
    const local = await onDisk(path);
    const info = await stat(local).catch(() => null);
    if (!info?.isFile()) throw missing();
    return { local, info };
  }

  return {
    list,
    async stat(path): Promise<FileInfo | null> {
      const info = await stat(await onDisk(path)).catch(() => null);
      return info?.isFile() ? { size: info.size, version: version(info), contentType: contentTypeOf(path) } : null;
    },
    async read(path): Promise<FileData> {
      const { local, info } = await fileOnDisk(path);
      ensureFileSize(info.size);
      const data = await readFile(local).catch((error: unknown) => { throw readFailure(path, info, error, service); });
      return { data, size: info.size, version: version(info), contentType: contentTypeOf(path) };
    },
    async download(path, destination): Promise<DownloadedFile> {
      const { local, info } = await fileOnDisk(path);
      const received = await receiveFile(createReadStream(local), destination).catch((error: unknown) => { throw readFailure(path, info, error, service); });
      return { ...received, version: version(info), contentType: contentTypeOf(path) };
    },
    async write(path, data, _contentType, condition) {
      await writeTo(path, condition, (temporary) => writeFile(temporary, data, { flag: "wx" }));
    },
    async upload(path, source, _contentType, condition) {
      await writeTo(path, condition, (temporary) => copyFile(source, temporary));
    },
    async mkdir(path) {
      const local = await onDisk(path);
      if (await stat(local).then(() => true, () => false)) conflict();
      await mkdir(local);
    },
    async rename(path, destination) {
      const from = await onDisk(path), to = await onDisk(destination);
      const folder = (await stat(from).catch(() => null))?.isDirectory();
      if (folder) await keepProjects(from);
      if (await stat(to).then(() => true, () => false)) conflict();
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
        // Another drive (a network share, say): copy, then remove the original.
        if (error.code !== "EXDEV") throw error;
        await cp(from, to, { recursive: true, errorOnExist: true, force: false });
        await rm(from, { recursive: true });
      });
      if (folder) {
        const directory = await projectReferenceDirectory(config).catch(() => null);
        if (directory) await moveDeviceFolders(directory.store, from, to);
      }
    },
    async deleteFile(path, condition) {
      const { local, info } = await fileOnDisk(path);
      if (condition?.version && condition.version !== version(info)) conflict();
      await rm(local);
    },
    async deleteFolder(path, recursive) {
      if (!path) throw new ApiError(400, "drive_root", "A drive itself can't be deleted. Delete the folders in it instead.");
      const local = await onDisk(path);
      if (!(await stat(local).catch(() => null))?.isDirectory()) throw missing();
      await keepProjects(local);
      if (recursive) await rm(local, { recursive: true });
      else await rmdir(local).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOTEMPTY" || error.code === "EEXIST") conflict(); throw error; });
    },
  };
}
