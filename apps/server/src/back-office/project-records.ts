// Every project is a record of the protected `projects` type (docs/back-office.md,
// "Project records"). The record holds the project's details, each in a field of the type
// (a detail without one gets one: project-record-fields.ts); `.legalwork/project.json`
// keeps the field definitions, what cannot go into the record yet, and a copy of the
// record's values, which older code paths and project sync read.
import { syncWork, syncWorkSignal } from "../sync-work.js";
import { stat } from "node:fs/promises";
import { z } from "zod";
import type { ProjectDetails, ProjectField, ProjectRecordReference, ProjectSyncRole, ProjectSyncSettings } from "@legalwork/types/workspace";
import { ensureProjectId, projectStorageMoving, readProjectDetails, renameProjectFieldObjects, updateProjectDetails } from "../project-store.js";
import { projectSyncStore } from "../project-sync-store.js";
import { noteProjectDetailsSaved, noteProjectRenamed } from "../project-sync.js";
import { renameRegisteredWorkspace } from "../routes/workspaces.js";
import { ApiError } from "../errors.js";
import { isTimekeepingProject } from "../native-shared-values.js";
import type { ServerConfig, WorkspaceInfo } from "../types.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "./access.js";
import { backOfficeStore, existingBackOfficeStore, type BackOfficeStore } from "./store.js";
import { matterProjectId } from "./matter-projects.js";
import { readableRecordsOf } from "./record-query.js";
import { scheduleBackOfficeSync } from "./sync.js";
import { holdsProjectField, placeProjectFields, projectLinkField } from "./project-record-fields.js";
import { announceSyncChange } from "../app-sync-events.js";
import { backOfficeMatterProject, backOfficeRecordUrl, backOfficeRoleAllows, backOfficeSharing, builtInBackOfficeObject, canonicalBackOfficeAudit, readableBackOfficeRecord, type BackOfficeAccessRole, type BackOfficeActor, type BackOfficeField, type BackOfficeObject, type BackOfficeRecord, type BackOfficeValue } from "./schema.js";

const PROJECTS = "projects";
type NewProject = { automatic?: NonNullable<ReturnType<typeof backOfficeMatterProject>> };
type ProjectValue = ProjectField["value"];
type Directory = { scope: string; actor: BackOfficeActor; store: BackOfficeStore; directoryId: string; object: BackOfficeObject };
/**
 * Per directory and project, on this computer: which project field lives in which
 * record field, and the value both last agreed on (`@name` for the name). It tells
 * which side changed since, so neither an edit here nor one from the record is lost.
 */
const StateSchema = z.object({ fields: z.record(z.string(), z.string()), base: z.record(z.string(), z.string()) });
type State = z.infer<typeof StateSchema>;
const NAME = "@name";

const key = (value: ProjectValue | string[] | undefined) => canonicalBackOfficeAudit(value ?? null);
const same = (a: ProjectValue | undefined, b: ProjectValue | undefined) => key(a) === key(b);
const empty = (value: ProjectValue | undefined) => value == null || value === "";
const nameOf = (workspace: WorkspaceInfo) => workspace.displayName?.trim() || workspace.name;
const isProject = (workspace: WorkspaceInfo) =>
  workspace.workspaceType === "local" && workspace.preset !== "wiki" && workspace.preset !== "main-assistant" && !isTimekeepingProject(workspace);

/**
 * The record field a project field's value lives in: the first Matter and Client
 * references are the record's Matters and Clients; any other field whose id and
 * type match a field of the type is that field. Null: it stays in project.json.
 */
function recordField(object: BackOfficeObject, field: ProjectField, fields: ProjectField[]): BackOfficeField | undefined {
  const link = projectLinkField(field, fields);
  if (link) {
    const target = object.fields.find(target => target.id === link && target.type === "relation" && target.target === link && target.multiple);
    return target?.visibility === "normal" ? target : undefined;
  }
  if (["name", "matters", "clients", "projectType"].includes(field.id)) return undefined;
  const target = object.fields.find(target => target.id === field.id);
  return target && holdsProjectField(target, field) ? target : undefined;
}

