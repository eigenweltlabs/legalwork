import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { DmsFile, DmsFolder, DmsLimitedFolder } from "@legalwork/types/legal-storage";
import { PROJECT_MAX_FILE_BYTES } from "../../eigenwelt-projects.js";
import { ApiError } from "../../errors.js";
import { conflict } from "../../file-storage/common.js";
import { topSegments } from "../adapter.js";
import type { LegalStorage } from "../client.js";

const key = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const version = z.string().regex(/^[a-f0-9]{64}$/);
export const nativeName = z.string().min(1).refine(name =>
  name !== "." && name !== ".." && !/[/\\\0]/.test(name) && Buffer.byteLength(name) <= 255);
export const windowsName = nativeName.refine(name =>
  !/[:*?"<>|\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name));
export const transient = (name: string) => /^(?:~\$|\.~|\.DS_Store$|\._|desktop\.ini$|thumbs\.db$)|\.tmp$/i.test(name);

export const entrySchema = z.object({
  id: key, parent: key, name: nativeName, folder: z.boolean(), writable: z.boolean(),
  size: z.number().int().nonnegative(), modified: z.string(), sha: z.union([version, z.literal("")]),
});
export type Entry = z.infer<typeof entrySchema>;
export type Volume = ReturnType<typeof nativeVolume>;
export type NativeSession = {
  refresh(localOnly?: boolean): Promise<void>;
  stop(remove: boolean): Promise<void>;
};

const root: Entry = { id: "root", name: "LegalStorage", parent: "root", folder: true, writable: true, size: 0, modified: "", sha: "" };
const missing = () => new ApiError(404, "storage_not_found", "This item is unavailable.");
const denied = () => new ApiError(403, "storage_read_only", "You cannot change this item.");
const canWrite = (folder?: DmsFolder | DmsLimitedFolder) => folder?.permission === "manager" || folder?.permission === "editor";
const folderEntry = (f: DmsFolder | DmsLimitedFolder, name = f.name): Entry => ({
  id: "d_" + key.parse(f.id), parent: f.parentId ? "d_" + f.parentId : "root", name, folder: true, writable: canWrite(f),
  size: 0, modified: f.permission === "limited" ? "" : f.updatedAt, sha: "",
});
const fileEntry = (f: DmsFile, writable: boolean): Entry => ({
  id: "f_" + key.parse(f.id), parent: "d_" + key.parse(f.folderId), name: f.name, folder: false, writable,
  size: f.size, modified: f.updatedAt, sha: version.parse(f.sha256),
});
const folderId = (id: string) => {
  if (id === "root") return null;
  if (!id.startsWith("d_")) throw missing();
  return key.parse(id.slice(2));
};

export async function scratch<T>(fn: (path: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "legalstorage-"));
  try { return await fn(join(dir, "content")); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

/** Resolve every operation against the original principal. Only metadata and requested file bytes cross the OS boundary. */
export function nativeVolume(connect: () => Promise<LegalStorage>, userId: string) {
  async function list(id: string) {
    const parent = folderId(id);
    const page = await (await connect()).list(parent);
    const names = parent ? null : topSegments(page.folders, userId);
    const entries = [
      ...page.folders.map(f => folderEntry(f, names?.get(f.id))),
      ...page.files.map(f => fileEntry(f, canWrite(page.folder))),
    ];
    return entries.map(entry => {
      if (entry.parent !== id) throw missing();
      return entrySchema.parse(entry);
    });
  }

  async function item(id: string): Promise<Entry> {
    if (id === "root") return root;
    const client = await connect();
    if (id.startsWith("f_")) {
      const { file } = await client.file(key.parse(id.slice(2)));
      const { folder } = await client.folder(file.folderId);
      return entrySchema.parse(fileEntry(file, canWrite(folder)));
    }
    // Finder asks for attributes separately. Reading the folder itself avoids
    // listing unopened subfolders just to display their names. Name-only
    // ancestors are available through the listing API alone.
    const target = folderId(id);
    if (!target) throw missing();
    const { folder } = await client.folder(target).catch(error => {
      if (!(error instanceof ApiError) || error.status !== 403) throw error;
      return client.list(target);
    });
    if (!folder) throw missing();
    if (folder.parentId) return entrySchema.parse(folderEntry(folder));
    const top = (await list("root")).find(f => f.id === id);
    if (!top) throw missing();
    return top;
  }

  async function download<T>(id: string, sha: string, consume: (path: string, file: Entry) => Promise<T>) {
    const file = await item(id);
    if (file.folder || file.sha !== sha) throw conflict();
    if (file.size > PROJECT_MAX_FILE_BYTES) throw new ApiError(413, "storage_file_too_large", "File too large.");
    return scratch(async path => {
      const data = await (await connect()).download(id.slice(2), path);
      if (data.size !== file.size || data.sha256 !== sha) throw conflict();
      await connect();
      return consume(path, file);
    });
  }

  async function save(parent: string, name: string, source?: string, base?: { id: string; sha: string }): Promise<Entry> {
    nativeName.parse(name);
    if (transient(name)) throw denied();
    const destination = folderId(parent);
    if (base) {
      const previous = await item(base.id);
      if (previous.folder || previous.sha !== base.sha || previous.parent !== parent || previous.name !== name) throw conflict();
      if (!previous.writable) throw denied();
    } else if (destination && !(await item(parent)).writable) throw denied();
    if (!source && !base) {
      if (!destination && (await list("root")).some(f => f.name.toLowerCase() === name.toLowerCase())) throw conflict();
      const created = await (await connect()).createFolder({ parentId: destination, name });
      return destination ? folderEntry(created) : item("d_" + created.id);
    }
    if (!destination || !source) throw denied();
    if ((await stat(source)).size > PROJECT_MAX_FILE_BYTES) throw new ApiError(413, "storage_file_too_large", "File too large.");
    const file = await (await connect()).upload({ folderId: destination, name, source, ifSha256: base?.sha });
    return fileEntry(file, true);
  }

  async function rename(id: string, sha: string, parent: string, name: string) {
    nativeName.parse(name);
    const current = await item(id);
    if (id === "root" || !current.writable || transient(name)) throw denied();
    if (sha !== current.sha) throw conflict();
    const destination = folderId(parent);
    const client = await connect();
    if (current.folder) return folderEntry(await client.patchFolder(id.slice(2), { name, parentId: destination }));
    if (!destination) throw denied();
    return fileEntry(await client.patchFile(id.slice(2), { name, folderId: destination }), true);
  }

  async function trash(id: string, sha: string, expected?: Pick<Entry, "parent" | "name">) {
    const file = await item(id);
    if (file.folder || !file.writable) throw denied();
    if (file.sha !== sha || (expected && (expected.name !== file.name || expected.parent !== file.parent))) throw conflict();
    await (await connect()).deleteFile(id.slice(2), file.sha);
  }
  return { list, item, download, save, rename, trash };
}
