import { withTenantRequest, resolveIntakeCaller } from "../../../../../host/index.ts";
import { archiveTask, findTask } from "../../../../../back-office/old-tasks.ts";
import { enforceIntakeRateLimit, intakeErrorResponse, intakeJson } from "../../../../../http/errors.ts";
import { serializeTasks } from "../../../../../tasks/wire.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";

export const dynamic = "force-dynamic";

type RouteParams = { params: Promise<{ id: string }> };

/** Bring a task back out of the trash (the inverse of DELETE /tasks/:id). */
async function POSTWithDatabase(req: Request, { params }: RouteParams) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const id = parseOrThrow(UuidSchema, (await params).id, "task id");

    await archiveTask(caller, id, null);
    const updated = await findTask(caller, id);
    return intakeJson({ task: updated === null ? null : (await serializeTasks([updated.task]))[0] });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const POST = withTenantRequest(POSTWithDatabase, "member");
