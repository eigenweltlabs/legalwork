import { externalRecordDetails } from "../../../../../back-office/external.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../../../host/index.ts";
import { enforceIntakeRateLimit, intakeErrorResponse, intakeJson } from "../../../../../http/errors.ts";
import { parseOrThrow, UuidSchema } from "../../../../../http/request.ts";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };
/** A record's details from the system the firm's server calls, read now: who may read the record. */
export const GET = withTenantRequest(async (req: Request, { params }: Params) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    return intakeJson(await externalRecordDetails(caller, parseOrThrow(UuidSchema, (await params).id, "record id")));
  } catch (error) {
    return intakeErrorResponse(error);
  }
}, "member");
