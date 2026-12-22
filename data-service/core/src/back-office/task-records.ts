// Tasks as Back Office records at the firm (LegalWork docs/back-office.md, "Tasks
// and calendar entries"). The firm derives a task's sharing on every write, writes
// the fields only it may write, and moves the tasks of `intake_tasks` into records
// once, when the firm's model has the `tasks` type (template 10). The old rows,
// their notes and attachments stay as they are; notes and attachments keep their ids.

import { createHash, randomUUID } from "node:crypto";
import { and, asc, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  backOfficeContentSharing,
  backOfficeFirmOnlyFields,
  backOfficeNewSharing,
  backOfficeSharing,
  builtInBackOfficeObject,
  canonicalBackOfficeAudit,
  sameBackOfficeSharing,
  validateBackOfficeValues,
  withBackOfficeSharing,
  z,
  type BackOfficeAccessRule,
  type BackOfficeAuditActor,
  type BackOfficeModel,
  type BackOfficeObject,
  type BackOfficeRecord,
  type BackOfficeSharing,
  type BackOfficeValue,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import {
  backOfficeBackfills,
  backOfficeModels,
  backOfficeOperations,
  backOfficeRecordIndex,
  backOfficeRecords,
  dataDirMembers,
  dataDirTaskSettings,
  dataDirTaskSources,
  dataDirUsers,
  intakeTaskNotes,
  intakeTasks,
  nativeRecordLinks,
  projects,
} from "../db/schema.ts";
import { countAttachments, putAttachmentInRow } from "../tasks/attachment-storage.ts";
import { taskDueDateWire } from "../tasks/dates.ts";
import { toPriority } from "../tasks/schemas.ts";
import type { TaskColumnRow } from "../tasks/wire.ts";
import { IntakeError } from "../http/errors.ts";
import type { DataCaller } from "../host/contract.ts";
import { mayChangeAccess, trackAccess } from "./access-changes.ts";
import { firmFinance } from "./finance.ts";
import { directorySnapshotRecords, parseDirectoryRecord } from "./permissions.ts";
import { lockBackOfficeRevisions, withBackOfficeRevisions } from "./revision-history.ts";
import { accessRecords, recordsById } from "./sync-page.ts";
import { memberContactId, memberSource, verifiedTimekeeper } from "./timesheet-storage.ts";

/** The owner of a task Intake filed without a member (LegalWork reads `firm:` owners as no creator). */
export const INTAKE_OWNER = "firm:intake";
/** The attachment a description longer than a record's text keeps it whole in (as LegalWork's migration names it). */
export const FULL_DESCRIPTION_FILENAME = "Description (full).md";
/** The longest text a record's value holds. */
export const TEXT_MAX = 16000;
const TITLE_MAX = 500;
const BATCH = 500;
/** One backfill batch, and how long one request moves records (a firm with more carries on in the next); tests set them lower. */
export const BACKFILL = { batch: 500, ms: 6_000 };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS = { open: "Open", in_progress: "In progress", done: "Done", cancelled: "Cancelled" } as const;
const PRIORITY = ["No priority", "Urgent", "High", "Medium", "Low"] as const;
/** Link fields of a task, by the type of the record linked (a link to another type is not carried over). */
export const LINK_FIELDS: readonly string[] = ["matters", "clients", "people", "companies"];

/** The firm-only fields (BACK_OFFICE_FIRM_ONLY_FIELDS) this change sets to something other than what the record has. */
export function firmOnlyChanges(objectId: string, fields: readonly string[], values: Record<string, BackOfficeValue>, existing?: Record<string, BackOfficeValue>) {
  return backOfficeFirmOnlyFields(objectId, fields).filter(id => canonicalBackOfficeAudit(values[id] ?? null) !== canonicalBackOfficeAudit(existing?.[id] ?? null));
}

/**
 * The project's switch for a type's records: "share tasks", "share calendar" (on unless switched off),
 * "notes", "reviews" (also an earlier run's; on only when set, as toScope reads them for older computers).
 * Folder connections have none: each is shared by its own `shared` (backOfficeContentSharing).
 */
const SWITCH: Readonly<Record<string, ReturnType<typeof sql>>> = {
  tasks: sql`coalesce((${projects.scope}->>'tasks')::boolean, false)`,
  calendarEntries: sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`,
  notes: sql`${projects.scope}->'notes' = 'true'::jsonb`,
  reviews: sql`${projects.scope}->'reviews' = 'true'::jsonb`,
  reviewRuns: sql`${projects.scope}->'reviews' = 'true'::jsonb`,
  folderConnections: sql`true`,
};
/** A project's content type whose sharing the firm re-derives when the project's switch changes, and the signed action. */
export type ProjectContentType = "tasks" | "calendarEntries" | "notes" | "reviews" | "reviewRuns" | "folderConnections";
const SHARING_ACTION: Readonly<Record<ProjectContentType, string>> = {
  tasks: "tasks.sharing", calendarEntries: "calendar.sharing", notes: "notes.sharing", reviews: "reviews.sharing", reviewRuns: "reviews.sharing",
  folderConnections: "folderConnections.sharing",
};
/** Of these projects, those at the firm, not stopped, that share their records of `objectId` (the project's switch). */
export async function sharedProjects(tx: Tx, orgId: string, ids: string[], objectId = "tasks") {
  const valid = [...new Set(ids.filter(id => uuid.test(id)).map(id => id.toLowerCase()))];
  if (!valid.length) return new Set<string>();
  const rows = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, orgId), inArray(projects.id, valid),
    isNull(projects.deletedAt), SWITCH[objectId]));
  return new Set(rows.map(row => row.id.toLowerCase()));
}

/**
 * A task's or calendar entry's sharing as the firm derives it (backOfficeContentSharing): its
 * project's switch at the firm, the assignee's user id from their member contact; `existing` as it was before.
 */
export async function firmTaskSharing(tx: Tx, orgId: string, object: BackOfficeObject, record: BackOfficeRecord, existing?: BackOfficeRecord): Promise<BackOfficeSharing> {
  const contacts = await recordsById(tx, orgId, [record.values.assignee, existing?.values.assignee].filter(value => typeof value === "string"));
  const userOf = (value: BackOfficeValue | undefined) => verifiedTimekeeper(orgId, contacts.find(contact => contact.id === value)) ?? null;
  const project = record.values.project;
  const shared = typeof project === "string" && (await sharedProjects(tx, orgId, [project], object.id)).has(project.toLowerCase());
  return backOfficeContentSharing(object, record, shared, userOf(record.values.assignee),
    existing && { record: existing, assigneeUserId: userOf(existing.values.assignee) });
}

type Visibility = "everyone" | "assignee_and_admins";
/**
 * A backfilled task's sharing: as any task's, except that one Intake filed outside a project
 * gets its address's rule (`endpoint`): everyone, the firm with `edit`; otherwise each admin
 * now (`admins`) with `manage`. Either way the assignee with `edit`.
 */
export function backfilledTaskSharing(object: BackOfficeObject, record: BackOfficeRecord, projectShared: boolean, assigneeUserId: string | null,
  endpoint: Visibility | null, admins: readonly string[]): BackOfficeSharing {
  if (!endpoint) return backOfficeContentSharing(object, record, projectShared, assigneeUserId);
  const entries: BackOfficeSharing["entries"] = endpoint === "everyone" ? [{ kind: "firm", role: "edit" }]
    : admins.filter(id => id !== record.ownerId).map(id => ({ kind: "user", id, role: "manage" }));
  return backOfficeContentSharing(object, record, projectShared, assigneeUserId,
    { record: withBackOfficeSharing({ ...record, sharing: undefined }, { entries, follows: false }), assigneeUserId: null });
}

/** The firm's admins now, by user id. */
async function firmAdmins(tx: Tx, orgId: string) {
  return (await tx.select({ userId: dataDirMembers.userId }).from(dataDirMembers)
    .where(and(eq(dataDirMembers.orgId, orgId), eq(dataDirMembers.role, "org:admin"))).orderBy(asc(dataDirMembers.userId))).map(row => row.userId);
}

/** Whether a task record is Intake's (owned by no one) and naming a project that does not share its tasks: it would have no reader. */
export async function intakeWithoutReader(tx: Tx, orgId: string, record: Pick<BackOfficeRecord, "ownerId" | "values">) {
  const project = record.values.project;
  return record.ownerId === INTAKE_OWNER && typeof project === "string" && !(await sharedProjects(tx, orgId, [project])).size;
}

/**
 * An Intake task in a project that does not share its tasks (intakeWithoutReader) leaves the project
 * and gets its address's rule and its assignee again, as when it was filed. Null for any other.
 */
async function intakeOutOfProject(tx: Tx, orgId: string, object: BackOfficeObject, record: BackOfficeRecord) {
  if (!(await intakeWithoutReader(tx, orgId, record))) return null;
  const out = { ...record, values: Object.fromEntries(Object.entries(record.values).filter(([key]) => key !== "project")) };
  const endpoint = typeof out.values.intakeEndpointId === "string" ? out.values.intakeEndpointId : null;
  const [source] = endpoint ? await tx.select({ visibility: dataDirTaskSources.visibility }).from(dataDirTaskSources).where(eq(dataDirTaskSources.endpointId, endpoint)) : [];
  const [contact] = typeof out.values.assignee === "string" ? await recordsById(tx, orgId, [out.values.assignee]) : [];
  return withBackOfficeSharing(out, backfilledTaskSharing(object, out, false, verifiedTimekeeper(orgId, contact) ?? null,
    endpoint ? source?.visibility ?? "assignee_and_admins" : null, endpoint ? await firmAdmins(tx, orgId) : []));
}

type IntakeTask = typeof intakeTasks.$inferSelect;
export type BackfillContext = {
  object: BackOfficeObject;
  schemaRevision: number;
  /** The address's name and rule; absent for a task filed from LegalWork; a removed address's rule is the stricter one. */
  endpoint: { name: string | null; visibility: Visibility } | null;
  assignee: { contactId: string; userId: string } | null;
  /** The project's record id, when the task has a project and its record exists. */
  project: string | null;
  projectShared: boolean;
  admins: readonly string[];
  links: { fieldId: string; id: string }[];
  noteCount: number;
  attachmentCount: number;
};

const cut = (value: string | null, max = TEXT_MAX) => value ? value.slice(0, max) : null;
const iso = (value: Date | null) => value?.toISOString() ?? null;

/** What members write of a task, from its row, as its record's values (null: none); its assignee and project need the firm's records. */
export const taskValues = (row: Pick<IntakeTask, "title" | "description" | "status" | "priority" | "dueDate" | "dueDateDay" | "tags" | "lastLocalRunAt">) => ({
  name: row.title.trim().slice(0, TITLE_MAX) || "Task",
  description: cut(row.description),
  status: STATUS[row.status],
  priority: PRIORITY[toPriority(row.priority)],
  dueDate: taskDueDateWire(row.dueDateDay, row.dueDate),
  tags: row.tags.filter(tag => typeof tag === "string" && tag).map(tag => tag.slice(0, 200)).slice(0, 1000),
  lastLocalRunAt: iso(row.lastLocalRunAt),
});

/** One `intake_tasks` row as a task record (same id), as LegalWork's own migration maps a task. */
export function backfilledTask(row: IntakeTask, context: BackfillContext): BackOfficeRecord {
  const links: Record<string, string[]> = {};
  for (const link of context.links) links[link.fieldId] = [...new Set([...links[link.fieldId] ?? [], link.id])];
  const all: Record<string, BackOfficeValue> = {
    ...taskValues(row),
    assignee: context.assignee?.contactId ?? null,
    project: context.project,
    ...links,
    origin: row.origin === "intake" ? "Intake" : "Desktop",
    intakeEndpointId: row.endpointId,
    intakeEndpointName: cut(context.endpoint?.name ?? null),
    assignmentNote: cut(row.assignmentNote),
    workflowHubItemId: row.workflowHubItemId,
    workflowVersion: row.workflowVersion,
    cloudRunId: cut(row.cloudRunId),
    noteCount: context.noteCount,
    attachmentCount: context.attachmentCount,
  };
  const values = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null && !(Array.isArray(value) && !value.length)));
  validateBackOfficeValues(context.object, values);
  const record = BackOfficeRecordSchema.parse({
    id: row.id, objectId: "tasks", values, revision: 1, schemaRevision: context.schemaRevision, ownerId: row.createdByUserId ?? INTAKE_OWNER,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), archivedAt: iso(row.deletedAt),
  });
  return withBackOfficeSharing(record, backfilledTaskSharing(context.object, record, context.projectShared, context.assignee?.userId ?? null,
    row.endpointId ? context.endpoint?.visibility ?? "assignee_and_admins" : null, context.admins));
}

/** A member's contact, as LegalWork's `timeMemberContact` makes it. */
export function memberContact(orgId: string, people: BackOfficeObject, schemaRevision: number, user: { userId: string; name: string | null; email: string | null }, now: string) {
  const has = (id: string) => people.fields.some(field => field.id === id);
  const values: Record<string, BackOfficeValue> = { name: (user.name || user.email || user.userId).slice(0, TEXT_MAX) };
  if (has("email") && user.email) values.email = user.email;
  if (has("active")) values.active = true;
  if (people.fields.some(field => field.id === "personType" && field.options.includes("Other team member"))) values.personType = "Other team member";
  validateBackOfficeValues(people, values);
  return withBackOfficeSharing(BackOfficeRecordSchema.parse({ id: memberContactId(orgId, user.userId), objectId: "people", values, sourceId: memberSource(user.userId),
    revision: 1, schemaRevision, ownerId: user.userId, createdAt: now, updatedAt: now, archivedAt: null }), backOfficeNewSharing(people));
}

/** Member contacts of these users (ids by user), and those made where missing: none when the model has no people. */
export async function memberContacts(tx: Tx, orgId: string, model: BackOfficeModel, userIds: string[], now: string) {
  const people = model.objects.find(item => item.id === "people" && !item.archived);
  const contacts = new Map(people ? [...new Set(userIds)].map(userId => [userId, memberContactId(orgId, userId)]) : []);
  const present = new Set((await recordsById(tx, orgId, contacts.values())).map(record => record.id));
  const missing = [...contacts].filter(([, id]) => !present.has(id)).map(([userId]) => userId);
  const users = missing.length ? await tx.select().from(dataDirUsers).where(inArray(dataDirUsers.userId, missing)) : [];
  const made = people ? missing.map(userId => memberContact(orgId, people, model.revision, users.find(user => user.userId === userId) ?? { userId, name: null, email: null }, now)) : [];
  return { contacts, made };
}

/** The id of the attachment a long description is kept whole in: the one LegalWork's migration gives it. */
export function fullDescriptionId(taskId: string) {
  const hex = createHash("sha256").update(JSON.stringify(["task-description", taskId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Writes these records as the firm's own work: signed as the caller with the action `action`, never as an agent. */
export async function asBackfill<T>(tx: Tx, run: () => Promise<T>, action = "tasks.backfill") {
  const [saved] = z.array(z.object({ actor: z.string(), action: z.string() })).parse((await tx.execute(
    sql`SELECT current_setting('app.back_office_actor') AS actor, current_setting('app.back_office_action') AS action`)).rows);
  await tx.execute(sql`SELECT set_config('app.back_office_actor', (current_setting('app.back_office_actor')::jsonb || '{"kind":"user","agentId":null}'::jsonb)::text, true),
    set_config('app.back_office_action', ${action}, true)`);
  const result = await run();
  await tx.execute(sql`SELECT set_config('app.back_office_actor', ${saved.actor}, true), set_config('app.back_office_action', ${saved.action}, true)`);
  return result;
}

const hasTasks = (model: BackOfficeModel) => builtInBackOfficeObject(model, "tasks") !== undefined;

/** The `back_office_backfills` row a type's records wait for, by type: a type without one (yet) waits for none. */
const BACKFILLS: Readonly<Partial<Record<ProjectContentType, string>>> = {
  tasks: "tasks", calendarEntries: "calendarEntries", notes: "projectItems", reviews: "projectItems", reviewRuns: "projectItems", folderConnections: "folderConnections",
};

/**
 * Whether the firm's model has tasks, calendar entries or project items (`only`: that type) whose old rows have
 * not been moved into records yet (no `back_office_backfills` row of that name): readers apply the directory first.
 */
export async function backfillPending(tx: Pick<Tx, "select">, orgId: string, model: BackOfficeModel, only?: ProjectContentType) {
  const types = only ? [only] : ["tasks", "calendarEntries", "notes", "reviews", "reviewRuns", "folderConnections"] as const;
  const names = [...new Set(types.filter(id => builtInBackOfficeObject(model, id)).flatMap(id => BACKFILLS[id] ?? []))];
  return names.length > 0 && (await tx.select({ name: backOfficeBackfills.name }).from(backOfficeBackfills)
    .where(and(eq(backOfficeBackfills.orgId, orgId), inArray(backOfficeBackfills.name, names)))).length < names.length;
}

/**
 * The tasks of `intake_tasks` as task records (same ids), written at `seq`: withdrawn ones
 * skipped, trashed ones archived, a record already there skipped, a task whose project has
 * no record yet left for when it has one (call again with `only.projectId` then; `only.taskId`:
 * that task alone, as Intake files it). In batches by id, in the caller's transaction.
 * Without `only` it runs once per firm: the guard row
 * `back_office_backfills` (`tasks`) is written at the end, and the type's rule for new
 * records is set from the firm's `desktop_visibility` first. Past `until` (a time) it stops
 * after the batch, unfinished: the next call carries on. Answers the model (changed when
 * the rule was set), the records written (tasks and new member contacts) and whether
 * tasks are left.
 */
export async function backfillTasks(tx: Tx, orgId: string, model: BackOfficeModel, seq: number, only?: { projectId: string } | { taskId: string }, until = Infinity) {
  const none = { model, records: [], unfinished: false };
  const found = builtInBackOfficeObject(model, "tasks");
  if (!found) return none;
  let object = found;
  if (!only) {
    if (!(await backfillPending(tx, orgId, model, "tasks"))) return none;
    if (!object.accessRule) {
      const [settings] = await tx.select({ visibility: dataDirTaskSettings.desktopVisibility }).from(dataDirTaskSettings).where(eq(dataDirTaskSettings.orgId, orgId));
      const accessRule: BackOfficeAccessRule = { newRecords: settings && settings.visibility !== "everyone" ? "creator" : "everyone" };
      object = { ...object, accessRule };
      model = { ...model, revision: model.revision + 1, objects: model.objects.map(item => item === found ? object : item) };
    }
  }
  const admins = await firmAdmins(tx, orgId);
  const written: BackOfficeRecord[] = [];
  let unmapped = 0, unfinished = false;
  const run = async () => {
    for (let after = "00000000-0000-0000-0000-000000000000"; ;) {
      // Past the time, after a batch at least: the next call carries on.
      if (after !== "00000000-0000-0000-0000-000000000000" && Date.now() > until) {
        unfinished = true;
        break;
      }
      const rows = await tx.select({ task: intakeTasks, endpointName: dataDirTaskSources.name, visibility: dataDirTaskSources.visibility }).from(intakeTasks)
        .leftJoin(dataDirTaskSources, eq(dataDirTaskSources.endpointId, intakeTasks.endpointId))
        .where(and(eq(intakeTasks.orgId, orgId), isNull(intakeTasks.withdrawnAt), gt(intakeTasks.id, after), only && "projectId" in only ? eq(intakeTasks.projectId, only.projectId) : undefined,
          only && "taskId" in only ? eq(intakeTasks.id, only.taskId) : undefined,
          sql`NOT EXISTS (SELECT 1 FROM back_office_records r WHERE r.org_id = ${orgId} AND r.id = ${intakeTasks.id})`))
        .orderBy(asc(intakeTasks.id)).limit(BACKFILL.batch);
      if (!rows.length) break;
      after = rows[rows.length - 1].task.id;
      const projectIds = [...new Set(rows.flatMap(row => row.task.projectId ?? []))];
      const placed = new Set(projectIds.length ? (await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords)
        .where(and(eq(backOfficeRecords.orgId, orgId), eq(backOfficeRecords.objectId, "projects"), inArray(backOfficeRecords.id, projectIds)))).map(row => row.id) : []);
      // A task waits for its project's record.
      const tasks = rows.filter(row => !row.task.projectId || placed.has(row.task.projectId));
      if (!tasks.length) continue;
      const ids = tasks.map(row => row.task.id);
      const shared = await sharedProjects(tx, orgId, [...placed]);
      const now = new Date().toISOString();
      const { contacts, made } = await memberContacts(tx, orgId, model, tasks.flatMap(row => row.task.assigneeUserId ?? []), now);
      const notes = new Map((await tx.select({ taskId: intakeTaskNotes.taskId, count: count() }).from(intakeTaskNotes)
        .where(and(eq(intakeTaskNotes.orgId, orgId), inArray(intakeTaskNotes.taskId, ids))).groupBy(intakeTaskNotes.taskId)).map(row => [row.taskId, row.count]));
      const links = await tx.select({ taskId: nativeRecordLinks.sourceId, id: nativeRecordLinks.recordId, objectId: backOfficeRecords.objectId }).from(nativeRecordLinks)
        .innerJoin(backOfficeRecords, and(eq(backOfficeRecords.orgId, nativeRecordLinks.orgId), eq(backOfficeRecords.id, nativeRecordLinks.recordId)))
        .where(and(eq(nativeRecordLinks.orgId, orgId), eq(nativeRecordLinks.kind, "task"), eq(nativeRecordLinks.present, true), inArray(nativeRecordLinks.sourceId, ids)));
      unmapped += links.filter(link => !LINK_FIELDS.includes(link.objectId)).length;
      // A description longer than a record's text: whole in an attachment, cut in the record.
      for (const { task } of tasks)
        if (task.description.length > TEXT_MAX)
          await putAttachmentInRow({ id: fullDescriptionId(task.id), taskId: task.id, filename: FULL_DESCRIPTION_FILENAME, contentType: "text/markdown", bytes: Buffer.from(task.description) });
      const attachments = await countAttachments(ids);
      const records = tasks.map(({ task, endpointName, visibility }) => {
        const contactId = task.assigneeUserId ? contacts.get(task.assigneeUserId) : undefined;
        // An Intake task (no owner) in a project that does not share its tasks is filed without it: else no one reads it.
        const project = task.projectId && (task.createdByUserId || shared.has(task.projectId)) ? task.projectId : null;
        return backfilledTask(task, {
          object, schemaRevision: model.revision, admins,
          endpoint: task.endpointId ? { name: endpointName, visibility: visibility ?? "assignee_and_admins" } : null,
          assignee: task.assigneeUserId && contactId ? { contactId, userId: task.assigneeUserId } : null,
          project, projectShared: Boolean(project && shared.has(project)),
          links: links.filter(link => link.taskId === task.id && LINK_FIELDS.includes(link.objectId)).map(link => ({ fieldId: link.objectId, id: link.id })),
          noteCount: notes.get(task.id) ?? 0, attachmentCount: attachments.get(task.id) ?? 0,
        });
      });
      const batch = [...made, ...records];
      await tx.insert(backOfficeRecords).values(batch.map(record => ({ orgId, id: record.id, objectId: record.objectId, data: record, revision: record.revision, seq })))
        .onConflictDoNothing();
      written.push(...batch);
    }
  };
  // Intake's own filing (settleIntakeTask) is signed as Intake; any other run as the backfill.
  await (only && "taskId" in only ? run() : asBackfill(tx, run));
  // Counted, never named: a link to a record of a type no link field takes stays in native_record_links.
  if (unmapped) console.warn(`Back Office: ${unmapped} task link(s) to records of other types were not carried into task records.`);
  if (!only && !unfinished) await tx.insert(backOfficeBackfills).values({ orgId, name: "tasks" }).onConflictDoNothing();
  return { model, records: written, unfinished };
}

/** A task's counts as the firm has them: its notes and attachments. */
export async function taskCounts(tx: Tx, orgId: string, taskId: string) {
  const [notes] = await tx.select({ count: count() }).from(intakeTaskNotes).where(and(eq(intakeTaskNotes.orgId, orgId), eq(intakeTaskNotes.taskId, taskId)));
  return { noteCount: notes.count, attachmentCount: (await countAttachments([taskId])).get(taskId) ?? 0 };
}

/**
 * Writes `next` (its values and archive; a new record's owner and times too) over the record `existing`, or as
 * a new one, as the firm: a new revision at the model's next cursor, with `made` (new member contacts) beside it,
 * its sharing derived again (`sharing`: `new` as a new record's, or the one given) and the readers it changes
 * tracked. For a project's content: tasks, calendar entries, notes and reviews; null when the firm's model has
 * no such type. In a signed transaction (withBackOfficeRevisions), as whoever that names.
 */
export async function writeContentRecord(tx: Tx, orgId: string, next: BackOfficeRecord, { existing, made = [], sharing }: {
  existing?: BackOfficeRecord; made?: BackOfficeRecord[]; sharing?: "new" | BackOfficeSharing } = {}) {
  const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, orgId)).for("update");
  const model = root && BackOfficeModelSchema.parse(root.model);
  const object = model && builtInBackOfficeObject(model, next.objectId);
  if (!model || !object) return null;
  const values = Object.fromEntries(Object.entries(next.values).filter(([, value]) => value !== null));
  validateBackOfficeValues(object, values);
  const seq = root.cursor + 1;
  if (made.length) await tx.insert(backOfficeRecords).values(made.map(record => ({ orgId, id: record.id, objectId: record.objectId, data: record, revision: record.revision, seq })))
    .onConflictDoNothing();
  const parsed = BackOfficeRecordSchema.parse({ ...next, values, revision: (existing?.revision ?? 0) + 1, updatedAt: new Date().toISOString() });
  const record = typeof sharing === "object" ? withBackOfficeSharing(parsed, sharing) : await intakeOutOfProject(tx, orgId, object, parsed)
    ?? withBackOfficeSharing(parsed, await firmTaskSharing(tx, orgId, object, parsed, sharing === "new" ? undefined : existing));
  const access = trackAccess(tx, orgId);
  if (mayChangeAccess(model, existing, record)) await access.note(model, [record]);
  await tx.insert(backOfficeRecords).values({ orgId, id: record.id, objectId: record.objectId, data: record, revision: record.revision, seq })
    .onConflictDoUpdate({ target: [backOfficeRecords.orgId, backOfficeRecords.id], set: { data: record, revision: record.revision, seq } });
  // Protocol 1 reads the directory again, as after any change of who reads what.
  if (existing && !sameBackOfficeSharing(backOfficeSharing(existing), backOfficeSharing(record)))
    await tx.insert(backOfficeOperations).values({ orgId, id: randomUUID(), userId: sql`current_setting('app.back_office_actor')::jsonb->>'id'`, hash: "content.sharing", result: { cursor: seq, reauthorize: true } });
  await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, orgId));
  await access.finish(model, seq);
  return record;
}

/**
 * Writes `values` over the task record `taskId` as the firm (null removes one; writeContentRecord), with `made`
 * beside it. Nothing when the values are so already, or without the record.
 */
export async function writeTask(tx: Tx, orgId: string, taskId: string, values: Record<string, BackOfficeValue | null>, made: BackOfficeRecord[] = []) {
  const [existing] = await recordsById(tx, orgId, [taskId]);
  if (existing?.objectId !== "tasks") return;
  const next = Object.fromEntries(Object.entries({ ...existing.values, ...values }).filter((entry): entry is [string, BackOfficeValue] => entry[1] !== null));
  if (canonicalBackOfficeAudit(next) !== canonicalBackOfficeAudit(existing.values)) await writeContentRecord(tx, orgId, { ...existing, values: next }, { existing, made });
}

/** What triage decides of a task, from its row, as its record's values (null: none); `assignee` the assignee's contact. */
export const triageFields = (row: Pick<IntakeTask, "assignmentNote" | "workflowHubItemId" | "workflowVersion">, assignee: string | null) => ({
  assignee, assignmentNote: row.assignmentNote?.slice(0, TEXT_MAX) || null, workflowHubItemId: row.workflowHubItemId, workflowVersion: row.workflowVersion,
});

/** Who Intake's own writes are signed by: the firm's Intake, never a member or their computer. */
const INTAKE_ACTOR: BackOfficeAuditActor = { id: INTAKE_OWNER, name: "Intake", kind: "system", identitySource: "platform", deviceId: null, agentId: null };

/**
 * Intake filed or triaged the task `taskId` (`change`, run first, writes its intake_tasks row).
 * Once the firm's model has tasks and its tasks are records (the backfill ran), the record follows
 * as Intake's signed write (`tasks.intake`): made from the row when missing (as the backfill makes
 * it: its address's rule, the assignee, the intake fields), else the assignee, the triage fields
 * and the counts taken from the row. All under the firm's revision lock, taken first: a backfill
 * either ran before and the record is written here, or runs after and finds the row.
 */
export async function settleIntakeTask(orgId: string, taskId: string, change?: () => Promise<unknown>) {
  await db.transaction(async tx => {
    await lockBackOfficeRevisions(tx, orgId);
    await change?.();
    const [root] = await tx.select({ model: backOfficeModels.model, cursor: backOfficeModels.cursor }).from(backOfficeModels).where(eq(backOfficeModels.orgId, orgId));
    const model = root && BackOfficeModelSchema.parse(root.model);
    if (!model || !hasTasks(model) || await backfillPending(tx, orgId, model, "tasks")) return;
    await withBackOfficeRevisions({ orgId, userId: INTAKE_OWNER }, "tasks.intake", async () => {
      await tx.execute(sql`SELECT set_config('app.back_office_actor', ${JSON.stringify(INTAKE_ACTOR)}, true)`);
      const [row] = await tx.select().from(intakeTasks).where(and(eq(intakeTasks.orgId, orgId), eq(intakeTasks.id, taskId), isNull(intakeTasks.withdrawnAt)));
      if (!row) return;
      if (!(await recordsById(tx, orgId, [taskId])).length) {
        if ((await backfillTasks(tx, orgId, model, root.cursor + 1, { taskId })).records.length)
          await tx.update(backOfficeModels).set({ cursor: root.cursor + 1 }).where(eq(backOfficeModels.orgId, orgId));
        return;
      }
      const { contacts, made } = await memberContacts(tx, orgId, model, row.assigneeUserId ? [row.assigneeUserId] : [], new Date().toISOString());
      await writeTask(tx, orgId, taskId, { ...triageFields(row, (row.assigneeUserId && contacts.get(row.assigneeUserId)) || null), ...await taskCounts(tx, orgId, taskId) }, made);
    }, tx);
  });
}

/** Writes the counts of the task record `taskId` again as Intake (`tasks.intake`): its files went without a member. */
export async function settleIntakeCounts(orgId: string, taskId: string) {
  await db.transaction(tx => withBackOfficeRevisions({ orgId, userId: INTAKE_OWNER }, "tasks.intake", async () => {
    await tx.execute(sql`SELECT set_config('app.back_office_actor', ${JSON.stringify(INTAKE_ACTOR)}, true)`);
    await writeTask(tx, orgId, taskId, await taskCounts(tx, orgId, taskId));
  }, tx));
}

/**
 * The firm's model once its tasks (`objectId`: calendar entries) are records (it has the type and
 * its backfill ran): readers then read the records. Null before: `intake_tasks` (`project_calendars`)
 * is the truth, as it always was.
 */
export async function taskRecordModel(tx: Tx, orgId: string, objectId: ProjectContentType = "tasks") {
  const [root] = await tx.select({ model: backOfficeModels.model }).from(backOfficeModels).where(eq(backOfficeModels.orgId, orgId));
  const model = root && BackOfficeModelSchema.parse(root.model);
  return model && builtInBackOfficeObject(model, objectId) && !(await backfillPending(tx, orgId, model, objectId)) ? model : null;
}

/** The ids of the task records in a project (its container); null while the firm's tasks are not records. */
export async function projectTaskIds(tx: Tx, orgId: string, projectId: string) {
  if (!(await taskRecordModel(tx, orgId))) return null;
  return (await tx.select({ id: backOfficeRecordIndex.recordId }).from(backOfficeRecordIndex).where(and(eq(backOfficeRecordIndex.orgId, orgId),
    eq(backOfficeRecordIndex.objectId, "tasks"), eq(backOfficeRecordIndex.container, `project:${projectId.toLowerCase()}`)))).map(row => row.id);
}

/**
 * One batch of a project's records of `objectId` (tasks, calendar entries) after `after` (by id): each gets its sharing derived again
 * (in a project it depends on the project's switch alone) and is written when that changed, as
 * the transaction's signed change, with the readers it changes tracked. Answers the last id, or
 * null when no batch follows.
 */
async function shareTaskBatch(tx: Tx, caller: DataCaller, projectId: string, after: string, objectId: string, action: string) {
  const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId)).for("update");
  const model = root && BackOfficeModelSchema.parse(root.model);
  const object = model && builtInBackOfficeObject(model, objectId);
  if (!model || !object) return null;
  const ids = (await tx.select({ id: backOfficeRecordIndex.recordId }).from(backOfficeRecordIndex).where(and(eq(backOfficeRecordIndex.orgId, caller.orgId),
    eq(backOfficeRecordIndex.objectId, objectId), eq(backOfficeRecordIndex.container, `project:${projectId.toLowerCase()}`), gt(backOfficeRecordIndex.recordId, after)))
    .orderBy(asc(backOfficeRecordIndex.recordId)).limit(BATCH)).map(row => row.id);
  if (!ids.length) return null;
  const shared = (await sharedProjects(tx, caller.orgId, [projectId], objectId)).size > 0;
  const updatedAt = new Date().toISOString(), seq = root.cursor + 1;
  const changed: BackOfficeRecord[] = [];
  for (const record of await recordsById(tx, caller.orgId, ids)) {
    const next = { ...record, revision: record.revision + 1, updatedAt };
    // An Intake task would have no reader: it leaves the project (intakeOutOfProject).
    const out = shared ? null : await intakeOutOfProject(tx, caller.orgId, object, next);
    const sharing = backOfficeContentSharing(object, record, shared, null);
    if (out) changed.push(BackOfficeRecordSchema.parse(out));
    else if (!sameBackOfficeSharing(sharing, backOfficeSharing(record))) changed.push(withBackOfficeSharing(BackOfficeRecordSchema.parse(next), sharing));
  }
  if (changed.length) {
    const access = trackAccess(tx, caller.orgId);
    await access.note(model, changed);
    for (const record of changed)
      await tx.update(backOfficeRecords).set({ data: record, revision: record.revision, seq }).where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, record.id)));
    // Protocol 1 reads the directory again, as after any change of who reads what.
    await tx.insert(backOfficeOperations).values({ orgId: caller.orgId, id: randomUUID(), userId: caller.userId, hash: action, result: { cursor: seq, reauthorize: true } });
    await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
    await access.finish(model, seq);
  }
  return ids.length < BATCH ? null : ids[ids.length - 1];
}

/**
 * A project's "share tasks" switch changed (`objectId` calendarEntries: "share calendar"; notes: "notes";
 * reviews and reviewRuns: "reviews"), or it was stopped, deleted or restored: the sharing of its task
 * (calendar entry, note, review, run) records is derived again (they follow it only while it is at the
 * firm, not stopped, and shares them; else they are their owner's), as the caller's signed change
 * (`tasks.sharing`, `calendar.sharing`, `notes.sharing`, `reviews.sharing`), so
 * protocol 2 brings them to who gained them and removes them from who lost them. In batches of
 * 500 by id, one transaction each: the firm's revision lock is held for one batch at a time. A
 * record already right is left alone, so a request tried again finishes what a failed one left.
 * False when the firm's tasks (entries) are not records yet (the old rows apply).
 */
export async function shareProjectTasks(caller: DataCaller, projectId: string, objectId: ProjectContentType = "tasks") {
  if (!(await db.transaction(tx => taskRecordModel(tx, caller.orgId, objectId)))) return false;
  const action = SHARING_ACTION[objectId];
  for (let after: string | null = "00000000-0000-0000-0000-000000000000"; after !== null;) {
    const from: string = after;
    after = await withBackOfficeRevisions(caller, action, tx => shareTaskBatch(tx, caller, projectId, from, objectId, action));
  }
  return true;
}

/** shareProjectTasks for a project's notes ("notes"), Tabular Reviews and their earlier runs ("reviews"), and its folder connections (each its own `shared`). */
export async function shareProjectItems(caller: DataCaller, projectId: string) {
  const types: ProjectContentType[] = ["notes", "reviews", "reviewRuns", "folderConnections"];
  for (const type of types) await shareProjectTasks(caller, projectId, type);
}

const STATUSES = ["open", "in_progress", "done", "cancelled"] as const;
const text = (value: BackOfficeValue | undefined) => typeof value === "string" ? value : null;
const date = (value: BackOfficeValue | undefined) => typeof value === "string" ? new Date(value) : null;
/** A task's due date as the row keeps it: a day (also LegalWork's floating midnight), or an instant. */
function dueOf(value: BackOfficeValue | undefined) {
  const day = typeof value === "string" ? /^(\d{4}-\d{2}-\d{2})(T00:00:00)?$/.exec(value)?.[1] : undefined;
  return { dueDateDay: day ?? null, dueDate: day ? null : date(value) };
}

/** What a task record says of the fields an `intake_tasks` row has, as backfilledTask maps them the other way. */
export function taskRowValues(record: BackOfficeRecord, row: Pick<TaskColumnRow, "description">, assignee: { userId: string; name: string | null } | null) {
  const { values } = record;
  const description = text(values.description) ?? "";
  return {
    title: text(values.name) ?? "",
    // Cut for the record (backfill): whole as long as the record has not changed it.
    description: row.description.slice(0, TEXT_MAX) === description ? row.description : description,
    status: STATUSES.find(status => STATUS[status] === values.status) ?? "open",
    priority: Math.max(0, PRIORITY.findIndex(label => label === values.priority)),
    tags: Array.isArray(values.tags) ? values.tags.filter(tag => typeof tag === "string") : [],
    ...dueOf(values.dueDate),
    assigneeUserId: assignee?.userId ?? null,
    assigneeName: assignee?.name ?? null,
    assignmentNote: text(values.assignmentNote),
    workflowHubItemId: text(values.workflowHubItemId),
    workflowVersion: typeof values.workflowVersion === "number" ? values.workflowVersion : null,
    cloudRunId: text(values.cloudRunId),
    lastLocalRunAt: date(values.lastLocalRunAt),
    updatedAt: new Date(record.updatedAt),
    deletedAt: record.archivedAt ? new Date(record.archivedAt) : null,
    projectId: text(values.project),
  };
}

/** The users (with their names) of these member contacts, by contact id. */
export async function contactUsers(tx: Tx, orgId: string, contactIds: string[]) {
  const users = new Map((await recordsById(tx, orgId, contactIds)).flatMap(contact => {
    const userId = verifiedTimekeeper(orgId, contact);
    return userId ? [[contact.id, userId]] : [];
  }));
  const names = new Map(users.size ? (await tx.select().from(dataDirUsers).where(inArray(dataDirUsers.userId, [...users.values()]))).map(user => [user.userId, user.name]) : []);
  return new Map([...users].map(([contactId, userId]) => [contactId, { userId, name: names.get(userId) ?? null }]));
}

/**
 * Task rows as the tasks are, once the firm's tasks are records (taskRecordModel): what members,
 * Back Office or triage changed in a record replaces the row's; the row keeps what only it has
 * (submission, creator, address). Rows unchanged before that, and for a task without a record.
 */
export async function withTaskRecords<T extends TaskColumnRow>(orgId: string, rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  return db.transaction(async tx => {
    if (!(await taskRecordModel(tx, orgId))) return rows;
    const records = new Map((await recordsById(tx, orgId, rows.map(row => row.id))).filter(record => record.objectId === "tasks").map(record => [record.id, record]));
    const assignees = await contactUsers(tx, orgId, [...records.values()].flatMap(record => text(record.values.assignee) ?? []));
    return rows.map(row => {
      const record = records.get(row.id);
      const assignee = text(record?.values.assignee);
      return record ? { ...row, ...taskRowValues(record, row, assignee ? assignees.get(assignee) ?? null : null) } : row;
    });
  });
}

/**
 * The task records with a due date, not archived, that `caller` reads as the firm serves them
 * (in `projectId` when given), with their project and assignee; null while the firm's tasks
 * are not records.
 */
export async function dueTaskRecords(caller: { orgId: string; userId: string }, projectId?: string) {
  return db.transaction(async tx => {
    const model = await taskRecordModel(tx, caller.orgId);
    if (!model) return null;
    const rows = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, caller.orgId),
      eq(backOfficeRecords.objectId, "tasks"), sql`${backOfficeRecords.data}->>'archivedAt' IS NULL AND ${backOfficeRecords.data}->'values' ? 'dueDate'`,
      projectId ? sql`lower(${backOfficeRecords.data}->'values'->>'project') = ${projectId.toLowerCase()}` : undefined));
    const candidates = rows.map(row => parseDirectoryRecord(row.data));
    const readable = directorySnapshotRecords(model, candidates, { userId: caller.userId, model: true, edit: true, finance: (await firmFinance(tx, caller.orgId)).has(caller.userId) }, new Set(),
      await accessRecords(tx, caller.orgId, model, candidates));
    const assignees = await contactUsers(tx, caller.orgId, readable.flatMap(record => text(record.values.assignee) ?? []));
    return readable.map(record => {
      const assignee = text(record.values.assignee);
      return { record, ...taskRowValues(record, { description: "" }, assignee ? assignees.get(assignee) ?? null : null) };
    });
  });
}
