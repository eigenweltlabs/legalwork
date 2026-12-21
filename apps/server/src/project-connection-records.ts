import type { ProjectFolder } from "@legalwork/types/workspace";
import { projectFolderSchema } from "./project-schema.js";

import {
  BackOfficeChangeSchema,
  BackOfficeRecordSchema,
  backOfficeContentSharing,
  builtInBackOfficeObject,
  projectItemRecordId,
  type BackOfficeActor,
  type BackOfficeRecord,
  type BackOfficeValue,
} from "./back-office/schema.js";
import type { BackOfficeStore } from "./back-office/store.js";
import type { SqliteHandle } from "./runtime-db.js";
import { connectionsChanged, layoutTwo } from "./project-connections.js";
import { remoteFolderSchema } from "./project-schema.js";
import { readProjectDetails, updateProjectFolders, updateProjectRemovedSharedFolders } from "./project-store.js";
import { projectSyncStore } from "./project-sync-store.js";
import { noteProjectItemsSynced } from "./project-sync.js";
import { driveReference, toRemoteFolder } from "./shared-folders.js";
import { taskStore } from "./task-store.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

/**
 * A layout 2 project's folder connections are records of its project
 * (`folderConnections`) in the firm's directory: a Legal storage folder, a
 * cloud storage folder, or this computer's own folder on a network drive or
 * in a sync app, as where it is. A folder only on this computer is never one,
 * and where this computer has a folder (`path`) stays in project.json.
 * Shared, a connection follows its project to its people; not shared, it is
 * its owner's alone, on all their computers.
 *
 * A change here is noted before project.json changes and written at the next
 * pass of the project's items (project-item-records.ts), once the firm's
 * directory holds the project's record; until then it waits here. After each
 * record round the records come into project.json: each folder keeps its
 * `path`; this computer's own folders and those taken off here stay; an
 * archived record takes its connection off; the order follows the records'
 * positions when they moved.
 */

const OBJECT = "folderConnections";
const SCHEMA = [
  // A connection changed here, not written into its record yet; `version`: raised by each change, so a pass forgets only the change it read.
  "CREATE TABLE IF NOT EXISTS project_connection_changes (project_id TEXT NOT NULL, connection_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project_id, connection_id))",
  // A connection record the firm confirmed, at the position this computer last took from it.
  "CREATE TABLE IF NOT EXISTS project_connection_records (scope TEXT NOT NULL, project_id TEXT NOT NULL, connection_id TEXT NOT NULL, position REAL, PRIMARY KEY (scope, project_id, connection_id))",
  "CREATE TABLE IF NOT EXISTS project_connection_migration (scope TEXT NOT NULL, project_id TEXT NOT NULL, done_at INTEGER, PRIMARY KEY (scope, project_id))",
];
/** Refusals the old folder route answered with 403: the connection is not shared here any more. */
const FORBIDDEN = ["Choose a Legal storage folder you can open.", "This project is shared with you to view only."];

const tables = (db: SqliteHandle) => {
  for (const statement of SCHEMA) db.exec(statement);
  if (!db.all("PRAGMA table_info(project_connection_changes)").some(column => column.name === "version"))
    db.exec("ALTER TABLE project_connection_changes ADD COLUMN version INTEGER NOT NULL DEFAULT 0");
};
/** A project's noted connection changes, each with its version. */
const changesOf = (db: SqliteHandle, projectId: string) =>
  new Map(db.all("SELECT connection_id, version FROM project_connection_changes WHERE project_id = ?", [projectId]).map(row => [String(row.connection_id), Number(row.version)]));
const pendingOf = (db: SqliteHandle, projectId: string) => new Set(changesOf(db, projectId).keys());
const NOTE = "INSERT INTO project_connection_changes (project_id, connection_id) VALUES (?, ?) ON CONFLICT(project_id, connection_id) DO UPDATE SET version = version + 1";

/** How many of a project's connection changes have not gone into their records yet. */
export function unsentConnectionChanges(db: SqliteHandle, projectId: string): number {
  tables(db);
  return pendingOf(db, projectId).size;
}

