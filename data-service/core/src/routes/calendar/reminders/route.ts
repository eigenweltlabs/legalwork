import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../../../db/client.ts";
import { backOfficeRecords, calendarReminderDeliveries, calendarReminders, projectCalendars, projects } from "../../../db/schema.ts";
import { CALENDAR_RECORD_FIRMS } from "../../../back-office/calendar-records.ts";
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
        .where(and(projectVisible(caller), lte(calendarReminders.dueAt, new Date()), or(isNull(calendarReminders.assigneeUserId), eq(calendarReminders.assigneeUserId, caller.userId)),
          // Ignore legacy keys from older collector revisions during rollout,
          // and never authorize a cached payload through a different project.
          sql`${calendarReminders.key} like ${calendarReminders.projectId}::text || ':' || ${calendarReminders.itemId}::text || ':%'`,
          sql`${calendarReminders.data}->>'projectId' = ${calendarReminders.projectId}::text`,
          sql`${calendarReminders.data}->>'itemId' = ${calendarReminders.itemId}::text`,
          sql`coalesce((${projects.scope}->>'calendar')::boolean, true)`,
          // The entry as it is now, at the reminder's revision: its record once the firm's entries are records (calendar-records.ts), else its row.
          sql`CASE WHEN ${CALENDAR_RECORD_FIRMS} THEN EXISTS (SELECT 1 FROM ${backOfficeRecords} r WHERE r.org_id = ${projects.orgId} AND r.id = ${calendarReminders.itemId}
            AND r.object_id = 'calendarEntries' AND lower(r.data->'values'->>'project') = ${calendarReminders.projectId}::text AND r.data->>'archivedAt' IS NULL
            AND r.data->'values'->>'status' = 'Active' AND r.revision = (${calendarReminders.data}->>'revision')::integer)
          ELSE EXISTS (SELECT 1 FROM ${projectCalendars} c WHERE c.id = ${calendarReminders.itemId} AND c.project_id = ${calendarReminders.projectId}
            AND c.data->>'deletedAt' IS NULL AND c.data->>'status' = 'active' AND c.revision = (${calendarReminders.data}->>'revision')::integer) END`,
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
