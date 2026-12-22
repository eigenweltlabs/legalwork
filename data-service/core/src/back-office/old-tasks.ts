// The task routes of LegalWork before records (`/api/intake/tasks`), which since read and write the
// firm's task records once it has them (old-sync.ts). The record is the task. Its `intake_tasks`
// row keeps what only those versions need: the submission, a description longer than a record's
// text, when each field was last set (for offline edits), and that the task was taken off the
// firm's list (`withdrawn_at`): their computers then keep it as their own and must not get it back.
//
// Every write goes to the row as well, as it always did; its trigger tells the firm's older
// computers. A change made as a record tells them nothing: they find it within five minutes.

import { and, asc, eq, gte, inArray, isNull, notExists, sql, gt, type SQL } from "drizzle-orm";
import { z } from "zod";
import { backOfficeRoleAllows, backOfficeSharing, canonicalBackOfficeAudit, type BackOfficeAccessRole, type BackOfficeModel, type BackOfficeRecord, type BackOfficeValue } from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeBackfills, backOfficeModels, backOfficeRecordVersions, backOfficeRecords, intakeTasks } from "../db/schema.ts";
import type { DataCaller } from "../host/contract.ts";
import { IntakeError } from "../http/errors.ts";
import { deleteAttachment, putAttachmentInRow } from "../tasks/attachment-storage.ts";
import { withdrawTasks } from "../projects/wire.ts";
import { loadVisibleTask, type SortOrder, type TaskColumnRow, type TaskSort } from "../tasks/wire.ts";
import { parseDirectoryRecord } from "./permissions.ts";
import { changeContent, recordModel, rolesOn } from "./old-sync.ts";
import { markErased, recordsById } from "./sync-page.ts";
import { backfillTasks, contactUsers, FULL_DESCRIPTION_FILENAME, fullDescriptionId, INTAKE_OWNER, memberContacts, projectTaskIds, taskCounts, taskRowValues, taskValues, TEXT_MAX, writeContentRecord, writeTask } from "./task-records.ts";

const BATCH = 200;
const FIRST = "00000000-0000-0000-0000-000000000000";
/** The record field of each field a member changes in a task. */
const FIELDS = { title: "name", description: "description", status: "status", priority: "priority", dueDate: "dueDate", tags: "tags", assigneeUserId: "assignee", projectId: "project", lastLocalRunAt: "lastLocalRunAt" } as const;

/** A task as the old routes have it, with its record and the caller's role once it is one (before: any member who sees it edits it). */
export type FoundTask = { task: TaskColumnRow; record: BackOfficeRecord | null; role: BackOfficeAccessRole };

/** `i` the index row of a task record, `r` the record, `t` its row if it has one. */
const SOURCE = sql`back_office_record_index i JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id LEFT JOIN intake_tasks t ON t.id = i.record_id`;
/** When a task last changed for whoever syncs it: its record, who may read it, or that it was taken off the list. */
const CHANGED = sql`GREATEST(i.updated_at, t.withdrawn_at AT TIME ZONE 'UTC', (SELECT max(a.recorded_at) FROM back_office_access_changes a WHERE a.org_id = i.org_id AND a.record_id = i.record_id))`;
const SORT: Readonly<Record<TaskSort, SQL>> = {
  created: sql`i.created_at`,
  updated: CHANGED,
  due: sql`coalesce(r.data->'values'->>'dueDate', '9999')`,
  priority: sql`CASE r.data->'values'->>'priority' WHEN 'Urgent' THEN 1 WHEN 'High' THEN 2 WHEN 'Medium' THEN 3 WHEN 'Low' THEN 4 ELSE 5 END`,
};
const RowSchema = z.object({ id: z.string(), data: z.unknown(), changed: z.coerce.number() });
type Row = z.infer<typeof RowSchema>;