/** Field changes the type refused in this run: not tried again until the next start. */
const refusedFields = new Set<string>();

/**
 * Details without a field of the type get one (placeProjectFields), in one model change for
 * all these projects' details. Only for who may change the data model (at a firm, its model
 * administrators): for anyone else the details stay in project.json. Best effort; returns
 * the directory with the type as it is now.
 */
async function addProjectFields(config: ServerConfig, directory: Directory, projects: ProjectField[][]): Promise<Directory> {
  const { scope, actor, store } = directory;
  if (!actor.model || actor.agentId || !projects.some(fields => fields.length)) return directory;
  const model = store.model(scope), object = builtInBackOfficeObject(model, PROJECTS);
  if (!object) return directory;
  const objectIds = new Set(model.objects.filter(item => !item.archived).map(item => item.id));
  let fields = object.fields;
  for (const details of projects) fields = placeProjectFields(fields, details, objectIds).fields;
  const change = canonicalBackOfficeAudit(fields);
  if (change === canonicalBackOfficeAudit(object.fields) || refusedFields.has(`${scope}\0${change}`)) return { ...directory, object };
  try {
    store.saveModel(scope, actor, { ...model, objects: model.objects.map(item => item === object ? { ...item, fields } : item) }, model.revision);
    changed(config, directory);
  } catch (error) {
    refusedFields.add(`${scope}\0${change}`);
    console.warn("[back-office] The projects type could not take a project's details yet.", error instanceof Error ? error.message : error);
  }
  return { ...directory, object: builtInBackOfficeObject(store.model(scope), PROJECTS) ?? object };
}

/**
 * A project's details each go into a field of the type: one without gets it (addProjectFields),
 * and a detail held by a field of another id takes that id in project.json (so on every computer,
 * and at the firm through project sync). A detail the type cannot hold yet keeps its id.
 */
async function placeProjectDetails(config: ServerConfig, directory: Directory, workspace: WorkspaceInfo, details: ProjectDetails) {
  const placed = await addProjectFields(config, directory, [details.fields]);
  const model = placed.store.model(placed.scope);
  const { ids } = placeProjectFields(placed.object.fields, details.fields, new Set(model.objects.filter(item => !item.archived).map(item => item.id)));
  const renames = new Map(details.fields.flatMap(field => {
    const to = ids[field.id], target = to && to !== field.id ? placed.object.fields.find(target => target.id === to) : undefined;
    return target && holdsProjectField(target, field) ? [[field.id, to] as const] : [];
  }));
  if (!renames.size) return { directory: placed, details };
  const fields = details.fields.map(field => ({ ...field, id: renames.get(field.id) ?? field.id }));
  const updated = await updateProjectDetails(workspace.path, { revision: details.revision, fields });
  await noteProjectDetailsSaved(config, workspace.id, details.fields, updated.fields);
  return { directory: placed, details: updated };
}

/** A record's value as the project field shows it. */
function fromRecord(field: ProjectField, value: BackOfficeValue | undefined, directoryId: string): ProjectValue {
  if (field.type === "backoffice") {
    // A relation to several records holds their ids, one to a single record its id.
    const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" && value ? [value] : [];
    return ids.length ? { directoryId, recordIds: ids } : null;
  }
  return typeof value === "string" || typeof value === "number" ? value : null;
}

/**
 * The project field's value for the record, or undefined when it cannot go there:
 * a reference into another directory, or to a record this directory lacks, has
 * archived or keeps from this user (dropping it would take it from everyone).
 */
function toRecord(field: ProjectField, directory: Directory): BackOfficeValue | undefined {
  if (field.value === null) return null;
  if (typeof field.value !== "object") return field.value;
  if (field.value.directoryId !== directory.directoryId || field.type !== "backoffice") return undefined;
  const ids = readable(directory, field.objectId, field.value.recordIds);
  if (ids.length !== field.value.recordIds.length) return undefined;
  return field.multiple ? ids : ids.length === 1 ? ids[0] : undefined;
}

