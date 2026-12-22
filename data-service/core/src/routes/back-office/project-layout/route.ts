import { z } from "zod";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { readIntakeJson } from "../../../http/request.ts";
import { moveLegacyProjects } from "../../../projects/layout-move.ts";

export const dynamic = "force-dynamic";
/** The firm's projects on the older layout moved to Legal storage and Back Office, or counted first (`apply: false`): firm admins. */
export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    return intakeJson(await moveLegacyProjects(caller, await readIntakeJson(req, 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Say whether to move the projects.");
    return intakeErrorResponse(error);
  }
}, "member");
