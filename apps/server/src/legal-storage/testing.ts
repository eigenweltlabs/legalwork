import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { DmsAuditEntry, DmsCrumb, DmsFile, DmsFolder, DmsLimitedFolder, DmsRevision, DmsRole, DmsTrashItem } from "@legalwork/types/legal-storage";

import { ApiError } from "../errors.js";
import type { LegalStorage } from "./client.js";

/**
 * An in-memory Legal storage for tests, for one caller (`me`): folders with
 * the caller's role on each (or `limited`, or `none` for no access), files
 * with every revision's bytes, and a trash.
 */
type Folder = Omit<DmsFolder, "permission"> & { permission: DmsRole | "limited" | "none"; deleted: boolean };
type File = { id: string; folderId: string; name: string; revisions: (DmsRevision & { content: Buffer })[]; deleted: boolean; updatedAt: string };

export type FakeLegalStorage = LegalStorage & {
  folders: Map<string, Folder>;
  files: Map<string, File>;
  /** A folder as someone made it, `me` by default. */
  addFolder(input: { parentId: string | null; name: string; ownerUserId?: string; permission?: Folder["permission"]; shared?: boolean }): string;
  /** A file, or a new revision of it, as someone else saved it. */
  put(folderId: string, name: string, content: string): DmsFile;
  content(folderId: string, name: string): string | null;
  calls: string[];
  /** What the firm's audit holds, oldest first. */
  audits: DmsAuditEntry[];
};

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const failure = (status: number, message: string) => new ApiError(status, status === 409 ? "intake_conflict" : status === 404 ? "intake_not_found" : "intake_forbidden", message);
const key = (name: string) => name.toLowerCase();

