// Responses, bodies and errors of the policy routes .
import { OrgPolicyUpdateSchema, type OrgPolicyUpdate } from "../contract/index.ts";
import { HubAuthError } from "../hub/errors.ts";
import { HubRequestBodyError, readLimitedJson } from "../hub/request.ts";
import { OrgPolicyError } from "./service.ts";

export const policyHeaders = { "Cache-Control": "no-store, private", Pragma: "no-cache" };
export const policyResponse = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { ...policyHeaders, ...headers } });

export async function policyUpdate(req: Request): Promise<OrgPolicyUpdate> {
  const parsed = OrgPolicyUpdateSchema.safeParse(await readLimitedJson(req, 1024 * 1024));
  if (!parsed.success) throw new OrgPolicyError(400, "invalid_org_policy_request");
  return parsed.data;
}

const AUTH_CODES = { 401: "unauthorized", 403: "forbidden", 404: "not_found", 429: "rate_limited" } as const;

export function policyError(error: unknown) {
  if (error instanceof OrgPolicyError) return policyResponse({ ...error.details, code: error.code }, error.status);
  if (error instanceof HubAuthError) return policyResponse({ code: AUTH_CODES[error.status] }, error.status);
  if (error instanceof HubRequestBodyError) return policyResponse({ code: "invalid_org_policy_request" }, error.status);
  // Never serialize encryption, Clerk or database errors.
  console.error(JSON.stringify({ event: "org_policy_unavailable", errorType: error instanceof Error ? error.name : "Unknown" }));
  return policyResponse({ code: "org_policy_unavailable" }, 503);
}
