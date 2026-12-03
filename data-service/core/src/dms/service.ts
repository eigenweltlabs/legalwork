// What Legal storage does: folders and files, revisions, trash, sharing and
// audit. Each change is one transaction with its audit row.
//
// Names are unique per folder across its folders and files, case aside,
// under the folder's row lock; at the top, per owner, under a lock of their
// own, so nobody learns another's private names. A write that changes the
// tree's shape (a move, a delete to or restore from trash) holds the firm's
// tree lock alone; every other write shares it. A file's writes hold its
// folder's lock.

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "../db/client.ts";
import { dmsAudit, dmsFiles, dmsFolderMembers, dmsFolders, dmsRevisions } from "../db/schema.ts";
import { loadOrgMembers } from "../host/index.ts";
import { IntakeError } from "../http/errors.ts";
import { checkedMemberIds } from "../projects/wire.ts";
import {
  type Chain, crumbs, type DmsCaller, EDITOR, folderFor, inherited, loadChains, MANAGER, rankIn, roleOf, toFolder, VIEWER,
} from "./access.ts";
import { contentLinks, ensureContent } from "./storage.ts";
import {
  type DmsAuditEntry, type DmsFile, type DmsRecord, type DmsRole, type DmsTrashItem, type FileRow, numberedName, toFile, toRevision,
} from "./wire.ts";

const AUDIT_PAGE = 100;
const TRASH_SCAN = 2000;

async function treeLock(caller: DmsCaller, alone: boolean): Promise<void> {
  await db.execute(alone
    ? sql`select pg_advisory_xact_lock(hashtext('legalwork.dms.tree'), hashtext(${caller.orgId}))`
    : sql`select pg_advisory_xact_lock_shared(hashtext('legalwork.dms.tree'), hashtext(${caller.orgId}))`);
}

async function lockFolder(id: string): Promise<void> {
  await db.select({ id: dmsFolders.id }).from(dmsFolders).where(eq(dmsFolders.id, id)).for("update");
}

/** Names in a folder, or at an owner's top. */
async function lockPlace(caller: DmsCaller, parentId: string | null, ownerUserId: string): Promise<void> {
  if (parentId !== null) return lockFolder(parentId);
  await db.execute(sql`select pg_advisory_xact_lock(hashtext('legalwork.dms.top'), hashtext(${`${caller.orgId}/${ownerUserId}`}))`);
}

async function audit(caller: DmsCaller, action: string, target: { folderId: string; fileId?: string; revision?: number }, details: Record<string, unknown>) {
  await db.insert(dmsAudit).values({ orgId: caller.orgId, userId: caller.userId, action, folderId: target.folderId, fileId: target.fileId ?? null, revision: target.revision ?? null, details });
}

async function currentRevision(file: FileRow) {
  const [revision] = await db.select().from(dmsRevisions).where(and(eq(dmsRevisions.fileId, file.id), eq(dmsRevisions.number, file.currentRevision)));
  return revision;
}

const fileWire = async (file: FileRow): Promise<DmsFile> => toFile(file, await currentRevision(file));

/** What has this name in the place, case aside: a live folder, or a live file. */
async function takenBy(caller: DmsCaller, parentId: string | null, ownerUserId: string, name: string, except?: string): Promise<"folder" | FileRow | null> {
  const [folder] = await db.select({ id: dmsFolders.id }).from(dmsFolders).where(and(
    eq(dmsFolders.orgId, caller.orgId), isNull(dmsFolders.deletedAt), sql`lower(${dmsFolders.name}) = lower(${name})`,
    parentId === null ? and(isNull(dmsFolders.parentId), eq(dmsFolders.ownerUserId, ownerUserId)) : eq(dmsFolders.parentId, parentId),
    except === undefined ? undefined : ne(dmsFolders.id, except),
  )).limit(1);
  if (folder) return "folder";
  if (parentId === null) return null;
  const [file] = await db.select().from(dmsFiles).where(and(
    eq(dmsFiles.folderId, parentId), isNull(dmsFiles.deletedAt), sql`lower(${dmsFiles.name}) = lower(${name})`,
    except === undefined ? undefined : ne(dmsFiles.id, except),
  )).limit(1);
  return file ?? null;
}