/** The ids of records of this object that a relation may link to here. */
function readable(directory: Directory, objectId: string, ids: string[]) {
  return ids.filter(id => {
    const target = directory.store.raw(directory.scope, id);
    return target && target.objectId === objectId && !target.archivedAt && directory.store.canRead(directory.scope, target, directory.actor);
  });
}

function withValue(field: ProjectField, value: ProjectValue): ProjectField {
  if (field.type === "backoffice") return { ...field, value: value !== null && typeof value === "object" ? value : null };
  return { ...field, value: value === null || typeof value !== "object" ? value : null };
}

async function projectDirectory(config: ServerConfig): Promise<Directory | null> {
  const { scope, actor } = await backOfficeAccess(config);
  const store = await backOfficeStore(config);
  const object = builtInBackOfficeObject(store.model(scope), PROJECTS);
  // A firm whose data service predates template 9 has no project records yet.
  return object ? { scope, actor, store, object, directoryId: await backOfficeDirectoryIdentity(config, scope, store) } : null;
}

/** A project record saved: Back Office screens show it, and the firm gets it. */
function changed(config: ServerConfig, directory: Directory) {
  announceSyncChange(config, "backOffice");
  if (directory.scope !== "local") scheduleBackOfficeSync(config);
}

function loadState(directory: Directory, id: string): State | null {
  const row = directory.store.db.get("SELECT data FROM bo_project_records WHERE scope=? AND id=?", [directory.scope, id]);
  return typeof row?.data === "string" ? StateSchema.parse(JSON.parse(row.data)) : null;
}
function saveState(directory: Directory, id: string, state: State) {
  directory.store.db.run("INSERT INTO bo_project_records VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data", [directory.scope, id, JSON.stringify(state)]);
}

/** Matters the legacy `projectLinks` rows link this project to. */
function linkedMatters(directory: Directory, ids: string[]) {
  return Array.from(readableRecordsOf(directory.store, directory.scope, directory.actor, "projectLinks", { text: { fieldId: "projectId", values: ids } })).flatMap(link =>
    typeof link.values.projectId === "string" && ids.includes(link.values.projectId) && typeof link.values.matter === "string" ? [link.values.matter] : []);
}

const queues = new Map<string, Promise<unknown>>();
/** One reconciliation at a time per project, each against the details as they stand. */
function queued<T>(workspace: WorkspaceInfo, run: () => Promise<T>): Promise<T> {
  const next = (queues.get(workspace.path) ?? Promise.resolve()).catch(() => undefined).then(run);
  queues.set(workspace.path, next);
  void next.finally(() => { if (queues.get(workspace.path) === next) queues.delete(workspace.path); }).catch(() => undefined);
  return next;
}

/**
 * Brings a project and its record together, and returns its details as the record
 * has them. The project gets its id first. Without a record, one is made: in the
 * firm's directory by the project's owner only (a colleague's computer takes the
 * owner's when it comes), on this computer's own directory by any computer. The
 * details move in once; legacy `projectLinks` matters join its Matters.
 *
 * Then, per field, against the value both sides last agreed on: whichever side
 * changed wins; changed on both, the record wins. Edits that reach project.json
 * from project sync (older LegalWork versions write `projects.fields` at the
 * firm) so go into the record, and the record's values go back into project.json
 * and up to `projects.fields`. Its sharing is the firm's to keep with the
 * project's (a new record gets its type's rule: here, its owner's alone). Best
 * effort: the details are returned regardless.
 */
