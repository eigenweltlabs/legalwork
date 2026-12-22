// One sharing per project (docs/project-sync.md, "Sharing"). A project the firm
// stores and its Back Office record (type `projects`, the same id) say the same:
// the firm entry is `access: org` with `org_role`, each person entry a row of
// `project_members`, `view`/`edit`/`manage` is viewer/editor/manager, the
// record's `scope` (what is shared) is `projects.scope`, and the project's owner
// is the record's. A write on one side writes the other in the same transaction;
// the record's change is a signed Back Office change.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  backOfficeNewSharing,
  backOfficeRoleAllows,
  backOfficeSharing,
  builtInBackOfficeObject,
  canonicalBackOfficeAudit,
  sameBackOfficeSharing,
  withBackOfficeSharing,
  type BackOfficeAccessEntry,
  type BackOfficeAccessRole,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeSharing,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import type { DataCaller } from "../host/index.ts";
import {
  backOfficeModels,
  backOfficeOperations,
  backOfficeRecordIndex,
  backOfficeRecordRelations,
  backOfficeRecords,
  calendarReminders,
  intakeTasks,
  projectCalendarHistory,
  projectCalendars,
  projectMembers,
  projects,
  type ProjectRole,
} from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";
import { directoryRole, parseDirectoryRecord } from "../back-office/permissions.ts";
import { accessRecords } from "../back-office/sync-page.ts";
import { lockBackOfficeRevisions, withBackOfficeRevisions } from "../back-office/revision-history.ts";
import { trackAccess } from "../back-office/access-changes.ts";
import { firmFinance } from "../back-office/finance.ts";
import { withdrawProjectRecords } from "../back-office/old-tasks.ts";
import { asBackfill, shareProjectItems, shareProjectTasks } from "../back-office/task-records.ts";
import { replaceMembers } from "./sharing.ts";
import { dropProjectFiles, nextFileSeq } from "./storage.ts";
import { assertProjectSharing, checkedMemberIds, dropUnreviewedDocuments, fileCategory, toScope, withdrawProjectTasks, type ProjectScope } from "./wire.ts";

type Project = typeof projects.$inferSelect;
type Principal = { orgId: string; userId: string };
const ROLE: Record<BackOfficeAccessRole, ProjectRole> = { view: "viewer", edit: "editor", manage: "manager" };
const ENTRY: Record<ProjectRole, BackOfficeAccessRole> = { viewer: "view", editor: "edit", manager: "manage" };
/** A project whose switches changed: what it shared before, and now. */
export type ProjectScopeChange = { projectId: string; before: ProjectScope; scope: ProjectScope };

/** The same entries, follow flag and switches, in any order. */
function sameEntries(a: BackOfficeSharing, b: BackOfficeSharing) {
  const text = (sharing: BackOfficeSharing) => sharing.entries.map((entry) => canonicalBackOfficeAudit(entry)).sort().join("\n");
  return a.follows === b.follows && text(a) === text(b) && canonicalBackOfficeAudit(a.scope ?? null) === canonicalBackOfficeAudit(b.scope ?? null);
}

/** The project the firm stores under this id, or null: a record without one has its own sharing. */
async function storedProject(tx: Tx, orgId: string, id: string): Promise<Project | null> {
  const [row] = await tx.select().from(projects)
    .where(and(eq(projects.id, id), eq(projects.orgId, orgId), eq(projects.kind, "project"), isNull(projects.deletedAt))).limit(1);
  return row ?? null;
}

/** What the project's tables say, as the record's sharing, its switches too. Groups (the tables have none) and `follows` stay the record's. */
async function tableSharing(tx: Tx, project: Project, record: BackOfficeSharing): Promise<BackOfficeSharing> {
  const members = await tx.select().from(projectMembers).where(eq(projectMembers.projectId, project.id)).orderBy(projectMembers.userId);
  const firm: BackOfficeAccessEntry[] = project.access === "org" ? [{ kind: "firm", role: ENTRY[project.orgRole] }] : [];
  return {
    entries: [
      ...firm,
      ...members.map((member): BackOfficeAccessEntry => ({ kind: "user", id: member.userId, role: ENTRY[member.role] })),
      ...record.entries.filter((entry) => entry.kind === "group"),
    ],
    follows: record.follows,
    scope: toScope(project.scope),
  };
}