async function assertFree(caller: DmsCaller, parentId: string | null, ownerUserId: string, name: string, except?: string): Promise<void> {
  const taken = await takenBy(caller, parentId, ownerUserId, name, except);
  if (taken === null) return;
  throw new IntakeError(409, "conflict", `“${name}” is taken here`, taken === "folder" ? { file: null } : { file: await fileWire(taken) });
}

/** The name, or the first `name (n)` free in the place. */
async function freeName(caller: DmsCaller, parentId: string | null, ownerUserId: string, name: string, file: boolean, except: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : numberedName(name, n, file);
    if (await takenBy(caller, parentId, ownerUserId, candidate, except) === null) return candidate;
  }
}

// --- Folders -------------------------------------------------------------------

export async function folderInfo(caller: DmsCaller, id: string) {
  const { chain, rank } = await folderFor(caller, id, VIEWER);
  return { folder: toFolder(chain, rank), path: crumbs(chain, caller.userId), inherited: inherited(chain) };
}

/** A new folder, its maker's; at the top, or in a folder they edit. The same id again is the same folder. */
export async function createFolder(caller: DmsCaller, input: { id?: string; parentId: string | null; name: string }) {
  return db.transaction(async () => {
    await treeLock(caller, false);
    await lockPlace(caller, input.parentId, caller.userId);
    const above: Chain = input.parentId === null ? [] : (await folderFor(caller, input.parentId, EDITOR)).chain;
    const id = input.id ?? randomUUID();
    const [existing] = await db.select().from(dmsFolders).where(eq(dmsFolders.id, id));
    if (existing) {
      if (existing.ownerUserId !== caller.userId || existing.parentId !== input.parentId || existing.name !== input.name || existing.deletedAt !== null) {
        throw new IntakeError(409, "duplicate", "that folder id is taken");
      }
      const { chain, rank } = await folderFor(caller, id, VIEWER);
      return { created: false, folder: toFolder(chain, rank) };
    }
    await assertFree(caller, input.parentId, caller.userId, input.name);
    // Another firm's id is hidden by row security, and taken.
    const [row] = await db.insert(dmsFolders).values({ id, orgId: caller.orgId, parentId: input.parentId, name: input.name, ownerUserId: caller.userId })
      .onConflictDoNothing().returning();
    if (!row) throw new IntakeError(409, "duplicate", "that folder id is taken");
    await audit(caller, "folder.create", { folderId: id }, { name: input.name, parentId: input.parentId });
    return { created: true, folder: toFolder([{ ...row, members: [] }, ...above], MANAGER) };
  });
}

/**
 * Rename and move (editors; a move needs edit rights where it goes, and only
 * the owner moves a folder to the top, theirs), and the Back Office record
 * the folder is about (managers).
 */
