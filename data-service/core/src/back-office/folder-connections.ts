// A project's shared folder connections as Back Office records at the firm (template 13). The
// rows of `project_folders` move into records once and stay as they were; from then on the old
// folder routes answer from the records and write them, for LegalWork versions before records.

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  BACK_OFFICE_PROTOCOL,
  BackOfficeRecordSchema,
  backOfficeContentSharing,
  backOfficeItemShapeError,
  builtInBackOfficeObject,
  projectItemRecordId,
  validateBackOfficeValues,
  withBackOfficeSharing,
  type BackOfficeChange,
  type BackOfficeModel,
  type BackOfficeObject,
  type BackOfficeRecord,
  type BackOfficeValue,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeBackfills, backOfficeRecordIndex, backOfficeRecords, projectFolders, projects } from "../db/schema.ts";
import { folderFor, VIEWER } from "../dms/access.ts";
import type { DataCaller } from "../host/contract.ts";
import { IntakeError } from "../http/errors.ts";
import { RemoteFolderSchema } from "../projects/remote-config.ts";
import { lockBackOfficeRevisions } from "./revision-history.ts";
import { applyDirectory } from "./service.ts";
import { recordsById } from "./sync-page.ts";
import { BACKFILL, asBackfill, backfillPending, sharedProjects, taskRecordModel } from "./task-records.ts";

