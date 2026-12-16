// A member's JSON route: the caller from the data token, the burst limit,
// and the error envelope. `run` answers a body to send as JSON, or a Response.

import { type DataCaller, resolveIntakeCaller, withTenantRequest } from "../host/index.ts";
import { enforceIntakeRateLimit, intakeErrorResponse, intakeJson } from "./errors.ts";

export function memberRoute<Params extends Record<string, string>>(
  operation: "read" | "write" | "transfer",
  run: (caller: DataCaller, req: Request, params: Params) => Promise<Response | object>,
) {
  return withTenantRequest(async (req: Request, context: { params: Promise<Params> }) => {
    try {
      const caller = await resolveIntakeCaller(req);
      enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, operation);
      const answer = await run(caller, req, await context.params);
      return answer instanceof Response ? answer : intakeJson(answer);
    } catch (err) {
      return intakeErrorResponse(err);
    }
  }, "member");
}