async function select(tx: Tx, orgId: string, where: SQL, order: SQL, limit: number): Promise<Row[]> {
  return z.array(RowSchema).parse((await tx.execute(sql`SELECT i.record_id AS id, r.data, floor(extract(epoch FROM ${CHANGED}) * 1000)::float8 AS changed
    FROM ${SOURCE} WHERE i.org_id = ${orgId} AND i.object_id = 'tasks' AND ${where} ORDER BY ${order} LIMIT ${limit}`)).rows);
}

/** Of these tasks, those the caller may read, in the old shape: not an erased one, nor one off the firm's list that nobody shares again. */
async function visible(tx: Tx, caller: Pick<DataCaller, "orgId" | "userId">, model: BackOfficeModel, rows: Row[]): Promise<FoundTask[]> {
  if (!rows.length) return [];
  const records = rows.map(row => parseDirectoryRecord(row.data));
  const roles = await rolesOn(tx, caller, model, records);
  const erased = new Set((await markErased(tx, caller.orgId, records)).filter(record => record.erased).map(record => record.id));
  const old = new Map((await tx.select({ id: intakeTasks.id, submissionId: intakeTasks.submissionId, description: intakeTasks.description, fieldTimes: intakeTasks.fieldTimes, withdrawnAt: intakeTasks.withdrawnAt })
    .from(intakeTasks).where(and(eq(intakeTasks.orgId, caller.orgId), inArray(intakeTasks.id, records.map(record => record.id))))).map(row => [row.id, row]));
  const text = (value: BackOfficeValue | undefined) => typeof value === "string" ? value : null;
  const assignees = await contactUsers(tx, caller.orgId, records.flatMap(record => text(record.values.assignee) ?? []));
  return records.flatMap((record, index): FoundTask[] => {
    const role = roles.get(record.id), row = old.get(record.id), sharing = backOfficeSharing(record);
    if (!role || erased.has(record.id) || (row?.withdrawnAt && !sharing.entries.length && !sharing.follows)) return [];
    return [{ record, role, task: {
      id: record.id, origin: record.values.origin === "Intake" ? "intake" : "desktop", endpointId: text(record.values.intakeEndpointId), endpointName: text(record.values.intakeEndpointName),
      submissionId: row?.submissionId ?? null, createdByUserId: record.ownerId === INTAKE_OWNER ? null : record.ownerId, fieldTimes: row?.fieldTimes ?? {}, createdAt: new Date(record.createdAt),
      ...taskRowValues(record, { description: row?.description ?? "" }, assignees.get(text(record.values.assignee) ?? "") ?? null), updatedAt: new Date(rows[index].changed),
    } }];
  });
}

/** Of the task records `ids` those the caller has on their list, by id; none in the trash. */
export async function visibleTaskRecords(tx: Tx, caller: DataCaller, model: BackOfficeModel, ids: string[]) {
  const found = ids.length ? await visible(tx, caller, model, await select(tx, caller.orgId, sql`i.archived_at IS NULL AND i.record_id = ANY(${sql.param(ids)}::uuid[])`, sql`i.record_id`, ids.length)) : [];
  return new Map(found.map(({ task, record, role }) => [task.id, { record, role }]));
}

/** The task `id` if the caller sees it, as a record or, before the firm has those, as the old row. */
export async function findTask(caller: DataCaller, id: string): Promise<FoundTask | null> {
  return db.transaction(async tx => {
    const model = await recordModel(tx, caller.orgId, "tasks");
    if (model) return (await visible(tx, caller, model, await select(tx, caller.orgId, sql`i.record_id = ${id}`, sql`i.record_id`, 1)))[0] ?? null;
    const task = await loadVisibleTask(caller, id);
    return task && { task, record: null, role: "edit" };
  });
}

/** findTask for a change of it: 404 when the caller does not see it, 400 when they may only view it (at a 403 those versions end their whole sync round). */
export async function editableTask(caller: DataCaller, id: string): Promise<FoundTask> {
  const found = await findTask(caller, id);
  if (!found) throw new IntakeError(404, "not_found", "no such task");
  if (!backOfficeRoleAllows(found.role, "edit")) throw new IntakeError(400, "invalid_request", "This task is shared with you to view only.");
  return found;
}

