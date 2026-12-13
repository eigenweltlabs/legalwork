import { z } from "zod";
import { BackOfficeContainerSyncSchema, BackOfficeSyncSchema } from "../../contract/index.ts";
import { syncDirectory } from "../../back-office/service.ts";
import { syncContainers } from "../../back-office/sync-containers.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../http/errors.ts";
import { readIntakeJson } from "../../http/request.ts";

export const dynamic = "force-dynamic";
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    return intakeJson(
      await syncDirectory(caller, { protocol: 1, cursor: 0, changes: [] }),
    );
  } catch (error) {
    return intakeErrorResponse(error);
  }
}
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    const body = await readIntakeJson(req, 2 * 1024 * 1024);
    // Protocol 2 (by container) beside protocol 1, which is answered as before.
    const containers = BackOfficeContainerSyncSchema.safeParse(body);
    if (containers.success) {
      enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, containers.data.changes.length ? "write" : "transfer");
      return intakeJson(await syncContainers(caller, containers.data));
    }
    const input = BackOfficeSyncSchema.parse(body);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, input.changes.length ? "write" : input.page ? "transfer" : "read");
    return intakeJson(await syncDirectory(caller, input));
  } catch (error) {
    if (error instanceof z.ZodError)
      return intakeError(
        400,
        "invalid_request",
        "Check the directory operation and model revision.",
      );
    return intakeErrorResponse(error);
  }
}
export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
