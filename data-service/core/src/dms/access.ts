// Who may do what in Legal storage. A folder grants by itself: the owner of
// a folder at the top manages it, the firm has `org_role` when its access is
// `org`, a member has their role. Below the top, who made a folder gets
// nothing for it: their rank there is what they have from above. Whoever may open a folder may open everything in it, so the
// caller's rank on a folder is the best grant along its chain up to the top,
// deleted folders included (trash keeps its rank). Files take their folder's.
// Admins are not implied.
//
// Folders above something the caller may open, that they may not open
// themselves, come as name and place only (`limited`), as in SharePoint.

import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";

import { db } from "../db/client.ts";
import { dmsFiles, dmsFolderMembers, dmsFolders, dmsRevisions } from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";
import { type DmsCrumb, type DmsFile, type DmsFolder, type DmsInherited, type DmsLimitedFolder, type DmsListing, type DmsMember, type DmsRecord, type DmsRecordFolders, type DmsRole, type FolderRow, toFile } from "./wire.ts";

export type DmsCaller = { orgId: string; userId: string };
export type SharedFolder = FolderRow & { members: DmsMember[] };
/** A folder, then the folders above it up to the top. */
export type Chain = SharedFolder[];

const ROLES: readonly DmsRole[] = ["viewer", "editor", "manager"];
export const VIEWER = 1, EDITOR = 2, MANAGER = 3;
export const roleRank = (role: DmsRole) => ROLES.indexOf(role) + 1;
export const roleOf = (rank: number): DmsRole | null => ROLES[rank - 1] ?? null;

/** What one folder grants `userId` by itself, 0 to 3. */
export function grant(folder: SharedFolder, userId: string): number {
  if (folder.ownerUserId === userId && folder.parentId === null) return MANAGER;
  const member = folder.members.find((entry) => entry.userId === userId);
  return Math.max(folder.access === "org" ? roleRank(folder.orgRole) : 0, member ? roleRank(member.role) : 0);
}

export const rankIn = (chain: Chain, userId: string) => Math.max(0, ...chain.map((folder) => grant(folder, userId)));

const roleRankSql = (column: SQL) => sql`case ${column} when 'manager' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end`;

/** `rankIn` in SQL, on the folder whose id `folder` is: over its chain, deleted folders included. */
export function rankSql(caller: DmsCaller, folder: SQL): SQL {
  return sql`(with recursive chain(id, parent_id, depth) as (
      select f.id, f.parent_id, 0 from dms_folders f where f.id = ${folder}
      union all
      select p.id, p.parent_id, c.depth + 1 from dms_folders p join chain c on p.id = c.parent_id where c.depth < 1000
    ) select coalesce(max(case when a.owner_user_id = ${caller.userId} and a.parent_id is null then 3 else greatest(
        case when a.access = 'org' then ${roleRankSql(sql`a.org_role`)} else 0 end,
        coalesce((select ${roleRankSql(sql`m.role`)} from dms_folder_members m where m.folder_id = a.id and m.user_id = ${caller.userId}), 0)) end), 0)
      from chain join dms_folders a on a.id = chain.id)`;
}

export async function withMembers(rows: FolderRow[]): Promise<SharedFolder[]> {
  if (rows.length === 0) return [];
  const members = await db.select().from(dmsFolderMembers)
    .where(inArray(dmsFolderMembers.folderId, rows.map((row) => row.id))).orderBy(asc(dmsFolderMembers.userId));
  return rows.map((row) => ({ ...row, members: members.filter((member) => member.folderId === row.id).map(({ userId, role }) => ({ userId, role })) }));
}