export function syncProjectRecord(config: ServerConfig, workspace: WorkspaceInfo, created: NewProject = {},
  options: { signal?: AbortSignal; background?: boolean } = {}): Promise<ProjectDetails> {
  const run = syncWorkSignal(config, options.signal);
  return syncWork(config, "project record", queued(workspace, async () => {
    // The server's run ended: the project and its record come together at its next start.
    if (run.aborted) return readProjectDetails(workspace.path);
    // Its storage being copied (project-storage.ts): in the background, it waits for its new place and passes then;
    // asked for by the user, it is done once the copy ends (the details are written then: project-store.ts).
    if (options.background && projectStorageMoving(workspace.path, "project record", () => void syncProjectRecords(config, undefined, undefined, workspace.id).catch(() => undefined)))
      return readProjectDetails(workspace.path);
    const details = await readProjectDetails(workspace.path);
    // A folder out of reach (a disconnected drive) is left alone: it gets its id when it is back.
    if (!isProject(workspace) || !(await stat(workspace.path).then(entry => entry.isDirectory(), () => false))) return details;
    try {
      const identified = await ensureProjectId(workspace.path);
      return await reconcile(config, workspace, identified, created) ?? identified;
    } catch (error) {
      console.warn("[back-office] A project's record could not be updated yet.", error instanceof Error ? error.message : error);
      return readProjectDetails(workspace.path);
    }
  }));
}

async function reconcile(config: ServerConfig, workspace: WorkspaceInfo, identified: ProjectDetails, created: NewProject): Promise<ProjectDetails | null> {
  const id = identified.projectId;
  const found = id ? await projectDirectory(config) : null;
  if (!id || !found) return null;
  const { scope, actor, store } = found;
  const link = (await projectSyncStore(config)).linkByWorkspace(workspace.id);
  // Its owner's computer, or one where it is not at the firm. A copy on its way here (an id, no link yet) waits.
  const owner = link ? link.role === "owner" : !identified.syncProjectId;
  let record = store.raw(scope, id);
  if (record && (record.objectId !== PROJECTS || !store.canRead(scope, record, actor))) return null;
  // Not at the firm yet, but in this computer's own directory: publishing local records takes it there.
  if (!record && scope !== "local" && (!owner || store.raw("local", id))) return null;
  const placed = await placeProjectDetails(config, found, workspace, identified);
  const { directory } = placed, { object } = directory;
  let { details } = placed;
  const previous = record ? loadState(directory, id) : null;
  const state: State = { fields: {}, base: previous?.base ?? {} };
  // Each field keeps its place; one that can move in now does (all its references are records of this directory).
  const claimed = new Set<string>();
  for (const field of details.fields) {
    const target = recordField(object, field, details.fields);
    if (!target || claimed.has(target.id)) continue;
    if (previous?.fields[field.id] !== target.id && toRecord(field, directory) === undefined) continue;
    state.fields[field.id] = target.id;
    claimed.add(target.id);
  }
  const assigned = details.fields.flatMap(field => state.fields[field.id] ? [{ field, targetId: state.fields[field.id] }] : []);
  const writes: Record<string, BackOfficeValue> = {};
  let rename: string | null = null;
  if (!record) {
    // A firm makes this record when it receives the matter. It may still be on its way here.
    if (created.automatic?.id === id) Object.assign(writes, created.automatic.values);
    writes.name = nameOf(workspace);
    for (const { field, targetId } of assigned) {
      const value = toRecord(field, directory);
      if (value !== undefined) writes[targetId] = value;
    }
    // Matters linked the legacy way (`projectLinks` rows, which stay as they are) join the record's Matters.
    const legacy = readable(directory, "matters", linkedMatters(directory, [workspace.id, id]));
    if (legacy.length && object.fields.some(field => field.id === "matters" && field.type === "relation" && field.target === "matters"))
      writes.matters = [...new Set([...(Array.isArray(writes.matters) ? writes.matters.filter((id): id is string => typeof id === "string") : []), ...legacy])];
  } else {
    for (const { field, targetId } of assigned) {
      const theirs = fromRecord(field, record.values[targetId], directory.directoryId), base = state.base[field.id];
      if (same(theirs, field.value)) continue;
      // Never agreed on yet (the record came from another computer): an empty record field takes this one's value.
      const mine = base === undefined ? empty(theirs) : key(field.value) !== base;
      const changed = base === undefined ? !empty(theirs) : key(theirs) !== base;
      const value = mine && !changed ? toRecord(field, directory) : undefined;
      if (value !== undefined) writes[targetId] = value;
    }
    const theirs = typeof record.values.name === "string" ? record.values.name : "", mine = nameOf(workspace), base = state.base[NAME];
    if (theirs !== mine) {
      if ((created.automatic?.id === id && theirs === created.automatic.values.name) ||
          (base !== undefined && base !== key(mine) && base === key(theirs))) writes.name = mine;
      else rename = theirs;
    }
  }
  const restore = Boolean(record?.archivedAt && (owner || scope === "local"));
  if (!record || Object.keys(writes).length || restore) {
    record = store.saveRecord(scope, actor, {
      id, objectId: PROJECTS, values: writes,
      ...(!record && created.automatic?.id === id && { sharing: created.automatic.sharing }),
      ...(record ? { revision: record.revision } : { create: true, revision: 0 }), ...(restore ? { archived: false } : {}),
    });
    changed(config, directory);
  }
  const saved = record;
  if (rename?.trim() && rename !== nameOf(workspace)) {
    await renameRegisteredWorkspace(config, workspace.id, rename);
    await noteProjectRenamed(config, workspace.id, rename);
  }
  // What the record holds now is what the project shows.
  const values = new Map(assigned.map(({ field, targetId }) => [field.id, fromRecord(field, saved.values[targetId], directory.directoryId)]));
  if (details.fields.some(field => values.has(field.id) && !same(values.get(field.id), field.value))) {
    const fields = details.fields.map(field => values.has(field.id) ? withValue(field, values.get(field.id) ?? null) : field);
    const updated = await updateProjectDetails(workspace.path, { revision: details.revision, fields });
    await noteProjectDetailsSaved(config, workspace.id, details.fields, updated.fields);
    details = updated;
  }
  state.base = Object.fromEntries([...values].map(([fieldId, value]) => [fieldId, key(value)]));
  state.base[NAME] = key(typeof saved.values.name === "string" ? saved.values.name : "");
  saveState(directory, id, state);
  return details;
}