/**
 * The record's sharing into the project's tables; its people must be the firm's. Machines with it fetch it and its tasks again.
 * Its switches, when they changed, as a change of what it shares (afterProjectScope; a calendar or details no longer shared go now).
 */
async function writeTables(tx: Tx, orgId: string, project: Project, sharing: BackOfficeSharing): Promise<ProjectScopeChange | null> {
  const firm = sharing.entries.find((entry) => entry.kind === "firm");
  const roles = new Map(sharing.entries.flatMap((entry): [string, ProjectRole][] => (entry.kind === "user" ? [[entry.id, ROLE[entry.role]]] : [])));
  const ids = await checkedMemberIds(orgId, project.ownerUserId, [...roles.keys()]);
  const current = new Set((await tx.select({ userId: projectMembers.userId }).from(projectMembers).where(eq(projectMembers.projectId, project.id))).map((row) => row.userId));
  await assertProjectSharing(orgId, ids.some((id) => !current.has(id)) || (firm !== undefined && project.access !== "org"));
  const now = new Date(), before = toScope(project.scope), scope = sharing.scope ?? before;
  const rescoped = canonicalBackOfficeAudit(before) !== canonicalBackOfficeAudit(scope);
  // Details no longer shared leave the firm, as the project route leaves them (routes/projects/[id]).
  const details = scope.metadata ? {} : { personalizationPrompt: null, fields: [],
    fieldTimes: Object.fromEntries(Object.entries(project.fieldTimes).filter(([key]) => key === "name" || key === "remote")) };
  await tx.update(projects).set({ access: firm ? "org" : "members", ...(firm ? { orgRole: ROLE[firm.role] } : {}), ...(rescoped ? { scope, ...details } : {}), updatedAt: now })
    .where(eq(projects.id, project.id));
  await replaceMembers(tx, project.id, ids.map((userId) => ({ userId, role: roles.get(userId) ?? "editor" })));
  await tx.update(intakeTasks).set({ updatedAt: now }).where(eq(intakeTasks.projectId, project.id));
  if (rescoped && !scope.calendar) {
    await tx.delete(projectCalendars).where(eq(projectCalendars.projectId, project.id));
    await tx.delete(projectCalendarHistory).where(eq(projectCalendarHistory.projectId, project.id));
    await tx.delete(calendarReminders).where(eq(calendarReminders.projectId, project.id));
  }
  return rescoped ? { projectId: project.id, before, scope } : null;
}

/**
 * What follows a change of what a project shares, once written: files that left it leave
 * the firm (member machines keep their copies), and its tasks, calendar entries, notes,
 * Tabular Reviews and folder connections get their sharing derived again (task-records.ts).
 * Whether its tasks are records (else the old rows apply, and leave when tasks do).
 */
export async function afterProjectScope(caller: DataCaller, { projectId, before, scope }: ProjectScopeChange): Promise<boolean> {
  // Documents the reviews still shared review stay, with them.
  const dropped = (["notes", "recordings", "reviews"] as const).filter((kind) => before[kind] && !scope[kind]);
  if (dropped.length > 0) await dropProjectFiles(projectId, (path) => dropped.some((kind) => kind === fileCategory(path)));
  if (!scope.documents && (before.documents || (before.reviews && !scope.reviews))) await dropUnreviewedDocuments(projectId, scope);
  // Files may have come into view unchanged: machines list everything again.
  if (canonicalBackOfficeAudit(before) !== canonicalBackOfficeAudit(scope)) await nextFileSeq(db, projectId, 1, true);
  const records = await shareProjectTasks(caller, projectId);
  await shareProjectTasks(caller, projectId, "calendarEntries");
  await shareProjectItems(caller, projectId);
  if (before.tasks && !scope.tasks) await (records ? withdrawProjectRecords(caller.orgId, projectId) : withdrawProjectTasks(projectId));
  return records;
}

/**
 * A `projects` record as a Back Office write leaves it, for a project the firm
 * stores. A change of its sharing goes into the project's tables, a change of its
 * switches into `rescoped` (afterProjectScope, once committed). Otherwise the
 * tables win: a new record for a project already here (its owner's only), or one
 * from before both were kept as one, takes their sharing; `follows` stays as sent.
 */
