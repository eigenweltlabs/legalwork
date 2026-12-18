import { z } from "zod";
import { readBillingMembers, saveBillingMembers } from "../../../back-office/billing-members.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { readIntakeJson } from "../../../http/request.ts";

export const dynamic = "force-dynamic";

/** Who has finance (`backOffice.billing`): firm admins read it. */
export const GET = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    return intakeJson(await readBillingMembers(caller));
  } catch (error) {
    return intakeErrorResponse(error);
  }
}, "member");

/** Set it: `{ revision, members }`, `members: null` for every member. */
export const PUT = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    return intakeJson(await saveBillingMembers(caller, await readIntakeJson(req, 64 * 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Choose the members who see billing.");
    return intakeErrorResponse(error);
  }
}, "member");