export function fakeLegalStorage(me = "user-me"): FakeLegalStorage {
  const folders = new Map<string, Folder>();
  const files = new Map<string, File>();
  const calls: string[] = [];
  const audits: DmsAuditEntry[] = [];
  let clock = Date.parse("2026-12-01T10:00:00Z");
  const now = () => new Date(clock += 1000).toISOString();

  const live = (id: string | null) => {
    if (id === null) return null;
    const folder = folders.get(id);
    if (!folder || folder.deleted) throw failure(404, "No such folder.");
    if (folder.permission === "none") throw failure(403, "No access.");
    return folder;
  };
  const writable = (id: string) => {
    const folder = live(id);
    if (!folder || folder.permission === "viewer" || folder.permission === "limited") throw failure(403, "You may not change this folder.");
    return folder;
  };
  const wire = (folder: Folder): DmsFolder | DmsLimitedFolder => {
    if (folder.permission === "limited" || folder.permission === "none") return { id: folder.id, parentId: folder.parentId, name: folder.name, permission: "limited" };
    const { deleted: _deleted, ...rest } = folder;
    // Shared here, or by a folder above.
    return { ...rest, permission: folder.permission, shared: crumbs(folder.id).some((crumb) => folders.get(crumb.id)?.shared) };
  };
  const full = (folder: Folder): DmsFolder => {
    const wired = wire(folder);
    if (wired.permission === "limited") throw failure(403, "You only see this folder's name.");
    return wired;
  };
  const fileWire = (file: File): DmsFile => {
    const last = file.revisions.at(-1);
    if (!last) throw failure(404, "No content.");
    return { id: file.id, folderId: file.folderId, name: file.name, revision: last.number, sha256: last.sha256, size: last.size, contentType: last.contentType, updatedAt: file.updatedAt, updatedByUserId: last.createdByUserId };
  };
  const crumbs = (id: string | null): DmsCrumb[] => {
    const path: DmsCrumb[] = [];
    for (let folder = id ? folders.get(id) : undefined; folder; folder = folder.parentId ? folders.get(folder.parentId) : undefined)
      path.unshift({ id: folder.id, name: folder.name, limited: folder.permission === "limited" });
    return path;
  };
  const childFolders = (parentId: string | null) => [...folders.values()].filter((folder) => folder.parentId === parentId && !folder.deleted && folder.permission !== "none");
  const childFiles = (folderId: string) => [...files.values()].filter((file) => file.folderId === folderId && !file.deleted);
  const taken = (parentId: string | null, name: string, except?: string) => parentId === null
    ? childFolders(null).some((folder) => folder.ownerUserId === me && key(folder.name) === key(name) && folder.id !== except)
    : [...childFolders(parentId), ...childFiles(parentId)].some((item) => key(item.name) === key(name) && item.id !== except);
  const below = (id: string): string[] => [id, ...childFolders(id).flatMap((folder) => below(folder.id))];
  const deletedAt = new Map<string, string>();

  const storage: FakeLegalStorage = {
    folders, files, calls, audits,
    addFolder({ parentId, name, ownerUserId = me, permission = "manager", shared = false }) {
      const id = randomUUID(), at = now();
      folders.set(id, { id, parentId, name, ownerUserId, permission, access: "members", orgRole: "editor", members: [], record: null, shared, createdAt: at, updatedAt: at, deleted: false });
      return id;
    },
    put(folderId, name, content) {
      const data = Buffer.from(content);
      const existing = childFiles(folderId).find((file) => key(file.name) === key(name));
      const file = existing ?? { id: randomUUID(), folderId, name, revisions: [], deleted: false, updatedAt: now() };
      file.revisions.push({ number: file.revisions.length + 1, sha256: sha(data), size: data.length, contentType: "text/plain", createdAt: now(), createdByUserId: "user-other", restoredFrom: null, content: data });
      file.updatedAt = now();
      files.set(file.id, file);
      return fileWire(file);
    },
    content(folderId, name) {
      const file = childFiles(folderId).find((item) => key(item.name) === key(name));
      return file?.revisions.at(-1)?.content.toString() ?? null;
    },
    async list(parentId) {
      calls.push(`list ${parentId ?? "top"}`);
      const folder = live(parentId);
      return { ...(folder ? { folder: wire(folder) } : {}), path: crumbs(parentId), folders: childFolders(parentId).map(wire), files: folder ? childFiles(folder.id).map(fileWire) : [] };
    },
    async folder(id) {
      const folder = live(id);
      if (!folder) throw failure(404, "No such folder.");
      return { folder: full(folder), path: crumbs(id), inherited: [] };
    },
    async recordFolders(record) {
      calls.push(`record ${record.kind} ${record.id}`);
      const named = [...folders.values()].filter((folder) => !folder.deleted && folder.permission !== "limited" && folder.permission !== "none"
        && folder.record?.kind === record.kind && folder.record.id === record.id);
      return { record, folders: named.map((folder) => ({ folder: full(folder), path: crumbs(folder.id) })) };
    },
    async createFolder({ parentId, name, unique }) {
      if (parentId) writable(parentId);
      let chosen = name;
      for (let index = 2; taken(parentId, chosen); index++) {
        if (!unique) throw failure(409, "A folder of that name is there already.");
        chosen = `${name} (${index})`;
      }
      const folder = folders.get(storage.addFolder({ parentId, name: chosen }));
      if (!folder) throw failure(404, "No such folder.");
      return full(folder);
    },
    async patchFolder(id, patch) {
      const folder = writable(id);
      if (patch.parentId !== undefined && patch.parentId !== null) writable(patch.parentId);
      const parentId = patch.parentId === undefined ? folder.parentId : patch.parentId;
      if (parentId === null && folder.parentId !== null && folder.permission !== "manager") throw failure(403, "only a manager of this folder may do that");
      if (parentId === null && folder.parentId === null && patch.name !== undefined && folder.ownerUserId !== me) throw failure(403, "only its owner renames a folder at the top");
      if ((patch.name !== undefined || patch.parentId !== undefined) && taken(parentId, patch.name ?? folder.name, id)) throw failure(409, "Taken.");
      Object.assign(folder, { ...(patch.name !== undefined ? { name: patch.name } : {}), parentId, ...(patch.record !== undefined ? { record: patch.record } : {}), updatedAt: now() });
      return full(folder);
    },
    async share(id, input) {
      const folder = writable(id);
      if (folder.permission !== "manager") throw failure(403, "Managers share.");
      Object.assign(folder, input, { shared: input.access === "org" || input.members.length > 0 });
      // A manager who is not the owner may share it away from themselves.
      if (folder.ownerUserId !== me && input.access === "members" && !input.members.some((member) => member.userId === me)) {
        folder.permission = "none";
        return null;
      }
      return full(folder);
    },
    async deleteFolder(id) {
      writable(id);
      const at = now();
      for (const inside of below(id)) {
        const folder = folders.get(inside);
        if (folder) folder.deleted = true;
        for (const file of childFiles(inside)) file.deleted = true;
      }
      deletedAt.set(id, at);
    },
    async restoreFolder(id) {
      const folder = folders.get(id);
      if (!folder) throw failure(404, "Not in the trash.");
      folder.deleted = false;
      for (const inside of below(id)) for (const file of files.values()) if (file.folderId === inside) file.deleted = false;
      deletedAt.delete(id);
    },
    async tree(id) {
      calls.push(`tree ${id}`);
      live(id);
      const result: Awaited<ReturnType<LegalStorage["tree"]>> = { folders: [], files: [] };
      const walk = (folderId: string, prefix: string) => {
        for (const file of childFiles(folderId)) {
          const wired = fileWire(file);
          result.files.push({ id: file.id, path: `${prefix}${file.name}`, revision: wired.revision, sha256: wired.sha256, size: wired.size, updatedAt: wired.updatedAt });
        }
        for (const folder of childFolders(folderId)) {
          result.folders.push({ id: folder.id, path: `${prefix}${folder.name}` });
          walk(folder.id, `${prefix}${folder.name}/`);
        }
      };
      walk(id, "");
      return result;
    },
    async access(_id, userIds) {
      return { access: userIds.map((userId) => ({ userId, role: userId === me ? "manager" : null })) };
    },
    async file(id) {
      const file = files.get(id);
      if (!file || file.deleted) throw failure(404, "No such file.");
      return { file: fileWire(file), revisions: file.revisions.map(({ content: _content, ...revision }) => revision), path: crumbs(file.folderId) };
    },
    async upload({ folderId, name, source, ifSha256 }) {
      calls.push(`upload ${name}`);
      writable(folderId);
      const data = await readFile(source);
      const existing = childFiles(folderId).find((file) => key(file.name) === key(name));
      if (existing ? ifSha256 !== existing.revisions.at(-1)?.sha256 : childFolders(folderId).some((folder) => key(folder.name) === key(name)) || ifSha256 !== undefined)
        throw failure(409, "Changed or taken.");
      const file = existing ?? { id: randomUUID(), folderId, name, revisions: [], deleted: false, updatedAt: now() };
      file.revisions.push({ number: file.revisions.length + 1, sha256: sha(data), size: data.length, contentType: "application/octet-stream", createdAt: now(), createdByUserId: me, restoredFrom: null, content: data });
      file.updatedAt = now();
      files.set(file.id, file);
      return fileWire(file);
    },
    async download(id, target, revision) {
      calls.push("download " + id);
      const file = files.get(id);
      if (!file) throw failure(404, "No such file.");
      live(file.folderId);
      const chosen = revision ? file.revisions.find((item) => item.number === revision) : file.revisions.at(-1);
      if (!chosen) throw failure(404, "No such revision.");
      await writeFile(target, chosen.content, { flag: "wx" });
      return { size: chosen.size, sha256: chosen.sha256 };
    },
    async patchFile(id, patch) {
      const file = files.get(id);
      if (!file || file.deleted) throw failure(404, "No such file.");
      writable(file.folderId);
      if (patch.folderId) writable(patch.folderId);
      if (taken(patch.folderId ?? file.folderId, patch.name ?? file.name, id)) throw failure(409, "Taken.");
      Object.assign(file, patch, { updatedAt: now() });
      return fileWire(file);
    },
    async deleteFile(id, ifSha256) {
      calls.push(`delete ${id}`);
      const file = files.get(id);
      if (!file || file.deleted) throw failure(404, "No such file.");
      writable(file.folderId);
      if (ifSha256 !== undefined && ifSha256 !== file.revisions.at(-1)?.sha256) throw failure(409, "Changed.");
      file.deleted = true;
      deletedAt.set(id, now());
    },
    async restoreFile(id) {
      const file = files.get(id);
      if (!file) throw failure(404, "Not in the trash.");
      file.deleted = false;
      deletedAt.delete(id);
    },
    async restoreRevision(id, n) {
      const file = files.get(id);
      const from = file?.revisions.find((revision) => revision.number === n);
      if (!file || !from) throw failure(404, "No such revision.");
      writable(file.folderId);
      const revision = { ...from, number: file.revisions.length + 1, createdAt: now(), createdByUserId: me, restoredFrom: n };
      file.revisions.push(revision);
      const { content: _content, ...wired } = revision;
      return wired;
    },
    async audit(id, cursor) {
      const folder = live(id);
      if (folder?.permission !== "manager") throw failure(403, "only a manager of this folder may do that");
      const inFolder = (entry: DmsAuditEntry) => {
        const at = entry.fileId ? files.get(entry.fileId)?.folderId ?? entry.folderId : entry.folderId;
        return crumbs(at).some((crumb) => crumb.id === id);
      };
      const newest = audits.filter(inFolder).reverse();
      const from = cursor ? newest.findIndex((entry) => entry.id === cursor) + 1 : 0;
      const page = newest.slice(from, from + 2);
      return { entries: page, nextCursor: from + 2 < newest.length ? page.at(-1)?.id ?? null : null };
    },
    async trash() {
      const items: DmsTrashItem[] = [];
      for (const [id, at] of deletedAt) {
        const folder = folders.get(id), file = files.get(id);
        const item: Pick<DmsTrashItem, "kind" | "name" | "path"> | null = folder ? { kind: "folder", name: folder.name, path: crumbs(folder.parentId).map((crumb) => crumb.name) }
          : file ? { kind: "file", name: file.name, path: crumbs(file.folderId).map((crumb) => crumb.name) } : null;
        if (item) items.push({ ...item, id, deletedAt: at, deletedByUserId: me });
      }
      return items.reverse();
    },
  };
  return storage;
}