export async function updateFolder(caller: DmsCaller, id: string, input: { name?: string; parentId?: string | null; record?: DmsRecord | null }) {
  return db.transaction(async () => {
    await treeLock(caller, input.parentId !== undefined);
    await lockFolder(id);
    const { chain } = await folderFor(caller, id, input.record === undefined ? EDITOR : MANAGER);
    const row = chain[0];
    const parentId = input.parentId === undefined ? row.parentId : input.parentId;
    const name = input.name ?? row.name;
    const moved = parentId !== row.parentId, renamed = name !== row.name;
    let above = chain.slice(1);
    if (moved && parentId === null) {
      if (row.ownerUserId !== caller.userId) throw new IntakeError(403, "forbidden", "only its owner moves a folder to the top");
      above = [];
    } else if (moved && parentId !== null) {
      await lockFolder(parentId);
      above = (await folderFor(caller, parentId, EDITOR)).chain;
      if (above.some((folder) => folder.id === id)) throw new IntakeError(400, "invalid_request", "a folder can't go into itself or a folder in it");
    }
    if (moved || renamed) {
      await lockPlace(caller, parentId, row.ownerUserId);
      await assertFree(caller, parentId, row.ownerUserId, name, id);
    }
    const record = input.record === undefined ? {} : { recordKind: input.record?.kind ?? null, recordId: input.record?.id ?? null };
    const [updated] = await db.update(dmsFolders).set({ name, parentId, ...record, updatedAt: new Date() }).where(eq(dmsFolders.id, id)).returning();
    if (renamed) await audit(caller, "folder.rename", { folderId: id }, { from: row.name, to: name });
    if (moved) await audit(caller, "folder.move", { folderId: id }, { from: row.parentId, to: parentId });
    if (input.record !== undefined) await audit(caller, "folder.link", { folderId: id }, { record: input.record });
    const next = [{ ...updated, members: row.members }, ...above];
    return toFolder(next, rankIn(next, caller.userId));
  });
}

/** Who has access, with which role (managers). Answers the folder as the caller now sees it, if at all. */
export async function shareFolder(caller: DmsCaller, id: string, input: { access: "org" | "members"; orgRole: DmsRole; members: { userId: string; role: DmsRole }[] }) {
  return db.transaction(async () => {
    await lockFolder(id);
    const { chain } = await folderFor(caller, id, MANAGER);
    const row = chain[0];
    const roles = new Map(input.members.map((member) => [member.userId, member.role]));
    const members = (await checkedMemberIds(caller.orgId, row.ownerUserId, [...roles.keys()]))
      .flatMap((userId) => { const role = roles.get(userId); return role ? [{ userId, role }] : []; });
    const [updated] = await db.update(dmsFolders).set({ access: input.access, orgRole: input.orgRole, updatedAt: new Date() }).where(eq(dmsFolders.id, id)).returning();
    await db.delete(dmsFolderMembers).where(eq(dmsFolderMembers.folderId, id));
    if (members.length > 0) await db.insert(dmsFolderMembers).values(members.map((member) => ({ folderId: id, orgId: caller.orgId, ...member })));
    await audit(caller, "folder.share", { folderId: id }, { access: input.access, orgRole: input.orgRole, members });
    const next = [{ ...updated, members }, ...chain.slice(1)];
    const rank = rankIn(next, caller.userId);
    return rank > 0 ? toFolder(next, rank) : null;
  });
}

/** To trash, with everything in it, as one deletion. Already there is fine. */
export async function deleteFolder(caller: DmsCaller, id: string): Promise<void> {
  await db.transaction(async () => {
    await treeLock(caller, true);
    const { chain } = await folderFor(caller, id, EDITOR, true);
    if (chain[0].deletedAt !== null) return;
    const inside = await db.execute<{ id: string }>(sql`with recursive inside(id) as (
        select ${id}::uuid union select f.id from dms_folders f join inside i on f.parent_id = i.id where f.deleted_at is null
      ) select id from inside`);
    const ids = inside.rows.map((row) => row.id);
    const gone = { deletedAt: new Date(), deletedBy: caller.userId, deletionId: randomUUID() };
    await db.update(dmsFolders).set(gone).where(and(inArray(dmsFolders.id, ids), isNull(dmsFolders.deletedAt)));
    await db.update(dmsFiles).set(gone).where(and(inArray(dmsFiles.folderId, ids), isNull(dmsFiles.deletedAt)));
    await audit(caller, "folder.delete", { folderId: id }, { name: chain[0].name, folders: ids.length });
  });
}

const parentInTrash = (folder: { id: string; name: string }) =>
  new IntakeError(409, "conflict", `“${folder.name}” is in the trash: restore it first`, { folder: { id: folder.id, name: folder.name } });

