// Calendar entries as Back Office records at the firm (LegalWork docs/back-office.md, "Tasks
// and calendar entries"). Their sharing is derived as a task's (task-records.ts); the entries of
// `project_calendars` move into records once, when the firm's model has `calendarEntries`
// (template 11). The old rows and their history stay as they are.

import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  BackOfficeFilesSchema,
  BackOfficeRecordSchema,
  backOfficeContentSharing,
  builtInBackOfficeObject,
  validateBackOfficeValues,
  withBackOfficeSharing,
  type BackOfficeFile,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeValue,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeBackfills, backOfficeFiles, backOfficeRecords, nativeRecordLinks, projectCalendars, projects } from "../db/schema.ts";
import { CalendarItemSchema, type CalendarItem } from "../calendar/schema.ts";
import { dayInZone } from "../calendar/dates.ts";
import { objectStore } from "../storage/object-store.ts";
import { IntakeError } from "../http/errors.ts";
import { directorySnapshotRecords, parseDirectoryRecord } from "./permissions.ts";
import { accessRecords, recordsById } from "./sync-page.ts";
import { verifiedTimekeeper } from "./timesheet-storage.ts";
import { firmFinance } from "./finance.ts";
import { BACKFILL, asBackfill, backfillPending, memberContacts, sharedProjects, taskRecordModel } from "./task-records.ts";

const OBJECT = "calendarEntries";
/** The longest text a record value holds: a longer iCal goes as the `icalFile` file, a longer description is cut (the iCal holds it whole). */
const TEXT_MAX = 16000;
const KIND = { event: "Event", deadline: "Deadline", journal: "Journal", freebusy: "Free/busy" } as const;
const STATUS = { active: "Active", completed: "Completed", cancelled: "Cancelled" } as const;
const PROVENANCE = { manual: "Manual", imported: "Imported", calculated: "Calculated" } as const;
/** Link fields of an entry, by the type of the record linked (a link to another type is not carried over). */
const LINK_FIELDS: readonly string[] = ["matters", "clients", "people", "companies"];
const FIRST = "00000000-0000-0000-0000-000000000000";

const text = (value: BackOfficeValue | undefined) => typeof value === "string" ? value : null;
/** The calendar's value of a record's choice (the schema checks it). */
const key = (table: Readonly<Record<string, string>>, value: BackOfficeValue | undefined) => Object.entries(table).find(([, label]) => label === value)?.[0];

/** The start's day: the date of a day, the local day of a floating time, the day in the entry's zone of a time with its offset (as LegalWork's calendar store). */
function startDay(item: Pick<CalendarItem, "start" | "timeZone">) {
  if (!item.start) return null;
  return /([zZ]|[+-]\d\d:\d\d)$/.test(item.start) ? dayInZone(item.start, item.timeZone) : item.start.slice(0, 10);
}

