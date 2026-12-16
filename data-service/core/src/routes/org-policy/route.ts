import { getOrgPolicyAdminView, OrgPolicyError, saveOrgPolicy } from "../../org-policy/service.ts";
import { withTenantRequest, policyAdmin } from "../../host/index.ts";
import { policyError, policyResponse, policyUpdate } from "../../org-policy/wire.ts";

export const dynamic = "force-dynamic";

/** The Policies page's view of the firm's policy (OrgPolicyAdminView). Admins only. */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await policyAdmin(req);
    return policyResponse(await getOrgPolicyAdminView(caller.orgId, caller.canManage));
  } catch (error) {
    return policyError(error);
  }
}

/** Replace the policy (OrgPolicyUpdate). Edited on the platform only: no desktop token. */
async function PUTWithDatabase(req: Request) {
  try {
    const caller = await policyAdmin(req, true);
    if (!caller.canManage) throw new OrgPolicyError(403, "org_policy_not_entitled");
    await saveOrgPolicy(caller.orgId, caller.userId, await policyUpdate(req));
    return policyResponse(await getOrgPolicyAdminView(caller.orgId, true));
  } catch (error) {
    return policyError(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const PUT = withTenantRequest(PUTWithDatabase, "member");
