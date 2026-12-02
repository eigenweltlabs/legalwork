import { createReadStream } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, sep, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import type { StorageEntry, StoragePage } from "@legalwork/types/file-storage";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { ProjectRecordReference } from "@legalwork/types/workspace";
import { ApiError } from "../errors.js";
import { announceSyncChange } from "../app-sync-events.js";
import { projectReferenceDirectory } from "../back-office/project-references.js";
import { scheduleBackOfficeSync } from "../back-office/sync.js";
import { readProjectDetails } from "../project-store.js";
import { workspaceContentPath } from "../project-storage.js";
import { isTimekeepingProject } from "../time-capture/profile.js";
import type { ServerConfig, WorkspaceInfo } from "../types.js";
import { conflict, ensureFileSize, pageEntries, receiveFile, type DownloadedFile, type FileData, type FileInfo, type StorageAdapter, type WriteCondition } from "./common.js";

/**
 * The firm's document storage as one folder tree, the way a DMS shows it:
 * every matter in the Back Office is a folder (under Matters, and under its
 * client in Clients), holding the files of the project that works on it;
 * projects without a matter are under Projects. The files are the projects'
 * own folders on this computer, which project sync shares with the firm, so
 * nothing here is stored twice. New folders at the top levels make clients,
 * matters and projects; inside a project they are ordinary folders.
 */
export const FIRM_STORAGE_ID = "firm";
export const FIRM_SECTIONS = ["Matters", "Clients", "Projects"] as const;
type Section = (typeof FIRM_SECTIONS)[number];

export type FirmStorageHooks = {
  /** A project for a matter (linked to it, and shared as the matter is), or one of its own. */
  createProject(input: { name: string; matter?: ProjectRecordReference; clients?: ProjectRecordReference; share?: { access: "org" | "members"; memberIds: string[] } }): Promise<WorkspaceInfo>;
  renameProject(workspace: WorkspaceInfo, name: string): Promise<void>;
};

type Directory = Awaited<ReturnType<typeof projectReferenceDirectory>>;
type Project = { workspace: WorkspaceInfo; name: string; root: string; matterIds: string[] };
type Matter = { record: BackOfficeRecord; name: string; number: string; practiceArea: string; clientIds: string[]; projects: Project[] };
type Client = { record: BackOfficeRecord; name: string; number: string };
type Tree = {
  directory: Directory | null;
  matters: Map<string, Matter>;
  clients: Map<string, Client>;
  projects: Map<string, Project>;
  clientMatters: (client: Client) => Map<string, Matter>;
};
type Target =
  | { kind: "root" }
  | { kind: "section"; section: Section }
  | { kind: "client"; client: Client; path: string }
  | { kind: "matter"; matter: Matter; client?: Client; path: string }
  | { kind: "content"; project: Project; base: string; rel: string[]; matter?: Matter; client?: Client }
  | { kind: "empty-matter"; matter: Matter; client?: Client; base: string; rel: string[] }
  | { kind: "missing"; parent: Target; name: string };

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const ids = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : typeof value === "string" && value ? [value] : [];
/** A name every file system accepts as a folder. */
const clean = (name: string) => name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 120);
const version = (info: { mtimeMs: number; size: number }) => `${Math.trunc(info.mtimeMs)}-${info.size}`;
const missing = () => new ApiError(404, "storage_not_found", "File or folder not found. Refresh and try again.");
const virtualOnly = () => new ApiError(400, "firm_storage_structure", "Clients, matters and projects come from the Back Office and your projects. Change them there, or work inside a matter's folder.");

/** Folder names, one per item, unique among their siblings. */
function named<T>(items: T[], name: (item: T) => string, hint: (item: T) => string): Map<string, T> {
  const folders = new Map<string, T>();
  for (const item of [...items].sort((left, right) => name(left).localeCompare(name(right)))) {
    const base = clean(name(item)) || "Untitled";
    let folder = folders.has(base) && hint(item) ? `${base} (${clean(hint(item))})` : base;
    for (let index = 2; folders.has(folder); index++) folder = `${base} (${index})`;
    folders.set(folder, item);
  }
  return folders;
}

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".eml": "message/rfc822", ".msg": "application/vnd.ms-outlook", ".zip": "application/zip",
};
const contentType = (path: string) => CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

