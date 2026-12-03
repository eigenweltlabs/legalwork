import { createReadStream } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FolderLink, StorageEntry, StorageFolder, StoragePage } from "@legalwork/types/file-storage";
import { folderLinkSchema } from "./schema.js";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import { ApiError } from "../errors.js";
import { projectReferenceDirectory } from "../back-office/project-references.js";
import { cloudRoots } from "../cloud-folder.js";
import { networkMounts } from "../folder-location.js";
import { readProjectDetails } from "../project-store.js";
import { workspaceContentPath } from "../project-storage.js";
import { runtimeDbPath } from "../runtime-db.js";
import { isTimekeepingProject } from "../time-capture/profile.js";
import type { ServerConfig, WorkspaceInfo } from "../types.js";
import { conflict, ensureFileSize, pageEntries, receiveFile, type DownloadedFile, type FileData, type FileInfo, type StorageAdapter, type WriteCondition } from "./common.js";

/**
 * The drives on this computer, browsed like a DMS on the Files page:
 * Legal storage (a folder of LegalWork's own), network drives and sync
 * apps' folders (SharePoint, Google Drive, Tresorit…), and the projects in
 * none of them, only on this computer. Folders and files go anywhere, and a
 * project is a folder: New project makes one in any folder but a project's.
 * A folder can name a Back Office client or matter (in `.legalwork-folder.json`):
 * projects made in it get that record.
 */
export const LEGALWORK_DRIVE_ID = "firm";
export const LOCAL_PROJECTS_ID = "projects";
const DISK_PREFIX = "disk:";
const LINK_FILE = ".legalwork-folder.json";

export type DiskLocation = { id: string; name: string; service: string; root: string };
export type DriveHooks = { renameProject(workspace: WorkspaceInfo, name: string): Promise<void> };
type Project = { workspace: WorkspaceInfo; name: string; root: string };
type Directory = { directoryId: string; records: Map<string, BackOfficeRecord> } | null;

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const ids = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : typeof value === "string" && value ? [value] : [];
/** A name every file system accepts as a folder. */
export const cleanFolderName = (name: string) => name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 120);
const version = (info: { mtimeMs: number; size: number }) => `${Math.trunc(info.mtimeMs)}-${info.size}`;
const missing = () => new ApiError(404, "storage_not_found", "File or folder not found. Refresh and try again.");
const projectsOnly = () => new ApiError(400, "drive_projects_only", "Only projects are here. Make a new project, or put files and folders into one.");
const holdsProject = () => new ApiError(409, "drive_folder_has_project", "This folder is or holds a project. Projects can't be moved, renamed or deleted here yet: rename a project in the app.");
const limitedFolder = () => new ApiError(403, "drive_folder_limited", "You only see this folder's name: it leads to what is shared with you. Ask its owner for access to add to it or change it.");
export const within = (root: string, path: string) => {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};
const real = (path: string) => realpath(path).catch(() => resolve(path));
const isFolder = (path: string) => stat(path).then((info) => info.isDirectory(), () => false);

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".eml": "message/rfc822", ".msg": "application/vnd.ms-outlook", ".zip": "application/zip",
};
const contentType = (path: string) => CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

/** Legal storage's folder: with this installation's (or dev profile's) own data, on this computer. */
export function legalworkDriveRoot(config: ServerConfig): string {
  return join(dirname(runtimeDbPath(config)), "Drive");
}

// --- Drives on this computer ----------------------------------------------------

let locations: { at: number; value: Promise<DiskLocation[]> } | null = null;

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
    if (!found.some((item) => item.root === path)) found.push({ id: `${DISK_PREFIX}${Buffer.from(path).toString("base64url")}`, name, service, root: path });
  };
  for (const mount of await networkMounts()) await add(mount.root, mount.volume, "Network drive");
  const clouds = await cloudRoots();
  for (const cloud of clouds) await add(cloud.root, clouds.filter((item) => item.service === cloud.service).length > 1 ? `${cloud.service} (${basename(cloud.root)})` : cloud.service, cloud.service);
  return found;
}

/** The folder on this computer a drive's id names: Legal storage's, or a drive found here now. */
export async function driveRootFolder(config: ServerConfig, id: string): Promise<string | null> {
  if (id === LEGALWORK_DRIVE_ID) {
    const root = legalworkDriveRoot(config);
    await mkdir(root, { recursive: true });
    return real(root);
  }
  return id.startsWith(DISK_PREFIX) ? (await diskLocations()).find((item) => item.id === id)?.root ?? null : null;
}

// --- Projects and records ---------------------------------------------------------