export type TaskListQuery = {
  assignee: string | null; status: TaskColumnRow["status"] | null; endpointId: string | null; tag: string | null; sort: TaskSort; limit: number; cursor: string | null;
  deleted: "only" | "include" | null;
};

/** The page of tasks the caller asks for, one more than `limit` when others follow; null while the old rows are the tasks. */
export async function listTaskRecords(caller: DataCaller, query: TaskListQuery, order: SortOrder, since: Date | null): Promise<TaskColumnRow[] | null> {
  return db.transaction(async tx => {
    const model = await recordModel(tx, caller.orgId, "tasks");
    if (!model) return null;
    const by = SORT[query.sort], direction = order === "asc" ? sql`ASC` : sql`DESC`;
    const tasks: TaskColumnRow[] = [];
    for (let after = query.cursor; ;) {
      const where = sql.join([
        query.deleted === "include" ? sql`true` : query.deleted === "only" ? sql`i.archived_at IS NOT NULL` : sql`i.archived_at IS NULL`,
        ...(since ? [sql`${CHANGED} > ${since.toISOString()}::timestamptz`] : []),
        // The place of the last task sent, in the same order.
        ...(after ? [sql`(${by}, i.record_id) ${order === "asc" ? sql`>` : sql`<`} (SELECT ${by}, i.record_id FROM ${SOURCE} WHERE i.org_id = ${caller.orgId} AND i.record_id = ${after})`] : []),
      ], sql` AND `);
      const rows = await select(tx, caller.orgId, where, sql`${by} ${direction}, i.record_id ${direction}`, BATCH);
      tasks.push(...(await visible(tx, caller, model, rows)).map(found => found.task).filter(task => (query.assignee === null || task.assigneeUserId === query.assignee) &&
        (query.status === null || task.status === query.status) && (query.endpointId === null || task.endpointId === query.endpointId) && (query.tag === null || task.tags.includes(query.tag))));
      if (tasks.length > query.limit || rows.length < BATCH) return tasks.slice(0, query.limit + 1);
      after = rows[rows.length - 1].id;
    }
  });
}

/** The ids of tasks that changed after `since` and that the caller does not see (also any they do not see since the tasks became records); null while the old rows are the tasks. */
export async function hiddenTaskRecords(caller: DataCaller, since: Date): Promise<string[] | null> {
  return db.transaction(async tx => {
    const model = await recordModel(tx, caller.orgId, "tasks");
    if (!model) return null;
    const moved = (await tx.select({ name: backOfficeBackfills.name }).from(backOfficeBackfills)
      .where(and(eq(backOfficeBackfills.orgId, caller.orgId), eq(backOfficeBackfills.name, "tasks"), gt(backOfficeBackfills.doneAt, since)))).length > 0;
    // Rows that never became records (taken off the list before).
    const hidden = (await tx.select({ id: intakeTasks.id }).from(intakeTasks).where(and(eq(intakeTasks.orgId, caller.orgId), gt(intakeTasks.updatedAt, since),
      notExists(tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, intakeTasks.id))))))).map(row => row.id);
    for (let after = FIRST; ;) {
      const rows = await select(tx, caller.orgId, sql`i.record_id > ${after} AND ${moved ? sql`true` : sql`${CHANGED} > ${since.toISOString()}::timestamptz`}`, sql`i.record_id`, BATCH);
      const seen = new Set((await visible(tx, caller, model, rows)).map(found => found.task.id));
      hidden.push(...rows.flatMap(row => seen.has(row.id) ? [] : [row.id]));
      if (rows.length < BATCH) return hidden;
      after = rows[rows.length - 1].id;
    }
  });
}

/**
 * When each field of the task was last set, for a change made at `changedAt`: as the old routes noted it, and by
 * every change of the record since that was none of theirs. The change loses to a later one.
 */