/** Before a change of a project's connections `ids` (added, changed or taken off): they go into their records with the next pass. */
export async function noteConnectionChanges(config: ServerConfig, projectId: string | undefined, ids: string[]): Promise<void> {
  if (!projectId || !ids.length) return;
  const db = (await taskStore(config)).records.db;
  tables(db);
  for (const id of ids) db.run(NOTE, [projectId, id]);
}

/** A connection's record values as this computer has it at `position` (null: it is no record, a folder only on this computer). */
export async function connectionValues(folder: ProjectFolder, position: number, projectId: string): Promise<Record<string, BackOfficeValue> | null> {
  const values = { name: folder.name, project: projectId, position, shared: folder.shared, connectionId: folder.id };
  if (folder.kind === "legal-storage") return folder.folderId ? { ...values, kind: "Legal storage", legalStorageFolder: folder.folderId, remote: null } : null;
  // One of this computer's own folders on a drive or in a sync app goes as where it is, never its files.
  const reference = folder.kind === "local" && folder.path ? await driveReference(folder.path, folder.id, position === 0) : undefined;
  const remote = folder.kind === "cloud" ? folder.remote : reference && toRemoteFolder(reference);
  return remote ? { ...values, kind: "Cloud storage", legalStorageFolder: null, remote: JSON.stringify(remoteFolderSchema.parse(remote)) } : null;
}

/** A connection as its record has it (null: one this computer cannot read). */
export function folderOf(record: Pick<BackOfficeRecord, "values">): ProjectFolder | null {
  const { connectionId, kind, name, legalStorageFolder, remote, shared } = record.values;
  const folder = { id: connectionId, name, shared: shared === true };
  try {
    return projectFolderSchema.safeParse(kind === "Legal storage" ? { ...folder, kind: "legal-storage", folderId: legalStorageFolder }
      : { ...folder, kind: "cloud", remote: typeof remote === "string" ? JSON.parse(remote) : undefined }).data ?? null;
  } catch {
    return null;
  }
}
const connectionOf = (record: Pick<BackOfficeRecord, "values">) => typeof record.values.connectionId === "string" ? record.values.connectionId : "";
const positionOf = (record: Pick<BackOfficeRecord, "values" | "archivedAt"> | undefined) => record && !record.archivedAt && typeof record.values.position === "number" ? record.values.position : null;

/**
 * A project's connections with its records (`records`, readable here) as
 * pullConnections merged the firm's list: a connection changed here and not
 * written yet (`pending`) or taken off here (`removed`) stays as it is; one
 * whose record is gone after a whole read of the directory (`whole`), once
 * confirmed (`seen`, by its position then), goes as an archived one does: this
 * computer's own folder stays, shared no more. The order is the records' where
 * a position moved since `seen`.
 */
export function mergeConnections(current: ProjectFolder[], records: Pick<BackOfficeRecord, "values" | "archivedAt">[], here: { removed: Set<string>; pending: Set<string>; seen: Map<string, number | null>; whole: boolean }): ProjectFolder[] {
  const byId = new Map(records.map(record => [connectionOf(record), record]));
  const untouched = (id: string) => here.removed.has(id) || here.pending.has(id);
  const gone = (folder: ProjectFolder) => folder.kind === "local" ? [{ ...folder, shared: false }] : [];
  const kept = current.flatMap((folder): ProjectFolder[] => {
    const record = byId.get(folder.id);
    if (untouched(folder.id)) return [folder];
    if (!record) return here.whole && folder.shared && here.seen.has(folder.id) ? gone(folder) : [folder];
    if (record.archivedAt) return gone(folder);
    if (folder.kind === "local") return [{ ...folder, shared: record.values.shared === true }];
    const theirs = folderOf(record);
    return theirs ? [{ ...theirs, ...(folder.path ? { path: folder.path } : {}) }] : [folder];
  });
  const added = records.filter(record => !record.archivedAt && !untouched(connectionOf(record)) && !current.some(folder => folder.id === connectionOf(record)))
    .sort((a, b) => (positionOf(a) ?? 0) - (positionOf(b) ?? 0)).flatMap(record => folderOf(record) ?? []);
  const next = [...kept, ...added];
  const moved = records.some(record => here.seen.has(connectionOf(record)) && positionOf(record) !== null && here.seen.get(connectionOf(record)) !== positionOf(record));
  if (!moved) return next;
  // The places of the connections with records take them by their positions; the others keep theirs.
  const placed = (folder: ProjectFolder) => !untouched(folder.id) && positionOf(byId.get(folder.id)) !== null;
  const ordered = next.filter(placed).sort((a, b) => (positionOf(byId.get(a.id)) ?? 0) - (positionOf(byId.get(b.id)) ?? 0));
  return next.map(folder => placed(folder) ? ordered.shift() ?? folder : folder);
}