async function localProjects(config: ServerConfig): Promise<Project[]> {
  return Promise.all(config.workspaces
    .filter((workspace) => workspace.workspaceType === "local" && workspace.preset !== "wiki" && workspace.preset !== "main-assistant" && !isTimekeepingProject(workspace))
    .map(async (workspace) => ({ workspace, name: workspace.displayName?.trim() || workspace.name, root: await real(workspaceContentPath(workspace)) })));
}

/** The projects in no drive: only on this computer. */
async function projectsHereOnly(config: ServerConfig, projects: Project[]): Promise<Project[]> {
  const roots = [await real(legalworkDriveRoot(config)), ...(await diskLocations()).map((item) => item.root)];
  return projects.filter((project) => !roots.some((root) => within(root, project.root)));
}

/** Folder names, one per project, unique among their siblings. */
function named(projects: Project[]): Map<string, Project> {
  const folders = new Map<string, Project>();
  for (const project of [...projects].sort((left, right) => left.name.localeCompare(right.name))) {
    const base = cleanFolderName(project.name) || "Untitled";
    let folder = base;
    for (let index = 2; folders.has(folder); index++) folder = `${base} (${index})`;
    folders.set(folder, project);
  }
  return folders;
}

async function directory(config: ServerConfig): Promise<Directory> {
  const found = await projectReferenceDirectory(config).catch(() => null);
  return found ? { directoryId: found.directoryId, records: new Map(found.records.map((record) => [record.id, record])) } : null;
}

const recordName = (records: Directory, id: string) => text(records?.records.get(id)?.values.name);

function recordDetails(records: Directory, matterIds: string[], clientIds: string[]): StorageEntry["details"] {
  const matter = matterIds.map((id) => records?.records.get(id)).find(Boolean);
  const clients = matter ? ids(matter.values.clients) : clientIds;
  const details = {
    ...(matter ? { matter: text(matter.values.fileNumber) || text(matter.values.name) } : {}),
    ...(clients.length ? { client: clients.map((id) => recordName(records, id)).filter(Boolean).join(", ") } : {}),
    ...(matter && text(matter.values.practiceArea) ? { practiceArea: text(matter.values.practiceArea) } : {}),
  };
  return Object.values(details).some(Boolean) ? details : undefined;
}

async function projectDetails(records: Directory, project: Project): Promise<StorageEntry["details"]> {
  const fields = (await readProjectDetails(project.workspace.path).catch(() => null))?.fields ?? [];
  const chosen = (objectId: string) => fields.flatMap((field) =>
    field.type === "backoffice" && field.objectId === objectId && field.value && field.value.directoryId === records?.directoryId ? field.value.recordIds : []);
  return recordDetails(records, chosen("matters"), chosen("clients"));
}

// --- Folder links -------------------------------------------------------------------

/**
 * What LegalWork keeps in a folder: its id at the firm (Legal storage), the
 * client or matter it names, whether this user sees only its name there, and
 * whether it is shared with anyone besides its owner.
 */
const markerSchema = z.object({ version: z.literal(1), id: z.string().uuid().optional(), record: folderLinkSchema.optional(), limited: z.literal(true).optional(), shared: z.literal(true).optional() });
type FolderMarker = z.infer<typeof markerSchema>;

async function readMarker(folder: string): Promise<FolderMarker> {
  const parsed = markerSchema.safeParse(await readFile(join(folder, LINK_FILE), "utf8").then(JSON.parse, () => null));
  return parsed.success ? parsed.data : { version: 1 };
}

async function writeMarker(folder: string, marker: FolderMarker): Promise<void> {
  if (marker.id || marker.record) await writeFile(join(folder, LINK_FILE), `${JSON.stringify(marker, null, 2)}\n`);
  else await rm(join(folder, LINK_FILE), { force: true });
}

export async function readFolderLink(folder: string): Promise<FolderLink | null> {
  return (await readMarker(folder)).record ?? null;
}

export async function writeFolderLink(folder: string, link: FolderLink | null): Promise<void> {
  const { record: _old, ...marker } = await readMarker(folder);
  await writeMarker(folder, link ? { ...marker, record: link } : marker);
}

/** A folder's id at the firm, or none before it was first synced. */
export async function readFolderId(folder: string): Promise<string | null> {
  return (await readMarker(folder)).id ?? null;
}

/**
 * A folder's id at the firm, whether this user sees only its name there
 * (limited access), and whether it is shared with anyone besides its owner.
 */