/** The id of a backfilled entry's iCal file: derived from the entry and the text, so a second run finds the same. */
function icalFileId(recordId: string, sha256: string) {
  const hex = createHash("sha256").update(JSON.stringify(["calendar-ical", recordId, sha256])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** An iCal longer than a record's text as the record's `icalFile`, stored as an uploaded record file by `userId`. */
async function storeIcal(tx: Tx, orgId: string, recordId: string, ical: string, userId: string): Promise<BackOfficeFile> {
  const bytes = Buffer.from(ical);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file: BackOfficeFile = { id: icalFileId(recordId, sha256), recordId, fieldId: "icalFile", name: "calendar.ics", size: bytes.byteLength, sha256, contentType: "text/plain" };
  const objectKey = `back-office/${encodeURIComponent(orgId)}/${file.id}/${sha256}`;
  await objectStore().put(objectKey, bytes);
  await tx.insert(backOfficeFiles).values({ orgId, id: file.id, recordId, fieldId: "icalFile", objectId: OBJECT, data: file, createdBy: userId, objectKey, uploadedAt: new Date() })
    .onConflictDoNothing();
  return file;
}

type Backfilled = { item: CalendarItem; project: string; shared: boolean; ownerId: string; assignee: { contactId: string; userId: string } | null; tasks: string[]; links: { fieldId: string; id: string }[]; icalFile: BackOfficeFile | null };

/** One `project_calendars` entry as a calendar entry record (same id), as LegalWork's calendar store writes one. */
export function backfilledEntry(model: BackOfficeModel, entry: Backfilled): BackOfficeRecord {
  const object = model.objects.find(item => item.id === OBJECT && !item.archived);
  if (!object) throw new Error("The model has no calendar entries.");
  const { item } = entry, provenance = item.provenance;
  const links: Record<string, string[]> = {};
  for (const link of entry.links) links[link.fieldId] = [...new Set([...links[link.fieldId] ?? [], link.id])];
  const calculation = provenance.kind === "calculated" ? JSON.stringify(provenance.calculation) : null;
  const all: Record<string, BackOfficeValue | null> = {
    name: item.title, description: item.description.slice(0, TEXT_MAX) || null, kind: KIND[item.kind], status: STATUS[item.status],
    start: item.start, end: item.end, day: startDay(item), timeZone: item.timeZone, verified: item.verified,
    assignee: entry.assignee?.contactId ?? null, project: entry.project, ...links, tasks: entry.tasks,
    reminders: item.reminders.map(String), attachmentPaths: item.attachmentPaths.join("\n") || null,
    provenance: PROVENANCE[provenance.kind], provenanceSource: provenance.kind === "calculated" ? null : provenance.source || null,
    overrideReason: provenance.kind === "manual" ? provenance.reason || null : null,
    // A receipt longer than a record's text is left out: LegalWork then reads the entry as set by hand.
    calculation: calculation && calculation.length <= TEXT_MAX ? calculation : null,
    uid: item.uid, ical: entry.icalFile ? null : item.ical, icalFile: entry.icalFile ? [entry.icalFile] : null,
  };
  const values = Object.fromEntries(Object.entries(all).filter((pair): pair is [string, BackOfficeValue] => pair[1] !== null && !(Array.isArray(pair[1]) && !pair[1].length)));
  validateBackOfficeValues(object, values);
  const record = BackOfficeRecordSchema.parse({
    id: item.id, objectId: OBJECT, values, revision: 1, schemaRevision: model.revision, ownerId: entry.ownerId,
    createdAt: item.createdAt, updatedAt: item.updatedAt, archivedAt: item.deletedAt,
  });
  return withBackOfficeSharing(record, backOfficeContentSharing(object, record, entry.shared, entry.assignee?.userId ?? null));
}

/**
 * The entries of `project_calendars` as calendar entry records (same ids), written at `seq`, as
 * the work of `userId` (`calendar.backfill`): an entry whose project has no record yet waits for
 * it (call again with `only.projectId` then); a record already there is skipped. Owner: the
 * project's owner. Without `only` it runs once per firm, guarded by the `back_office_backfills`
 * row `calendarEntries` written at the end. In batches by id, in the caller's transaction; past
 * `until` (a time) it stops after a batch, unfinished: the next call carries on.
 */
export async function backfillCalendar(tx: Tx, orgId: string, model: BackOfficeModel, seq: number, userId: string, only?: { projectId: string }, until = Infinity) {
  const none = { records: [], unfinished: false };
  if (!builtInBackOfficeObject(model, OBJECT) || (!only && !(await backfillPending(tx, orgId, model, OBJECT)))) return none;
  const written: BackOfficeRecord[] = [];
  let unmapped = 0, skipped = 0, unfinished = false;
  await asBackfill(tx, async () => {
    for (let after = FIRST; ;) {
      if (after !== FIRST && Date.now() > until) {
        unfinished = true;
        break;
      }
      const rows = await tx.select({ projectId: projectCalendars.projectId, id: projectCalendars.id, data: projectCalendars.data, ownerId: projects.ownerUserId })
        .from(projectCalendars).innerJoin(projects, eq(projects.id, projectCalendars.projectId))
        .where(and(eq(projects.orgId, orgId), gt(projectCalendars.id, after), only ? eq(projectCalendars.projectId, only.projectId) : undefined,
          sql`NOT EXISTS (SELECT 1 FROM back_office_records r WHERE r.org_id = ${orgId} AND r.id = ${projectCalendars.id})`))
        .orderBy(asc(projectCalendars.id)).limit(BACKFILL.batch);
      if (!rows.length) break;
      after = rows[rows.length - 1].id;
      const placed = new Set((await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
        eq(backOfficeRecords.objectId, "projects"), inArray(backOfficeRecords.id, [...new Set(rows.map(row => row.projectId))])))).map(row => row.id));
      // An entry waits for its project's record; one that is no entry is left where it is.
      const entries = rows.flatMap(row => {
        const item = CalendarItemSchema.safeParse(row.data);
        if (!item.success) skipped++;
        return item.success && placed.has(row.projectId) ? [{ ...row, item: item.data }] : [];
      });
      if (!entries.length) continue;
      const ids = entries.map(entry => entry.id);
      const shared = await sharedProjects(tx, orgId, [...placed], OBJECT);
      const { contacts, made } = await memberContacts(tx, orgId, model, entries.flatMap(entry => entry.item.assigneeUserId ?? []), new Date().toISOString());
      const taskIds = [...new Set(entries.flatMap(entry => entry.item.taskIds))];
      const tasks = new Set(taskIds.length ? (await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
        eq(backOfficeRecords.objectId, "tasks"), sql`${backOfficeRecords.data}->>'archivedAt' IS NULL`, inArray(backOfficeRecords.id, taskIds.filter(id => /^[0-9a-f-]{36}$/i.test(id)))))).map(row => row.id) : []);
      const links = await tx.select({ sourceId: nativeRecordLinks.sourceId, projectKey: nativeRecordLinks.projectKey, id: nativeRecordLinks.recordId, objectId: backOfficeRecords.objectId })
        .from(nativeRecordLinks).innerJoin(backOfficeRecords, and(eq(backOfficeRecords.orgId, nativeRecordLinks.orgId), eq(backOfficeRecords.id, nativeRecordLinks.recordId)))
        .where(and(eq(nativeRecordLinks.orgId, orgId), eq(nativeRecordLinks.kind, "deadline"), eq(nativeRecordLinks.present, true), inArray(nativeRecordLinks.sourceId, ids)));
      const records: BackOfficeRecord[] = [];
      for (const entry of entries) {
        const linked = links.filter(link => link.sourceId === entry.id && link.projectKey === entry.projectId);
        unmapped += linked.filter(link => !LINK_FIELDS.includes(link.objectId)).length;
        const contactId = entry.item.assigneeUserId ? contacts.get(entry.item.assigneeUserId) : undefined;
        // Storage failing fails the request: the entry is moved by the next.
        const icalFile = entry.item.ical.length > TEXT_MAX ? await storeIcal(tx, orgId, entry.id, entry.item.ical, userId) : null;
        try {
          records.push(backfilledEntry(model, {
            item: entry.item, project: entry.projectId, shared: shared.has(entry.projectId), ownerId: entry.ownerId,
            assignee: entry.item.assigneeUserId && contactId ? { contactId, userId: entry.item.assigneeUserId } : null,
            tasks: entry.item.taskIds.filter(id => tasks.has(id)),
            links: linked.filter(link => LINK_FIELDS.includes(link.objectId)).map(link => ({ fieldId: link.objectId, id: link.id })),
            icalFile,
          }));
        } catch {
          // Values no record takes (an entry the old sync let through): it stays in project_calendars.
          skipped++;
        }
      }
      const batch = [...made, ...records];
      await tx.insert(backOfficeRecords).values(batch.map(record => ({ orgId, id: record.id, objectId: record.objectId, data: record, revision: record.revision, seq })))
        .onConflictDoNothing();
      written.push(...batch);
    }
  }, "calendar.backfill");
  // Counted, never named: what stays in the old tables only.
  if (unmapped) console.warn(`Back Office: ${unmapped} deadline link(s) to records of other types were not carried into calendar entry records.`);
  if (skipped) console.warn(`Back Office: ${skipped} calendar entr(ies) could not be carried into records and stay in project_calendars.`);
  if (!only && !unfinished) await tx.insert(backOfficeBackfills).values({ orgId, name: OBJECT }).onConflictDoNothing();
  return { records: written, unfinished };
}

