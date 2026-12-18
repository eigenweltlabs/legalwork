import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DmsCrumb, DmsFile, DmsFolder, DmsLimitedFolder, DmsListing, DmsRecord } from "@legalwork/types/legal-storage";
import type { FolderLink, StorageEntry, StorageFolder } from "@legalwork/types/file-storage";

import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { ApiError } from "../errors.js";
import { conflict, ensureFileSize, pageEntries, type StorageAdapter, type WriteCondition } from "../file-storage/common.js";
import { linkedRecord, recordDirectory, type RecordDirectory } from "../file-storage/disk-drive.js";
import type { ServerConfig } from "../types.js";
import { legalStorage, type LegalStorage } from "./client.js";

/**
 * Legal storage on the Files page (the `firm` root): a StorageAdapter over
 * the firm's DMS. Entries carry the DMS id in `id`; a write is a new
 * revision, conditional on the version (the revision's sha256); a delete
 * goes to the firm's trash.
 *
 * Paths are folder names from the top. Below the top, names are unique per
 * folder (case-insensitively), so they are the segments as they are. At the
 * top names are unique per owner only, so two folders there can share a
 * name: the caller's own keeps it, every other gets the first 8 characters
 * of its id (`Clients (3f2a9c1b)`). The caller's paths never change when a
 * colleague's folder of the same name arrives.
 */
type AnyFolder = DmsFolder | DmsLimitedFolder;
export type Place = { id: string | null; listing: DmsListing };
export type LegalStorageAdapter = StorageAdapter & {
  /** The folder at a path (the top: id null), with its listing. */
  folderAt(path: string): Promise<Place>;
  /** The file at a path, with its folder. */
  fileAt(path: string): Promise<{ file: DmsFile; place: Place }>;
  /** A folder's path, from its crumbs (the top down to it). */
  pathOf(crumbs: DmsCrumb[]): Promise<string>;
};

const key = (name: string) => name.normalize("NFC").toLowerCase();
const missing = () => new ApiError(404, "storage_not_found", "File or folder not found in LegalStorage. Refresh and try again.");
const topFile = () => new ApiError(400, "legal_storage_top_file", "Files go into a folder in LegalStorage. Open or make a folder first.");
const isMissing = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 403);
const notFound = (error: unknown) => error instanceof ApiError && error.status === 404;
const isConflict = (error: unknown) => error instanceof ApiError && error.status === 409;
const within = (path: string, name: string) => path ? `${path}/${name}` : name;
const split = (path: string) => {
  const parts = path.split("/");
  const name = parts.pop() ?? "";
  return { parent: parts.join("/"), name };
};
const writable = (folder: AnyFolder | undefined) => folder !== undefined && (folder.permission === "editor" || folder.permission === "manager");

/** Each top folder's segment, by id. */
export function topSegments(folders: AnyFolder[], userId: string | null): Map<string, string> {
  const counts = new Map<string, number>();
  for (const folder of folders) counts.set(key(folder.name), (counts.get(key(folder.name)) ?? 0) + 1);
  return new Map(folders.map((folder) => {
    const own = folder.permission !== "limited" && folder.ownerUserId === userId;
    return [folder.id, (counts.get(key(folder.name)) ?? 0) > 1 && !own ? `${folder.name} (${folder.id.slice(0, 8)})` : folder.name];
  }));
}

/** Folders below a top folder by their path, as last found: checked against the listing's own path before use. */
const found = new Map<string, string>();

