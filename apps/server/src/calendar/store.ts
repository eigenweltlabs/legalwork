import { CalculationPresentationSchema, CalculationRunSchema, type CalculationPresentation, type CalculationRun } from "../calculations/schema.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import ICAL from "ical.js";
import { z } from "zod";
import type { CalendarItem, DeadlineCalculation } from "@legalwork/types/calendar";
import type { CalendarEventDraft } from "@legalwork/types/calendar-event-draft";
import { renderEventDraft } from "../calendar-event-drafts/ics.js";
import { CalendarCreateSchema, CalendarItemSchema, CalendarPatchSchema, DeadlineCalculationSchema } from "./schema.js";
import { cacheFileIn, cachedFileIn } from "../back-office/files.js";
import { taskLinkValues } from "../back-office/task-links.js";
import { BACK_OFFICE_CALENDAR_SCREEN_FIELDS, BackOfficeChangeSchema, BackOfficeFilesSchema, BackOfficeRecordSchema, backOfficeContentSharing, backOfficeRoleAllows, builtInBackOfficeObject, type BackOfficeActor, type BackOfficeFile, type BackOfficeRecord, type BackOfficeValue } from "../back-office/schema.js";
import { BackOfficeStore } from "../back-office/store.js";
import { scheduleBackOfficeSync } from "../back-office/sync.js";
import { timeMemberUserId } from "../back-office/time-member-identity.js";
import { timeMemberContact } from "../back-office/time-members.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { ApiError } from "../errors.js";
import { runtimeDbPath, type Row } from "../runtime-db.js";
import { LOCAL_TASK_DIRECTORY, TaskStore, taskDirectoryOf, taskStore, type TaskDirectory } from "../task-store.js";
import type { ServerConfig } from "../types.js";
import { dayInZone, zonedInstant, zoneValid } from "./dates.js";
import { emptyCalendar, itemCalendar, parseCalendar, serializeCalendar, updateCalendar, calendarAttachmentPaths } from "./ical.js";
import type { DeadlineResult } from "./deadline-rules.js";

/**
 * Calendar entries are `calendarEntries` records of the Back Office store
 * (docs/back-office.md, "Tasks and calendar entries"), in the calendar's
 * directory: this computer's own (`local`), or the firm's copy when the firm
 * keeps calendar entries; they sync with the records (calendar/records.ts).
 * What is this computer's only stays in side tables keyed by the entry's id:
 * its sessions, its project here when that has no record, reminders, feeds,
 * subscriptions and calculations. The old tables (`calendar_items`,
 * `calendar_history`, `calendar_conflicts`) are read, never written.
 */

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** Records to link and unlink ("Link records"): they go into the entry's link fields. */
type LinkChanges = { add: string[]; remove: string[] };
type Values = Record<string, BackOfficeValue>;
/** The entry fields a Back Office edit changes through `patch`, and what they are called there. */
const PATCHED: Record<string, string> = { name: "title", description: "description", status: "status", start: "start", end: "end",
  timeZone: "timeZone", reminders: "reminders", tasks: "taskIds", assignee: "assigneeUserId" };
const OBJECT = "calendarEntries";
/** The record's options for the calendar's own kind, status and provenance (`FIXED_OPTIONS`), in one place. */
const LABELS: { kind: Record<CalendarItem["kind"], string>; status: Record<CalendarItem["status"], string>; provenance: Record<CalendarItem["provenance"]["kind"], string> } = {
  kind: { event: "Event", deadline: "Deadline", journal: "Journal", freebusy: "Free/busy" },
  status: { active: "Active", completed: "Completed", cancelled: "Cancelled" },
  provenance: { manual: "Manual", imported: "Imported", calculated: "Calculated" },
};
/** The calendar's value of a record's option (an unknown one stays as it is, for the entry's schema to refuse). */
const unlabel = (field: keyof typeof LABELS, value: BackOfficeValue | undefined): BackOfficeValue | undefined =>
  Object.entries(LABELS[field]).find(([, text]) => text === value)?.[0] ?? value;
/** The longest text a record value holds: a longer iCal goes as the `icalFile` file, a longer description is cut (the iCal holds it whole). */
const TEXT_MAX = 16_000;
// LOCAL_TASK_DIRECTORY's actor (task-store.ts loads this module, so its constants are not read here at load).
const LOCAL_ACTOR: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true, admin: true };

const SCHEMA = `CREATE TABLE IF NOT EXISTS calendar_items (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, uid TEXT NOT NULL, data TEXT NOT NULL,
    remote_revision INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1, replica INTEGER NOT NULL DEFAULT 0,
    UNIQUE(project_id, uid));
  CREATE TABLE IF NOT EXISTS calendar_history (item_id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(item_id, revision));
  CREATE TABLE IF NOT EXISTS deadline_calculations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS calculation_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS calculation_presentations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS calendar_conflicts (item_id TEXT PRIMARY KEY, remote TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS calendar_reminders (key TEXT PRIMARY KEY, data TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS calendar_feeds (hash TEXT PRIMARY KEY, project_id TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS calendar_subscriptions (account TEXT NOT NULL, scope TEXT NOT NULL, token TEXT NOT NULL, content_hash TEXT,
    PRIMARY KEY(account, scope));
  -- The project (workspace) an entry belongs to on this computer, also when its project has no record.
  CREATE TABLE IF NOT EXISTS calendar_projects (item_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS calendar_sessions (item_id TEXT PRIMARY KEY, session_ids TEXT NOT NULL);
  -- A firm's entries kept in \`local\` while its directory is not the calendar's (as task_firm_copies).
  -- firm_revision NULL: never reached the firm; taken_revision: the local record's when taken (-1: changed here already).
  CREATE TABLE IF NOT EXISTS calendar_firm_copies (item_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, firm_revision INTEGER, taken_revision INTEGER NOT NULL);
  -- An entry changed here and at the firm: the firm's is the record, this computer's (mine) waits for the member's choice.
  CREATE TABLE IF NOT EXISTS calendar_record_conflicts (item_id TEXT PRIMARY KEY, scope TEXT NOT NULL, mine TEXT NOT NULL);
  -- Entries the firm no longer has that stay here with this computer's changes.
  CREATE TABLE IF NOT EXISTS calendar_kept_local (item_id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS calendar_record_migration (item_id TEXT PRIMARY KEY, state TEXT NOT NULL);
  -- Which entries' deadline links of the old link table went into their link fields, per directory (migrateLinks).
  CREATE TABLE IF NOT EXISTS calendar_link_migration (scope TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (scope, item_id));`;

const itemChanges = new Set<() => void>();
/** Hear every calendar entry this computer saves (created, changed, removed, received); returns the unsubscribe. */
export function onCalendarItemsChange(listener: () => void): () => void {
  itemChanges.add(listener);
  return () => {
    itemChanges.delete(listener);
  };
}

const text = (value: unknown) => (typeof value === "string" ? value : null);
/** What an entry says, without what each save changes (revision, times, the iCal's stamps). */
const content = (item: CalendarItem) => JSON.stringify([item.title, item.description, item.kind, item.start, item.end, item.timeZone, item.status,
  item.verified, item.assigneeUserId, item.taskIds, item.attachmentPaths, item.reminders, item.provenance, Boolean(item.deletedAt)]);
/** The start's day: the date of a day, the local day of a floating time, the day in the entry's zone of a time with its offset. */
function startDay(item: Pick<CalendarItem, "start" | "timeZone">): string | null {
  if (!item.start) return null;
  return /([zZ]|[+-]\d\d:\d\d)$/.test(item.start) ? dayInZone(item.start, item.timeZone) : item.start.slice(0, 10);
}

const openStores = new WeakMap<BackOfficeStore, CalendarStore>();
// Before the record store drops a firm's copy because sync is no longer allowed, its calendar entries stay here.
BackOfficeStore.beforeSuspend((records, scope) => {
  (openStores.get(records) ?? CalendarStore.over(TaskStore.of(records))).keepFirmCopy(scope);
});