/** From trash, with what went with it, under its id; a taken name becomes `name (2)`. */
export async function restoreFolder(caller: DmsCaller, id: string) {
  return db.transaction(async () => {
    await treeLock(caller, true);
    const { chain, rank } = await folderFor(caller, id, EDITOR, true);
    const row = chain[0];
    if (row.deletedAt === null || row.deletionId === null) return toFolder(chain, rank);
    if (chain.length > 1 && chain[1].deletedAt !== null) throw parentInTrash(chain[1]);
    await lockPlace(caller, row.parentId, row.ownerUserId);
    const name = await freeName(caller, row.parentId, row.ownerUserId, row.name, false, id);
    const back = { deletedAt: null, deletedBy: null, deletionId: null };
    const [restored] = await db.update(dmsFolders).set({ ...back, name }).where(eq(dmsFolders.id, id)).returning();
    await db.update(dmsFolders).set(back).where(and(eq(dmsFolders.orgId, caller.orgId), eq(dmsFolders.deletionId, row.deletionId)));
    await db.update(dmsFiles).set(back).where(and(eq(dmsFiles.orgId, caller.orgId), eq(dmsFiles.deletionId, row.deletionId)));
    await audit(caller, "folder.restore", { folderId: id }, { name });
    return toFolder([{ ...restored, members: row.members }, ...chain.slice(1)], rank);
  });
}

/** Everything below the folder, by path relative to it, for mirrors. */
export async function folderTree(caller: DmsCaller, id: string) {
  await folderFor(caller, id, VIEWER);
  const folders = (await db.execute<{ id: string; path: string }>(sql`with recursive tree(id, path, depth) as (
      select f.id, f.name, 1 from dms_folders f where f.parent_id = ${id}::uuid and f.deleted_at is null
      union all
      select f.id, t.path || '/' || f.name, t.depth + 1 from dms_folders f join tree t on f.parent_id = t.id where f.deleted_at is null and t.depth < 1000
    ) select id, path from tree order by path`)).rows.map((row) => ({ id: row.id, path: row.path }));
  const paths = new Map<string, string>([[id, ""], ...folders.map((folder): [string, string] => [folder.id, folder.path])]);
  const files = await db.select({ file: dmsFiles, revision: dmsRevisions }).from(dmsFiles)
    .innerJoin(dmsRevisions, and(eq(dmsRevisions.fileId, dmsFiles.id), eq(dmsRevisions.number, dmsFiles.currentRevision)))
    .where(and(inArray(dmsFiles.folderId, [...paths.keys()]), isNull(dmsFiles.deletedAt)));
  return {
    folders,
    files: files.map(({ file, revision }) => {
      const dir = paths.get(file.folderId);
      return { id: file.id, path: dir ? `${dir}/${file.name}` : file.name, revision: revision.number, sha256: revision.sha256, size: revision.size, updatedAt: file.updatedAt.toISOString() };
    }).sort((a, b) => a.path.localeCompare(b.path)),
  };
}

/** Which of these people may open the folder, and with which role. Anyone who may open it may ask. */
export async function folderAccess(caller: DmsCaller, id: string, userIds: string[]) {
  const { chain } = await folderFor(caller, id, VIEWER);
  const firm = new Set((await loadOrgMembers(caller.orgId)).map((member) => member.userId));
  return { access: userIds.map((userId) => ({ userId, role: firm.has(userId) ? roleOf(rankIn(chain, userId)) : null })) };
}