export async function writeFolderId(folder: string, id: string, flags: { limited?: boolean; shared?: boolean } = {}): Promise<void> {
  const { limited, shared, ...marker } = await readMarker(folder);
  if (marker.id === id && Boolean(limited) === Boolean(flags.limited) && Boolean(shared) === Boolean(flags.shared)) return;
  await writeMarker(folder, { ...marker, id, ...(flags.limited ? { limited: true } : {}), ...(flags.shared ? { shared: true } : {}) });
}

/** Whether something on this computer is in a folder of Legal storage shared with anyone besides its owner. */
export async function sharedInLegalStorage(config: ServerConfig, path: string): Promise<boolean> {
  const root = await real(legalworkDriveRoot(config));
  const here = await real(path);
  return within(root, here) && sharedHere(dirname(here), root);
}

/** Legal storage's path of something there, from its top; null elsewhere. */
export async function legalStoragePath(config: ServerConfig, path: string): Promise<string | null> {
  const root = await real(legalworkDriveRoot(config));
  const here = await real(path);
  return here !== root && within(root, here) ? relative(root, here).split(sep).join("/") : null;
}

/** Whether a folder of Legal storage, or one above it up to `root`, is shared with anyone besides its owner. */
async function sharedHere(folder: string, root: string): Promise<boolean> {
  for (let current = folder, depth = 0; within(root, current) && current !== root && depth < 64; current = dirname(current), depth++) {
    if ((await readMarker(current)).shared) return true;
  }
  return false;
}

/** A folder of Legal storage whose name and place only are this user's: nothing goes in or changes there. */
export async function isLimitedFolder(folder: string): Promise<boolean> {
  return (await readMarker(folder)).limited === true;
}