export class CalendarStore {
  private directory: TaskDirectory = LOCAL_TASK_DIRECTORY;
  private readonly parsedForReminders = new Map<string, { data: string; item: CalendarItem }>();
  private readonly icals = new Map<string, string>();
  /** The folder of the runtime database, where record files are kept. */
  private readonly root: string;
  /** Called after a change made here (calendarStore: a record sync soon). */
  onWrite: () => void = () => {};
  private constructor(readonly records: BackOfficeStore, readonly tasks: TaskStore) {
    this.root = dirname(String(records.db.get("PRAGMA database_list")?.file));
  }
  /** The runtime DB at `path`; `tasks`: its task store (the records, and which project records the projects here are). */
  static async open(path: string, tasks?: TaskStore) {
    const store = CalendarStore.over(tasks ?? await TaskStore.open(path, join(dirname(path), "task-attachments")));
    openStores.set(store.records, store);
    // An erased entry (docs/back-office.md, "Erase"): what Calendar keeps of it goes in the erase's transaction; at a start, what an earlier one left.
    store.records.onErase((scope, id) => store.forgetErased(id, scope));
    for (const row of store.db.all("SELECT e.scope, e.id FROM bo_erasures e JOIN calendar_items c ON c.id = e.id")) store.forgetErased(String(row.id), String(row.scope));
    store.migrateOld();
    store.migrateLinks();
    return store;
  }
  static over(tasks: TaskStore) {
    tasks.records.db.exec(SCHEMA);
    return new CalendarStore(tasks.records, tasks);
  }
  private get db() { return this.records.db; }
  /** The directory entries are read from and written to. */
  get scope() { return this.directory.scope; }
  useDirectory(directory: TaskDirectory) { this.directory = directory; }
  private actorOf(scope: string) { return scope === "local" ? LOCAL_ACTOR : this.directory.actor; }
  /** The firm's directory shows this computer's own entries and those it holds for the firm too, until they are moved there. */
  private scopes() { return this.scope === "local" ? ["local"] : [this.scope, "local"]; }
  private transaction<T>(fn: () => T): T { return this.records.transaction(fn, { actor: this.directory.actor, action: "calendar.write" }); }
  /** Tell the listeners: entries changed (also after a sync). */
  changed() { for (const listener of itemChanges) listener(); }

  // --- Reading -----------------------------------------------------------------