/**
 * A project details edit made here goes into the record before project.json takes
 * it (projectFieldsValidator), so a change to the record arriving meanwhile does
 * not win over it. syncProjectRecord settles the rest afterwards.
 */
export async function saveProjectRecordEdit(config: ServerConfig, workspace: WorkspaceInfo, before: ProjectField[], after: ProjectField[]): Promise<void> {
  try {
    const { projectId: id } = await readProjectDetails(workspace.path);
    const directory = id && isProject(workspace) ? await projectDirectory(config) : null;
    const record = directory && id ? directory.store.raw(directory.scope, id) : null;
    const state = directory && id ? loadState(directory, id) : null;
    if (!directory || !id || !record || !state || !directory.store.canRead(directory.scope, record, directory.actor)) return;
    const writes: Record<string, BackOfficeValue> = {};
    for (const field of after) {
      const target = state.fields[field.id], value = toRecord(field, directory);
      if (!target || value === undefined || same(before.find(old => old.id === field.id)?.value, field.value)) continue;
      writes[target] = value;
    }
    if (!Object.keys(writes).length) return;
    directory.store.saveRecord(directory.scope, directory.actor, { id, objectId: PROJECTS, revision: record.revision, values: writes });
    changed(config, directory);
  } catch (error) {
    console.warn("[back-office] A project's record could not take the edit yet.", error instanceof Error ? error.message : error);
  }
}

/** The projects of this computer with these record ids (all: every project), brought together with their records. */
export function syncProjectRecords(config: ServerConfig, ids?: ReadonlySet<string>, signal?: AbortSignal, workspaceId?: string): Promise<void> {
  const run = syncWorkSignal(config, signal);
  if (run.aborted) return Promise.resolve();
  return syncWork(config, "project records", (async () => {
    const workspaces: WorkspaceInfo[] = [], projects: ProjectField[][] = [];
    for (const workspace of config.workspaces.filter(isProject)) {
      if (workspaceId !== undefined && workspace.id !== workspaceId) continue;
      const details = await readProjectDetails(workspace.path).catch(() => null);
      if (ids && !ids.has(details?.projectId ?? "")) continue;
      workspaces.push(workspace);
      if (details) projects.push(details.fields);
    }
    // The fields all their details need, in one change of the type rather than one per project.
    if (projects.length > 1 && !run.aborted) {
      const directory = await projectDirectory(config).catch(() => null);
      if (directory) await addProjectFields(config, directory, projects).catch(() => undefined);
    }
    for (const workspace of workspaces) {
      // The server's run ended: the other projects at its next start.
      if (run.aborted) return;
      await syncProjectRecord(config, workspace, {}, { signal: run, background: true }).catch(() => undefined);
    }
  })());
}

