import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../../../db/client.ts";
import { calendarReminderDeliveries, calendarReminders, projectCalendars, projects } from "../../../db/schema.ts";
import { projectVisible } from "../../../projects/access.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { IntakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    if (!caller.plan.entitled) throw new IntakeError(403, "not_entitled", "calendar reminders require an active subscription");
    const reminders = await db.transaction(async tx => {
      const rows = await tx.select({ key: calendarReminders.key, data: calendarReminders.data }).from(calendarReminders)
        .innerJoin(projects, eq(projects.id, calendarReminders.projectId))
        .innerJoin(projectCalendars, and(eq(projectCalendars.id, calendarReminders.itemId), eq(projectCalendars.projectId, calendarReminders.projectId)))
        .where(and(projectVisible(caller), lte(calendarReminders.dueAt, new Date()), or(isNull(calendarReminders.assigneeUserId), eq(calendarReminders.assigneeUserId, caller.userId)),
          // Ignore legacy keys from older collector revisions during rollout,
          // and never authorize a cached payload through a different project.
          sql`${calendarReminders.key} like ${calendarReminders.projectId}::text || ':' || ${calendarReminders.itemId}::text || ':%'`,
          sql`${calendarReminders.data}->>'projectId' = ${calendarReminders.projectId}::text`,
          sql`${calendarReminders.data}->>'itemId' = ${calendarReminders.itemId}::text`,
          sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`, sql`${projectCalendars.data}->>'deletedAt' is null`, sql`${projectCalendars.data}->>'status' = 'active'`, sql`(${calendarReminders.data}->>'revision')::integer = ${projectCalendars.revision}`,
          sql`not exists (select 1 from ${calendarReminderDeliveries} where ${calendarReminderDeliveries.key} = ${calendarReminders.key} and ${calendarReminderDeliveries.userId} = ${caller.userId})`)).limit(100);
      const delivered = [];
      for (const row of rows) {
        const inserted = await tx.insert(calendarReminderDeliveries).values({ key: row.key, userId: caller.userId }).onConflictDoNothing().returning();
        if (inserted.length) delivered.push(row.data);
      }
      return delivered;
    });
    return intakeJson({ reminders });
  } catch (error) { return intakeErrorResponse(error); }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
