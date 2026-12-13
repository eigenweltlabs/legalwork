import { z } from "zod";
import { queryDirectory } from "../../../back-office/record-query.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { readIntakeJson } from "../../../http/request.ts";

export const dynamic = "force-dynamic";
/** One page of one record type, filtered, searched and sorted (LegalWork docs/back-office.md, "Record query"): members who may sync the directory. */
export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    return intakeJson(await queryDirectory(caller, await readIntakeJson(req, 256 * 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Check the record type, filters, sort and page of the query.");
    return intakeErrorResponse(error);
  }
}, "member");