/**
 * Project fields that name one of this computer's own types by the id LegalWork gave it a new one for
 * (with this computer's directory in their value) name the new id, once per move: a field added later
 * names LegalWork's type (docs/back-office.md, "A firm's own type under a built-in id"). A folder out of reach keeps the old id.
 */
export async function followObjectMoves(config: ServerConfig): Promise<void> {
  const store = await existingBackOfficeStore(config), moves = store?.objectMoves("local", true) ?? [];
  if (!store || !moves.length) return;
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store), renames = Object.fromEntries(moves.map(move => [move.fromId, move.toId]));
  for (const workspace of config.workspaces.filter(isProject))
    await renameProjectFieldObjects(workspace.path, directoryId, renames).catch(error => console.warn("[back-office] A project's fields could not follow a moved object.", error instanceof Error ? error.message : error));
  store.markObjectMoves("local", "followed");
}

/**
 * A project taken off this computer's list: its record is archived, unless it is a
 * firm record of a project the firm keeps (colleagues or the owner's other computers
 * may still have it). Added again, the project's record is restored.
 */
export async function archiveProjectRecord(config: ServerConfig, workspace: WorkspaceInfo): Promise<void> {
  try {
    const details = await readProjectDetails(workspace.path);
    const directory = details.projectId && isProject(workspace) ? await projectDirectory(config) : null;
    const record = directory && details.projectId ? directory.store.raw(directory.scope, details.projectId) : null;
    if (!directory || !record || record.archivedAt || record.objectId !== PROJECTS) return;
    const atFirm = Boolean(details.syncProjectId || (await projectSyncStore(config)).linkByWorkspace(workspace.id));
    if (directory.scope !== "local" && (atFirm || record.ownerId !== directory.actor.userId)) return;
    directory.store.saveRecord(directory.scope, directory.actor, { id: record.id, objectId: PROJECTS, revision: record.revision, values: {}, archived: true });
    changed(config, directory);
  } catch {
    // Its folder may be out of reach: removing a project from the list never depends on it.
  }
}

/**
 * A matter's projects (or a client's, through `clients`), from the record index,
 * as this actor may read them.
 */
export function linkedProjects(store: BackOfficeStore, scope: string, actor: BackOfficeActor, targetId: string, field: "matters" | "clients" = "matters"): BackOfficeRecord[] {
  const object = builtInBackOfficeObject(store.model(scope), PROJECTS);
  if (!object) return [];
  return store.db.all(`SELECT r.record_id FROM bo_record_relations r JOIN bo_record_index i ON i.scope=r.scope AND i.record_id=r.record_id
    WHERE r.scope=? AND r.target_id=? AND r.field_id=? AND i.object_id=? AND i.archived_at IS NULL ORDER BY r.record_id`, [scope, targetId, field, PROJECTS])
    .flatMap(row => {
      const record = store.raw(scope, String(row.record_id));
      return record && store.canRead(scope, record, actor) ? [readableBackOfficeRecord(record, object, actor)] : [];
    });
}

/** The projects on this computer, by their record id (`projectId`). */
export async function localProjectLayouts(config: ServerConfig) {
  const layouts = new Map<string, { workspaceId: string; details: Awaited<ReturnType<typeof readProjectDetails>> }>();
  await Promise.all(config.workspaces.filter(isProject).map(async workspace => {
    const details = await readProjectDetails(workspace.path).catch(() => null);
    if (details?.projectId) layouts.set(details.projectId, { workspaceId: workspace.id, details });
  }));
  return layouts;
}

export async function localProjectWorkspaces(config: ServerConfig): Promise<Map<string, string>> {
  return new Map([...await localProjectLayouts(config)].map(([id, {workspaceId}]) => [id, workspaceId]));
}