/** The audit of a folder and everything ever in it, newest first (managers). */
export async function folderAudit(caller: DmsCaller, id: string, cursor: number | null) {
  await folderFor(caller, id, MANAGER, true);
  const inside = (await db.execute<{ id: string }>(sql`with recursive inside(id) as (
      select ${id}::uuid union select f.id from dms_folders f join inside i on f.parent_id = i.id
    ) select id from inside`)).rows.map((row) => row.id);
  const rows = await db.select().from(dmsAudit).where(and(
    eq(dmsAudit.orgId, caller.orgId),
    or(inArray(dmsAudit.folderId, inside), inArray(dmsAudit.fileId, db.select({ id: dmsFiles.id }).from(dmsFiles).where(inArray(dmsFiles.folderId, inside)))),
    cursor === null ? undefined : lt(dmsAudit.id, cursor),
  )).orderBy(desc(dmsAudit.id)).limit(AUDIT_PAGE + 1);
  const page = rows.slice(0, AUDIT_PAGE);
  const entries: DmsAuditEntry[] = page.map((row) => ({
    id: String(row.id), at: row.at.toISOString(), userId: row.userId, action: row.action,
    folderId: row.folderId, fileId: row.fileId, revision: row.revision, details: row.details,
  }));
  return { entries, nextCursor: rows.length > AUDIT_PAGE ? String(page[page.length - 1].id) : null };
}

/** What the caller may restore, newest first: a deleted folder once, not what went with it. */
export async function trash(caller: DmsCaller): Promise<{ items: DmsTrashItem[] }> {
  const parent = alias(dmsFolders, "parent");
  const folders = await db.select({ row: dmsFolders }).from(dmsFolders).leftJoin(parent, eq(parent.id, dmsFolders.parentId))
    .where(and(eq(dmsFolders.orgId, caller.orgId), isNotNull(dmsFolders.deletedAt), sql`${parent.deletionId} is distinct from ${dmsFolders.deletionId}`))
    .orderBy(desc(dmsFolders.deletedAt)).limit(TRASH_SCAN);
  const files = await db.select({ row: dmsFiles }).from(dmsFiles).innerJoin(parent, eq(parent.id, dmsFiles.folderId))
    .where(and(eq(dmsFiles.orgId, caller.orgId), isNotNull(dmsFiles.deletedAt), sql`${parent.deletionId} is distinct from ${dmsFiles.deletionId}`))
    .orderBy(desc(dmsFiles.deletedAt)).limit(TRASH_SCAN);
  const chains = await loadChains(caller, [...folders.map(({ row }) => row.id), ...files.map(({ row }) => row.folderId)]);
  const item = (kind: "folder" | "file", row: { id: string; name: string; deletedAt: Date | null; deletedBy: string | null }, chain: Chain | undefined, above: Chain): DmsTrashItem[] =>
    chain && rankIn(chain, caller.userId) >= EDITOR && row.deletedAt !== null && row.deletedBy !== null
      ? [{ kind, id: row.id, name: row.name, path: above.map((folder) => folder.name).reverse(), deletedAt: row.deletedAt.toISOString(), deletedByUserId: row.deletedBy }]
      : [];
  const items = [
    ...folders.flatMap(({ row }) => { const chain = chains.get(row.id); return item("folder", row, chain, chain?.slice(1) ?? []); }),
    ...files.flatMap(({ row }) => { const chain = chains.get(row.folderId); return item("file", row, chain, chain ?? []); }),
  ];
  return { items: items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)) };
}

// --- Files ---------------------------------------------------------------------

/** A file the caller may `need` on, by its folder's rank: 404 when they cannot open it, 403 when they may do less. */
async function fileFor(caller: DmsCaller, id: string, need: number, deleted = false) {
  const [file] = await db.select().from(dmsFiles).where(and(eq(dmsFiles.id, id), eq(dmsFiles.orgId, caller.orgId)));
  const chain = file ? (await loadChains(caller, [file.folderId])).get(file.folderId) : undefined;
  const rank = chain ? rankIn(chain, caller.userId) : 0;
  if (!file || !chain || rank === 0 || (!deleted && file.deletedAt !== null)) throw new IntakeError(404, "not_found", "no such file");
  if (rank < need) throw new IntakeError(403, "forbidden", "you may only read this file");
  return { file, chain };
}