  /** An entry's record and where it is. */
  private at(id: string): { scope: string; record: BackOfficeRecord } | null {
    // One kept here as this computer's own is that, also where the firm has its copy.
    const kept = this.db.get("SELECT 1 FROM calendar_kept_local WHERE item_id = ?", [id]);
    for (const scope of kept ? [...this.scopes()].reverse() : this.scopes()) {
      const record = this.records.raw(scope, id);
      if (record?.objectId === OBJECT) return { scope, record };
    }
    return null;
  }
  private workspaceOf(record: BackOfficeRecord): string | null {
    const project = text(record.values.project);
    return (project ? this.tasks.workspaceOfRecord(project) : null)
      ?? text(this.db.get("SELECT workspace_id FROM calendar_projects WHERE item_id = ?", [record.id])?.workspace_id);
  }
  /** This computer's version of an entry in conflict, if it is. */
  private mine(scope: string, id: string): CalendarItem | null {
    const row = this.db.get("SELECT mine FROM calendar_record_conflicts WHERE item_id = ? AND scope = ?", [id, scope]);
    return row ? CalendarItemSchema.parse(JSON.parse(String(row.mine))) : null;
  }
  /** The entry a record is; null while its iCal file is not on this computer yet. */
  private itemOf(scope: string, record: BackOfficeRecord, projectId: string): CalendarItem | null {
    const values = record.values, string = (key: string) => text(values[key]);
    const ical = string("ical") ?? this.icalFile(scope, values.icalFile);
    if (ical === null) return null;
    const source = string("provenanceSource") ?? "", calculation = string("calculation");
    const contact = string("assignee");
    const sessions = text(this.db.get("SELECT session_ids FROM calendar_sessions WHERE item_id = ?", [record.id])?.session_ids);
    return CalendarItemSchema.parse({
      id: record.id, uid: string("uid") ?? `${record.id}@legalwork`, projectId, kind: unlabel("kind", string("kind")) ?? "event",
      title: string("name") ?? "", description: string("description") ?? "", start: string("start"), end: string("end"),
      timeZone: string("timeZone") ?? "Europe/Berlin", status: unlabel("status", string("status")) ?? "active", verified: values.verified === true,
      assigneeUserId: contact ? timeMemberUserId(scope, this.records.raw(scope, contact)) ?? null : null,
      taskIds: Array.isArray(values.tasks) ? values.tasks.filter(id => typeof id === "string") : [],
      attachmentPaths: (string("attachmentPaths") ?? "").split("\n").filter(Boolean), sessionIds: sessions ? JSON.parse(sessions) : [],
      reminders: Array.isArray(values.reminders) ? values.reminders.map(Number) : [],
      provenance: unlabel("provenance", values.provenance) === "calculated" && calculation ? { kind: "calculated", calculation: JSON.parse(calculation) }
        : unlabel("provenance", values.provenance) === "imported" ? { kind: "imported", source } : { kind: "manual", source, reason: string("overrideReason") ?? "" },
      ical, revision: record.revision, createdAt: record.createdAt, updatedAt: record.updatedAt, deletedAt: record.archivedAt,
    });
  }
  private icalFile(scope: string, value: BackOfficeValue | undefined): string | null {
    const file = BackOfficeFilesSchema.safeParse(value).data?.[0];
    if (!file) return null;
    const known = this.icals.get(`${file.recordId}:${file.id}`);
    if (known !== undefined) return known;
    let bytes: Uint8Array | null = null;
    try { bytes = cachedFileIn(this.root, file, this.records, scope, this.actorOf(scope)); } catch { return null; }
    if (!bytes) return null;
    const ical = new TextDecoder().decode(bytes);
    if (this.icals.size >= 100) this.icals.clear();
    this.icals.set(`${file.recordId}:${file.id}`, ical);
    return ical;
  }
  /** iCal files of the directory's entries not on this computer yet: what calendar/records.ts downloads. */
  missingIcalFiles(): BackOfficeFile[] {
    if (this.scope === "local") return [];
    return this.db.all("SELECT data FROM bo_records WHERE scope = ? AND object_id = ? AND json_extract(data, '$.values.icalFile') IS NOT NULL", [this.scope, OBJECT])
      .flatMap(row => {
        const record = BackOfficeRecordSchema.parse(JSON.parse(String(row.data)));
        const file = BackOfficeFilesSchema.safeParse(record.values.icalFile).data?.[0];
        return file && this.icalFile(this.scope, record.values.icalFile) === null ? [file] : [];
      });
  }
  /** The entries of a project, in conflict this computer's version. `where`: more SQL on the record `r`. */
  private entries(projectId: string, where = ""): CalendarItem[] {
    const scopes = this.scopes();
    const rows = this.db.all(`SELECT r.scope, r.data FROM bo_records r WHERE r.scope IN (${scopes.map(() => "?").join(", ")}) AND r.object_id = ?
      AND (json_extract(r.data, '$.values.project') = ? OR r.id IN (SELECT item_id FROM calendar_projects WHERE workspace_id = ?))${where}`,
      [...scopes, OBJECT, this.tasks.recordOfWorkspace(projectId), projectId]);
    const seen = new Set<string>(), items: CalendarItem[] = [];
    for (const scope of scopes) for (const row of rows) {
      if (row.scope !== scope) continue;
      const data = String(row.data), record = BackOfficeRecordSchema.parse(JSON.parse(data));
      if (seen.has(record.id) || this.workspaceOf(record) !== projectId) continue;
      seen.add(record.id);
      const mine = this.mine(scope, record.id);
      const item = mine ? { ...mine, revision: record.revision } : this.itemOf(scope, record, projectId);
      if (item) items.push(item);
    }
    return items;
  }
  list(projectId: string, deleted = false): CalendarItem[] {
    return this.entries(projectId).filter(item => deleted || !item.deletedAt);
  }
  /**
   * Active entries that have reminders: the only ones the reminder claim can act on (imported entries have none).
   * The claim runs every minute over all projects, so the text test skips entries without reminders before
   * parsing, and parsed entries are kept until their record changes. Callers must not modify the result.
   */
  listWithReminders(projectId: string): readonly CalendarItem[] {
    const scopes = this.scopes();
    const rows = this.db.all(`SELECT r.scope, r.data FROM bo_records r WHERE r.scope IN (${scopes.map(() => "?").join(", ")}) AND r.object_id = ?
      AND instr(r.data, '"reminders":[]') = 0 AND json_extract(r.data, '$.archivedAt') IS NULL
      AND (json_extract(r.data, '$.values.project') = ? OR r.id IN (SELECT item_id FROM calendar_projects WHERE workspace_id = ?))`,
      [...scopes, OBJECT, this.tasks.recordOfWorkspace(projectId), projectId]);
    const items: CalendarItem[] = [], seen = new Set<string>();
    for (const scope of scopes) for (const row of rows) {
      if (row.scope !== scope) continue;
      const data = String(row.data), key = `${scope}\n${projectId}\n${data}`;
      let item = this.parsedForReminders.get(key)?.item ?? null;
      if (!item) {
        const record = BackOfficeRecordSchema.parse(JSON.parse(data));
        if (seen.has(record.id) || this.workspaceOf(record) !== projectId) continue;
        item = this.itemOf(scope, record, projectId);
        if (!item) continue;
        if (this.parsedForReminders.size >= 10000) this.parsedForReminders.clear();
        this.parsedForReminders.set(key, { data, item });
      }
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.status === "active" && !item.deletedAt && item.reminders.length) items.push(item);
    }
    return items;
  }
  private find(id: string): CalendarItem | null {
    const at = this.at(id), projectId = at && this.workspaceOf(at.record);
    if (!at || !projectId) return null;
    const mine = this.mine(at.scope, id);
    return mine ? { ...mine, revision: at.record.revision } : this.itemOf(at.scope, at.record, projectId);
  }
  /** The project (workspace) of an entry on this computer, if it is here. */
  workspaceOfEntry(id: string): string | null {
    const at = this.at(id);
    return at && this.workspaceOf(at.record);
  }
  get(projectId: string, id: string): CalendarItem {
    const item = this.find(id);
    if (!item || item.projectId !== projectId) throw new ApiError(404, "calendar_not_found", "Calendar entry not found.");
    return item;
  }
  eventDraftStatus(projectId: string, draft: CalendarEventDraft) {
    const item = this.list(projectId, true).find(item => item.uid === `${draft.id}@legalwork.local`) ?? null;
    const savedRevision = item && !item.deletedAt ? String(parseCalendar(item.ical).getFirstSubcomponent("vevent")?.getFirstPropertyValue("x-legalwork-draft-revision") ?? "") : null;
    return { item, savedRevision };
  }
  saveEventDraft(projectId: string, draft: CalendarEventDraft, revision?: number, sessionId?: string) {
    if (draft.workspaceId !== projectId) throw new ApiError(404, "calendar_draft_missing", "Calendar event draft not found.");
    const { item: previous } = this.eventDraftStatus(projectId, draft);
    if (previous && previous.revision !== revision) throw new ApiError(409, "calendar_conflict", "This calendar entry changed. Reload before updating it.");
    if (previous?.deletedAt) throw new ApiError(410, "calendar_deleted", "Restore the entry in LegalWork calendar before updating it.");
    const now = new Date().toISOString(), root = parseCalendar(renderEventDraft(draft, draft.id, draft.sequence));
    root.getFirstSubcomponent("vevent")!.addPropertyWithValue("x-legalwork-draft-revision", draft.revision);
    const item: CalendarItem = {
      id: previous?.id ?? randomUUID(), uid: `${draft.id}@legalwork.local`, projectId, kind: "event",
      title: draft.title, description: draft.description, start: draft.start, end: draft.end, timeZone: draft.timeZone,
      status: previous?.status ?? "active", verified: previous?.verified ?? false,
      assigneeUserId: previous?.assigneeUserId ?? null, taskIds: previous?.taskIds ?? [], attachmentPaths: previous?.attachmentPaths ?? [],
      sessionIds: [...new Set([...(previous?.sessionIds ?? []), ...(sessionId ? [sessionId] : [])])], reminders: draft.reminders,
      provenance: { kind: "manual", source: draft.path, reason: "" }, ical: serializeCalendar(root),
      revision: (previous?.revision ?? 0) + 1, createdAt: previous?.createdAt ?? now, updatedAt: now, deletedAt: null,
    };
    this.validateDates(item);
    item.ical = updateCalendar(item, new Set(["attachmentPaths", "status", "kind"]));
    return { item: this.write(item, previous?.revision), savedRevision: draft.revision };
  }

  // --- Writing -----------------------------------------------------------------

  /** The member's contact in the directory, created when it is not there yet (as time tracking does). */
  private memberContact(scope: string, userId: string): string {
    const member = this.tasks.findMember(userId);
    return timeMemberContact(this.records, scope, this.actorOf(scope), { userId, name: member?.name ?? null, email: member?.email ?? null });
  }
  /** The project value of an entry: its project's record when the directory has it. The project here is kept either way. */
  private placeIn(scope: string, id: string, workspaceId: string): string | null {
    this.db.run("INSERT INTO calendar_projects (item_id, workspace_id) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET workspace_id = excluded.workspace_id", [id, workspaceId]);
    const recordId = this.tasks.recordOfWorkspace(workspaceId), record = recordId ? this.records.raw(scope, recordId) : null;
    return record?.objectId === "projects" && !record.archivedAt && this.records.canRead(scope, record, this.actorOf(scope)) ? record.id : null;
  }
  /** A project on this computer has its record now (TaskStore.joinProject): its entries written before name it. */
  joinProject(workspaceId: string): number {
    let joined = 0;
    for (const row of this.db.all(`SELECT r.scope, r.id FROM calendar_projects p JOIN bo_records r ON r.id = p.item_id AND r.object_id = ?
      WHERE p.workspace_id = ? AND r.scope = ? AND json_extract(r.data, '$.values.project') IS NULL`, [OBJECT, workspaceId, this.scope])) {
      const id = String(row.id), at = this.at(id);
      if (!at || at.scope !== this.scope || this.mine(at.scope, id) || !backOfficeRoleAllows(this.records.role(at.scope, at.record, this.actorOf(at.scope)), "edit")) continue;
      const item = this.itemOf(at.scope, at.record, workspaceId);
      if (!item || !this.placeIn(at.scope, id, workspaceId)) continue;
      this.transaction(() => this.save(at.scope, { ...item, updatedAt: new Date().toISOString() }, at.record));
      joined += 1;
    }
    if (joined) this.changed();
    return joined;
  }
  /** The entry's iCal as a value: text when it fits, else a file (the one it has when the text is the same). */
  private icalValues(scope: string, item: CalendarItem, existing: BackOfficeRecord | null): Record<string, BackOfficeValue> {
    if (item.ical.length <= TEXT_MAX) return { ical: item.ical, icalFile: null };
    if (existing && this.icalFile(scope, existing.values.icalFile) === item.ical) return { ical: null, icalFile: existing.values.icalFile ?? null };
    const bytes = new TextEncoder().encode(item.ical);
    const file: BackOfficeFile = { id: randomUUID(), recordId: item.id, fieldId: "icalFile", name: "calendar.ics", size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"), contentType: "text/plain" };
    cacheFileIn(this.root, file, bytes, this.records, scope, this.actorOf(scope), OBJECT);
    this.icals.set(`${file.recordId}:${file.id}`, item.ical);
    return { ical: null, icalFile: [file] };
  }
  /** Write an entry's record in `scope`: what differs from `existing`, its sharing derived as the firm derives it. `more`: fields no entry holds (its links, the firm's own). */
  private save(scope: string, item: CalendarItem, existing: BackOfficeRecord | null, more: Values = {}): BackOfficeRecord {
    const actor = this.actorOf(scope), provenance = item.provenance;
    const kept = new Set((Array.isArray(existing?.values.tasks) ? existing.values.tasks : []).filter(id => typeof id === "string"));
    const all: Record<string, BackOfficeValue> = {
      name: item.title, description: item.description.slice(0, TEXT_MAX), kind: LABELS.kind[item.kind], status: LABELS.status[item.status],
      start: item.start, end: item.end, day: startDay(item), timeZone: item.timeZone, verified: item.verified,
      assignee: item.assigneeUserId ? this.memberContact(scope, item.assigneeUserId) : null,
      project: this.placeIn(scope, item.id, item.projectId),
      // Only links to tasks of the directory: a relation holds nothing else.
      tasks: item.taskIds.filter(id => kept.has(id) || (this.records.raw(scope, id)?.objectId === "tasks" && !this.records.raw(scope, id)?.archivedAt)),
      reminders: item.reminders.map(String), attachmentPaths: item.attachmentPaths.join("\n") || null,
      provenance: LABELS.provenance[provenance.kind], provenanceSource: provenance.kind === "calculated" ? null : provenance.source || null,
      overrideReason: provenance.kind === "manual" ? provenance.reason || null : null,
      calculation: provenance.kind === "calculated" ? JSON.stringify(provenance.calculation) : null,
      uid: item.uid, ...this.icalValues(scope, item, existing), ...more,
    };
    const values = existing ? Object.fromEntries(Object.entries(all).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(existing.values[key] ?? null))) : all;
    const archived = Boolean(item.deletedAt);
    const next = { id: item.id, objectId: OBJECT, ownerId: existing?.ownerId ?? actor.userId, values: { ...existing?.values, ...values } };
    const object = scope === "local" ? undefined : builtInBackOfficeObject(this.records.model(scope), OBJECT);
    const project = text(next.values.project);
    const assigneeOf = (record: Pick<BackOfficeRecord, "values">) => {
      const contact = text(record.values.assignee);
      return contact ? timeMemberUserId(scope, this.records.raw(scope, contact)) ?? null : null;
    };
    // The project's "share calendar" switch decides; unknown here, the firm's copy does.
    const shared = project ? this.tasks.projectShared(project, "calendar") ?? (existing?.values.project === project && existing?.sharing?.follows === true) : false;
    const sharing = object && backOfficeContentSharing(object, next, shared, assigneeOf(next), existing ? { record: existing, assigneeUserId: assigneeOf(existing) } : undefined);
    const saved = this.records.saveRecord(scope, actor, {
      id: item.id, objectId: OBJECT, revision: existing?.revision ?? 0, values, ...(existing ? {} : { create: true }),
      ...(archived !== Boolean(existing?.archivedAt) ? { archived } : {}),
    }, undefined, undefined, { now: item.updatedAt, createdAt: item.createdAt, ...(sharing ? { sharing } : {}) });
    this.db.run("INSERT INTO calendar_sessions (item_id, session_ids) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET session_ids = excluded.session_ids",
      [item.id, JSON.stringify(item.sessionIds)]);
    return saved;
  }
  private write(item: CalendarItem, expected?: number, links?: LinkChanges, more: Values = {}): CalendarItem {
    CalendarItemSchema.parse(item);
    this.transaction(() => {
      const at = this.at(item.id), current = this.find(item.id);
      if (expected !== undefined && current?.revision !== expected) throw new ApiError(409, "calendar_conflict", "This deadline changed. Review the current entry before saving.", { current });
      if ((at && !current) || (current && (current.uid !== item.uid || current.projectId !== item.projectId))) throw new ApiError(409, "calendar_identity", "Calendar identity cannot change.");
      if (at && this.mine(at.scope, item.id)) throw new ApiError(409, "calendar_conflict", "This entry was changed here and at your firm. Choose which version to keep first.", { current });
      const scope = at?.scope ?? this.scope;
      const linked = links ? taskLinkValues(this.records, scope, this.actorOf(scope), at?.record.values ?? {}, links.add, links.remove, true, OBJECT) : {};
      this.save(scope, item, at?.record ?? null, { ...more, ...linked });
      this.db.run("DELETE FROM calendar_reminders WHERE delivered = 0 AND json_extract(data, '$.itemId') = ?", [item.id]);
    });
    this.changed();
    this.onWrite();
    return this.get(item.projectId, item.id);
  }
  private checkedCalculation(projectId: string, calculationId: string, input: Pick<CalendarItem, "kind" | "start" | "timeZone">, reviewed = false): DeadlineCalculation {
    for (const row of this.db.all("SELECT data FROM calculation_presentations WHERE project_id = ?", [projectId])) {
      const card = CalculationPresentationSchema.parse(JSON.parse(String(row.data)));
      if (card.mode === "confirm" && !reviewed && card.state !== "saved" && card.runs.some(run => run.results.some(result => result.calculationId === calculationId))) {
        throw new ApiError(409, "calculation_review_required", "This calculation requires review in its card. Do not save it in the background.");
      }
    }
    const row = this.db.get("SELECT data FROM deadline_calculations WHERE id = ? AND project_id = ?", [calculationId, projectId]);
    if (!row) throw new ApiError(404, "calculation_not_found", "Calculate this deadline with its installed skill first.");
    const calculation = DeadlineCalculationSchema.parse(JSON.parse(String(row.data)));
    if (input.kind !== "deadline" || input.start !== calculation.deadlineDay || input.timeZone !== calculation.timeZone) throw new ApiError(400, "calculation_mismatch", "The entered deadline must match the calculation receipt.");
    return calculation;
  }
  /** `review.transaction` is no longer needed: a write inside another joins it. */
  /** `links`: "Link records" of the form, into the entry's link fields. */
  create(projectId: string, raw: unknown, calculationId?: string, review?: { id: string; transaction: boolean }, id: string = randomUUID(), links?: LinkChanges): CalendarItem {
    const input = CalendarCreateSchema.parse(raw), now = new Date().toISOString();
    if (this.at(id)) {
      const item = this.find(id);
      if (item && !item.deletedAt && item.projectId === projectId && item.revision === 1 && item.title === input.title && item.start === input.start && item.kind === input.kind && item.timeZone === input.timeZone) return item;
      throw new ApiError(409,"calendar_identity","This calendar entry already exists.");
    }
    const calculation = calculationId ? this.checkedCalculation(projectId, calculationId, input, !!review) : null;
    const item: CalendarItem = { ...input, id, uid: `${id}@legalwork`, projectId, end: input.end ?? null,
      status: "active", verified: !!review, provenance: calculation ? { kind: "calculated", calculation } : { kind: "manual", source: input.source, reason: input.reason },
      revision: 1, createdAt: now, updatedAt: now, deletedAt: null, ical: "" };
    this.validateDates(item); item.ical = itemCalendar(item); return this.write(item, undefined, links);
  }
  /** `links`: "Link records" of the form; alone, they go whatever the entry's revision. `more`: fields no entry holds (its links, the firm's own). */
  patch(projectId: string, id: string, raw: unknown, links?: LinkChanges, more: Values = {}): CalendarItem {
    const { revision, source, reason, calculationId, ...patch } = CalendarPatchSchema.parse(raw), current = this.get(projectId, id);
    if (current.deletedAt) throw new ApiError(410, "calendar_deleted", "Restore this entry before editing it.");
    if (links && !Object.keys(patch).length && calculationId === undefined && source === undefined && reason === undefined)
      return this.write({ ...current, revision: current.revision + 1, updatedAt: new Date().toISOString() }, undefined, links, more);
    const item = { ...current, ...patch, revision: current.revision + 1, updatedAt: new Date().toISOString() };
    if (calculationId) {
      item.provenance = { kind: "calculated", calculation: this.checkedCalculation(projectId, calculationId, item) };
      item.verified = false;
    } else if (patch.start !== undefined || patch.timeZone !== undefined || source !== undefined || reason !== undefined) {
      if (current.provenance.kind === "calculated" && !reason?.trim()) throw new ApiError(400, "override_reason_required", "Record why the calculated deadline is being overridden.");
      item.provenance = { kind: "manual", source: source ?? (current.provenance.kind === "manual" ? current.provenance.source : ""), reason: reason ?? "" };
      item.verified = false;
    }
    const changed = new Set(Object.keys(patch));
    if (calculationId || (current.provenance.kind === "calculated" && item.provenance.kind === "manual")) changed.add("reminders");
    this.validateDates(item); item.ical = updateCalendar(item, changed); return this.write(item, revision, links, more);
  }
  /** Link the entry to these records and unlink it from those (its link fields), whatever its revision. */
  linkRecords(id: string, add: string[], remove: string[]): CalendarItem {
    const item = this.find(id);
    if (!item || item.deletedAt) throw new ApiError(404, "native_link_missing", "This deadline is unavailable.");
    return this.patch(item.projectId, id, { revision: item.revision }, { add, remove });
  }
  /**
   * A calendar entry record written in Back Office (its record routes, the agent's Back Office
   * save) as the Calendar writes one: through `patch` and `remove`, so its iCal, day, reminders
   * and sharing stay right. What only the Calendar writes is refused, and so is a new entry.
   */
  saveRecord(input: { id: string; create?: boolean; revision: number; values: Values; expectedValues?: Values; archived?: boolean }): BackOfficeRecord {
    if (input.create) throw new ApiError(400, "back_office_calendar_record", "Create deadlines and events in a project's Calendar.");
    const fields = builtInBackOfficeObject(this.records.model(this.scope), OBJECT)?.fields ?? [];
    const refused = Object.keys(input.values).filter(key => BACK_OFFICE_CALENDAR_SCREEN_FIELDS.includes(key));
    if (refused.length)
      throw new ApiError(400, "back_office_calendar_record", `${refused.map(key => fields.find(field => field.id === key)?.label ?? key).join(", ")}: written by the Calendar, not changed here.`);
    const id = input.id.toLowerCase(), at = this.at(id), current = this.find(id);
    if (at?.scope !== this.scope || !current) throw new ApiError(404, "back_office_record", "The record is unavailable.");
    // A change based on an older revision goes when the fields it changes are still as it saw them.
    const same = (a: BackOfficeValue | undefined, b: BackOfficeValue | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const expected = input.expectedValues;
    if (input.revision !== at.record.revision && !(input.revision > 0 && input.revision < at.record.revision &&
        (expected ? Object.keys(input.values).every(key => Object.hasOwn(expected, key) && same(expected[key], at.record.values[key])) : !Object.keys(input.values).length)))
      throw new ApiError(409, "back_office_conflict", "This edit conflicts with a newer change.");
    const patch: Record<string, unknown> = {}, more: Values = {};
    for (const [key, value] of Object.entries(input.values)) {
      if (!Object.hasOwn(PATCHED, key)) more[key] = value;
      else if (key === "reminders" || key === "tasks") patch[PATCHED[key]] = Array.isArray(value) ? key === "reminders" ? value.map(Number) : value : [];
      else if (key === "assignee") {
        const contact = text(value), userId = contact ? timeMemberUserId(this.scope, this.records.raw(this.scope, contact)) : null;
        if (contact && !userId) throw new ApiError(400, "task_assignee", "Choose a member of your firm as the assignee.");
        patch.assigneeUserId = userId ?? null;
      } else patch[PATCHED[key]] = key === "description" ? value ?? "" : key === "status" ? unlabel("status", value) : value;
    }
    if (current.provenance.kind === "calculated" && (patch.start !== undefined || patch.timeZone !== undefined))
      throw new ApiError(400, "back_office_calendar_record", "A calculated deadline's date is changed in the Calendar, with the reason for the change.");
    const { projectId } = current;
    this.transaction(() => {
      if (input.archived === false && current.deletedAt) this.remove(projectId, id, current.revision, true);
      if (Object.keys(patch).length || Object.keys(more).length) this.patch(projectId, id, { ...patch, revision: this.get(projectId, id).revision }, undefined, more);
      if (input.archived === true && !current.deletedAt) this.remove(projectId, id, this.get(projectId, id).revision);
    });
    return this.records.raw(this.scope, id) ?? at.record;
  }
  remove(projectId: string, id: string, revision: number, restore = false) {
    const current = this.get(projectId, id), now = new Date().toISOString();
    return this.write({ ...current, deletedAt: restore ? null : now, updatedAt: now, revision: current.revision + 1 }, revision);
  }
  /** Newest first: the entry's revisions as records (signed history), then those from before it became one. */
  history(projectId: string, id: string) {
    this.get(projectId, id);
    const at = this.at(id), journal = this.records.journal;
    let recorded: BackOfficeRecord[] = [];
    if (at) {
      journal.storage.acquire();
      try {
        this.db.exec("BEGIN");
        try {
          journal.verify();
          recorded = journal.evidence(at.scope).entries.filter(entry => entry.payload.entityId === id).reverse()
            .flatMap(entry => BackOfficeRecordSchema.safeParse(entry.payload.after).data ?? []);
          // Since step 10 a calendar entry keeps plain versions after its signed entries (docs/back-office.md, "Version history").
          recorded = [...this.records.versions(at.scope, id).reverse().flatMap(version => BackOfficeRecordSchema.safeParse(version.data).data ?? []), ...recorded];
          this.db.exec("COMMIT");
        } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      } finally { journal.storage.release(); }
    }
    const items = recorded.flatMap(record => at && record.objectId === OBJECT ? this.itemOf(at.scope, record, projectId) ?? [] : []);
    return [...items, ...this.db.all("SELECT data FROM calendar_history WHERE item_id = ? ORDER BY revision DESC", [id]).map(row => CalendarItemSchema.parse(JSON.parse(String(row.data))))];
  }
  recordCalculation(projectId: string, result: Omit<DeadlineResult, "input"> & { input: Record<string, unknown> }, codeHash: string): DeadlineCalculation {
    const receipt = DeadlineCalculationSchema.parse({ ...result, id: randomUUID(), inputHash: hash(JSON.stringify(result.input)), codeHash, createdAt: new Date().toISOString() });
    this.db.run("INSERT INTO deadline_calculations (id, project_id, data) VALUES (?, ?, ?)", [receipt.id, projectId, JSON.stringify(receipt)]); return receipt;
  }
  calculation(projectId: string, id: string) {
    const row = this.db.get("SELECT data FROM deadline_calculations WHERE id = ? AND project_id = ?", [id, projectId]);
    if (!row) throw new ApiError(404, "calculation_not_found", "Calculation not found in this project.");
    return DeadlineCalculationSchema.parse(JSON.parse(String(row.data)));
  }
  recordRun(projectId: string, run: CalculationRun) {
    CalculationRunSchema.parse(run);
    this.db.run("INSERT INTO calculation_runs (id, project_id, data) VALUES (?, ?, ?)", [run.id, projectId, JSON.stringify(run)]);
    return run;
  }
  run(projectId: string, id: string) {
    const row = this.db.get("SELECT data FROM calculation_runs WHERE id = ? AND project_id = ?", [id, projectId]);
    if (!row) throw new ApiError(404, "calculation_not_found", "Calculation not found in this project.");
    return CalculationRunSchema.parse(JSON.parse(String(row.data)));
  }
  recordPresentation(card: CalculationPresentation, supersedes?: string) {
    CalculationPresentationSchema.parse(card);
    return this.transaction(() => {
      if (supersedes) {
        const old = this.presentation(card.workspaceId, supersedes);
        if (old.sessionId !== card.sessionId || old.state === "saved") throw new ApiError(409, "calculation_review_closed", "Only an unsaved card in this conversation can be replaced.");
        old.state = "rejected";
        this.db.run("UPDATE calculation_presentations SET data = ? WHERE id = ?", [JSON.stringify(old), old.id]);
      }
      this.db.run("INSERT INTO calculation_presentations (id, project_id, data) VALUES (?, ?, ?)", [card.id, card.workspaceId, JSON.stringify(card)]);
      return card;
    });
  }

  presentation(projectId: string, id: string) {
    const row = this.db.get("SELECT data FROM calculation_presentations WHERE id = ? AND project_id = ?", [id, projectId]);
    if (!row) throw new ApiError(404, "calculation_not_found", "Calculation card not found in this project.");
    return CalculationPresentationSchema.parse(JSON.parse(String(row.data)));
  }
  decidePresentation(projectId: string, id: string, action: "save" | "reject" | "acknowledge") {
    return this.transaction(() => {
      const card = this.presentation(projectId, id);
      if (["saved", "acknowledged", "rejected"].includes(card.state)) {
        const expected = action === "save" ? "saved" : action === "reject" ? "rejected" : "acknowledged";
        if (card.state !== expected) throw new ApiError(409, "calculation_review_closed", "This review is closed. Present a new calculation after corrections.");
        return card;
      }
      if (action === "save") {
        if (card.runs.some(run => run.status !== "calculated") || !card.runs.some(run => run.results.length)) throw new ApiError(409, "calculation_no_date", "Missing information cannot be saved as a deadline.");
        card.itemIds = card.runs.flatMap(run => run.results.map(result => this.create(projectId, {
          kind: "deadline", title: card.runs.length === 1 && run.results.length === 1 ? card.title : result.title,
          start: result.date, timeZone: result.timeZone, description: card.selection.slice(0, TEXT_MAX),
          attachmentPaths: [...new Set(card.sources.map(source => source.path))], sessionIds: card.sessionId ? [card.sessionId] : [],
        }, result.calculationId, { id, transaction: false }).id));
        card.state = "saved";
      } else card.state = action === "reject" ? "rejected" : "acknowledged";
      this.db.run("UPDATE calculation_presentations SET data = ? WHERE id = ? AND project_id = ?", [JSON.stringify(card), id, projectId]);
      return card;
    });
  }
  import(projectId: string, text: string, source: string, expected: Record<string, number> = {}, zone = "Europe/Berlin"): CalendarItem[] {
    const root = parseCalendar(text), grouped = new Map<string, ICAL.Component[]>();
    if (!zoneValid(zone)) throw new ApiError(400, "invalid_timezone", "Choose a valid time zone for floating calendar dates.");
    for (const c of root.getAllSubcomponents()) {
      if (c.name === "vtimezone") continue;
      const uid = String(c.getFirstPropertyValue("uid")); grouped.set(uid, [...(grouped.get(uid) ?? []), c]);
    }
    const zoneBytes = root.getAllSubcomponents("vtimezone").reduce((size, zone) => size + Buffer.byteLength(zone.toString()), 0);
    if (zoneBytes * grouped.size + Buffer.byteLength(text) > 8_000_000) throw new ApiError(413, "calendar_too_large", "The time-zone definitions make this import too large. Split the calendar into smaller imports.");
    const existing = this.list(projectId, true);
    const prepared = [...grouped].map(([uid, entries]) => {
      const masters = entries.filter(c => !c.hasProperty("recurrence-id"));
      if (masters.length !== 1 || new Set(entries.map(c => c.name)).size !== 1) throw new ApiError(400, "invalid_icalendar", "Each UID needs one master of a single component type.");
      const master = masters[0], previous = existing.find(item => item.uid === uid);
      if (previous && expected[uid] !== previous.revision) throw new ApiError(409, "calendar_conflict", "Provide the current revision to replace an imported series.", { current: previous });
      const calendar = emptyCalendar();
      for (const p of root.getAllProperties()) if (!["version", "prodid"].includes(p.name)) calendar.addProperty(new ICAL.Property(p.toJSON()));
      for (const c of [...root.getAllSubcomponents("vtimezone"), ...entries]) calendar.addSubcomponent(ICAL.Component.fromString(c.toString()));
      const start = master.name === "vtodo" ? master.getFirstPropertyValue("due") ?? master.getFirstPropertyValue("dtstart") : master.getFirstPropertyValue("dtstart");
      const end = master.name === "vtodo" ? null : master.getFirstPropertyValue("dtend");
      const now = new Date().toISOString(), status = master.getFirstPropertyValue("status"), localStatus = master.getFirstPropertyValue("x-legalwork-status");
      const localKind = master.getFirstPropertyValue("x-legalwork-kind");
      const item: CalendarItem = { id: previous?.id ?? randomUUID(), uid, projectId,
        kind: localKind === "deadline" ? "deadline" : master.name === "vtodo" ? "deadline" : master.name === "vjournal" ? "journal" : master.name === "vfreebusy" ? "freebusy" : "event",
        // The whole description stays in the iCal; the entry's field holds what a record value can.
        title: String(master.getFirstPropertyValue("summary") ?? "Calendar entry"), description: String(master.getFirstPropertyValue("description") ?? "").slice(0, TEXT_MAX),
        start: start instanceof ICAL.Time ? start.toString() : null, end: end instanceof ICAL.Time ? end.toString() : null,
        timeZone: zone, status: localStatus === "cancelled" || status === "CANCELLED" ? "cancelled" : localStatus === "completed" || status === "COMPLETED" ? "completed" : "active", verified: false,
        attachmentPaths: (previous?.attachmentPaths ?? []).filter(path => calendarAttachmentPaths(master).includes(path)), sessionIds: previous?.sessionIds ?? [],
        assigneeUserId: previous?.assigneeUserId ?? null, taskIds: previous?.taskIds ?? [], reminders: [], provenance: { kind: "imported", source },
        ical: serializeCalendar(calendar), revision: (previous?.revision ?? 0) + 1, createdAt: previous?.createdAt ?? now, updatedAt: now, deletedAt: null };
      return { item, expected: previous?.revision };
    });
    // Validate the complete document before modifying any existing series.
    for (const { item } of prepared) CalendarItemSchema.parse(item);
    return prepared.map(({ item, expected: revision }) => this.write(item, revision));
  }
  private validateDates(item: CalendarItem) {
    if (!zoneValid(item.timeZone)) throw new ApiError(400, "invalid_timezone", "Choose a valid IANA time zone.");
    if (item.start && item.end && (item.start.length === 10) !== (item.end.length === 10)) throw new ApiError(400, "calendar_date_type", "Start and end must use the same date type.");
    if (item.start) zonedInstant(item.start, item.timeZone);
    if (item.end && item.start && zonedInstant(item.end, item.timeZone) <= zonedInstant(item.start, item.timeZone)) throw new ApiError(400, "calendar_end", "The exclusive end must follow the start.");
  }

  // --- Conflicts: changed here and at the firm --------------------------------

  /** The firm's versions of the project's entries in conflict (the entries themselves show this computer's). */
  conflicts(projectId: string) {
    return this.db.all("SELECT item_id, scope FROM calendar_record_conflicts").flatMap(row => {
      const at = this.at(String(row.item_id));
      return at && at.scope === row.scope && this.workspaceOf(at.record) === projectId ? this.itemOf(at.scope, at.record, projectId) ?? [] : [];
    });
  }
  resolve(projectId: string, id: string, revision: number, keep: "mine" | "theirs") {
    const current = this.get(projectId, id), at = this.at(id), mine = at && this.mine(at.scope, id);
    if (!at || !mine || current.revision !== revision) throw new ApiError(409, "calendar_conflict", "Reload the conflicting deadline before choosing a revision.");
    this.transaction(() => {
      this.db.run("DELETE FROM calendar_record_conflicts WHERE item_id = ?", [id]);
      // Mine goes on top of the firm's version, as one edit.
      if (keep === "mine") this.save(at.scope, { ...mine, revision: at.record.revision + 1, updatedAt: new Date().toISOString() }, at.record);
    });
    this.changed();
    this.onWrite();
    return this.get(projectId, id);
  }
  /**
   * After a record round: a change the firm refused because its entry changed
   * there meanwhile becomes a conflict to decide (the firm's version stays the
   * record, this computer's waits beside it) and leaves the queue. A refusal
   * of another kind stays in the queue with its error.
   */
  noteRefusals(): number {
    if (this.scope === "local") return 0;
    const changes = this.db.all("SELECT data, error FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.objectId') = ? ORDER BY seq", [this.scope, OBJECT])
      .flatMap(row => {
        const change = BackOfficeChangeSchema.parse(JSON.parse(String(row.data)));
        return change.kind === "record" ? [{ change, draft: BackOfficeRecordSchema.parse(change.data), refused: row.error !== null }] : [];
      });
    let noted = 0;
    for (const { change, draft, refused } of changes) {
      const firm = this.records.raw(this.scope, draft.id), projectId = this.workspaceOf(draft);
      if (!refused || !firm || firm.revision <= change.baseRevision || !projectId) continue;
      // The latest queued version of the entry is this computer's.
      const latest = changes.filter(entry => entry.draft.id === draft.id).at(-1)?.draft ?? draft;
      // The queue holds only what changed; the version kept when it was saved here is the whole entry.
      const saved = this.records.versions(this.scope, draft.id).flatMap(version => BackOfficeRecordSchema.safeParse(version.data).data ?? []).filter(record => record.updatedAt === latest.updatedAt).at(-1);
      const mine = this.itemOf(this.scope, saved ?? { ...latest, values: { ...firm.values, ...latest.values } }, projectId), theirs = this.itemOf(this.scope, firm, projectId);
      this.transaction(() => {
        if (mine && (!theirs || content(mine) !== content(theirs)))
          this.db.run("INSERT OR REPLACE INTO calendar_record_conflicts (item_id, scope, mine) VALUES (?, ?, ?)", [draft.id, this.scope, JSON.stringify(mine)]);
        this.db.run("DELETE FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.id') = ?", [this.scope, draft.id]);
      });
      noted += 1;
    }
    return noted;
  }

  // --- The firm's directory (calendar/records.ts runs these after a record sync) ---

  /** This computer's own entries go into the firm's directory: same ids, each once its project's record is there. */
  adoptLocal(): number {
    // Only LegalWork's own calendar entries: never a user's type under its id (its move to a new id failed).
    // Without a model of its own this computer has no such type, and reading one would make it.
    if (this.scope === "local" || (this.db.get("SELECT 1 FROM bo_models WHERE scope = 'local'") && !builtInBackOfficeObject(this.records.model("local"), OBJECT))) return 0;
    const ids = this.db.all(`SELECT r.id FROM bo_records r WHERE r.scope = 'local' AND r.object_id = ?
      AND NOT EXISTS (SELECT 1 FROM calendar_kept_local k WHERE k.item_id = r.id) AND NOT EXISTS (SELECT 1 FROM calendar_firm_copies c WHERE c.item_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM bo_erasures e WHERE e.id = r.id) AND NOT EXISTS (SELECT 1 FROM bo_records f WHERE f.scope = ? AND f.id = r.id) ORDER BY json_extract(r.data, '$.createdAt'), r.id`, [OBJECT, this.scope]);
    let moved = 0;
    for (const row of ids) {
      const local = this.records.raw("local", String(row.id));
      if (local && this.moveIntoFirm(local)) moved += 1;
    }
    return moved;
  }
  /** A `local` entry becomes a new record of the firm's directory, same id, once its project's record is there. */
  private moveIntoFirm(local: BackOfficeRecord): boolean {
    // Nothing of an erased entry moves between directories.
    if (this.records.erasedAnywhere(local.id)) return false;
    const projectId = this.workspaceOf(local), recordId = projectId && this.tasks.recordOfWorkspace(projectId);
    if (!projectId || !recordId || this.records.raw(this.scope, recordId)?.objectId !== "projects") return false;
    const item = this.itemOf("local", local, projectId);
    if (!item) return false;
    this.transaction(() => {
      this.save(this.scope, item, null);
      this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [local.id]);
      this.db.run("DELETE FROM calendar_firm_copies WHERE item_id = ?", [local.id]);
    });
    return true;
  }
  /**
   * The firm's directory is the calendar's again: its entries kept here wait
   * for their records. When one has arrived, a copy changed here goes on top
   * as one edit when the firm's is as it was when taken, and becomes a conflict
   * to decide when both changed and differ; the copy here goes either way. One never sent is created at the firm. After a whole read
   * (`complete`) without its record, an unchanged copy is forgotten and a
   * changed one stays here as this computer's.
   */
  rejoinHeld(complete: boolean): number {
    if (this.scope === "local") return 0;
    let done = 0;
    for (const row of this.db.all("SELECT * FROM calendar_firm_copies WHERE org_id = ?", [this.scope])) {
      const id = String(row.item_id), local = this.records.raw("local", id);
      if (local?.objectId !== OBJECT) {
        this.db.run("DELETE FROM calendar_firm_copies WHERE item_id = ?", [id]);
        continue;
      }
      // Erased meanwhile (by its owner, on any computer): the copy kept here goes.
      if (this.records.isErased(this.scope, id) || this.records.isErased("local", id)) {
        this.transaction(() => {
          this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
          this.forgetErased(id, this.scope);
        });
        done += 1;
        continue;
      }
      const changed = Number(row.taken_revision) < 0 || local.revision > Number(row.taken_revision);
      const firm = this.records.raw(this.scope, id), projectId = this.workspaceOf(local);
      if (firm?.objectId === OBJECT) {
        const mine = changed && projectId ? this.itemOf("local", local, projectId) : null, theirs = mine && projectId ? this.itemOf(this.scope, firm, projectId) : null;
        this.transaction(() => {
          if (mine && firm.revision === Number(row.firm_revision)) this.save(this.scope, { ...mine, revision: firm.revision + 1 }, firm);
          else if (mine && (!theirs || content(mine) !== content(theirs)))
            this.db.run("INSERT OR REPLACE INTO calendar_record_conflicts (item_id, scope, mine) VALUES (?, ?, ?)", [id, this.scope, JSON.stringify(mine)]);
          this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
          this.db.run("DELETE FROM calendar_firm_copies WHERE item_id = ?", [id]);
        });
        done += 1;
      } else if (row.firm_revision === null) {
        if (this.moveIntoFirm(local)) done += 1;
      } else if (complete) {
        this.transaction(() => {
          if (changed) this.db.run("INSERT OR IGNORE INTO calendar_kept_local (item_id) VALUES (?)", [id]);
          else this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
          this.db.run("DELETE FROM calendar_firm_copies WHERE item_id = ?", [id]);
        });
        done += 1;
      }
    }
    if (done) this.changed();
    return done;
  }
  /**
   * The record store drops its copy of a firm's directory because sync is no
   * longer allowed (BackOfficeStore.beforeSuspend): every entry in it, as this
   * computer has it (its queued changes, in conflict its own version), stays
   * as an entry of this computer, remembered as the firm's. Runs inside the
   * store's transaction.
   */
  keepFirmCopy(scope: string): number {
    const records = this.db.all("SELECT data FROM bo_records WHERE scope = ? AND object_id = ?", [scope, OBJECT]).map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))));
    const previous = this.directory;
    let kept = 0;
    this.directory = { scope, actor: this.records.currentCachedActor(scope) ?? previous.actor };
    try {
      this.transaction(() => {
        for (const record of records) {
          const projectId = this.workspaceOf(record);
          if (this.records.raw("local", record.id) || !projectId || this.records.erasedAnywhere(record.id)) continue;
          const mine = this.mine(scope, record.id), item = mine ?? this.itemOf(scope, record, projectId);
          if (!item) continue;
          const queued = this.db.all("SELECT json_extract(data, '$.baseRevision') AS base FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.id') = ? ORDER BY seq", [scope, record.id]);
          const saved = this.save("local", { ...item, revision: 1 }, null);
          this.db.run("INSERT OR REPLACE INTO calendar_firm_copies (item_id, org_id, firm_revision, taken_revision) VALUES (?, ?, ?, ?)",
            [record.id, scope, queued.length && Number(queued[0]?.base) === 0 ? null : record.revision, queued.length || mine ? -1 : saved.revision]);
          kept += 1;
        }
        // What was queued for them, and what was in conflict, is in the kept copies now.
        this.db.run("DELETE FROM bo_outbox WHERE scope = ? AND json_extract(data, '$.kind') = 'record' AND json_extract(data, '$.data.objectId') = ?", [scope, OBJECT]);
        this.db.run("DELETE FROM calendar_record_conflicts WHERE scope = ?", [scope]);
      });
    } finally {
      this.directory = previous;
    }
    return kept;
  }

  /** A firm's project stays here as this computer's own: its entries do too, as this computer's (the firm keeps its copies). */
  keepAsOwn(projectId: string): void {
    const items = this.list(projectId, true);
    this.transaction(() => {
      for (const item of items) {
        if (this.records.raw("local", item.id)) continue;
        this.save("local", item, null);
        this.db.run("INSERT OR IGNORE INTO calendar_kept_local (item_id) VALUES (?)", [item.id]);
      }
    });
    this.changed();
  }

  // --- The old calendar tables (read, never written) ---------------------------

  /**
   * Once per entry: its deadline links of the old link table (native_directory_links) go into
   * its link fields. In a firm's directory only the links made here and not sent yet (the firm
   * carries over its own); a link to a record of a type without a link field stays behind.
   */
  migrateLinks(): number {
    const scope = this.scope, principal = this.records.connectedPrincipalKey();
    const own = scope === "local" ? "l.account = 'local' AND (l.stamp IS NULL OR l.stamp = ? OR l.stamp = ?)" : "l.account = ? AND l.stamp IS NOT NULL";
    const rows = this.db.all(
      `SELECT l.sourceId, l.recordId, l.present FROM native_directory_links l JOIN bo_records r ON r.scope = ? AND r.id = l.sourceId AND r.object_id = ?
       WHERE l.kind = 'deadline' AND ${own} AND NOT EXISTS (SELECT 1 FROM calendar_link_migration m WHERE m.scope = ? AND m.item_id = l.sourceId)`,
      [scope, OBJECT, ...(scope === "local" ? [principal, principal && `shared:${principal}`] : [principal]), scope],
    );
    const byEntry = new Map<string, LinkChanges>();
    for (const row of rows) {
      const links = byEntry.get(String(row.sourceId)) ?? { add: [], remove: [] };
      (row.present === 1 ? links.add : links.remove).push(String(row.recordId));
      byEntry.set(String(row.sourceId), links);
    }
    let moved = 0;
    for (const [id, links] of byEntry) {
      const record = this.records.raw(scope, id), item = this.find(id);
      // Its iCal file is not here yet, or the member chooses between two versions first: a later run.
      if (!record || !item || this.mine(scope, id)) continue;
      this.transaction(() => {
        const values = taskLinkValues(this.records, scope, this.actorOf(scope), record.values, links.add, links.remove, false, OBJECT);
        try {
          if (Object.keys(values).length) this.save(scope, { ...item, updatedAt: new Date().toISOString() }, record, values);
        } catch (error) {
          // An entry this member may only view keeps its links where they were.
          if (!(error instanceof ApiError && error.status === 403)) throw error;
        }
        this.db.run("INSERT OR IGNORE INTO calendar_link_migration (scope, item_id) VALUES (?, ?)", [scope, id]);
      });
      moved += 1;
    }
    if (moved) this.changed();
    return moved;
  }

  /**
   * Every entry of the old tables becomes a record of this computer's own
   * directory, once (guarded per entry, so an interrupted run goes on where it
   * stopped and another does nothing). An entry of a project shared with a
   * firm is remembered as that firm's and goes there by the rejoin: the firm's
   * copy stands unless it was changed here (then the member chooses), one never
   * sent is created there.
   */
  private migrateOld(): number {
    const rows = this.db.all(`SELECT i.id, i.data, i.remote_revision, i.dirty, c.item_id AS conflict, l.org_id FROM calendar_items i
      LEFT JOIN calendar_conflicts c ON c.item_id = i.id LEFT JOIN project_links l ON l.workspace_id = i.project_id
      WHERE NOT EXISTS (SELECT 1 FROM calendar_record_migration m WHERE m.item_id = i.id) ORDER BY i.rowid`);
    const previous = this.directory;
    this.directory = LOCAL_TASK_DIRECTORY;
    try {
      for (const row of rows) this.migrateRow(row);
    } finally {
      this.directory = previous;
    }
    return rows.length;
  }
  private migrateRow(row: Row) {
    const item = CalendarItemSchema.parse(JSON.parse(String(row.data)));
    this.transaction(() => {
      const existing = this.records.raw("local", item.id);
      const saved = existing ?? this.save("local", { ...item, description: item.description.slice(0, TEXT_MAX) }, null);
      const remote = Number(row.remote_revision);
      if (typeof row.org_id === "string")
        this.db.run("INSERT OR IGNORE INTO calendar_firm_copies (item_id, org_id, firm_revision, taken_revision) VALUES (?, ?, ?, ?)",
          // Sent: 0, as no record revision is, so a firm's copy that differs from a change made here is always the member's choice.
          [item.id, row.org_id, remote > 0 ? 0 : null, row.dirty === 1 || row.conflict !== null ? -1 : saved.revision]);
      this.db.run("INSERT OR REPLACE INTO calendar_record_migration (item_id, state) VALUES (?, 'done')", [item.id]);
    });
  }

  // --- Feeds, subscriptions, reminders -----------------------------------------

  createFeed(projectId: string | null) {
    const token = `${randomUUID()}${randomUUID()}`;
    this.db.run("INSERT INTO calendar_feeds (hash, project_id, created_at) VALUES (?, ?, ?)", [hash(token), projectId, new Date().toISOString()]); return token;
  }
  feed(token: string): { projectId: string | null } | null {
    const row = this.db.get("SELECT project_id FROM calendar_feeds WHERE hash = ?", [hash(token)]);
    return row ? { projectId: row.project_id === null ? null : String(row.project_id) } : null;
  }
  revokeFeed(token: string) { this.db.run("DELETE FROM calendar_feeds WHERE hash = ?", [hash(token)]); }
  subscriptions(account: string) {
    return this.db.all("SELECT scope, token, content_hash FROM calendar_subscriptions WHERE account = ?", [account]).map(row => ({
      workspaceId: String(row.scope) || null, token: String(row.token), contentHash: row.content_hash === null ? null : String(row.content_hash),
    }));
  }
  saveSubscription(account: string, workspaceId: string | null, token: string, contentHash: string) {
    this.db.run(`INSERT INTO calendar_subscriptions (account, scope, token, content_hash) VALUES (?, ?, ?, ?)
      ON CONFLICT(account, scope) DO UPDATE SET token = excluded.token, content_hash = excluded.content_hash`, [account, workspaceId ?? "", token, contentHash]);
  }
  removeSubscription(account: string, workspaceId: string | null) {
    this.db.run("DELETE FROM calendar_subscriptions WHERE account = ? AND scope = ?", [account, workspaceId ?? ""]);
  }
  enqueueReminder(key: string, data: unknown) { this.enqueueReminders([{ key, data }]); }
  /** An erased entry (docs/back-office.md, "Erase"): what this computer keeps beside its record goes, its rows of the old calendar tables too. */
  forgetErased(id: string, scope = "local") {
    // Erased at the firm: a copy of it kept here goes too.
    if (scope !== "local" && this.db.get("SELECT 1 FROM calendar_firm_copies WHERE item_id = ? AND org_id = ?", [id, scope])) this.db.run("DELETE FROM bo_records WHERE scope = 'local' AND id = ?", [id]);
    // The rows beside an entry know its id only: another directory's record under that id keeps them.
    if (this.db.get(`SELECT 1 FROM bo_records r WHERE r.id = ?1 AND r.scope <> ?2 AND NOT EXISTS (SELECT 1 FROM bo_erasures e WHERE e.scope = r.scope AND e.id = r.id)
        AND NOT (r.scope = 'local' AND EXISTS (SELECT 1 FROM calendar_firm_copies c WHERE c.item_id = r.id AND c.org_id = ?2))`, [id, scope])) return;
    for (const table of ["calendar_history", "calendar_conflicts", "calendar_projects", "calendar_sessions", "calendar_firm_copies", "calendar_record_conflicts", "calendar_kept_local"])
      this.db.run(`DELETE FROM ${table} WHERE item_id = ?`, [id]);
    this.db.run("DELETE FROM calendar_items WHERE id = ?", [id]);
    this.db.run("DELETE FROM calendar_reminders WHERE json_extract(data, '$.itemId') = ?", [id]);
    // Nor in memory: its iCal and its parsed entry.
    for (const key of this.icals.keys()) if (key.startsWith(`${id}:`)) this.icals.delete(key);
    for (const [key, parsed] of this.parsedForReminders) if (parsed.item.id === id) this.parsedForReminders.delete(key);
  }
  /** One write for a whole claim, and none for a reminder that is already queued unchanged. */
  enqueueReminders(reminders: { key: string; data: unknown }[]) {
    if (!reminders.length) return;
    // One statement for all of them: preparing a statement per reminder cost more than writing it.
    this.db.run(`INSERT INTO calendar_reminders (key, data) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?) WHERE true
      ON CONFLICT(key) DO UPDATE SET data = excluded.data WHERE delivered = 0 AND data <> excluded.data`, [JSON.stringify(reminders.map(({ key, data }) => [key, JSON.stringify(data)]))]);
  }
  claimReminders(allowedProjects?: Set<string>, userId: string | null = null) {
    return this.transaction(() => {
      const rows = allowedProjects ? this.db.all("SELECT key, data FROM calendar_reminders WHERE delivered = 0 AND json_extract(data, '$.projectId') IN (SELECT value FROM json_each(?))", [JSON.stringify([...allowedProjects])])
        : this.db.all("SELECT key, data FROM calendar_reminders WHERE delivered = 0 LIMIT 100");
      const claimed = [];
      for (const row of rows) {
        if (claimed.length === 100) break;
        const data = z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.data)));
        if (allowedProjects) {
          if (typeof data.projectId !== "string" || !allowedProjects.has(data.projectId) || typeof data.itemId !== "string") continue;
          let item; try { item = this.get(data.projectId, data.itemId); } catch { continue; }
          if (item.deletedAt || item.status !== "active" || (item.assigneeUserId && item.assigneeUserId !== userId)) continue;
        }
        this.db.run("UPDATE calendar_reminders SET delivered = 1 WHERE key = ?", [String(row.key)]); claimed.push(data);
      }
      return claimed;
    });
  }
}
const stores = new Map<string, Promise<CalendarStore>>();
/** The machine's calendar store, in the calendar's directory (as the task store's, for calendar entries). */
export async function calendarStore(config: ServerConfig) {
  const tasks = await taskStore(config), path = runtimeDbPath(config);
  let opening = stores.get(path);
  if (!opening) {
    opening = CalendarStore.open(path, tasks).then(store => {
      store.onWrite = () => scheduleBackOfficeSync(config);
      return store;
    });
    stores.set(path, opening);
    void opening.catch(() => { if (stores.get(path) === opening) stores.delete(path); });
  }
  const store = await opening;
  store.useDirectory(taskDirectoryOf(await readEigenweltConnection(config), tasks, "calendarEntries"));
  return store;
}
