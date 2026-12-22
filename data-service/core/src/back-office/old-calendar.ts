// The calendar route of LegalWork before records (`/api/projects/:id/calendar`), which reads and
// writes the firm's calendar entry records once it has them (old-sync.ts). Its computers know an
// entry by the revision the firm gave it: they ignore one that is not newer than theirs, and send a
// change with the one it was made on. An entry that moved from `project_calendars` counts on from
// its row's revision, which stays as it was.
//
// A change of a record tells those computers nothing: they find it within five minutes.

import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { builtInBackOfficeObject, canonicalBackOfficeAudit, backOfficeRoleAllows, BackOfficeFilesSchema, validateBackOfficeValues, type BackOfficeModel, type BackOfficeRecord, type BackOfficeValue } from "../contract/index.ts";
import type { CalendarItem } from "../calendar/schema.ts";
import { parseCalendar } from "../calendar/ical.ts";
import { db, type Tx } from "../db/client.ts";
import { projectCalendars } from "../db/schema.ts";
import type { DataCaller } from "../host/contract.ts";
import { IntakeError } from "../http/errors.ts";
import { nextFileSeq } from "../projects/storage.ts";
import type { ProjectScope } from "../projects/wire.ts";
import { backfilledEntry, calendarItems, entryValues, storeIcal, visibleCalendarRecords } from "./calendar-records.ts";
import { ensureProjectRecord, recordModel, rolesOn } from "./old-sync.ts";
import { parseDirectoryRecord } from "./permissions.ts";
import { erasedRecord, recordsById } from "./sync-page.ts";
import { memberContacts, projectTaskIds, sharedProjects, TEXT_MAX, writeContentRecord } from "./task-records.ts";

const OBJECT = "calendarEntries";
/** The signed history's action for what the old calendar route writes. */
export const OLD_CALENDAR = "calendar.legacy";
type Shares = Pick<ProjectScope, "tasks">;
type Values = Record<string, BackOfficeValue | null>;

/** What a moved entry's revision at the firm was before it was a record's first, by id. */
async function earlierRevisions(tx: Tx, projectId: string, ids: string[]) {
  const rows = ids.length ? await tx.select({ id: projectCalendars.id, revision: projectCalendars.revision }).from(projectCalendars)
    .where(and(eq(projectCalendars.projectId, projectId), inArray(projectCalendars.id, ids))) : [];
  return new Map(rows.map(row => [row.id, row.revision - 1]));
}

/** An entry as the old computers have it; a description a record cuts comes whole from the iCal. */
function wire(item: CalendarItem, earlier: number, scope: Shares): CalendarItem {
  const whole = item.description.length < TEXT_MAX ? null
    : parseCalendar(item.ical).getAllSubcomponents().find(part => part.name !== "vtimezone" && !part.hasProperty("recurrence-id"))?.getFirstPropertyValue("description");
  return { ...item, ...(typeof whole === "string" && whole.startsWith(item.description) ? { description: whole.slice(0, 20_000) } : {}),
    revision: item.revision + earlier, sessionIds: [], taskIds: scope.tasks ? item.taskIds : [] };
}

/** The project's entries the caller reads, also the removed ones; null while the old rows are the entries. */
export async function listCalendarRecords(caller: DataCaller, projectId: string, scope: Shares): Promise<CalendarItem[] | null> {
  return db.transaction(async tx => {
    if (!(await recordModel(tx, caller.orgId, OBJECT))) return null;
    const entries = await visibleCalendarRecords(caller, projectId) ?? [];
    const earlier = await earlierRevisions(tx, projectId, entries.map(entry => entry.item.id));
    return entries.map(({ item }) => wire(item, earlier.get(item.id) ?? 0, scope));
  });
}

/** Of the calendar entry records `ids` the deadlines the caller reads in projects that share their calendar, by id; none removed. */
export async function visibleDeadlineRecords(tx: Tx, caller: DataCaller, model: BackOfficeModel, ids: string[]) {
  const records = (await recordsById(tx, caller.orgId, ids)).filter(record => record.objectId === OBJECT && !record.archivedAt && record.values.kind === "Deadline");
  const shared = await sharedProjects(tx, caller.orgId, records.flatMap(record => typeof record.values.project === "string" ? [record.values.project] : []), OBJECT);
  const roles = await rolesOn(tx, caller, model, records);
  return new Map(records.flatMap(record => {
    const role = roles.get(record.id);
    return role && shared.has(String(record.values.project).toLowerCase()) ? [[record.id, { record, role }] as const] : [];
  }));
}

/** Whether two records say the same in these fields: no value, an empty one and an unset switch are one. */
function same(fields: string[], a: BackOfficeRecord, values: Values, archivedAt: string | null) {
  const plain = (value: BackOfficeValue | null | undefined) => canonicalBackOfficeAudit(value === undefined || value === "" || value === false || (Array.isArray(value) && !value.length) ? null : value);
  return Boolean(a.archivedAt) === Boolean(archivedAt) && fields.every(id => plain(a.values[id]) === plain(values[id]));
}

/**
 * Whether nobody changed the entry since the revision an old computer made its change on. Its revision also
 * rises with who reads it. `base` null: the computer has it as its own since its project was last not shared.
 */
