import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { calendarReminders, dataDirTaskSettings, dataDirTaskSources, intakeTasks, projectCalendars, projects } from "../db/schema.ts";
import { CalendarItemSchema, type CalendarItem } from "./schema.ts";
import { firmIsActive } from "../host/index.ts";
import { projectVisible, type ProjectCaller } from "../projects/access.ts";
import { addDays } from "./dates.ts";
import { reminderInstant } from "./reminder-dates.ts";
import { occurrences, exportCalendar, itemCalendar } from "./ical.ts";
import { visibilityPredicate } from "../tasks/wire.ts";
import { dueTaskRecords } from "../back-office/task-records.ts";
import { CALENDAR_RECORD_FIRMS, reminderCalendarRecords, visibleCalendarRecords } from "../back-office/calendar-records.ts";

export async function visibleCalendarItems(caller: ProjectCaller, projectId?: string) {
  // Once the firm's calendar entries are records, those the caller reads (calendar-records.ts).
  const records = await visibleCalendarRecords(caller, projectId);
  if (records) return records;
  const rows = await db.select({ data: projectCalendars.data, name: projects.name }).from(projectCalendars).innerJoin(projects, eq(projects.id, projectCalendars.projectId))
    .where(and(projectVisible(caller), projectId ? eq(projects.id, projectId) : undefined, sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`));
  return rows.map(row => ({ item: CalendarItemSchema.parse(row.data), name: row.name }));
}
export async function visibleCalendarExportItems(caller: ProjectCaller, projectId?: string) {
  const items = (await visibleCalendarItems(caller, projectId)).map(entry => entry.item);
  // Once the firm's tasks are records, those the caller reads (task-records.ts); a project's own when it shares its calendar.
  const records = await dueTaskRecords(caller, projectId);
  const hidden = new Set(records?.some(task => task.projectId) ? (await db.select({ id: projects.id }).from(projects).where(and(eq(projects.orgId, caller.orgId),
    inArray(projects.id, records.flatMap(task => task.projectId ?? [])), sql`NOT coalesce((${projects.scope}->>'calendar')::boolean, true)`))).map(row => row.id) : []);
  const tasks = records?.filter(task => !task.projectId || !hidden.has(task.projectId)).map(task => ({ ...task, id: task.record.id, createdAt: new Date(task.record.createdAt) })) ??
    (await db.select({ task: intakeTasks }).from(intakeTasks).leftJoin(projects, eq(projects.id, intakeTasks.projectId))
      .leftJoin(dataDirTaskSources, eq(dataDirTaskSources.endpointId, intakeTasks.endpointId)).leftJoin(dataDirTaskSettings, eq(dataDirTaskSettings.orgId, intakeTasks.orgId))
      .where(and(eq(intakeTasks.orgId, caller.orgId), visibilityPredicate({ ...caller, isAdmin: false }), projectId ? eq(projects.id, projectId) : undefined, isNull(intakeTasks.deletedAt),
        or(isNull(intakeTasks.projectId), sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`)))).map(row => row.task);
  for (const task of tasks) {
    const start = task.dueDateDay ?? task.dueDate?.toISOString(); if (!start || task.status === "cancelled") continue;
    const item: CalendarItem = { id: task.id, uid: `task-${task.id}@legalwork`, projectId: task.projectId ?? "inbox", title: task.title, description: task.description, start, end: null,
      kind: "deadline", status: task.status === "done" ? "completed" : "active", timeZone: "Europe/Berlin", assigneeUserId: task.assigneeUserId, taskIds: [], attachmentPaths: [], sessionIds: [], reminders: [],
      provenance: { kind: "manual", source: "Task due date", reason: "" }, verified: true, revision: 0, createdAt: task.createdAt.toISOString(), updatedAt: task.updatedAt.toISOString(), deletedAt: null, ical: "" };
    item.ical = itemCalendar(item); items.push(item);
  }
  return items;
}
export async function visibleCalendarExport(caller: ProjectCaller, projectId?: string) {
  return exportCalendar(await visibleCalendarExportItems(caller, projectId));
}
/** Series that could not be expanded, at the revision that failed: skipped until they change, not tried every minute. */
const unexpandable = new Map<string, number>();
/** Where the next sweep starts: one that ran out of time resumes there. */
let resumeAt = 0;