const SYNC_ROLE: Record<BackOfficeAccessRole, ProjectSyncRole> = { view: "viewer", edit: "editor", manage: "manager" };

/**
 * A project that is only its record so far (a matter's automatic project), to set
 * up here: its name, its matters and its sharing as the firm keeps it for a project.
 * Only for who may edit the record, and not when it is here already.
 */
export async function projectToOpen(config: ServerConfig, projectId: string): Promise<{ name: string; matters?: ProjectRecordReference; sharing: Omit<ProjectSyncSettings, "scope"> }> {
  const directory = await projectDirectory(config);
  const record = directory?.store.raw(directory.scope, projectId);
  if (!directory || !record || record.objectId !== PROJECTS || record.archivedAt || !directory.store.canRead(directory.scope, record, directory.actor))
    throw new ApiError(404, "project_record_missing", "This project is unavailable.");
  if (!backOfficeRoleAllows(directory.store.role(directory.scope, record, directory.actor), "edit"))
    throw new ApiError(403, "project_record_view_only", "This project is shared with you to view only.");
  const workspaceId = (await localProjectWorkspaces(config)).get(projectId);
  if (workspaceId) throw new ApiError(409, "project_already_here", "This project is on this computer already.", { workspaceId });
  const matters = readable(directory, "matters", Array.isArray(record.values.matters) ? record.values.matters.filter((id): id is string => typeof id === "string") : []);
  const { entries } = backOfficeSharing(record);
  const firm = entries.find(entry => entry.kind === "firm");
  const people = entries.flatMap(entry => entry.kind === "user" && entry.id !== record.ownerId ? [entry] : []);
  return {
    name: String(record.values.name ?? "").trim() || "Project",
    ...(matters.length ? { matters: { directoryId: directory.directoryId, recordIds: matters } } : {}),
    sharing: { access: firm ? "org" : "members", memberIds: people.map(entry => entry.id), ...(firm ? { orgRole: SYNC_ROLE[firm.role] } : {}),
      roles: Object.fromEntries(people.map(entry => [entry.id, SYNC_ROLE[entry.role]])) },
  };
}

/** When the project dialog creates both records, use the same project the matter gets automatically.
 * Selecting an older matter to start another project never goes through this path. */
export async function projectForNewMatter(config: ServerConfig, reference: ProjectRecordReference) {
  const directory = await projectDirectory(config);
  if (!directory || directory.directoryId !== reference.directoryId || reference.recordIds.length !== 1) return;
  const { store, actor, scope } = directory;
  const matter = store.raw(scope, reference.recordIds[0]);
  if (!matter || matter.archivedAt || matter.ownerId !== actor.userId || !store.canRead(scope, matter, actor)) return;
  const automatic = backOfficeMatterProject(store.model(scope), matter, matterProjectId(matter.id));
  if (!automatic) return;
  const record = store.raw(scope, automatic.id);
  if (record) {
    const opened = await projectToOpen(config, automatic.id);
    if (record.ownerId !== actor.userId || opened.matters?.recordIds.length !== 1 || opened.matters.recordIds[0] !== matter.id)
      throw new ApiError(409, "project_record_changed", "The matter’s project changed. Open the project from Back Office.");
    return { automatic, sharing: opened.sharing };
  }
  if (scope === "local") return;
  if ((await localProjectWorkspaces(config)).has(automatic.id))
    throw new ApiError(409, "project_already_here", "This project is on this computer already.");
  return { automatic, sharing: undefined };
}

/** The project's record as this computer's directory holds it, with its Back Office link; null without one. */
export async function readProjectRecord(config: ServerConfig, projectId: string | undefined) {
  const directory = projectId ? await projectDirectory(config) : null;
  const record = directory && projectId ? directory.store.raw(directory.scope, projectId) : null;
  if (!directory || !record || record.objectId !== PROJECTS || !directory.store.canRead(directory.scope, record, directory.actor)) return null;
  return { ...readableBackOfficeRecord(record, directory.object, directory.actor), url: backOfficeRecordUrl(record) };
}
