import { firmDatasetId, withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET: which copy of the firm's data answers, as `{ datasetId }`. A firm's own
 * data service names the database it keeps the data in; Eigenwelt's own copy
 * answers null. LegalWork keeps the last ID it synced with: under a new one
 * (an operator connected a new, possibly empty database) it puts back what
 * that database lacks from its own copies, and takes nothing missing there as
 * deleted. An older server without this route means the same as null.
 */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    return intakeJson({ datasetId: await firmDatasetId(caller.orgId) });
  } catch (error) {
    return intakeErrorResponse(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
