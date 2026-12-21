import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.ts";
import { backOfficeRecords, intakeTasks, projects } from "../db/schema.ts";
import { CalendarItemSchema, type CalendarItem } from "./schema.ts";
import type { ProjectCaller } from "../projects/access.ts";
import { exportCalendar, parseCalendar } from "./ical.ts";
import { visibleCalendarExportItems } from "./service.ts";
import { IntakeError } from "../http/errors.ts";

// Only the owner's local calendar data is cached. Shared calendars always use
// the live project ACL, including when the desktop that made the URL is offline.
export const FeedSnapshotSchema = z.strictObject({
  scope: z.enum(["all", "project"]),
  entries: z.array(z.strictObject({
    projectId: z.uuid().nullable(),
    name: z.string().max(2000),
    items: z.array(CalendarItemSchema).max(5000),
  })).max(1000),
});
export type FeedSnapshot = z.infer<typeof FeedSnapshotSchema>;

async function ownedProjects(caller: ProjectCaller, snapshot: FeedSnapshot) {
  const ids = snapshot.entries.flatMap(entry => entry.projectId ? [entry.projectId] : []);
  if (!ids.length) return new Set<string>();
  const rows = await db.select({ id: projects.id }).from(projects).where(and(
    inArray(projects.id, ids), eq(projects.orgId, caller.orgId), eq(projects.ownerUserId, caller.userId), isNull(projects.deletedAt),
  ));
  return new Set(rows.map(row => row.id));
}

export async function validateFeedSnapshot(caller: ProjectCaller, snapshot: FeedSnapshot) {
  const owned = await ownedProjects(caller, snapshot);
  for (const entry of snapshot.entries) {
    if (entry.projectId && !owned.has(entry.projectId)) throw new IntakeError(403, "forbidden", "Only the project owner can publish a private calendar copy.");
    for (const item of entry.items) {
      const components = parseCalendar(item.ical).getAllSubcomponents().filter(component => component.name !== "vtimezone");
      if (!components.length || components.some(component => component.getFirstPropertyValue("uid") !== item.uid) || components.filter(component => !component.hasProperty("recurrence-id")).length !== 1) {
        throw new IntakeError(400, "invalid_request", "calendar document identity mismatch");
      }
      // Local session IDs and attachment paths have no meaning in a subscription.
      item.sessionIds = []; item.attachmentPaths = []; item.taskIds = [];
    }
  }
  // Reject incompatible timezone definitions before replacing a working feed.
  exportCalendar(snapshot.entries.flatMap(entry => entry.items));
}

export async function subscriptionCalendar(caller: ProjectCaller, projectId: string | null, raw: unknown) {
  const snapshot = raw ? FeedSnapshotSchema.parse(raw) : null;
  const live = snapshot?.scope === "project" && !projectId ? [] : await visibleCalendarExportItems(caller, projectId ?? undefined);
  const items = new Map<string, CalendarItem>();
  if (snapshot) {
    const owned = await ownedProjects(caller, snapshot);
    // A formerly private task may since have been published, reassigned,
    // withdrawn or deleted, or become a record. Its live task ACL then replaces the cached copy.
    const taskIds = snapshot.entries.flatMap(entry => entry.items.filter(item => item.uid === `task-${item.id}@legalwork`).map(item => item.id));
    const published = new Set(taskIds.length ? (await db.select({ id: intakeTasks.id }).from(intakeTasks)
      .where(and(eq(intakeTasks.orgId, caller.orgId), inArray(intakeTasks.id, taskIds)))
      .union(db.select({ id: backOfficeRecords.id }).from(backOfficeRecords)
        .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.objectId, "tasks"), inArray(backOfficeRecords.id, taskIds))))).map(task => task.id) : []);
    for (const entry of snapshot.entries) {
      if (entry.projectId && !owned.has(entry.projectId)) continue;
      for (const item of entry.items) if (!published.has(item.id)) items.set(item.uid, item);
    }
  }
  // Live data wins over a cached duplicate, including deletions.
  for (const item of live) items.set(item.uid, item);
  return exportCalendar([...items.values()]);
}
