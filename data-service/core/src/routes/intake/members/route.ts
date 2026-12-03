import { loadOrgMembers, resolveIntakeCaller, withTenantRequest } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";

export const dynamic = "force-dynamic";

/**
 * The firm's members — who a task may be assigned to.
 *
 * Open to any member (the desktop app included): this is the same list every
 * one of them already sees in the assignee picker, and triage evaluates its
 * pool against exactly this query, so the UI and the agent can never disagree
 * about who is in the firm.
 */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    return intakeJson({ members: await loadOrgMembers(caller.orgId) });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
