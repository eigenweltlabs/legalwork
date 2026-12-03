import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageEntry } from "@legalwork/types/file-storage";
import type { DmsTree } from "@legalwork/types/legal-storage";

import { ApiError } from "../errors.js";
import { entry, pageEntries, type StorageAdapter, type WriteCondition } from "../file-storage/common.js";
import { fileKey } from "../project-file-sync.js";
import type { LegalStorage } from "./client.js";

/**
 * A Legal storage folder and everything in it as one StorageAdapter, for a
 * mirror (project-file-sync.ts): paths relative to the folder, a file's
 * version its sha256. The round's listing is one `GET /folders/:id/tree`;
 * an upload makes the folders it needs; a delete goes to the firm's trash.
 */
export type MirrorAdapter = StorageAdapter & { folders(): string[] };
type TreeFile = DmsTree["files"][number];

const missing = () => new ApiError(404, "storage_not_found", "The file is not in Legal storage any more.");
const parentOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

export function mirrorAdapter(storage: LegalStorage, rootId: string): MirrorAdapter {
  let files = new Map<string, TreeFile>();
  let folders = new Map<string, string>([["", rootId]]);
  let folderPaths: string[] = [];
  let loaded: Promise<void> | null = null;
  const load = () => loaded = storage.tree(rootId).then((tree) => {
    files = new Map(tree.files.map((file) => [fileKey(file.path), file]));
    folders = new Map([["", rootId], ...tree.folders.map((folder): [string, string] => [fileKey(folder.path), folder.id])]);
    folderPaths = tree.folders.map((folder) => folder.path);
  });
  const current = () => loaded ?? load();
  const fileAt = async (path: string) => {
    await current();
    const file = files.get(fileKey(path));
    if (!file) throw missing();
    return file;
  };
  const toEntry = (file: TreeFile): StorageEntry => ({ ...entry(file.path, "file", file.size, file.updatedAt), version: file.sha256, id: file.id });

  async function folderFor(path: string): Promise<string> {
    await current();
    const known = folders.get(fileKey(path));
    if (known) return known;
    const parentId = await folderFor(parentOf(path));
    const id = await storage.createFolder({ parentId, name: path.slice(path.lastIndexOf("/") + 1) }).then((folder) => folder.id, async (error: unknown) => {
      // Made meanwhile, by someone else's mirror say.
      if (!(error instanceof ApiError && error.status === 409)) throw error;
      await load();
      const made = folders.get(fileKey(path));
      if (!made) throw error;
      return made;
    });
    folders.set(fileKey(path), id);
    folderPaths.push(path);
    return id;
  }

  async function upload(path: string, source: string, condition: WriteCondition) {
    const folderId = await folderFor(parentOf(path));
    const ifSha256 = condition.version ?? (condition.createOnly ? undefined : files.get(fileKey(path))?.sha256);
    const file = await storage.upload({ folderId, name: path.slice(path.lastIndexOf("/") + 1), source, ...(ifSha256 ? { ifSha256 } : {}) });
    files.set(fileKey(path), { id: file.id, path, revision: file.revision, sha256: file.sha256, size: file.size, updatedAt: file.updatedAt });
  }

  return {
    folders: () => [...folderPaths],
    async listFiles() {
      await load();
      return { entries: [...files.values()].map(toEntry) };
    },
    async list(path, cursor) {
      await load();
      const prefix = path ? `${path}/` : "";
      const children = new Map<string, StorageEntry>();
      for (const folder of folderPaths) {
        const name = folder.startsWith(prefix) ? folder.slice(prefix.length).split("/")[0] : "";
        if (name) children.set(name, entry(`${prefix}${name}`, "folder"));
      }
      for (const file of files.values()) if (parentOf(file.path) === path) children.set(file.path.slice(prefix.length), toEntry(file));
      return pageEntries([...children.values()], cursor);
    },
    async stat(path) {
      const file = await fileAt(path).catch(() => null);
      return file && { size: file.size, version: file.sha256 };
    },
    async read(path) {
      const file = await fileAt(path);
      const folder = await mkdtemp(join(tmpdir(), "legalwork-mirror-"));
      try {
        await storage.download(file.id, join(folder, "file"));
        return { data: await readFile(join(folder, "file")), size: file.size, version: file.sha256 };
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
    async download(path, destination) {
      const file = await fileAt(path);
      // The service hashes every revision itself: the listed sha256 is the content's.
      if (destination === undefined) return { size: file.size, sha256: file.sha256, version: file.sha256 };
      return { ...await storage.download(file.id, destination), version: file.sha256 };
    },
    async write(path, data, _contentType, condition) {
      const folder = await mkdtemp(join(tmpdir(), "legalwork-mirror-"));
      try {
        await writeFile(join(folder, "file"), data);
        await upload(path, join(folder, "file"), condition);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
    upload: (path, source, _contentType, condition) => upload(path, source, condition),
    async mkdir(path) {
      await folderFor(path);
    },
    async deleteFile(path, condition) {
      const file = await fileAt(path);
      await storage.deleteFile(file.id, condition?.version ?? file.sha256);
      files.delete(fileKey(path));
    },
  };
}
