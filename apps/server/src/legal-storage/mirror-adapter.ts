import type { DmsTree } from "@legalwork/types/legal-storage";

import { ApiError } from "../errors.js";
import { entry } from "../file-storage/common.js";
import { fileKey } from "../project-file-sync.js";
import type { LegalStorage } from "./client.js";
import type { RoundRemote } from "./mirror-engine.js";

/**
 * A Legal storage folder and everything in it, as a mirror's round
 * (project-file-sync.ts) sees it: paths relative to the folder, a file's
 * version its sha256, the round's listing the folder's tree. An upload makes
 * the folders it needs; a delete goes to the firm's trash. In a read-only
 * mirror (the caller views the folder) nothing goes to the firm: every push
 * is refused here, before any byte goes up.
 */
type TreeFile = DmsTree["files"][number];

const missing = () => new ApiError(404, "storage_not_found", "The file is not in Legal storage any more.");
const readOnly = () => new ApiError(403, "legal_storage_read_only", "You can view this folder in Legal storage, not change it.");
const parentOf = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function mirrorAdapter(storage: LegalStorage, rootId: string, tree: DmsTree, options: { readOnly: boolean }): RoundRemote {
  const files = new Map(tree.files.map((file) => [fileKey(file.path), file]));
  const folders = new Map<string, string>([["", rootId], ...tree.folders.map((folder): [string, string] => [fileKey(folder.path), folder.id])]);
  const folderPaths = tree.folders.map((folder) => folder.path);
  const fileAt = (path: string) => {
    const file = files.get(fileKey(path));
    if (!file) throw missing();
    return file;
  };

  async function makeFolder(path: string): Promise<string> {
    const known = folders.get(fileKey(path));
    if (known) return known;
    if (options.readOnly) throw readOnly();
    const parentId = await makeFolder(parentOf(path));
    const id = await storage.createFolder({ parentId, name: nameOf(path) }).then((folder) => folder.id, async (error: unknown) => {
      // Made meanwhile, by someone else's mirror say.
      if (!(error instanceof ApiError && error.status === 409)) throw error;
      const made = (await storage.tree(rootId)).folders.find((folder) => fileKey(folder.path) === fileKey(path));
      if (!made) throw error;
      return made.id;
    });
    folders.set(fileKey(path), id);
    folderPaths.push(path);
    return id;
  }

  /** The tree as it is now, once a round, for folders deleted here. */
  let fresh: Promise<DmsTree> | null = null;

  return {
    folders: () => [...folderPaths],
    makeFolder,
    async removeFolder(path, agreed) {
      const now = await (fresh ??= storage.tree(rootId));
      const key = fileKey(path);
      const inside = (item: string) => fileKey(item).startsWith(`${key}/`);
      const folder = now.folders.find((item) => fileKey(item.path) === key);
      if (folder && (now.files.some((file) => inside(file.path)) || now.folders.some((item) => inside(item.path) && !agreed.has(fileKey(item.path))))) return "kept";
      try {
        if (folder) await storage.deleteFolder(folder.id);
        return "removed";
      } catch (error) {
        if (error instanceof ApiError && error.status === 403) return "refused";
        throw error;
      }
    },
    async listFiles() {
      return { entries: [...files.values()].map((file: TreeFile) => ({ ...entry(file.path, "file", file.size, file.updatedAt), version: file.sha256, id: file.id })) };
    },
    async download(path, destination) {
      const file = fileAt(path);
      // The service hashes every revision itself: the listed sha256 is the content's.
      if (destination === undefined) return { size: file.size, sha256: file.sha256, version: file.sha256 };
      return { ...await storage.download(file.id, destination), version: file.sha256 };
    },
    async upload(path, source, _contentType, condition) {
      if (options.readOnly) throw readOnly();
      const folderId = await makeFolder(parentOf(path));
      const ifSha256 = condition.version ?? (condition.createOnly ? undefined : files.get(fileKey(path))?.sha256);
      const file = await storage.upload({ folderId, name: nameOf(path), source, ...(ifSha256 ? { ifSha256 } : {}) });
      files.set(fileKey(path), { id: file.id, path, revision: file.revision, sha256: file.sha256, size: file.size, updatedAt: file.updatedAt });
    },
    async deleteFile(path, condition) {
      if (options.readOnly) throw readOnly();
      const file = fileAt(path);
      await storage.deleteFile(file.id, condition?.version ?? file.sha256);
      files.delete(fileKey(path));
    },
  };
}
