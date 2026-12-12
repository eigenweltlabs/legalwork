import { parseOrgPolicyEntries, type OrgPolicyEntries } from "../../contract/index.ts";
import { getOrgPolicy, getOrgPolicyAdminView, OrgPolicyError, saveOrgPolicy } from "../../org-policy/service.ts";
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
    const update = await policyUpdate(req);
    // Record sync can only be turned on with a subscription; one already on stays saved.
    const on = (entries: OrgPolicyEntries) => entries["records.sync"]?.value.enabled === true;
    if (!caller.plan.entitled && on(parseOrgPolicyEntries(update.entries)) && !on((await getOrgPolicy(caller.orgId)).entries))
      throw new OrgPolicyError(403, "records_sync_needs_subscription");
    await saveOrgPolicy(caller.orgId, caller.userId, update);
    return policyResponse(await getOrgPolicyAdminView(caller.orgId, true));
  } catch (error) {
    return policyError(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const PUT = withTenantRequest(PUTWithDatabase, "member");