type Directory = { scope: string; actor: BackOfficeActor };

/**
 * One project's connections in the firm's directory, in a pass of its items:
 * once, what the old project sync left (below); the firm's refusals; the
 * changes noted here; then the records into project.json. `whole`: the
 * directory was read whole in the record round before. Answers whether a record was written.
 */
export async function syncProjectConnections(config: ServerConfig, workspace: WorkspaceInfo, projectId: string, records: BackOfficeStore, { scope, actor }: Directory, whole: boolean): Promise<boolean> {
  const db = records.db;
  tables(db);
  const store = await projectSyncStore(config);
  // The old project sync's connection writes not sent yet go into the records instead.
  const old = "json_extract(op_json, '$.kind') IN ('connection', 'connection-removed')";
  db.run(`INSERT INTO project_connection_changes (project_id, connection_id) SELECT project_id, json_extract(op_json, '$.id') FROM project_outbox WHERE ${old} AND true
    ON CONFLICT(project_id, connection_id) DO UPDATE SET version = version + 1`);
  db.run(`DELETE FROM project_outbox WHERE ${old}`);
  const ofProject = () => db.all("SELECT data FROM bo_records WHERE scope = ? AND object_id = ? AND json_extract(data, '$.values.project') = ?", [scope, OBJECT, projectId])
    .map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data)))).filter(record => records.canRead(scope, record, actor));
  if (!db.get("SELECT 1 FROM project_connection_migration WHERE scope = ? AND project_id = ?", [scope, projectId])) {
    // The firm made records of the connections it had (by their ids); after a whole read, any other goes up.
    if (!whole) return false;
    const known = new Set(ofProject().map(connectionOf));
    const details = await layoutTwo(workspace);
    const removed = new Set(details?.removedSharedFolders ?? []);
    await noteConnectionChanges(config, projectId, (details?.folders ?? []).flatMap(folder => known.has(folder.id) || removed.has(folder.id) ? [] : [folder.id]));
    db.run("INSERT OR IGNORE INTO project_connection_migration (scope, project_id, done_at) VALUES (?, ?, ?)", [scope, projectId, Date.now()]);
  }

  // What the firm refused: a connection it did not take stays here, as this computer's own; a change of one it has gives way, saying why.
  const refused = db.all("SELECT id, data, error FROM bo_outbox WHERE scope = ? AND error IS NOT NULL AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.objectId') = ?", [scope, OBJECT])
    .flatMap(row => {
      const change = BackOfficeChangeSchema.parse(JSON.parse(String(row.data)));
      const sent = change.kind === "record" ? BackOfficeRecordSchema.parse(change.data) : null;
      // A change carries the fields it changes: the record here has the others.
      const record = sent && { ...sent, values: { ...records.raw(scope, sent.id)?.values, ...sent.values } };
      return record?.values.project === projectId ? [{ op: String(row.id), id: connectionOf(record), message: String(row.error), create: change.baseRevision === 0 }] : [];
    });
  if (refused.length) {
    const unshare = new Set(refused.filter(item => item.create || FORBIDDEN.includes(item.message)).map(item => item.id));
    // A change of the firm's connection refused as the old route's 403: this computer keeps the connection as its own.
    const own = refused.filter(item => !item.create && FORBIDDEN.includes(item.message)).map(item => item.id);
    if (own.length) await updateProjectRemovedSharedFolders(workspace.path, (ids) => [...ids, ...own]);
    if (unshare.size) await updateProjectFolders(workspace.path, (folders) => folders.map(folder => unshare.has(folder.id) ? { ...folder, shared: false } : folder));
    const shown = refused.find(item => !FORBIDDEN.includes(item.message));
    if (shown) store.updateLink(workspace.id, { lastError: shown.message });
    records.acknowledgeUploads(scope, actor, refused.map(item => item.op));
  }

  // The changes noted here, each as the connection is now.
  let wrote = false;
  // Read before the folders: a change noted after this keeps its note for the next pass.
  const pending = changesOf(db, projectId);
  if (pending.size) {
    const details = await layoutTwo(workspace);
    const folders = details?.folders ?? [], removed = new Set(details?.removedSharedFolders ?? []);
    const object = builtInBackOfficeObject(records.model(scope), OBJECT);
    const projectShared = store.linkByProject(projectId)?.state === "active";
    for (const [connectionId, version] of pending) {
      const id = projectItemRecordId(projectId, "folder", connectionId), existing = records.raw(scope, id);
      const position = folders.findIndex(folder => folder.id === connectionId);
      const values = removed.has(connectionId) || position < 0 ? null : await connectionValues(folders[position], position, projectId);
      // Taken off here, someone else's, or unchanged: nothing to write.
      const archive = !values && Boolean(existing && !existing.archivedAt) && !removed.has(connectionId);
      const changed = values ? Object.fromEntries(Object.entries(values).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(existing?.values[field] ?? null))) : {};
      if (object && (!existing || records.canRead(scope, existing, actor)) && (archive || (values && (Object.keys(changed).length || existing?.archivedAt)))) {
        const next = { id, objectId: OBJECT, ownerId: existing?.ownerId ?? actor.userId, values: { ...existing?.values, ...changed } };
        try {
          records.saveRecord(scope, actor, { id, objectId: OBJECT, revision: existing?.revision ?? 0, values: changed, ...(existing ? {} : { create: true }),
            ...(archive ? { archived: true } : existing?.archivedAt ? { archived: false } : {}) }, undefined, undefined, { sharing: backOfficeContentSharing(object, next, projectShared, null) });
          wrote = true;
        } catch (error) {
          console.warn("[project-connections] A folder connection could not be written", error instanceof Error ? error.message : "unknown error");
        }
      }
      db.run("DELETE FROM project_connection_changes WHERE project_id = ? AND connection_id = ? AND version = ?", [projectId, connectionId, version]);
    }
  }

  // The records into project.json.
  const live = ofProject();
  const queued = new Set(db.all("SELECT json_extract(data, '$.data.id') AS id FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.objectId') = ?",
    [scope, OBJECT]).map(row => String(row.id)));
  const seen = new Map(db.all("SELECT connection_id, position FROM project_connection_records WHERE scope = ? AND project_id = ?", [scope, projectId])
    .map(row => [String(row.connection_id), row.position === null ? null : Number(row.position)]));
  const details = await readProjectDetails(workspace.path);
  const here = { removed: new Set(details.removedSharedFolders ?? []), pending: pendingOf(db, projectId), seen, whole };
  if (JSON.stringify(mergeConnections(details.folders ?? [], live, here)) !== JSON.stringify(details.folders ?? [])) {
    await updateProjectFolders(workspace.path, (folders) => mergeConnections(folders, live, { ...here, pending: pendingOf(db, projectId) }));
    await connectionsChanged(config, workspace);
    noteProjectItemsSynced(config, workspace.id, true);
  }
  // Gone after a whole read: confirmed no more.
  if (whole) for (const id of seen.keys()) if (!live.some(record => connectionOf(record) === id))
    db.run("DELETE FROM project_connection_records WHERE scope = ? AND project_id = ? AND connection_id = ?", [scope, projectId, id]);
  for (const record of live) {
    if (queued.has(record.id)) continue;
    if (record.archivedAt) db.run("DELETE FROM project_connection_records WHERE scope = ? AND project_id = ? AND connection_id = ?", [scope, projectId, connectionOf(record)]);
    else db.run("INSERT INTO project_connection_records (scope, project_id, connection_id, position) VALUES (?, ?, ?, ?) ON CONFLICT(scope, project_id, connection_id) DO UPDATE SET position = excluded.position",
      [scope, projectId, connectionOf(record), positionOf(record)]);
  }
  return wrote;
}