export async function withProjectSharing(tx: Tx, orgId: string, existing: BackOfficeRecord | undefined, record: BackOfficeRecord,
  rescoped: ProjectScopeChange[] = []): Promise<BackOfficeRecord> {
  if (record.objectId !== "projects") return record;
  const project = await storedProject(tx, orgId, record.id);
  if (!project) return record;
  if (!existing && project.ownerUserId !== record.ownerId) throw new IntakeError(409, "duplicate", "This project belongs to someone else.");
  const sharing = backOfficeSharing(record);
  if (existing && !sameBackOfficeSharing(sharing, backOfficeSharing(existing))) {
    const change = await writeTables(tx, orgId, project, sharing);
    if (change) rescoped.push(change);
    return record;
  }
  const tables = await tableSharing(tx, project, sharing);
  return sameEntries(tables, sharing) ? record : withBackOfficeSharing(record, tables);
}

/**
 * The projects at the firm without a record (`only`: that one) as `projects` records, written at `seq` as the work
 * of the caller (`projects.backfill`): name, owner and sharing as the tables have them. LegalWork before records makes no
 * record of a project it shares, and its tasks, calendar entries, notes and reviews can only be records in one. A
 * computer that has the project brings its details into the record later.
 */
export async function backfillProjects(tx: Tx, orgId: string, model: BackOfficeModel, seq: number, only?: string): Promise<BackOfficeRecord[]> {
  const object = builtInBackOfficeObject(model, "projects");
  if (!object) return [];
  const rows = await tx.select().from(projects).where(and(eq(projects.orgId, orgId), eq(projects.kind, "project"), isNull(projects.deletedAt),
    only === undefined ? undefined : eq(projects.id, only), sql`NOT EXISTS (SELECT 1 FROM back_office_records r WHERE r.org_id = ${orgId} AND r.id = ${projects.id})`));
  const records: BackOfficeRecord[] = [];
  for (const row of rows)
    records.push(withBackOfficeSharing(BackOfficeRecordSchema.parse({ id: row.id, objectId: object.id, values: { name: row.name }, revision: 1, schemaRevision: model.revision,
      ownerId: row.ownerUserId, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), archivedAt: null }), await tableSharing(tx, row, backOfficeNewSharing(object))));
  if (records.length) await asBackfill(tx, () => tx.insert(backOfficeRecords).values(records.map((record) => ({ orgId, id: record.id, objectId: record.objectId, data: record,
    revision: record.revision, seq }))), "projects.backfill");
  return records;
}

/**
 * A project whose record came first (a matter's automatic project), as `POST /api/projects`
 * makes it: null without a record. Someone other than the record's owner may make it only
 * with edit on the record (its matters' people, through following), and makes it for the
 * owner (`forOwner`), with the record's sharing; anyone else finds the id taken.
 */
export async function recordFirst(tx: Tx, caller: Principal, id: string): Promise<{ record: BackOfficeRecord; forOwner: boolean } | null> {
  const [row] = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords)
    .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, id), eq(backOfficeRecords.objectId, "projects")));
  if (!row) return null;
  const record = parseDirectoryRecord(row.data);
  if (record.ownerId === caller.userId) return { record, forOwner: false };
  const [root] = await tx.select({ model: backOfficeModels.model }).from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId));
  const model = BackOfficeModelSchema.parse(root?.model);
  const role = directoryRole(record, [record, ...await accessRecords(tx, caller.orgId, model, [record])], { userId: caller.userId, model: true, edit: true,
    finance: (await firmFinance(tx, caller.orgId)).has(caller.userId) }, model);
  if (!backOfficeRoleAllows(role, "edit")) throw new IntakeError(409, "duplicate", "that project id is taken");
  return { record, forOwner: true };
}

/** A project just made for its record's owner (recordFirst) takes the record's sharing. */
export async function withRecordSharing(tx: Tx, orgId: string, project: Project, record: BackOfficeRecord): Promise<void> {
  await writeTables(tx, orgId, project, backOfficeSharing(record));
}

/** "Apply to existing" on `projects`: each record's new sharing into its project's tables. */
export async function applyProjectSharing(tx: Tx, orgId: string, id: string, sharing: BackOfficeSharing): Promise<void> {
  const project = await storedProject(tx, orgId, id);
  if (project) await writeTables(tx, orgId, project, sharing);
}

/**
 * A project route that changes who has a project (`run` writes the tables). It
 * takes the Back Office lock first, as every Back Office write does, so the two
 * sides never wait for each other. With a record, `run` is part of a signed
 * change by the caller that sets the record's sharing from the tables; `stopped`
 * (the owner stopped syncing it) makes the record its owner's alone. A record
 * of someone else's is not this project's: the id is taken.
 */