/** An entry's iCal as the firm has it: its text, or its file's bytes; null while the file is missing. */
async function icalOf(tx: Pick<Tx, "select">, orgId: string, record: BackOfficeRecord) {
  const inline = text(record.values.ical);
  if (inline !== null) return inline;
  const file = BackOfficeFilesSchema.safeParse(record.values.icalFile).data?.[0];
  if (!file) return null;
  const [row] = await tx.select({ objectKey: backOfficeFiles.objectKey }).from(backOfficeFiles)
    .where(and(eq(backOfficeFiles.orgId, orgId), eq(backOfficeFiles.id, file.id), sql`${backOfficeFiles.uploadedAt} IS NOT NULL`));
  const bytes = row && await objectStore().get(row.objectKey);
  return bytes ? bytes.toString("utf8") : null;
}

/** Calendar entry records as the calendar has them, assignees resolved; one without its iCal yet is left out. */
export async function calendarItems(tx: Tx, orgId: string, records: BackOfficeRecord[]) {
  const contacts = await recordsById(tx, orgId, records.flatMap(record => text(record.values.assignee) ?? []));
  const items: CalendarItem[] = [];
  for (const record of records) {
    const { values } = record, ical = await icalOf(tx, orgId, record), project = text(values.project);
    if (ical === null || !project) continue;
    const contact = contacts.find(item => item.id === values.assignee);
    const calculation = text(values.calculation), source = text(values.provenanceSource) ?? "";
    const provenance = key(PROVENANCE, values.provenance);
    const item = CalendarItemSchema.safeParse({
      id: record.id, uid: text(values.uid) ?? `${record.id}@legalwork`, projectId: project.toLowerCase(), kind: key(KIND, values.kind) ?? "event",
      title: text(values.name) ?? "", description: text(values.description) ?? "", start: text(values.start), end: text(values.end),
      timeZone: text(values.timeZone) ?? "Europe/Berlin", status: key(STATUS, values.status) ?? "active", verified: values.verified === true,
      assigneeUserId: verifiedTimekeeper(orgId, contact) ?? null,
      taskIds: Array.isArray(values.tasks) ? values.tasks.filter(id => typeof id === "string") : [],
      attachmentPaths: (text(values.attachmentPaths) ?? "").split("\n").filter(Boolean), sessionIds: [],
      reminders: Array.isArray(values.reminders) ? values.reminders.map(Number) : [],
      provenance: provenance === "calculated" && calculation ? { kind: "calculated", calculation: JSON.parse(calculation) }
        : provenance === "imported" ? { kind: "imported", source } : { kind: "manual", source, reason: text(values.overrideReason) ?? "" },
      ical, revision: record.revision, createdAt: record.createdAt, updatedAt: record.updatedAt, deletedAt: record.archivedAt,
    });
    if (item.success) items.push(item.data);
  }
  return items;
}