export async function taskFieldTimes(tx: Tx, orgId: string, { task, record }: FoundTask, changedAt: Date | null): Promise<Record<string, string>> {
  const times = { ...task.fieldTimes };
  if (!record || !changedAt) return times;
  const versions = await tx.select().from(backOfficeRecordVersions).where(and(eq(backOfficeRecordVersions.orgId, orgId), eq(backOfficeRecordVersions.recordId, record.id),
    // From the version the change was made on.
    gte(backOfficeRecordVersions.version, sql`coalesce((SELECT max(v.version) FROM back_office_record_versions v WHERE v.org_id = ${orgId} AND v.record_id = ${record.id} AND v.recorded_at <= ${changedAt.toISOString()}::timestamptz), 0)`)))
    .orderBy(asc(backOfficeRecordVersions.version));
  const records = versions.map(version => parseDirectoryRecord(version.data));
  versions.forEach((version, index) => {
    if (!index || version.action === OLD_TASKS) return;
    for (const [field, id] of Object.entries(FIELDS))
      if (canonicalBackOfficeAudit(records[index].values[id] ?? null) !== canonicalBackOfficeAudit(records[index - 1].values[id] ?? null) && version.recordedAt.toISOString() > (times[field] ?? ""))
        times[field] = version.recordedAt.toISOString();
  });
  return times;
}

/** The signed history's action for what the old task routes write. */
export const OLD_TASKS = "tasks.legacy";

/** The task's row, made from its record when it has none (a task filed as a record): what the old routes keep of it goes there. */
export async function ensureTaskRow(tx: Tx, orgId: string, { id, origin, endpointId, title, description, createdByUserId, fieldTimes, createdAt, updatedAt }: TaskColumnRow) {
  await tx.insert(intakeTasks).values({ id, orgId, origin, endpointId, title, description, createdByUserId, fieldTimes, createdAt, updatedAt }).onConflictDoNothing();
}

/** The record of a task just filed as a row (`id`), as the move into records makes it. */
export async function fileTaskRecord(tx: Tx, orgId: string, model: BackOfficeModel, id: string) {
  const [root] = await tx.select({ cursor: backOfficeModels.cursor }).from(backOfficeModels).where(eq(backOfficeModels.orgId, orgId)).for("update");
  await backfillTasks(tx, orgId, model, root.cursor + 1, { taskId: id });
  await tx.update(backOfficeModels).set({ cursor: root.cursor + 1 }).where(eq(backOfficeModels.orgId, orgId));
}

/**
 * Writes what an old route changed of a task into its record: the row's fields named in `set`, its notes' and
 * attachments' counts, its archive (`deletedAt`). A description longer than a record's text stays whole in the row
 * and in the attachment every other computer reads it from. `sharing` new: as a task filed now is shared.
 */
export async function writeTaskRecord(tx: Tx, orgId: string, model: BackOfficeModel, { task, record }: FoundTask, set: Partial<typeof intakeTasks.$inferInsert>, sharing?: "new") {
  if (!record) return;
  const next = { ...task, ...set };
  if (set.description !== undefined && (task.description.length > TEXT_MAX || next.description.length > TEXT_MAX)) {
    await deleteAttachment(fullDescriptionId(task.id));
    if (next.description.length > TEXT_MAX)
      await putAttachmentInRow({ id: fullDescriptionId(task.id), taskId: task.id, filename: FULL_DESCRIPTION_FILENAME, contentType: "text/markdown", bytes: Buffer.from(next.description) });
  }
  const { contacts, made } = await memberContacts(tx, orgId, model, set.assigneeUserId ? [set.assigneeUserId] : [], new Date().toISOString());
  const all: Record<string, BackOfficeValue | null> = { ...taskValues(next), assignee: contacts.get(next.assigneeUserId ?? "") ?? null, project: next.projectId };
  if (!next.tags.length) all.tags = null;
  const changed = Object.entries(FIELDS).flatMap(([field, id]) => field in set || (field === "dueDate" && "dueDateDay" in set) ? [[id, all[id] ?? null]] : []);
  const values: Record<string, BackOfficeValue | null> = { ...record.values, ...Object.fromEntries(changed), ...await taskCounts(tx, orgId, task.id) };
  const archivedAt = set.deletedAt === undefined ? record.archivedAt : set.deletedAt?.toISOString() ?? null;
  const unchanged = [...new Set([...Object.keys(values), ...Object.keys(record.values)])].every(id => canonicalBackOfficeAudit(values[id] ?? null) === canonicalBackOfficeAudit(record.values[id] ?? null));
  if (!sharing && archivedAt === record.archivedAt && unchanged) return;
  await writeContentRecord(tx, orgId, { ...record, values, archivedAt }, { existing: record, made, sharing });
}

