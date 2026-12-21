import { and, eq } from "drizzle-orm";

import { db } from "../../../../../db/client.ts";
import { intakeTasks } from "../../../../../db/schema.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../../host/index.ts";
import { refuseOldTaskSync } from "../../../../../back-office/task-records.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../../../http/errors.ts";
import { loadVisibleTask, serializeTasks } from "../../../../../tasks/wire.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

/** Bring a task back out of the trash (the inverse of DELETE /tasks/:id). */
async function POSTWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    await refuseOldTaskSync(caller.orgId);
    const id = parseOrThrow(UuidSchema, (await params).id, "task id");

    const task = await loadVisibleTask(caller, id);
    if (task === null) throw new IntakeError(404, "not_found", "no such task");

    if (task.deletedAt !== null) {
      await db
        .update(intakeTasks)
        .set({ deletedAt: null, updatedAt: new Date() })
        .where(and(eq(intakeTasks.id, task.id), eq(intakeTasks.orgId, caller.orgId)));
    }
    const updated = await loadVisibleTask(caller, task.id);
    return intakeJson({ task: updated === null ? null : (await serializeTasks([updated]))[0] });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