/** In a transaction: the file, read again under its folder's lock. */
async function lockedFile(caller: DmsCaller, id: string, need: number, deleted = false) {
  const [found] = await db.select({ folderId: dmsFiles.folderId }).from(dmsFiles).where(and(eq(dmsFiles.id, id), eq(dmsFiles.orgId, caller.orgId)));
  if (found) await lockFolder(found.folderId);
  return fileFor(caller, id, need, deleted);
}

const fileConflict = (message: string, file: DmsFile | null) => new IntakeError(409, "conflict", message, { file });

/**
 * A new file, or a new revision of the live file of that name. Without
 * `ifSha256` it only creates; with it, the file's current content must be
 * that one. The same content again changes nothing.
 */
export async function putFile(caller: DmsCaller, input: { folderId: string; name: string; sha256: string; size: number; contentType?: string; ifSha256?: string }) {
  await folderFor(caller, input.folderId, EDITOR);
  await ensureContent(caller, input.sha256, input.size);
  return db.transaction(async () => {
    await treeLock(caller, false);
    await lockFolder(input.folderId);
    await folderFor(caller, input.folderId, EDITOR);
    const taken = await takenBy(caller, input.folderId, "", input.name);
    if (taken === "folder") throw fileConflict(`a folder is called “${input.name}” here`, null);
    const now = new Date();
    const content = { orgId: caller.orgId, sha256: input.sha256, size: input.size, createdBy: caller.userId, createdAt: now };
    if (taken === null) {
      if (input.ifSha256 !== undefined) throw fileConflict("the file is gone", null);
      const [file] = await db.insert(dmsFiles).values({ id: randomUUID(), orgId: caller.orgId, folderId: input.folderId, name: input.name, currentRevision: 1, createdAt: now, updatedAt: now }).returning();
      const [revision] = await db.insert(dmsRevisions).values({ ...content, fileId: file.id, number: 1, contentType: input.contentType ?? "application/octet-stream" }).returning();
      await audit(caller, "file.upload", { folderId: file.folderId, fileId: file.id, revision: 1 }, { name: file.name, sha256: input.sha256, size: input.size });
      return { created: true, file: toFile(file, revision) };
    }
    const current = await currentRevision(taken);
    if (input.ifSha256 !== current.sha256) {
      throw fileConflict(input.ifSha256 === undefined ? `“${taken.name}” is here already` : "the file changed meanwhile", toFile(taken, current));
    }
    if (input.sha256 === current.sha256) return { created: false, file: toFile(taken, current) };
    const number = taken.currentRevision + 1;
    const [revision] = await db.insert(dmsRevisions).values({ ...content, fileId: taken.id, number, contentType: input.contentType ?? current.contentType }).returning();
    const [file] = await db.update(dmsFiles).set({ currentRevision: number, updatedAt: now }).where(eq(dmsFiles.id, taken.id)).returning();
    await audit(caller, "file.upload", { folderId: file.folderId, fileId: file.id, revision: number }, { name: file.name, sha256: input.sha256, size: input.size });
    return { created: false, file: toFile(file, revision) };
  });
}

export async function fileInfo(caller: DmsCaller, id: string) {
  const { file, chain } = await fileFor(caller, id, VIEWER);
  const revisions = await db.select().from(dmsRevisions).where(eq(dmsRevisions.fileId, id)).orderBy(desc(dmsRevisions.number));
  return { file: await fileWire(file), revisions: revisions.map(toRevision), path: crumbs(chain, caller.userId) };
}

/** Download links for a revision's content (the current one by default). */
export async function fileContent(caller: DmsCaller, id: string, number: number | null) {
  const { file } = await fileFor(caller, id, VIEWER);
  const [revision] = await db.select().from(dmsRevisions).where(and(eq(dmsRevisions.fileId, id), eq(dmsRevisions.number, number ?? file.currentRevision)));
  if (!revision) throw new IntakeError(404, "not_found", "no such revision");
  const links = await contentLinks(caller.orgId, revision.sha256, revision.size);
  await audit(caller, "file.download", { folderId: file.folderId, fileId: id, revision: revision.number }, {});
  return { size: revision.size, sha256: revision.sha256, links };
}