/**
 * After a file of the task came or went: its record's counts are written, which brings the change to every computer.
 * Before the firm's tasks are records its row says that it changed, when `touch`.
 */
export async function settleTaskParts(caller: DataCaller, id: string, touch = false) {
  await changeContent(caller, "tasks", OLD_TASKS, async (tx, model) => {
    if (model) await writeTask(tx, caller.orgId, id, await taskCounts(tx, caller.orgId, id));
    if (model || touch) await tx.update(intakeTasks).set({ updatedAt: new Date() }).where(and(eq(intakeTasks.id, id), eq(intakeTasks.orgId, caller.orgId)));
  });
}

/** Moves a task to the trash (`deletedAt` a time) or out of it (null), if it is not there already. */
export async function archiveTask(caller: DataCaller, id: string, deletedAt: Date | null) {
  await changeContent(caller, "tasks", OLD_TASKS, async (tx, model) => {
    const found = await editableTask(caller, id);
    if (Boolean(found.task.deletedAt) === Boolean(deletedAt)) return;
    if (model) await ensureTaskRow(tx, caller.orgId, found.task);
    await tx.update(intakeTasks).set({ deletedAt, updatedAt: new Date() }).where(and(eq(intakeTasks.id, id), eq(intakeTasks.orgId, caller.orgId)));
    if (model) await writeTaskRecord(tx, caller.orgId, model, found, { deletedAt });
  });
}

/**
 * Takes a task off the firm's list for its creator, who keeps it on their computer (withdrawTasks): its content
 * goes, and its record is left empty, in the trash, theirs alone. A create with its id brings it back.
 */
export async function withdrawTask(caller: DataCaller, id: string) {
  await changeContent(caller, "tasks", OLD_TASKS, async (tx, model) => {
    const { task, record } = await editableTask(caller, id);
    if (task.origin !== "desktop" || task.createdByUserId !== caller.userId)
      throw new IntakeError(403, "forbidden", "only the member who filed this task can take it off the firm's list");
    if (record) await ensureTaskRow(tx, caller.orgId, task);
    await withdrawTasks([id]);
    if (record) await writeContentRecord(tx, caller.orgId, { ...record, values: { name: "Task", origin: "Desktop" }, archivedAt: new Date().toISOString() },
      { existing: record, sharing: { entries: [], follows: false } });
  });
}

/**
 * The tasks of a project that stopped, or stopped sharing its tasks, leave the firm's list for LegalWork before records,
 * as withdrawProjectTasks has it: its computers forget them, the owner's keeps them as its own. Their records stay,
 * their owner's alone; each row says it (`withdrawn_at`). Intake's tasks stay the firm's.
 */
export async function withdrawProjectRecords(orgId: string, projectId: string) {
  const now = new Date();
  await db.transaction(async tx => {
    const ids = await projectTaskIds(tx, orgId, projectId) ?? [];
    for (let start = 0; start < ids.length; start += BATCH) {
      const records = (await recordsById(tx, orgId, ids.slice(start, start + BATCH))).filter(record => record.objectId === "tasks" && record.values.origin !== "Intake" && record.ownerId !== INTAKE_OWNER);
      if (!records.length) continue;
      await tx.insert(intakeTasks).values(records.map(record => ({ id: record.id, orgId, origin: "desktop" as const, title: "", createdByUserId: record.ownerId, createdAt: new Date(record.createdAt), withdrawnAt: now, updatedAt: now })))
        .onConflictDoUpdate({ target: intakeTasks.id, set: { withdrawnAt: now, updatedAt: now }, setWhere: isNull(intakeTasks.withdrawnAt) });
    }
  });
}