/** Each folder's chain, by the folder's id. */
export async function loadChains(caller: DmsCaller, ids: string[]): Promise<Map<string, Chain>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const links = await db.execute<{ start: string; id: string }>(sql`with recursive chain(start, id, parent_id, depth) as (
      select f.id, f.id, f.parent_id, 0 from dms_folders f
      where f.org_id = ${caller.orgId} and f.id in (${sql.join(unique.map((id) => sql`${id}::uuid`), sql`, `)})
      union all
      select c.start, p.id, p.parent_id, c.depth + 1 from chain c join dms_folders p on p.id = c.parent_id where c.depth < 1000
    ) select start, id from chain order by start, depth`);
  const rows = new Map((await withMembers(await db.select().from(dmsFolders)
    .where(inArray(dmsFolders.id, [...new Set(links.rows.map((link) => link.id))])))).map((row) => [row.id, row]));
  const chains = new Map<string, Chain>();
  for (const link of links.rows) {
    const row = rows.get(link.id);
    if (row) chains.set(link.start, [...(chains.get(link.start) ?? []), row]);
  }
  return chains;
}

export const noSuchFolder = () => new IntakeError(404, "not_found", "no such folder");

/**
 * A folder the caller may `need` on (VIEWER, EDITOR, MANAGER): 404 when they
 * cannot open it at all, 403 when they may do less. Live, unless `deleted`.
 */
export async function folderFor(caller: DmsCaller, id: string, need: number, deleted = false): Promise<{ chain: Chain; rank: number }> {
  const chain = (await loadChains(caller, [id])).get(id);
  const rank = chain ? rankIn(chain, caller.userId) : 0;
  if (!chain || rank === 0 || (!deleted && chain[0].deletedAt !== null)) throw noSuchFolder();
  if (rank < need) {
    throw new IntakeError(403, "forbidden", need === MANAGER ? "only a manager of this folder may do that" : "you may only read this folder");
  }
  return { chain, rank };
}

/** Someone besides the owner of the folder at the top has access to it, here or from a folder above. */
function shared(chain: Chain): boolean {
  const owner = chain[chain.length - 1].ownerUserId;
  return chain.some((folder) => folder.access === "org" || folder.members.some((member) => member.userId !== owner));
}