const OBJECT = "folderConnections";
const STALE = "The record changed on another device. Review both changes.";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A connection's cloud folder from its record's text: null when it is not one RemoteFolderSchema takes. */
function parsedRemote(text: string) {
  try {
    const parsed = RemoteFolderSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * A folder connection's values as the firm takes them (`archived`: as they were, unchecked): a Legal
 * storage folder the writer may open, under its own name; a cloud folder as the old route took one, of
 * this firm. Anything else is left to backOfficeItemShapeError.
 */
export async function firmConnectionValues(caller: Pick<DataCaller, "orgId" | "userId">, values: Record<string, BackOfficeValue>) {
  const { kind, legalStorageFolder, remote } = values;
  if (kind === "Legal storage" && typeof legalStorageFolder === "string" && uuid.test(legalStorageFolder)) {
    const folder = await folderFor(caller, legalStorageFolder, VIEWER).catch((error: unknown) => {
      if (error instanceof IntakeError) return null;
      throw error;
    });
    if (!folder) throw new IntakeError(409, "conflict", "Choose a Legal storage folder you can open.");
    return { ...values, name: folder.chain[0].name };
  }
  if (kind === "Cloud storage" && typeof remote === "string") {
    const folder = parsedRemote(remote);
    if (!folder) throw new IntakeError(409, "conflict", "This cloud storage folder cannot be connected.");
    if (folder.organizationId && folder.organizationId !== caller.orgId) throw new IntakeError(409, "conflict", "Folder connections must belong to this firm.");
  }
  return values;
}

type FolderRow = typeof projectFolders.$inferSelect;

/** One `project_folders` row as its record (id projectItemRecordId(project, "folder", id)): null when it cannot be one. */
function connectionRecord(object: BackOfficeObject, model: BackOfficeModel, row: FolderRow, ownerId: string, projectShared: boolean): BackOfficeRecord | null {
  const remote = row.kind === "cloud" ? RemoteFolderSchema.safeParse(row.remote) : null;
  if (remote && !remote.success) return null;
  const values: Record<string, BackOfficeValue> = {
    name: row.name.slice(0, 255), project: row.projectId, kind: remote ? "Cloud storage" : "Legal storage", position: row.position,
    ...(remote ? { remote: JSON.stringify(remote.data) } : { legalStorageFolder: row.folderId }), shared: true, connectionId: row.id,
  };
  const at = row.updatedAt.toISOString();
  const parsed = BackOfficeRecordSchema.safeParse({ id: projectItemRecordId(row.projectId, "folder", row.id), objectId: OBJECT, values, revision: 1,
    schemaRevision: model.revision, ownerId, createdAt: at, updatedAt: at, archivedAt: row.deletedAt?.toISOString() ?? null });
  if (!parsed.success || backOfficeItemShapeError(parsed.data)) return null;
  try {
    validateBackOfficeValues(object, values);
  } catch {
    return null;
  }
  return withBackOfficeSharing(parsed.data, backOfficeContentSharing(object, parsed.data, projectShared, null));
}

/**
 * The rows of `project_folders` as folder connection records, written at `seq` as the work of the
 * transaction's caller (`folderConnections.backfill`): shared (they all are), owned by the project's
 * owner, a removed one archived. A row whose project has no record yet waits for it (call again with
 * `only.projectId` then); a record already there (a computer wrote it first) is left as it is. Without
 * `only` it runs once per firm, guarded by the `back_office_backfills` row `folderConnections` written
 * at the end. In batches, in the caller's transaction; past `until` (a time) it stops after a batch,
 * unfinished: the next call carries on.
 */
export async function backfillFolderConnections(tx: Tx, orgId: string, model: BackOfficeModel, seq: number, only?: { projectId: string }, until = Infinity) {
  const none = { records: [], unfinished: false };
  const object = builtInBackOfficeObject(model, OBJECT);
  if (!object || (!only && !(await backfillPending(tx, orgId, model, OBJECT)))) return none;
  const rows = await tx.select({ row: projectFolders, ownerId: projects.ownerUserId }).from(projectFolders).innerJoin(projects, eq(projects.id, projectFolders.projectId))
    .where(and(eq(projects.orgId, orgId), only ? eq(projectFolders.projectId, only.projectId) : undefined));
  const projectIds = [...new Set(rows.map(({ row }) => row.projectId))];
  const placed = new Set(projectIds.length ? (await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
    eq(backOfficeRecords.objectId, "projects"), inArray(backOfficeRecords.id, projectIds)))).map(row => row.id) : []);
  const present = new Set((await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
    eq(backOfficeRecords.objectId, OBJECT)))).map(row => row.id));
  const todo = rows.filter(({ row }) => placed.has(row.projectId) && !present.has(projectItemRecordId(row.projectId, "folder", row.id)));
  const shared = await sharedProjects(tx, orgId, [...placed], OBJECT);
  const written: BackOfficeRecord[] = [];
  let skipped = 0, unfinished = false;
  await asBackfill(tx, async () => {
    for (let start = 0; start < todo.length; start += BACKFILL.batch) {
      if (start > 0 && Date.now() > until) {
        unfinished = true;
        break;
      }
      const records = todo.slice(start, start + BACKFILL.batch).flatMap(({ row, ownerId }) => {
        const record = connectionRecord(object, model, row, ownerId, shared.has(row.projectId.toLowerCase()));
        if (!record) skipped++;
        return record ?? [];
      });
      if (!records.length) continue;
      await tx.insert(backOfficeRecords).values(records.map(record => ({ orgId, id: record.id, objectId: record.objectId, data: record, revision: record.revision, seq })))
        .onConflictDoNothing();
      written.push(...records);
    }
  }, "folderConnections.backfill");
  // Counted, never named: what stays in project_folders only.
  if (skipped) console.warn(`Back Office: ${skipped} folder connection(s) stay in project_folders: unreadable.`);
  if (!only && !unfinished) await tx.insert(backOfficeBackfills).values({ orgId, name: OBJECT }).onConflictDoNothing();
  return { records: written, unfinished };
}

/** A JSON value with its keys in jsonb's order (shorter first, then by bytes), as `project_folders.remote` comes from Postgres. */
const jsonbOrder = (value: unknown): unknown => Array.isArray(value) ? value.map(jsonbOrder) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => [key, jsonbOrder(item)]))
  : value;

/** A connection record as the old folder routes answer one (projects/wire.ts toConnection), its cloud folder's keys as the table gave them. */
function oldConnection(record: BackOfficeRecord) {
  const { connectionId, position, kind, name, legalStorageFolder, remote } = record.values;
  const folder = typeof remote === "string" ? parsedRemote(remote) : null;
  return {
    id: String(connectionId), position: typeof position === "number" ? position : 0, kind: kind === "Cloud storage" ? "cloud" : "legal-storage", name: String(name),
    folderId: typeof legalStorageFolder === "string" ? legalStorageFolder : null, remote: folder && jsonbOrder(folder),
    addedByUserId: record.ownerId, updatedAt: record.updatedAt,
  };
}

/**
 * Whether a project's connections are records: the firm's model has the type, the move ran, and the
 * project has its record (its rows moved with it). Until then `project_folders` is the project's truth.
 */