export async function changeProjectSharing<T>(tx: Tx, caller: Principal, id: string, run: () => Promise<T>, stopped = false): Promise<T> {
  await lockBackOfficeRevisions(tx, caller.orgId);
  const [row] = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords)
    .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, id), eq(backOfficeRecords.objectId, "projects")));
  // Who reads the record and what needs the project (its time entries) before (back-office/access-changes.ts).
  const [models] = await tx.select({ model: backOfficeModels.model }).from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId));
  const model = models ? BackOfficeModelSchema.parse(models.model) : null;
  const track = trackAccess(tx, caller.orgId);
  if (model) await track.note(model, row ? [parseDirectoryRecord(row.data)] : [], [id]);
  /** Who gained or lost what needs the project, when its record does not change: at the next cursor. */
  const settle = async (changed: Awaited<ReturnType<typeof track.changes>>) => {
    const [root] = await tx.update(backOfficeModels).set({ cursor: sql`${backOfficeModels.cursor} + 1` })
      .where(eq(backOfficeModels.orgId, caller.orgId)).returning({ cursor: backOfficeModels.cursor });
    await track.write(changed, root.cursor);
  };
  if (!row) {
    const result = await run();
    const changed = model ? await track.changes(model) : [];
    if (changed.length) await withBackOfficeRevisions(caller, "project.sharing", () => settle(changed), tx);
    return result;
  }
  const record = parseDirectoryRecord(row.data);
  return withBackOfficeRevisions(caller, "project.sharing", async () => {
    const result = await run();
    const [project] = await tx.select().from(projects).where(eq(projects.id, id));
    if (!project) return result;
    if (project.ownerUserId !== record.ownerId) throw new IntakeError(409, "duplicate", "that project id is taken");
    const current = backOfficeSharing(record);
    const sharing = stopped ? { ...current, entries: [] } : await tableSharing(tx, project, current);
    if (sameEntries(sharing, current)) {
      const changed = model ? await track.changes(model) : [];
      if (changed.length) await settle(changed);
      return result;
    }
    const [root] = await tx.select({ cursor: backOfficeModels.cursor }).from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId)).for("update");
    const cursor = (root?.cursor ?? 0) + 1, revision = record.revision + 1, updatedAt = new Date().toISOString();
    const { access, members } = withBackOfficeSharing(record, sharing);
    // Only the sharing changes, as "apply to existing" changes it.
    await tx.update(backOfficeRecords).set({
      data: sql`${backOfficeRecords.data} || ${JSON.stringify({ sharing, access, members, revision, updatedAt })}::jsonb`, revision, seq: cursor,
    }).where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, id)));
    await tx.insert(backOfficeOperations).values({ orgId: caller.orgId, id: randomUUID(), userId: caller.userId, hash: "project.sharing", result: { cursor, reauthorize: true } });
    await tx.update(backOfficeModels).set({ cursor }).where(eq(backOfficeModels.orgId, caller.orgId));
    if (model) await track.finish(model, cursor);
    return result;
  }, tx);
}

/**
 * Projects whose access through following may have changed with these records:
 * their own record, or a record they follow. Their machines fetch them and
 * their tasks again, so whoever gained or lost one learns it in their next pull.
 */
export async function touchFollowingProjects(tx: Tx, orgId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const followers = await tx.select({ id: backOfficeRecordIndex.recordId }).from(backOfficeRecordIndex)
    .innerJoin(backOfficeRecordRelations, and(eq(backOfficeRecordRelations.orgId, backOfficeRecordIndex.orgId), eq(backOfficeRecordRelations.recordId, backOfficeRecordIndex.recordId)))
    .where(and(eq(backOfficeRecordIndex.orgId, orgId), eq(backOfficeRecordIndex.objectId, "projects"), eq(backOfficeRecordIndex.follows, true),
      inArray(backOfficeRecordRelations.targetId, ids)));
  const touched = [...new Set([...ids, ...followers.map((row) => row.id)])];
  const now = new Date();
  const rows = await tx.update(projects).set({ updatedAt: now })
    .where(and(inArray(projects.id, touched), eq(projects.orgId, orgId), eq(projects.kind, "project"), isNull(projects.deletedAt)))
    .returning({ id: projects.id });
  if (rows.length > 0) await tx.update(intakeTasks).set({ updatedAt: now }).where(inArray(intakeTasks.projectId, rows.map((row) => row.id)));
}