async function unchangedSince(tx: Tx, orgId: string, record: BackOfficeRecord, base: number | null, fields: string[]) {
  if (record.revision === base) return true;
  const [version] = z.array(z.object({ data: z.unknown() })).parse((await tx.execute(sql`SELECT v.data FROM back_office_record_versions v
    LEFT JOIN back_office_record_versions p ON p.org_id = v.org_id AND p.record_id = v.record_id AND p.version = v.version - 1
    WHERE v.org_id = ${orgId} AND v.record_id = ${record.id} AND ${base !== null ? sql`(v.data->>'revision')::int = ${base}`
      : sql`NOT (v.data->'sharing'->>'follows')::boolean AND coalesce((p.data->'sharing'->>'follows')::boolean, true)`} ORDER BY v.version DESC LIMIT 1`)).rows);
  const then = version && parseDirectoryRecord(version.data);
  return Boolean(then && same(fields, then, record.values, record.archivedAt));
}

/**
 * Writes entries an old computer changed into the project's records, as the old route wrote its rows: `items` are taken
 * (or were so already), `conflicts` changed at the firm meanwhile. An entry the caller may only view stays as the firm has it.
 */
export async function putCalendarRecords(tx: Tx, caller: DataCaller, model: BackOfficeModel, projectId: string, scope: Shares, entries: { data: CalendarItem; baseRevision: number }[]) {
  await ensureProjectRecord(tx, caller, model, projectId);
  const object = builtInBackOfficeObject(model, OBJECT), items: CalendarItem[] = [], conflicts: CalendarItem[] = [];
  const [project] = await recordsById(tx, caller.orgId, [projectId]);
  if (!object || project?.objectId !== "projects") throw new IntakeError(404, "not_found", "no shared calendar");
  const taskIds = scope.tasks ? new Set(await projectTaskIds(tx, caller.orgId, projectId)) : null;
  const earlier = await earlierRevisions(tx, projectId, entries.map(entry => entry.data.id));
  for (const { data, baseRevision } of entries) {
    const [record] = await recordsById(tx, caller.orgId, [data.id]);
    const before = earlier.get(data.id) ?? 0, now = new Date().toISOString();
    // One this computer has and the caller does not: it stays that computer's alone.
    const missing = { ...data, deletedAt: now, revision: 0 };
    const role = (await rolesOn(tx, caller, model, [record ?? project])).get((record ?? project).id) ?? null;
    if (record && (record.objectId !== OBJECT || String(record.values.project ?? projectId).toLowerCase() !== projectId || !role)) {
      conflicts.push(missing);
      continue;
    }
    // Erased by its owner: it goes from their other computers too.
    if (await erasedRecord(tx, caller.orgId, record)) {
      items.push({ ...missing, revision: record.revision + before });
      continue;
    }
    const theirs = record && (await calendarItems(tx, caller.orgId, [record]))[0];
    const answer = theirs ? wire(theirs, before, scope) : missing;
    // The same iCal keeps its file.
    const kept = record && BackOfficeFilesSchema.safeParse(record.values.icalFile).data?.[0];
    const icalFile = kept && theirs?.ical === data.ical ? kept : await storeIcal(tx, caller.orgId, data.id, data.ical, caller.userId);
    const { contacts, made } = await memberContacts(tx, caller.orgId, model, data.assigneeUserId ? [data.assigneeUserId] : [], now);
    const contactId = data.assigneeUserId ? contacts.get(data.assigneeUserId) : undefined, tasks = taskIds ? data.taskIds.filter(id => taskIds.has(id)) : [];
    const values: Values = { ...entryValues(data, icalFile), assignee: contactId ?? null, ...(taskIds ? { tasks } : {}) }, fields = Object.keys(values);
    if (record && same(fields, record, values, data.deletedAt)) {
      items.push(answer);
      continue;
    }
    if (!backOfficeRoleAllows(role, "edit")) {
      (record ? items : conflicts).push(answer);
      continue;
    }
    if (record ? !(await unchangedSince(tx, caller.orgId, record, baseRevision ? baseRevision - before : null, fields)) : baseRevision) {
      conflicts.push(answer);
      continue;
    }
    if (record && record.values.uid !== undefined && record.values.uid !== data.uid) throw new IntakeError(409, "conflict", "calendar UID cannot change");
    let next: BackOfficeRecord;
    try {
      next = record ? { ...record, values: Object.fromEntries(Object.entries({ ...record.values, ...values }).filter((entry): entry is [string, BackOfficeValue] => entry[1] !== null)), archivedAt: data.deletedAt && (record.archivedAt ?? data.deletedAt) }
        : backfilledEntry(model, { item: data, project: projectId, shared: true, ownerId: caller.userId, assignee: data.assigneeUserId && contactId ? { contactId, userId: data.assigneeUserId } : null, tasks, links: [], icalFile });
      validateBackOfficeValues(object, next.values);
    } catch {
      // Values no record takes: the entry stays that computer's change.
      conflicts.push(answer);
      continue;
    }
    const written = await writeContentRecord(tx, caller.orgId, next, { existing: record, made });
    const [item] = written ? await calendarItems(tx, caller.orgId, [written]) : [];
    if (!item) throw new Error("A calendar entry was not written.");
    const paths = (entry: CalendarItem | undefined) => entry && !entry.deletedAt ? entry.attachmentPaths.join("\n") : "";
    if (paths(theirs) !== paths(item)) await nextFileSeq(tx, projectId, 1, true);
    items.push(wire(item, before, scope));
  }
  return { items, conflicts };
}