export function legalStorageAdapter(storage: LegalStorage, options: { userId: string | null; records: () => Promise<RecordDirectory> }): LegalStorageAdapter {
  const recordLink = (records: RecordDirectory, record: DmsRecord | null): FolderLink | null =>
    record && records ? { directoryId: records.directoryId, objectId: record.kind === "matter" ? "matters" : "clients", recordId: record.id } : null;

  async function folderAt(path: string): Promise<Place> {
    const top = await storage.list(null);
    if (!path) return { id: null, listing: top };
    const [first, ...rest] = path.split("/");
    const segments = topSegments(top.folders, options.userId);
    const start = top.folders.find((folder) => key(segments.get(folder.id) ?? "") === key(first));
    if (!start) throw missing();
    const remembered = rest.length ? found.get(`${start.id}/${key(rest.join("/"))}`) : undefined;
    if (remembered) {
      const listing = await storage.list(remembered).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
      const chain = listing && (listing.path.at(-1)?.id === remembered ? listing.path : [...listing.path, { id: remembered, name: listing.folder?.name ?? "" }]);
      if (listing && chain && chain.length === rest.length + 1 && chain[0]?.id === start.id && rest.every((part, index) => key(chain[index + 1]?.name ?? "") === key(part)))
        return { id: remembered, listing };
    }
    let place: Place = { id: start.id, listing: await storage.list(start.id) };
    for (const [index, part] of rest.entries()) {
      const next = place.listing.folders.find((folder) => key(folder.name) === key(part));
      if (!next) throw missing();
      place = { id: next.id, listing: await storage.list(next.id) };
      if (found.size > 10_000) found.clear();
      found.set(`${start.id}/${key(rest.slice(0, index + 1).join("/"))}`, next.id);
    }
    return place;
  }

  function entries(path: string, place: Place, records: RecordDirectory): StorageEntry[] {
    const segments = place.id === null ? topSegments(place.listing.folders, options.userId) : null;
    const here = place.listing.folder;
    const shared = here !== undefined && here.permission !== "limited" && here.shared;
    return [
      ...place.listing.folders.map((folder): StorageEntry => {
        const name = segments?.get(folder.id) ?? folder.name;
        const entry: StorageEntry = { path: within(path, name), name, kind: "folder", size: null, modifiedAt: null, id: folder.id, permission: folder.permission };
        if (folder.permission === "limited") return { ...entry, limited: true };
        return { ...entry, modifiedAt: folder.updatedAt, ...(folder.shared ? { shared: true } : {}), ...linkedRecord(records, recordLink(records, folder.record)) };
      }),
      ...place.listing.files.map((file): StorageEntry => ({
        path: within(path, file.name), name: file.name, kind: "file", size: file.size, modifiedAt: file.updatedAt, version: file.sha256, id: file.id,
        ...(here ? { permission: here.permission } : {}), ...(shared ? { shared: true } : {}),
      })),
    ];
  }

  async function find(path: string): Promise<StorageEntry | null> {
    const { parent } = split(path);
    const place = await folderAt(parent).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
    const listed = place ? entries(parent, place, null) : [];
    return listed.find((entry) => entry.path === path) ?? listed.find((entry) => key(entry.path) === key(path)) ?? null;
  }

  async function fileAt(path: string) {
    const { parent, name } = split(path);
    if (!parent) throw missing();
    const place = await folderAt(parent);
    const file = place.listing.files.find((item) => key(item.name) === key(name));
    if (!file) throw missing();
    return { file, place };
  }

  /**
   * The folder at a path, made with the folders above it where missing, but
   * never a top folder: those are made on purpose (New folder), and a path
   * whose top no longer leads anywhere is refused rather than made anew.
   */
  async function ensureFolder(path: string): Promise<Place> {
    try {
      return await folderAt(path);
    } catch (error) {
      if (!notFound(error)) throw error;
    }
    const { parent, name } = split(path);
    if (!parent) throw missing();
    const above = await ensureFolder(parent);
    try {
      const folder = await storage.createFolder({ parentId: above.id, name });
      return { id: folder.id, listing: { folder, path: [], folders: [], files: [] } };
    } catch (error) {
      if (isConflict(error)) return folderAt(path);
      throw error;
    }
  }

  /** A top folder may not take a name a visible one has: it would take that one's place in paths. */
  async function topNameFree(name: string, except?: string) {
    if ((await storage.list(null)).folders.some((folder) => folder.id !== except && key(folder.name) === key(name))) conflict();
  }

  async function upload(path: string, source: string, condition: WriteCondition) {
    const { parent, name } = split(path);
    if (!parent) throw topFile();
    // A save names the revision it replaces: that file must be there, and nothing is made on the way.
    if (condition.version !== undefined) {
      const { file, place } = await fileAt(path).catch((error: unknown) => {
        if (notFound(error)) conflict();
        throw error;
      });
      if (file.sha256 !== condition.version || place.id === null) conflict();
      await storage.upload({ folderId: place.id, name: file.name, source, ifSha256: file.sha256 });
      return;
    }
    const place = await ensureFolder(parent);
    if (place.id === null) throw topFile();
    const existing = place.listing.files.find((file) => key(file.name) === key(name));
    if (condition.createOnly && existing) conflict();
    await storage.upload({ folderId: place.id, name: existing?.name ?? name, source, ...(existing ? { ifSha256: existing.sha256 } : {}) });
  }

  return {
    folderAt,
    fileAt,
    async pathOf(crumbs) {
      const [first, ...rest] = crumbs;
      if (!first) return "";
      const top = topSegments((await storage.list(null)).folders, options.userId).get(first.id) ?? first.name;
      return [top, ...rest.map((crumb) => crumb.name)].join("/");
    },
    async list(path, cursor) {
      const place = await folderAt(path);
      const here = place.listing.folder;
      const own = here?.permission === "limited" ? undefined : here;
      // The nearest matter and client this folder and those above it name: what a project made here gets.
      const above = own ? await Promise.all(place.listing.path.filter((crumb) => !crumb.limited && crumb.id !== own.id)
        .map((crumb) => storage.folder(crumb.id).then((info) => info.folder.record, () => null))) : [];
      const named = [own?.record ?? null, ...above.reverse()];
      const records = named.some(Boolean) || place.listing.folders.some((folder) => folder.permission !== "limited" && folder.record) ? await options.records() : null;
      const { link } = own ? linkedRecord(records, recordLink(records, own.record)) : {};
      const nearest = (kind: DmsRecord["kind"]) => linkedRecord(records, recordLink(records, named.find((record) => record?.kind === kind) ?? null)).link;
      const matter = nearest("matter"), client = nearest("client");
      const folder: StorageFolder = here?.permission === "limited" ? { limited: true, permission: "limited" }
        : { ...(own ? { folderId: own.id, permission: own.permission } : {}), ...(own?.shared ? { shared: true } : {}), ...(link ? { link } : {}),
          ...(matter || client ? { records: { ...(matter ? { matter } : {}), ...(client ? { client } : {}) } } : {}) };
      return { ...pageEntries(entries(path, place, records), cursor), folder };
    },
    async findEntry(path, kind) {
      const entry = await find(path);
      return entry && (!kind || entry.kind === kind) ? entry : null;
    },
    async stat(path) {
      const at = await fileAt(path).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
      return at && { size: at.file.size, version: at.file.sha256, contentType: at.file.contentType, writable: writable(at.place.listing.folder) };
    },
    async read(path) {
      const { file, place } = await fileAt(path);
      ensureFileSize(file.size);
      const folder = await mkdtemp(join(tmpdir(), "legalwork-legal-storage-"));
      try {
        const target = join(folder, "file");
        await storage.download(file.id, target);
        return { data: await readFile(target), size: file.size, version: file.sha256, contentType: file.contentType, writable: writable(place.listing.folder) };
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
    async download(path, destination) {
      const { file, place } = await fileAt(path);
      const info = { version: file.sha256, contentType: file.contentType, writable: writable(place.listing.folder) };
      // The service hashes every revision's content itself, so the listed sha256 is the content's: nothing to fetch to check a save.
      if (destination === undefined) return { ...info, size: file.size, sha256: file.sha256 };
      return { ...info, ...await storage.download(file.id, destination) };
    },
    async write(path, data, _contentType, condition) {
      const folder = await mkdtemp(join(tmpdir(), "legalwork-legal-storage-"));
      try {
        await writeFile(join(folder, "file"), data);
        await upload(path, join(folder, "file"), condition);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
    upload: (path, source, _contentType, condition) => upload(path, source, condition),
    async mkdir(path) {
      const { parent, name } = split(path);
      const above = parent ? await folderAt(parent) : null;
      if (!above) await topNameFree(name);
      if (above?.listing.folders.some((folder) => key(folder.name) === key(name)) || above?.listing.files.some((file) => key(file.name) === key(name))) conflict();
      await storage.createFolder({ parentId: above?.id ?? null, name }).catch((error: unknown) => { if (isConflict(error)) conflict(); throw error; });
    },
    async rename(path, destination, kind) {
      const source = await find(path);
      if (!source?.id || source.kind !== kind) throw missing();
      const from = split(path), to = split(destination);
      const target = key(from.parent) === key(to.parent) ? undefined : await folderAt(to.parent);
      const name = to.name !== source.name ? { name: to.name } : {};
      if (!to.parent && (target || name.name)) await topNameFree(to.name, source.id);
      if (kind === "folder") await storage.patchFolder(source.id, { ...name, ...(target ? { parentId: target.id } : {}) }).catch((error: unknown) => {
        if (!(error instanceof ApiError && error.status === 403)) throw error;
        if (target && target.id === null) throw new ApiError(403, "legal_storage_top_move", "Only someone who manages this folder can move it to the top of LegalStorage.");
        if (!from.parent && name.name) throw new ApiError(403, "legal_storage_top_rename", "Only its owner can rename a folder at the top of LegalStorage.");
        throw error;
      });
      else if (target?.id === null) throw topFile();
      else await storage.patchFile(source.id, { ...name, ...(target?.id ? { folderId: target.id } : {}) });
    },
    async deleteFile(path, condition) {
      const { file } = await fileAt(path);
      if (condition?.version !== undefined && condition.version !== file.sha256) conflict();
      await storage.deleteFile(file.id, file.sha256);
    },
    async deleteFolder(path, recursive) {
      const place = await folderAt(path);
      if (place.id === null) throw missing();
      if (!recursive && (place.listing.folders.length || place.listing.files.length)) conflict();
      await storage.deleteFolder(place.id);
    },
  };
}

/** The Files page's Legal storage for this computer's firm; null when it has none (not signed in, or no DMS at the firm). */
export async function legalStorageFiles(config: ServerConfig): Promise<{ storage: LegalStorage; adapter: LegalStorageAdapter } | null> {
  const storage = await legalStorage(config);
  if (!storage) return null;
  const userId = (await readEigenweltConnection(config)).account?.userId ?? null;
  return { storage, adapter: legalStorageAdapter(storage, { userId, records: () => recordDirectory(config) }) };
}