async function readTree(config: ServerConfig): Promise<Tree> {
  // Without a Back Office (or its account) the projects still show; matters and clients are empty.
  const directory = await projectReferenceDirectory(config).catch(() => null);
  const records = directory?.records ?? [];
  const projects: Project[] = [];
  for (const workspace of config.workspaces) {
    if (workspace.workspaceType !== "local" || workspace.preset === "wiki" || workspace.preset === "main-assistant" || isTimekeepingProject(workspace)) continue;
    const details = await readProjectDetails(workspace.path).catch(() => null);
    const matterIds = (details?.fields ?? []).flatMap((field) =>
      field.type === "backoffice" && field.objectId === "matters" && field.value && field.value.directoryId === directory?.directoryId ? field.value.recordIds : []);
    projects.push({ workspace, name: workspace.displayName?.trim() || workspace.name, root: workspaceContentPath(workspace), matterIds });
  }
  const matterList: Matter[] = records.filter((record) => record.objectId === "matters").map((record) => ({
    record, name: text(record.values.name), number: text(record.values.fileNumber), practiceArea: text(record.values.practiceArea),
    clientIds: ids(record.values.clients), projects: projects.filter((project) => project.matterIds.includes(record.id)),
  }));
  const clientList: Client[] = records.filter((record) => record.objectId === "clients").map((record) => ({ record, name: text(record.values.name), number: text(record.values.clientNumber) }));
  const matterHint = (matter: Matter) => matter.number || matter.record.id.slice(0, 8);
  const known = new Set(matterList.map((matter) => matter.record.id));
  return {
    directory,
    matters: named(matterList, (matter) => matter.name, matterHint),
    clients: named(clientList, (client) => client.name, (client) => client.number || client.record.id.slice(0, 8)),
    projects: named(projects.filter((project) => !project.matterIds.some((id) => known.has(id))), (project) => project.name, (project) => project.workspace.id.slice(-6)),
    clientMatters: (client) => named(matterList.filter((matter) => matter.clientIds.includes(client.record.id)), (matter) => matter.name, matterHint),
  };
}

function resolveTarget(tree: Tree, path: string): Target {
  const parts = path ? path.split("/") : [];
  if (!parts.length) return { kind: "root" };
  const [first, ...rest] = parts;
  const section = FIRM_SECTIONS.find((name) => name === first);
  if (!section) return { kind: "missing", parent: { kind: "root" }, name: first };
  if (!rest.length) return { kind: "section", section };
  const sectionTarget: Target = { kind: "section", section };
  if (section === "Projects") {
    const project = tree.projects.get(rest[0]);
    return project ? { kind: "content", project, base: `Projects/${rest[0]}`, rel: rest.slice(1) } : { kind: "missing", parent: sectionTarget, name: rest[0] };
  }
  if (section === "Matters") {
    const matter = tree.matters.get(rest[0]);
    return matter ? inMatter(matter, `Matters/${rest[0]}`, rest.slice(1)) : { kind: "missing", parent: sectionTarget, name: rest[0] };
  }
  const client = tree.clients.get(rest[0]);
  if (!client) return { kind: "missing", parent: sectionTarget, name: rest[0] };
  const clientTarget: Target = { kind: "client", client, path: `Clients/${rest[0]}` };
  if (rest.length === 1) return clientTarget;
  const matter = tree.clientMatters(client).get(rest[1]);
  return matter ? inMatter(matter, `Clients/${rest[0]}/${rest[1]}`, rest.slice(2), client) : { kind: "missing", parent: clientTarget, name: rest[1] };
}

