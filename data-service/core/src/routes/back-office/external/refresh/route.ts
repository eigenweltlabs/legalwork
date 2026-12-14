import { z } from "zod";
import { refreshExternal } from "../../../../back-office/external.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../../http/errors.ts";
import { readIntakeJson } from "../../../../http/request.ts";

export const dynamic = "force-dynamic";
/** Runs a slice of the firm's server's pass over another system it calls (`more`: call again): members. */
export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "batch");
    return intakeJson(await refreshExternal(caller, await readIntakeJson(req, 64 * 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Choose matters or clients and the system's key to update.");
    return intakeErrorResponse(error);
  }
}, "member");
