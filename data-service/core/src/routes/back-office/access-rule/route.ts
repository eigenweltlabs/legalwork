import { z } from "zod";
import { applyAccessRule } from "../../../back-office/access-rule.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { readIntakeJson } from "../../../http/request.ts";

export const dynamic = "force-dynamic";
/** A type's access rule applied to its existing records, or counted first (`apply: false`): firm admins. */
export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    return intakeJson(await applyAccessRule(caller, await readIntakeJson(req, 64 * 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Choose a record type and its rule.");
    return intakeErrorResponse(error);
  }
}, "member");