/** Rename, and move to a folder the caller edits too. */
export async function updateFile(caller: DmsCaller, id: string, input: { name?: string; folderId?: string }) {
  return db.transaction(async () => {
    await treeLock(caller, input.folderId !== undefined);
    const { file } = await lockedFile(caller, id, EDITOR);
    const folderId = input.folderId ?? file.folderId, name = input.name ?? file.name;
    const moved = folderId !== file.folderId, renamed = name !== file.name;
    if (moved) {
      await lockFolder(folderId);
      await folderFor(caller, folderId, EDITOR);
    }
    if (moved || renamed) await assertFree(caller, folderId, "", name, id);
    const [updated] = await db.update(dmsFiles).set({ name, folderId, updatedAt: new Date() }).where(eq(dmsFiles.id, id)).returning();
    if (renamed) await audit(caller, "file.rename", { folderId, fileId: id }, { from: file.name, to: name });
    if (moved) await audit(caller, "file.move", { folderId, fileId: id }, { from: file.folderId, to: folderId });
    return fileWire(updated);
  });
}

/** To trash; with `ifSha256`, only while that is its content. Already there is fine. */
export async function deleteFile(caller: DmsCaller, id: string, ifSha256: string | null): Promise<void> {
  await db.transaction(async () => {
    await treeLock(caller, false);
    const { file } = await lockedFile(caller, id, EDITOR, true);
    if (file.deletedAt !== null) return;
    const current = await currentRevision(file);
    if (ifSha256 !== null && ifSha256 !== current.sha256) throw fileConflict("the file changed meanwhile", toFile(file, current));
    await db.update(dmsFiles).set({ deletedAt: new Date(), deletedBy: caller.userId, deletionId: randomUUID() }).where(eq(dmsFiles.id, id));
    await audit(caller, "file.delete", { folderId: file.folderId, fileId: id, revision: file.currentRevision }, { name: file.name });
  });
}

/** From trash, under its id; a taken name becomes `name (2).ext`. Its folder must not be in trash. */
export async function restoreFile(caller: DmsCaller, id: string) {
  return db.transaction(async () => {
    await treeLock(caller, false);
    const { file, chain } = await lockedFile(caller, id, EDITOR, true);
    if (file.deletedAt === null) return fileWire(file);
    if (chain[0].deletedAt !== null) throw parentInTrash(chain[0]);
    const name = await freeName(caller, file.folderId, "", file.name, true, id);
    const [restored] = await db.update(dmsFiles).set({ name, deletedAt: null, deletedBy: null, deletionId: null, updatedAt: new Date() }).where(eq(dmsFiles.id, id)).returning();
    await audit(caller, "file.restore", { folderId: file.folderId, fileId: id }, { name });
    return fileWire(restored);
  });
}

/** A new revision with an earlier revision's content. */
export async function restoreRevision(caller: DmsCaller, id: string, from: number) {
  return db.transaction(async () => {
    await treeLock(caller, false);
    const { file } = await lockedFile(caller, id, EDITOR);
    const [source] = await db.select().from(dmsRevisions).where(and(eq(dmsRevisions.fileId, id), eq(dmsRevisions.number, from)));
    if (!source) throw new IntakeError(404, "not_found", "no such revision");
    const now = new Date();
    const number = file.currentRevision + 1;
    const [revision] = await db.insert(dmsRevisions).values({
      orgId: caller.orgId, fileId: id, number, sha256: source.sha256, size: source.size, contentType: source.contentType,
      createdBy: caller.userId, createdAt: now, restoredFrom: from,
    }).returning();
    const [updated] = await db.update(dmsFiles).set({ currentRevision: number, updatedAt: now }).where(eq(dmsFiles.id, id)).returning();
    await audit(caller, "file.revision.restore", { folderId: file.folderId, fileId: id, revision: number }, { from });
    return { file: toFile(updated, revision), revision: toRevision(revision) };
  });
}
