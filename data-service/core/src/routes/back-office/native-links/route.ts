import { linkSyncInput, syncNativeLinks } from "../../../back-office/native-links.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { parseOrThrow, readIntakeJson } from "../../../http/request.ts";

export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    const input = parseOrThrow(linkSyncInput, await readIntakeJson(req), "record links");
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, input.changes.length ? "write" : "read");
    return intakeJson(await syncNativeLinks(caller, input));
  } catch (error) {
    return intakeErrorResponse(error);
  }
}, "member");