async function connectionsMoved(tx: Tx, orgId: string, projectId: string) {
  return Boolean(await taskRecordModel(tx, orgId, OBJECT)) && (await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords)
    .where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.objectId, "projects"), eq(backOfficeRecords.id, projectId))).limit(1)).length > 0;
}

/**
 * The connections a project shares with its people, in the old folder routes' shape and order, once
 * its connections are records (connectionsMoved): the shared ones, not archived. Null before:
 * `project_folders` applies.
 */
export async function oldProjectConnections(orgId: string, projectId: string) {
  return db.transaction(async tx => {
    if (!(await connectionsMoved(tx, orgId, projectId))) return null;
    const ids = (await tx.select({ id: backOfficeRecordIndex.recordId }).from(backOfficeRecordIndex).where(and(eq(backOfficeRecordIndex.orgId, orgId),
      eq(backOfficeRecordIndex.objectId, OBJECT), eq(backOfficeRecordIndex.container, `project:${projectId.toLowerCase()}`)))).map(row => row.id);
    return (await recordsById(tx, orgId, ids)).filter(record => record.objectId === OBJECT && !record.archivedAt && record.values.shared === true)
      .map(oldConnection).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  });
}

/**
 * Runs `table` (an old folder route's write of the project's `project_folders`) and answers its result,
 * unless the project's connections are records (null; connectionsMoved): under the firm's revision lock,
 * which the move and a project record's write hold too, so they either ran before, or run after and find the row.
 */
export async function beforeConnectionRecords<T>(orgId: string, projectId: string, table: () => Promise<T>) {
  return db.transaction(async tx => {
    await lockBackOfficeRevisions(tx, orgId);
    return await connectionsMoved(tx, orgId, projectId) ? null : table();
  });
}

/**
 * An old folder route's write once connections are records: the connection `connectionId` of the
 * project set to `values` (a shared one), or archived (null; a connection that is not shared or gone
 * already is left alone), as the caller's change through the directory's checks
 * (`folderConnections.legacy`). Refused: 409 when another write came first (it is tried again), else
 * 403 with the reason. Answers the record in the old shape, or null.
 */
export async function writeOldConnection(caller: DataCaller, projectId: string, connectionId: string, values: Record<string, BackOfficeValue> | null) {
  const id = projectItemRecordId(projectId, "folder", connectionId);
  const read = () => db.transaction(async tx => ({ existing: (await recordsById(tx, caller.orgId, [id]))[0], model: await taskRecordModel(tx, caller.orgId, OBJECT) }));
  const { existing, model } = await read();
  if (!model || (!values && (!existing || existing.archivedAt || existing.values.shared !== true))) return null;
  const now = new Date().toISOString();
  const archive = values ? Boolean(existing?.archivedAt) : true;
  // A field the other kind of connection has goes.
  const changed = values ? { ...Object.fromEntries(Object.keys(existing?.values ?? {}).filter(key => key === "legalStorageFolder" || key === "remote").map(key => [key, null])), ...values } : {};
  const data = BackOfficeRecordSchema.parse({ id, objectId: OBJECT, values: { ...existing?.values, ...changed }, revision: existing?.revision ?? 0, schemaRevision: model.revision,
    ownerId: existing?.ownerId ?? caller.userId, access: "members", members: [], createdAt: existing?.createdAt ?? now, updatedAt: now, archivedAt: values ? null : now });
  const change: BackOfficeChange = { id: randomUUID(), kind: "record", baseRevision: existing?.revision ?? 0, schemaRevision: model.revision, changedFields: Object.keys(changed),
    ...(archive ? { changedMetadata: ["archive"] } : {}), data };
  let receipt;
  try {
    receipt = await applyDirectory(caller, { protocol: BACK_OFFICE_PROTOCOL, orderedListFields: true, cursor: 0, page: { access: null }, changes: [change] }, "folderConnections.legacy");
  } catch (error) {
    // Not now (Back Office off, the firm still moving): the old version keeps the change and tries again.
    if (error instanceof IntakeError) throw new IntakeError(409, "conflict", error.message);
    throw error;
  }
  const [refused] = receipt.conflicts;
  if (refused) throw refused.message === STALE ? new IntakeError(409, "conflict", STALE) : new IntakeError(403, "forbidden", refused.message);
  const [record] = await db.transaction(tx => recordsById(tx, caller.orgId, [id]));
  return record ? oldConnection(record) : null;
}