/**
 * Queues the reminders that are due. One sweep spends at most `budgetMs` on
 * series (and the one it is on): the rest follow at the next sweep, so series
 * a member keeps changing cannot take the process's time, only delay reminders.
 */
export async function collectCloudCalendarReminders(now = Date.now(), { budgetMs = 2000 }: { budgetMs?: number } = {}) {
  // Firms whose calendar entries are records: from the records (calendar-records.ts); the others' from project_calendars.
  const listed = [...(await db.select({ data: projectCalendars.data, projectId: projectCalendars.projectId, itemId: projectCalendars.id,
    revision: projectCalendars.revision, name: projects.name, orgId: projects.orgId }).from(projectCalendars)
    .innerJoin(projects, eq(projects.id, projectCalendars.projectId))
    .where(and(isNull(projects.deletedAt), sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`, sql`NOT ${CALENDAR_RECORD_FIRMS}`))),
  ...await reminderCalendarRecords()].sort((a, b) => a.projectId.localeCompare(b.projectId) || a.itemId.localeCompare(b.itemId));
  const start = listed.length ? resumeAt % listed.length : 0;
  const rows = [...listed.slice(start), ...listed.slice(0, start)];
  const started = performance.now();
  resumeAt = 0;
  let queued = 0;
  const today = new Date(now).toISOString().slice(0, 10);
  // Only firms this data service serves now: hosted here and subscribed.
  const active = new Map<string, Promise<boolean>>();
  for (const [index, row] of rows.entries()) {
    // Out of time: this series and the rest come first at the next sweep.
    if (index > 0 && performance.now() - started > budgetMs) {
      resumeAt = start + index;
      break;
    }
    if (!active.has(row.orgId)) active.set(row.orgId, firmIsActive(row.orgId));
    if (!await active.get(row.orgId)) continue;
    const item = { ...CalendarItemSchema.parse(row.data), projectId: row.projectId, id: row.itemId, revision: row.revision };
    if (item.deletedAt || item.status !== "active") continue;
    // One series per turn of the event loop: requests are served in between.
    await new Promise((resolve) => setImmediate(resolve));
    const seriesKey = `${row.projectId}:${row.itemId}`;
    if (unexpandable.get(seriesKey) === row.revision) continue;
    let expanded;
    try { expanded = occurrences(item, row.name, addDays(today, -30), addDays(today, 366)); }
    catch (error) {
      unexpandable.set(seriesKey, row.revision);
      console.error("[calendar] Cannot expand reminder series; skipped until it changes", item.id, error);
      continue;
    }
    for (const occurrence of expanded) {
      const instant = Date.parse(reminderInstant(occurrence.start, occurrence.timeZone, occurrence.recurring, item.provenance.kind === "calculated" ? item.provenance.calculation : undefined));
      for (const minutes of item.reminders) {
        const at = instant - minutes * 60000;
        if (at > now || at < now - 30 * 86400000) continue;
        // Event IDs are unique within a project, not across firms or projects.
        const key = `${row.projectId}:${occurrence.id}:${minutes}:${occurrence.start}`;
        const data = { id: key, projectId: item.projectId, itemId: item.id, title: item.title, deadline: occurrence.start, projectName: row.name, revision: item.revision };
        const inserted = await db.insert(calendarReminders)
          .values({ key, projectId: row.projectId, itemId: row.itemId, assigneeUserId: item.assigneeUserId, data, dueAt: new Date(at) })
          .onConflictDoUpdate({ target: calendarReminders.key, set: { data, assigneeUserId: item.assigneeUserId },
            setWhere: and(eq(calendarReminders.projectId, row.projectId), eq(calendarReminders.itemId, row.itemId)) })
          .returning({ key: calendarReminders.key });
        queued += inserted.length;
      }
    }
  }
  return { queued };
}