export function toFolder(chain: Chain, rank: number): DmsFolder {
  const row = chain[0];
  return {
    id: row.id,
    parentId: row.parentId,
    name: row.name,
    ownerUserId: row.ownerUserId,
    permission: ROLES[rank - 1],
    access: row.access,
    orgRole: row.orgRole,
    members: row.members,
    record: row.recordKind === null || row.recordId === null ? null : { kind: row.recordKind, id: row.recordId },
    shared: shared(chain),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const limited = (row: { id: string; parentId: string | null; name: string }): DmsLimitedFolder =>
  ({ id: row.id, parentId: row.parentId, name: row.name, permission: "limited" });

/** From the top down to the folder; a folder the caller may not open is `limited`. */
export function crumbs(chain: Chain, userId: string): DmsCrumb[] {
  let rank = 0;
  return [...chain].reverse().map((folder) => {
    rank = Math.max(rank, grant(folder, userId));
    return { id: folder.id, name: folder.name, limited: rank === 0 };
  });
}

/** Who has access from the folders above, nearest first; of a folder the caller may not open, only its name. */
export function inherited(chain: Chain, userId: string): (DmsInherited | Pick<DmsInherited, "id" | "name">)[] {
  const above = chain.slice(1);
  const open = new Set(crumbs(above, userId).flatMap((crumb) => (crumb.limited ? [] : [crumb.id])));
  return above.map((folder) => open.has(folder.id)
    ? { id: folder.id, name: folder.name, ownerUserId: folder.ownerUserId, access: folder.access, orgRole: folder.orgRole, members: folder.members }
    : { id: folder.id, name: folder.name });
}

type PathNode = { id: string; parentId: string | null; name: string; granted: boolean };

/**
 * The part of the tree that leads the caller somewhere: every live folder
 * that grants them something by itself, and every folder above one.
 */
async function pathsToGranted(caller: DmsCaller): Promise<Map<string, PathNode>> {
  const result = await db.execute<{ id: string; parent_id: string | null; name: string; granted: boolean }>(sql`with recursive granted as (
      select f.id, f.parent_id from dms_folders f
      where f.org_id = ${caller.orgId} and f.deleted_at is null and ((f.owner_user_id = ${caller.userId} and f.parent_id is null) or f.access = 'org'
        or exists (select 1 from dms_folder_members m where m.folder_id = f.id and m.user_id = ${caller.userId}))
    ), up(id) as (
      select g.id from granted g where g.parent_id is null or g.parent_id not in (select id from granted)
      union
      select f.parent_id from up join dms_folders f on f.id = up.id where f.parent_id is not null
    )
    select f.id, f.parent_id, f.name, f.id in (select id from granted) as granted from dms_folders f where f.id in (select id from up)`);
  return new Map(result.rows.map((row) => [row.id, { id: row.id, parentId: row.parent_id, name: row.name, granted: row.granted }]));
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

async function liveFiles(folderId: string): Promise<DmsFile[]> {
  const rows = await db.select({ file: dmsFiles, revision: dmsRevisions }).from(dmsFiles)
    .innerJoin(dmsRevisions, and(eq(dmsRevisions.fileId, dmsFiles.id), eq(dmsRevisions.number, dmsFiles.currentRevision)))
    .where(and(eq(dmsFiles.folderId, folderId), isNull(dmsFiles.deletedAt)));
  return rows.map((row) => toFile(row.file, row.revision)).sort(byName);
}

/**
 * A folder's listing, or the top's (`parentId` null). In a folder the caller
 * may open: everything in it. At the top, and in a limited folder: only the
 * folders that lead on, by name only unless the caller may open them.
 */
export async function listFolder(caller: DmsCaller, parentId: string | null): Promise<DmsListing> {
  let above: Chain = [];
  if (parentId !== null) {
    const chain = (await loadChains(caller, [parentId])).get(parentId);
    if (!chain || chain[0].deletedAt !== null) throw noSuchFolder();
    const rank = rankIn(chain, caller.userId);
    if (rank > 0) {
      const children = await withMembers(await db.select().from(dmsFolders).where(and(eq(dmsFolders.parentId, parentId), isNull(dmsFolders.deletedAt))));
      return {
        folder: toFolder(chain, rank),
        path: crumbs(chain, caller.userId),
        folders: children.sort(byName).map((child) => toFolder([child, ...chain], Math.max(rank, grant(child, caller.userId)))),
        files: await liveFiles(parentId),
      };
    }
    above = chain;
  }
  const paths = await pathsToGranted(caller);
  if (parentId !== null && !paths.has(parentId)) throw noSuchFolder();
  const here = [...paths.values()].filter((node) => node.parentId === parentId).sort(byName);
  const grantedIds = here.filter((node) => node.granted).map((node) => node.id);
  const granted = new Map((grantedIds.length === 0 ? [] : await withMembers(await db.select().from(dmsFolders).where(inArray(dmsFolders.id, grantedIds))))
    .map((row) => [row.id, row]));
  return {
    ...(above.length === 0 ? {} : { folder: limited(above[0]) }),
    path: crumbs(above, caller.userId),
    folders: here.map((node) => {
      const row = granted.get(node.id);
      return row ? toFolder([row, ...above], grant(row, caller.userId)) : limited(node);
    }),
    files: [],
  };
}

/**
 * The folders that name a client or matter: live ones the caller may open
 * (not those they see by name only), by path. At most 100.
 */
export async function recordFolders(caller: DmsCaller, record: DmsRecord): Promise<DmsRecordFolders> {
  const rows = await db.select({ id: dmsFolders.id }).from(dmsFolders).where(and(eq(dmsFolders.orgId, caller.orgId),
    eq(dmsFolders.recordKind, record.kind), eq(dmsFolders.recordId, record.id), isNull(dmsFolders.deletedAt)));
  const chains = await loadChains(caller, rows.map((row) => row.id));
  const folders = [...chains.values()].flatMap((chain) => {
    const rank = rankIn(chain, caller.userId);
    return rank === 0 || chain[0].deletedAt !== null ? [] : [{ folder: toFolder(chain, rank), path: crumbs(chain, caller.userId) }];
  });
  const key = (path: { name: string }[]) => path.map((crumb) => crumb.name).join("/");
  return { record, folders: folders.sort((a, b) => key(a.path).localeCompare(key(b.path), undefined, { sensitivity: "base" })).slice(0, 100) };
}
