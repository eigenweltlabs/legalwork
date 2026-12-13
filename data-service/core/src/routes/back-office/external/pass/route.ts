import { z } from "zod";
import { externalPass } from "../../../../back-office/external.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../../http/errors.ts";
import { readIntakeJson } from "../../../../http/request.ts";

export const dynamic = "force-dynamic";
/** Starts a pass over another system's records, or takes a page of it from a computer (at most 200 records): members. */
export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "batch");
    return intakeJson(await externalPass(caller, await readIntakeJson(req, 4 * 1024 * 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Send a pass to start, a page of at most 200 records of it, or why it failed.");
    return intakeErrorResponse(error);
  }
}, "member");