function inMatter(matter: Matter, base: string, rel: string[], client?: Client): Target {
  if (matter.projects.length === 1) return { kind: "content", project: matter.projects[0], base, rel, matter, client };
  if (!matter.projects.length) return rel.length ? { kind: "empty-matter", matter, client, base, rel } : { kind: "matter", matter, client, path: base };
  if (!rel.length) return { kind: "matter", matter, client, path: base };
  const project = named(matter.projects, (item) => item.name, (item) => item.workspace.id.slice(-6)).get(rel[0]);
  return project ? { kind: "content", project, base: `${base}/${rel[0]}`, rel: rel.slice(1), matter, client } : { kind: "missing", parent: { kind: "matter", matter, client, path: base }, name: rel[0] };
}

const within = (root: string, path: string) => {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};

/** The file or folder on disk, never outside the project's folder (links included). */
async function onDisk(target: Extract<Target, { kind: "content" }>): Promise<{ root: string; path: string }> {
  const root = await realpath(target.project.root).catch(() => {
    throw new ApiError(404, "storage_not_found", "This project's folder is not available on this computer. Reconnect its drive or check the folder.");
  });
  const path = join(root, ...target.rel);
  const existing = await realpath(path).catch(() => realpath(dirname(path)).catch(() => root));
  if (!within(root, existing)) throw new ApiError(403, "storage_outside_project", "This file is outside the project's folder.");
  return { root, path };
}

function matterDetails(matter: Matter, tree: Tree) {
  const clients = matter.clientIds.flatMap((id) => [...tree.clients.values()].filter((client) => client.record.id === id).map((client) => client.name));
  return {
    ...(matter.number ? { matter: matter.number } : {}),
    ...(clients.length ? { client: clients.join(", ") } : {}),
    ...(matter.practiceArea ? { practiceArea: matter.practiceArea } : {}),
  };
}

async function modified(paths: string[]): Promise<string | null> {
  const times = await Promise.all(paths.map((path) => stat(path).then((info) => info.mtimeMs, () => 0)));
  const latest = Math.max(0, ...times);
  return latest ? new Date(latest).toISOString() : null;
}

