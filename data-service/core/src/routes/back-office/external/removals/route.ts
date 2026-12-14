import { z } from "zod";
import { confirmExternalRemovals } from "../../../../back-office/external.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../../http/errors.ts";
import { readIntakeJson } from "../../../../http/request.ts";

export const dynamic = "force-dynamic";
/** Confirms the removals a full pass held, as the status shows them: firm admins. */
export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    return intakeJson(await confirmExternalRemovals(caller, await readIntakeJson(req, 64 * 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Send the held pass and the number of records to remove, as the status shows them.");
    return intakeErrorResponse(error);
  }
}, "member");
