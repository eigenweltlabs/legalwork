import { z } from "zod";
import { changeExternalSource, externalSources } from "../../../back-office/external.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { readIntakeJson } from "../../../http/request.ts";

export const dynamic = "force-dynamic";
/** The firm's records from other systems, by type, and their state (LegalWork docs/back-office.md, "Records from other systems"): members. */
export const GET = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    return intakeJson(await externalSources(caller));
  } catch (error) {
    return intakeErrorResponse(error);
  }
}, "member");
/** Connects, changes or disconnects a type's other system: firm admins. */
export const PUT = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    return intakeJson(await changeExternalSource(caller, await readIntakeJson(req, 64 * 1024)));
  } catch (error) {
    if (error instanceof z.ZodError) return intakeError(400, "invalid_request", "Choose matters or clients, the model's revision and the system: its name, connector, who calls it and its address.");
    return intakeErrorResponse(error);
  }
}, "member");