/**
 * The calendar entry records `caller` reads as the firm serves them, in projects that are not
 * stopped and share their calendar (`projectId`: that one), with each project's name; null while
 * the firm's calendar entries are not records.
 */
export async function visibleCalendarRecords(caller: { orgId: string; userId: string }, projectId?: string) {
  return db.transaction(async tx => {
    const model = await taskRecordModel(tx, caller.orgId, OBJECT);
    if (!model) return null;
    const rows = await tx.select({ data: backOfficeRecords.data, name: projects.name }).from(backOfficeRecords)
      .innerJoin(projects, and(eq(projects.orgId, backOfficeRecords.orgId), sql`${projects.id}::text = lower(${backOfficeRecords.data}->'values'->>'project')`))
      .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.objectId, OBJECT), isNull(projects.deletedAt),
        sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`, projectId ? eq(projects.id, projectId) : undefined));
    const candidates = rows.map(row => parseDirectoryRecord(row.data));
    const readable = directorySnapshotRecords(model, candidates, { userId: caller.userId, model: true, edit: true, finance: (await firmFinance(tx, caller.orgId)).has(caller.userId) }, new Set(),
      await accessRecords(tx, caller.orgId, model, candidates));
    const names = new Map(candidates.map((record, index) => [record.id, rows[index].name]));
    return (await calendarItems(tx, caller.orgId, readable)).map(item => ({ item, name: names.get(item.id) ?? "" }));
  });
}

/** The firms whose calendar entries are records (the backfill ran): the sweep reads their records, not `project_calendars`. */
export const CALENDAR_RECORD_FIRMS = sql`EXISTS (SELECT 1 FROM back_office_backfills b WHERE b.org_id = ${projects.orgId} AND b.name = 'calendarEntries')`;

/** The active calendar entry records with reminders of every firm whose entries are records, in projects not stopped that share their calendar, for the reminder sweep. */
export async function reminderCalendarRecords() {
  const rows = await db.select({ data: backOfficeRecords.data, orgId: backOfficeRecords.orgId, projectId: projects.id, name: projects.name }).from(backOfficeRecords)
    .innerJoin(backOfficeBackfills, and(eq(backOfficeBackfills.orgId, backOfficeRecords.orgId), eq(backOfficeBackfills.name, OBJECT)))
    .innerJoin(projects, and(eq(projects.orgId, backOfficeRecords.orgId), sql`${projects.id}::text = lower(${backOfficeRecords.data}->'values'->>'project')`))
    .where(and(eq(backOfficeRecords.objectId, OBJECT), sql`${backOfficeRecords.data}->>'archivedAt' IS NULL`,
      sql`${backOfficeRecords.data}->'values'->>'status' = ${STATUS.active}`, sql`jsonb_array_length(coalesce(${backOfficeRecords.data}->'values'->'reminders', '[]'::jsonb)) > 0`,
      isNull(projects.deletedAt), sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`));
  const byFirm = new Map<string, typeof rows>();
  for (const row of rows) byFirm.set(row.orgId, [...byFirm.get(row.orgId) ?? [], row]);
  const listed: { data: CalendarItem; projectId: string; itemId: string; revision: number; name: string; orgId: string }[] = [];
  for (const [orgId, firm] of byFirm) {
    const records = firm.map(row => ({ ...row, record: parseDirectoryRecord(row.data) }));
    for (const item of await db.transaction(tx => calendarItems(tx, orgId, records.map(row => row.record)))) {
      const row = records.find(entry => entry.record.id === item.id);
      if (row) listed.push({ data: item, projectId: row.projectId, itemId: item.id, revision: item.revision, name: row.name, orgId });
    }
  }
  return listed;
}

/** The attachment paths of a project's calendar entry records; null while its firm's calendar entries are not records. */
export async function calendarRecordAttachments(projectId: string) {
  return db.transaction(async tx => {
    const [project] = await tx.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, projectId));
    if (!project || !(await taskRecordModel(tx, project.orgId, OBJECT))) return null;
    const rows = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, project.orgId),
      eq(backOfficeRecords.objectId, OBJECT), sql`${backOfficeRecords.data}->>'archivedAt' IS NULL`,
      sql`lower(${backOfficeRecords.data}->'values'->>'project') = ${projectId.toLowerCase()}`));
    return rows.flatMap(row => (text(parseDirectoryRecord(row.data).values.attachmentPaths) ?? "").split("\n").filter(Boolean));
  });
}

/**
 * Once the firm's calendar entries are records (the model has them and the backfill ran),
 * LegalWork's old calendar sync is answered `404`: a LegalWork before records then stops syncing
 * calendars, keeps its entries and its queued changes, and goes on with the rest of its project sync.
 */
export async function refuseOldCalendarSync(orgId: string) {
  if (await db.transaction(tx => taskRecordModel(tx, orgId, OBJECT))) throw new IntakeError(404, "not_found", "Update LegalWork to keep syncing the calendar.");
}