export function firmStorageAdapter(config: ServerConfig, hooks: FirmStorageHooks): StorageAdapter {
  const folder = (path: string, name: string, details?: StorageEntry["details"], modifiedAt: string | null = null, localPath?: string): StorageEntry =>
    ({ path, name, kind: "folder", size: null, modifiedAt, ...(details && Object.keys(details).length ? { details } : {}), ...(localPath ? { localPath } : {}) });

  async function list(path: string, cursor?: string): Promise<StoragePage> {
    const tree = await readTree(config);
    const target = resolveTarget(tree, path);
    if (target.kind === "root") return pageEntries(FIRM_SECTIONS.map((name) => folder(name, name)), cursor);
    const matterFolder = async (prefix: string, name: string, matter: Matter) =>
      folder(`${prefix}/${name}`, name, matterDetails(matter, tree), await modified(matter.projects.map((project) => project.root)));
    if (target.kind === "section") {
      if (target.section === "Matters") return pageEntries(await Promise.all([...tree.matters].map(([name, matter]) => matterFolder("Matters", name, matter))), cursor);
      if (target.section === "Clients") return pageEntries([...tree.clients].map(([name, client]) => folder(`Clients/${name}`, name, client.number ? { client: client.number } : undefined)), cursor);
      return pageEntries(await Promise.all([...tree.projects].map(async ([name, project]) => folder(`Projects/${name}`, name, undefined, await modified([project.root])))), cursor);
    }
    if (target.kind === "client") return pageEntries(await Promise.all([...tree.clientMatters(target.client)].map(([name, matter]) => matterFolder(target.path, name, matter))), cursor);
    if (target.kind === "matter")
      return pageEntries(await Promise.all([...named(target.matter.projects, (item) => item.name, (item) => item.workspace.id.slice(-6))]
        .map(async ([name, project]) => folder(`${target.path}/${name}`, name, undefined, await modified([project.root])))), cursor);
    if (target.kind !== "content") throw missing();
    const { path: directory } = await onDisk(target);
    const names = await readdir(directory, { withFileTypes: true }).catch(() => { throw missing(); });
    const entries = await Promise.all(names
      // What sync apps and Office leave beside documents is not a document.
      .filter((item) => !item.name.startsWith(".") && !item.name.startsWith("~$") && (item.isFile() || item.isDirectory()))
      .map(async (item): Promise<StorageEntry> => {
        const local = join(directory, item.name);
        const info = await stat(local);
        const entryPath = [target.base, ...target.rel, item.name].join("/");
        return item.isDirectory()
          ? folder(entryPath, item.name, undefined, info.mtime.toISOString(), local)
          : { path: entryPath, name: item.name, kind: "file", size: info.size, modifiedAt: info.mtime.toISOString(), version: version(info), localPath: local };
      }));
    return pageEntries(entries, cursor);
  }

  async function content(path: string, create = false): Promise<Extract<Target, { kind: "content" }>> {
    const tree = await readTree(config);
    const target = resolveTarget(tree, path);
    if (target.kind === "content" && target.rel.length) return target;
    // The first file or folder in a matter without a project makes the matter's project.
    if (target.kind === "empty-matter" && create) {
      const project = await matterProject(tree, target.matter);
      return { kind: "content", project, base: target.base, rel: target.rel, matter: target.matter, client: target.client };
    }
    if (target.kind === "content" || target.kind === "matter" || target.kind === "empty-matter") throw virtualOnly();
    throw target.kind === "missing" ? missing() : virtualOnly();
  }

  async function matterProject(tree: Tree, matter: Matter): Promise<Project> {
    const directory = tree.directory;
    if (!directory) throw virtualOnly();
    const team = directory.scope !== "local";
    const clientIds = matter.clientIds.filter((id) => [...tree.clients.values()].some((client) => client.record.id === id));
    const workspace = await hooks.createProject({
      name: matter.name || "Matter",
      matter: { directoryId: directory.directoryId, recordIds: [matter.record.id] },
      ...(clientIds.length ? { clients: { directoryId: directory.directoryId, recordIds: clientIds } } : {}),
      // A firm matter's files are the firm's: its project is shared as the matter is.
      ...(team ? { share: { access: matter.record.access, memberIds: matter.record.members } } : {}),
    });
    return { workspace, name: workspace.displayName?.trim() || workspace.name, root: workspaceContentPath(workspace), matterIds: [matter.record.id] };
  }

  function saveRecord(tree: Tree, input: { id?: string; objectId: string; revision: number; values: Record<string, unknown> }): BackOfficeRecord {
    const directory = tree.directory;
    if (!directory) throw new ApiError(409, "back_office_unavailable", "Open the Back Office first to add clients and matters.");
    const { store, scope, actor } = directory;
    store.checkIntegrity();
    store.requireAccount(scope, actor);
    store.restrictTeamAccess(scope, actor);
    const record = store.saveRecord(scope, actor, input);
    store.checkIntegrity();
    announceSyncChange(config, "backOffice");
    if (scope !== "local") scheduleBackOfficeSync(config);
    return record;
  }

  async function makeFolder(path: string) {
    const tree = await readTree(config);
    const target = resolveTarget(tree, path);
    if (target.kind === "content" && target.rel.length) {
      const { path: local } = await onDisk(target);
      if (await stat(local).then(() => true, () => false)) conflict();
      await mkdir(local);
      return;
    }
    if (target.kind === "empty-matter") {
      const project = await matterProject(tree, target.matter);
      await mkdir(join(project.root, ...target.rel), { recursive: true });
      return;
    }
    if (target.kind !== "missing") conflict();
    const name = clean(target.name);
    if (!name) throw new ApiError(400, "invalid_storage_path", "Choose a name for the folder.");
    const parent = target.parent;
    if (parent.kind === "section" && parent.section === "Projects") {
      await hooks.createProject({ name });
      return;
    }
    if (parent.kind === "section" && parent.section === "Clients") {
      saveRecord(tree, { objectId: "clients", revision: 0, values: { name } });
      return;
    }
    if ((parent.kind === "section" && parent.section === "Matters") || parent.kind === "client") {
      const record = saveRecord(tree, { objectId: "matters", revision: 0, values: { name, ...(parent.kind === "client" ? { clients: [parent.client.record.id] } : {}) } });
      await matterProject(tree, { record, name, number: "", practiceArea: "", clientIds: parent.kind === "client" ? [parent.client.record.id] : [], projects: [] });
      return;
    }
    throw virtualOnly();
  }

  async function renameEntry(path: string, destination: string) {
    const tree = await readTree(config);
    const source = resolveTarget(tree, path);
    const parts = destination.split("/");
    const name = clean(parts.at(-1) ?? "");
    const parent = resolveTarget(tree, parts.slice(0, -1).join("/"));
    // A file or folder inside a project moves on disk, into another matter's or project's folder too.
    if (source.kind === "content" && source.rel.length) {
      const into = resolveTarget(tree, destination);
      const target = into.kind === "content" && into.rel.length ? into
        : into.kind === "empty-matter" ? { kind: "content" as const, project: await matterProject(tree, into.matter), base: into.base, rel: into.rel } : null;
      if (!target) throw into.kind === "missing" ? missing() : virtualOnly();
      const from = (await onDisk(source)).path, to = (await onDisk(target)).path;
      if (await stat(to).then(() => true, () => false)) conflict();
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
        // Another drive (a project on a network share, say): copy, then remove the original.
        if (error.code !== "EXDEV") throw error;
        await cp(from, to, { recursive: true, errorOnExist: true, force: false });
        await rm(from, { recursive: true });
      });
      return;
    }
    const sameParent = parts.slice(0, -1).join("/") === path.split("/").slice(0, -1).join("/");
    // A project's own folder: renaming it renames the project.
    if (source.kind === "content" && (!source.matter || source.matter.projects.length > 1)) {
      if (!sameParent || !name) throw virtualOnly();
      await hooks.renameProject(source.project.workspace, name);
      return;
    }
    // A matter's folder: renaming renames the matter, and dropping it on a client makes it that client's.
    const matter = source.kind === "matter" ? source.matter : source.kind === "content" ? source.matter : undefined;
    if (matter && (parent.kind === "client" || (parent.kind === "section" && parent.section === "Matters"))) {
      const values: Record<string, unknown> = {};
      if (name && name !== path.split("/").at(-1)) values.name = name;
      const from = source.kind === "matter" || source.kind === "content" ? source.client : undefined;
      if (parent.kind === "client" && !matter.clientIds.includes(parent.client.record.id))
        values.clients = [...matter.clientIds.filter((id) => id !== from?.record.id), parent.client.record.id];
      if (Object.keys(values).length) saveRecord(tree, { id: matter.record.id, objectId: "matters", revision: matter.record.revision, values });
      return;
    }
    if (source.kind === "client" && parent.kind === "section" && parent.section === "Clients") {
      if (name && name !== path.split("/").at(-1)) saveRecord(tree, { id: source.client.record.id, objectId: "clients", revision: source.client.record.revision, values: { name } });
      return;
    }
    throw virtualOnly();
  }

  async function writeTo(path: string, condition: WriteCondition, write: (temporary: string) => Promise<void>) {
    const target = await content(path, true);
    const { path: local } = await onDisk(target);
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
    const target = await content(path);
    const { path: local } = await onDisk(target);
    const info = await stat(local).catch(() => null);
    if (!info?.isFile()) throw missing();
    return { local, info };
  }

  return {
    list,
    async stat(path): Promise<FileInfo | null> {
      const target = resolveTarget(await readTree(config), path);
      if (target.kind !== "content" || !target.rel.length) return null;
      const info = await stat((await onDisk(target)).path).catch(() => null);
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
    mkdir: makeFolder,
    async rename(path, destination) {
      await renameEntry(path, destination);
    },
    async deleteFile(path, condition) {
      const { local, info } = await fileOnDisk(path);
      if (condition?.version && condition.version !== version(info)) conflict();
      await rm(local);
    },
    async deleteFolder(path, recursive) {
      const target = await content(path);
      const { path: local } = await onDisk(target);
      if (!(await stat(local).catch(() => null))?.isDirectory()) throw missing();
      if (recursive) await rm(local, { recursive: true });
      else await rmdir(local).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOTEMPTY" || error.code === "EEXIST") conflict(); throw error; });
    },
  };
}
