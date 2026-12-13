import { withdrawTasks } from "../../../../../projects/wire.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../../host/index.ts";
import { refuseOldTaskSync } from "../../../../../back-office/task-records.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../../../http/errors.ts";
import { loadVisibleTask } from "../../../../../tasks/wire.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

/**
 * Take a task back off the platform: its creator moved it into a project that
 * stays on their machine. Its content leaves (title, description, notes,
 * attachments), and every other machine that had it forgets it on its next
 * pull. Only its creator may, and only for a task filed in LegalWork — a task
 * that arrived at the firm's inbox is the firm's. A create with the same id
 * brings it back. Already withdrawn reads as gone (404), which a retry treats
 * as done.
 */
async function POSTWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    await refuseOldTaskSync(caller.orgId);
    const id = parseOrThrow(UuidSchema, (await params).id, "task id");

    const task = await loadVisibleTask(caller, id);
    if (task === null) throw new IntakeError(404, "not_found", "no such task");
    if (task.origin !== "desktop" || task.createdByUserId !== caller.userId) {
      throw new IntakeError(403, "forbidden", "only the member who filed this task can take it off the firm's list");
    }
    await withdrawTasks([task.id]);
    return intakeJson({ ok: true });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
