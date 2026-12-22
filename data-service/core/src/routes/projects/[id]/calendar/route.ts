import { nextFileSeq } from "../../../../projects/storage.ts";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../../../db/client.ts";
import { intakeTasks, projectCalendarHistory, projectCalendars, projects } from "../../../../db/schema.ts";
import { parseCalendar } from "../../../../calendar/ical.ts";
import { CalendarItemSchema, type CalendarItem } from "../../../../calendar/schema.ts";
import { projectVisible } from "../../../../projects/access.ts";
import { assertProjectSync, loadVisibleProject, toScope } from "../../../../projects/wire.ts";
import { projectTaskIds } from "../../../../back-office/task-records.ts";
import { listCalendarRecords, OLD_CALENDAR, putCalendarRecords } from "../../../../back-office/old-calendar.ts";
import { changeContent } from "../../../../back-office/old-sync.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../http/request.ts";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };
async function GETWithDatabase(req: Request, { params }: Context) {
  try {
    const caller = await resolveIntakeCaller(req);
    if (!caller.plan.entitled) throw new IntakeError(403, "not_entitled", "calendar sync requires an active subscription"); enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    await assertProjectSync(caller);
    const id = parseOrThrow(UuidSchema, (await params).id, "project id");
    const project = await loadVisibleProject(caller, id);
    if (!project || !toScope(project.scope).calendar) throw new IntakeError(404, "not_found", "no shared calendar");
    // Once the firm's calendar entries are records, those the caller reads (back-office/old-calendar.ts).
    const records = await listCalendarRecords(caller, id, toScope(project.scope));
    if (records) return intakeJson({ items: records });
    const rows = await db.select({ data: projectCalendars.data, scope: projects.scope }).from(projectCalendars).innerJoin(projects, eq(projects.id, projectCalendars.projectId))
      .where(and(eq(projectCalendars.projectId, id), projectVisible(caller), sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`));
    return intakeJson({ items: rows.map(row => { const item = CalendarItemSchema.parse(row.data); return { ...item, sessionIds: [], taskIds: toScope(row.scope).tasks ? item.taskIds : [] }; }) });
  } catch (error) { return intakeErrorResponse(error); }
}
const Body = z.strictObject({ items: z.array(z.strictObject({ data: CalendarItemSchema, baseRevision: z.number().int().nonnegative() })).max(100) });
async function POSTWithDatabase(req: Request, { params }: Context) {
  try {
    const caller = await resolveIntakeCaller(req);
    if (!caller.plan.entitled) throw new IntakeError(403, "not_entitled", "calendar sync requires an active subscription"); enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    await assertProjectSync(caller);
    const id = parseOrThrow(UuidSchema, (await params).id, "project id"), body = parseOrThrow(Body, await readIntakeJson(req, 8 * 1024 * 1024), "calendar revisions");
    const result = await changeContent(caller, "calendarEntries", OLD_CALENDAR, async (tx, model) => {
      const [project] = await tx.select().from(projects).where(and(eq(projects.id, id), projectVisible(caller))).for("update");
      if (!project || !toScope(project.scope).calendar) throw new IntakeError(404, "not_found", "no shared calendar");
      const scope = toScope(project.scope), items: CalendarItem[] = [], conflicts: CalendarItem[] = [];
      for (const { data } of body.items) {
        if (data.projectId !== id) throw new IntakeError(400, "invalid_request", "calendar project identity mismatch");
        const components = parseCalendar(data.ical).getAllSubcomponents().filter(component => component.name !== "vtimezone");
        if (!components.length || components.some(component => component.getFirstPropertyValue("uid") !== data.uid) || components.filter(component => !component.hasProperty("recurrence-id")).length !== 1) throw new IntakeError(400, "invalid_request", "calendar document identity mismatch");
      }
      if (model) {
        const written = await putCalendarRecords(tx, caller, model, id, scope, body.items);
        if (written.items.length) await tx.update(projects).set({ updatedAt: new Date() }).where(eq(projects.id, id));
        return written;
      }
      for (const entry of body.items) {
        // The project's tasks: its task records once the firm's tasks are records (task-records.ts).
        const taskIds = scope.tasks ? await projectTaskIds(tx, caller.orgId, id) ??
          (await tx.select({ id: intakeTasks.id }).from(intakeTasks).where(eq(intakeTasks.projectId, id))).map(task => task.id) : [];
        const data = { ...entry.data, sessionIds: [], taskIds: entry.data.taskIds.filter(taskId => taskIds.includes(taskId)) };
        const operationHash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
        const [existing] = await tx.select().from(projectCalendars).where(and(eq(projectCalendars.projectId, id), eq(projectCalendars.id, data.id)));
        if (existing?.operationHash === operationHash) { items.push(CalendarItemSchema.parse(existing.data)); continue; }
        if ((existing?.revision ?? 0) !== entry.baseRevision) { conflicts.push(existing ? CalendarItemSchema.parse(existing.data) : { ...data, deletedAt: new Date().toISOString(), revision: 0 }); continue; }
        if (existing && existing.uid !== data.uid) throw new IntakeError(409, "conflict", "calendar UID cannot change");
        const previous = existing ? CalendarItemSchema.parse(existing.data) : null;
        const before = previous && !previous.deletedAt ? previous.attachmentPaths : [];
        const after = data.deletedAt ? [] : data.attachmentPaths;
        if (JSON.stringify(before) !== JSON.stringify(after)) await nextFileSeq(tx, id, 1, true);
        const next = { ...data, revision: (existing?.revision ?? 0) + 1 };
        await tx.insert(projectCalendars).values({ projectId: id, id: data.id, uid: data.uid, data: next, revision: next.revision, operationHash })
          .onConflictDoUpdate({ target: [projectCalendars.projectId, projectCalendars.id], set: { data: next, revision: next.revision, operationHash, updatedAt: new Date() } });
        await tx.insert(projectCalendarHistory).values({ projectId: id, id: data.id, revision: next.revision, data: next });
        items.push(next);
      }
      if (items.length) await tx.update(projects).set({ updatedAt: new Date() }).where(eq(projects.id, id));
      return { items, conflicts };
    });
    return intakeJson(result);
  } catch (error) { return intakeErrorResponse(error); }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