/** The record the folder or the nearest folder above it names. */
export async function nearestFolderLink(folder: string): Promise<FolderLink | null> {
  for (let current = resolve(folder), depth = 0; depth < 64; current = dirname(current), depth++) {
    const link = await readFolderLink(current);
    if (link) return link;
    if (dirname(current) === current) break;
  }
  return null;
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

/** A project's record, unless it only repeats what the folders above it name: that needs no badge of its own. */
async function projectBadge(workspace: WorkspaceInfo, parent: { matter?: FolderLink; client?: FolderLink }): Promise<FolderLink | null> {
  const link = await projectRecordLink(workspace);
  return link && link.recordId !== parent.matter?.recordId && link.recordId !== parent.client?.recordId ? link : null;
}

/** The record a project names in its details: its first matter, or else its first client. */
export async function projectRecordLink(workspace: WorkspaceInfo): Promise<FolderLink | null> {
  const fields = (await readProjectDetails(workspace.path).catch(() => null))?.fields ?? [];
  for (const objectId of ["matters", "clients"] as const) {
    for (const field of fields) {
      if (field.type === "backoffice" && field.objectId === objectId && field.value?.recordIds[0]) return { directoryId: field.value.directoryId, objectId, recordId: field.value.recordIds[0] };
    }
  }
  return null;
}

/** A folder on a drive by its path there, for folder links, and the project it is: a project's own folder, never one inside it. */
export async function driveFolder(config: ServerConfig, storageId: string, path: string): Promise<{ folder: string; project?: WorkspaceInfo }> {
  const root = await driveRootFolder(config, storageId);
  if (!root) throw new ApiError(404, "storage_not_found", "This drive is not available on this computer.");
  const folder = await real(join(root, ...path.split("/").filter(Boolean)));
  if (!within(root, folder) || !(await isFolder(folder))) throw missing();
  const projects = await localProjects(config);
  const project = projects.find((item) => item.root === folder)?.workspace;
  if (!project && projects.some((item) => within(item.root, folder)))
    throw new ApiError(409, "drive_folder_in_project", "This folder is inside a project. Link the project's own folder to its client or matter.");
  return { folder, ...(project ? { project } : {}) };
}

/** Whether a folder is the top of a drive here: a drive is no project. */
export async function isDriveRoot(config: ServerConfig, folder: string): Promise<boolean> {
  const path = await real(folder);
  const roots = [await real(legalworkDriveRoot(config)), ...(await diskLocations()).map((item) => item.root)];
  return roots.includes(path);
}

/** Whether a folder is or is inside a project's folder: no project goes there. */
export async function inProjectFolder(config: ServerConfig, folder: string): Promise<boolean> {
  const path = await real(folder);
  return (await localProjects(config)).some((project) => within(project.root, path));
}

/** The local projects whose folders are in a folder. */
export async function projectsInFolder(config: ServerConfig, folder: string): Promise<WorkspaceInfo[]> {
  const path = await real(folder);
  return (await localProjects(config)).filter((project) => within(path, project.root)).map((project) => project.workspace);
}

// --- The drive --------------------------------------------------------------------

type Base = { kind: "folder"; root: string } | { kind: "projects" };
type Place = { root: string; rel: string[]; base: string[]; project?: Project };

export function diskDriveAdapter(config: ServerConfig, base: Base, hooks: DriveHooks): StorageAdapter {
  const folder = (path: string, name: string, extra: Partial<StorageEntry>): StorageEntry =>
    ({ path, name, kind: "folder", size: null, modifiedAt: null, ...extra });

  /** Where a path is on disk; null for the list of projects only on this computer. */
  async function place(path: string, projects?: Project[]): Promise<Place | null> {
    const parts = path ? path.split("/") : [];
    if (base.kind === "folder") return { root: await real(base.root), rel: parts, base: [] };
    if (!parts.length) return null;
    const project = named(await projectsHereOnly(config, projects ?? await localProjects(config))).get(parts[0]);
    if (!project) throw missing();
    return { root: project.root, rel: parts.slice(1), base: parts.slice(0, 1), project };
  }

  /** The file or folder on disk, never outside its drive or project (links included). */
  async function onDisk(path: string): Promise<string> {
    const target = await place(path);
    if (!target) throw projectsOnly();
    const root = await realpath(target.root).catch(() => {
      throw new ApiError(404, "storage_not_found", "This folder is not available on this computer. Reconnect its drive or check the folder.");
    });
    const local = join(root, ...target.rel);
    const existing = await realpath(local).catch(() => realpath(dirname(local)).catch(() => root));
    if (!within(root, existing)) throw new ApiError(403, "storage_outside_drive", "This file is outside the drive.");
    return local;
  }

  async function list(path: string, cursor?: string): Promise<StoragePage> {
    const projects = await localProjects(config);
    const records = await directory(config);
    const byRoot = new Map(projects.map((project) => [project.root, project]));
    const target = await place(path, projects);
    if (!target) {
      const entries = await Promise.all([...named(await projectsHereOnly(config, projects))].map(async ([name, project]) => folder(name, name, {
        projectId: project.workspace.id, localPath: project.root, details: await projectDetails(records, project),
        modifiedAt: await stat(project.root).then((info) => info.mtime.toISOString(), () => null),
      })));
      return { ...pageEntries(entries, cursor), folder: {} };
    }
    const directoryPath = await onDisk(path);
    const names = await readdir(directoryPath, { withFileTypes: true }).catch(() => { throw missing(); });
    const inherited = await folderRecords(directoryPath);
    // Shared with someone, here or by a folder above: what is in it is shared too.
    const shared = await sharedHere(await real(directoryPath), await real(target.root));
    const entries = await Promise.all(names
      // What sync apps and Office leave beside documents, and LegalWork's own notes, are not documents.
      .filter((item) => !item.name.startsWith(".") && !item.name.startsWith("~$") && (item.isFile() || item.isDirectory()))
      .map(async (item): Promise<StorageEntry> => {
        const local = join(directoryPath, item.name);
        const info = await stat(local);
        const entryPath = [...target.base, ...target.rel, item.name].join("/");
        if (!item.isDirectory()) return { path: entryPath, name: item.name, kind: "file", size: info.size, modifiedAt: info.mtime.toISOString(), version: version(info), localPath: local, ...(shared ? { shared: true } : {}) };
        const project = byRoot.get(await real(local));
        // The folder's own link, or for a project's folder the record in its details unless the folders above name it already: shown as a badge.
        const link = await readFolderLink(local) ?? (project ? await projectBadge(project.workspace, inherited) : null);
        const linkName = link ? recordName(records, link.recordId) : "";
        const details = project ? await projectDetails(records, project)
          : link ? recordDetails(records, link.objectId === "matters" ? [link.recordId] : [], link.objectId === "clients" ? [link.recordId] : []) : undefined;
        return folder(entryPath, item.name, { modifiedAt: info.mtime.toISOString(), localPath: local, ...(project ? { projectId: project.workspace.id } : {}), ...(link && linkName ? { link: { ...link, name: linkName } } : {}), ...(details ? { details } : {}), ...(await isLimitedFolder(local) ? { limited: true } : {}), ...(!project && (shared || (await readMarker(local)).shared) ? { shared: true } : {}) });
      }));
    const here = await real(directoryPath);
    const hereProject = byRoot.get(here);
    const containing = projects.find((project) => within(project.root, here));
    const link = await readFolderLink(here) ?? (hereProject ? await projectBadge(hereProject.workspace, await folderRecords(dirname(here))) : null);
    const info: StorageFolder = {
      localPath: here,
      // The project the folder is, or is inside: Open project works from any of its folders.
      ...(containing ? { projectId: containing.workspace.id, inProject: true } : {}),
      ...(link ? { link: { ...link, name: recordName(records, link.recordId) } } : {}),
      ...(await isLimitedFolder(here) ? { limited: true } : {}),
      ...(shared ? { shared: true } : {}),
      records: {
        ...(inherited.matter ? { matter: { ...inherited.matter, name: recordName(records, inherited.matter.recordId) } } : {}),
        ...(inherited.client ? { client: { ...inherited.client, name: recordName(records, inherited.client.recordId) } } : {}),
      },
    };
    return { ...pageEntries(entries, cursor), folder: info };
  }

  /** Nothing goes into, or out of, a folder whose name only is this user's. */
  async function refuseLimited(...folders: string[]) {
    for (const folder of folders) if (await isLimitedFolder(folder)) throw limitedFolder();
  }

  /** A folder that is or holds a project stays where it is: the project's registration names it. */
  async function keepProjects(local: string) {
    const path = await real(local);
    if ((await localProjects(config)).some((project) => within(path, project.root))) throw holdsProject();
  }

  async function writeTo(path: string, condition: WriteCondition, write: (temporary: string) => Promise<void>) {
    const local = await onDisk(path);
    const current = await stat(local).catch(() => null);
    if (current?.isDirectory()) conflict();
    if (current && (condition.createOnly || (condition.version !== undefined && condition.version !== version(current)))) conflict();
    if (!current && condition.version) conflict();
    await refuseLimited(dirname(local));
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
      if (!(await place(path))) return null;
      const info = await stat(await onDisk(path)).catch(() => null);
      return info?.isFile() ? { size: info.size, version: version(info), contentType: contentType(path) } : null;
    },
    async read(path): Promise<FileData> {
      const { local, info } = await fileOnDisk(path);
      ensureFileSize(info.size);
      return { data: await readFile(local), size: info.size, version: version(info), contentType: contentType(path) };
    },
    async download(path, destination): Promise<DownloadedFile> {
      const { local, info } = await fileOnDisk(path);
      const received = await receiveFile(createReadStream(local), destination);
      return { ...received, version: version(info), contentType: contentType(path) };
    },
    async write(path, data, _contentType, condition) {
      await writeTo(path, condition, (temporary) => writeFile(temporary, data, { flag: "wx" }));
    },
    async upload(path, source, _contentType, condition) {
      await writeTo(path, condition, (temporary) => copyFile(source, temporary));
    },
    async mkdir(path) {
      const target = await place(path);
      if (!target || !target.rel.length) throw projectsOnly();
      const local = await onDisk(path);
      if (await stat(local).then(() => true, () => false)) conflict();
      await refuseLimited(dirname(local));
      await mkdir(local);
    },
    async rename(path, destination) {
      const source = await place(path);
      // In the list of projects only on this computer, renaming a project's folder renames the project.
      if (source?.project && !source.rel.length) {
        const name = cleanFolderName(destination.split("/").at(-1) ?? "");
        if (!name || destination.split("/").length !== 1) throw projectsOnly();
        await hooks.renameProject(source.project.workspace, name);
        return;
      }
      const from = await onDisk(path), to = await onDisk(destination);
      await refuseLimited(from, ...(dirname(from) === dirname(to) ? [] : [dirname(from), dirname(to)]));
      if ((await stat(from).catch(() => null))?.isDirectory()) await keepProjects(from);
      if (await stat(to).then(() => true, () => false)) conflict();
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
        // Another drive (a network share, say): copy, then remove the original.
        if (error.code !== "EXDEV") throw error;
        await cp(from, to, { recursive: true, errorOnExist: true, force: false });
        await rm(from, { recursive: true });
      });
    },
    async deleteFile(path, condition) {
      const { local, info } = await fileOnDisk(path);
      if (condition?.version && condition.version !== version(info)) conflict();
      await refuseLimited(dirname(local));
      await rm(local);
    },
    async deleteFolder(path, recursive) {
      const target = await place(path);
      if (!target || !target.rel.length) throw holdsProject();
      const local = await onDisk(path);
      if (!(await stat(local).catch(() => null))?.isDirectory()) throw missing();
      await refuseLimited(local);
      await keepProjects(local);
      if (recursive) await rm(local, { recursive: true });
      else await rmdir(local).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOTEMPTY" || error.code === "EEXIST") conflict(); throw error; });
    },
  };
}
