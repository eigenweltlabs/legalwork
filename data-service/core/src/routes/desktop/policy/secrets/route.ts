import { ORG_POLICY_SCHEMA_VERSION, type OrgPolicySecrets } from "../../../../contract/index.ts";
import { getOrgPolicySecrets } from "../../../../org-policy/service.ts";
import { withTenantRequest, policyMember } from "../../../../host/index.ts";
import { policyError, policyResponse } from "../../../../org-policy/wire.ts";

export const dynamic = "force-dynamic";

/** The values of the secrets the firm's policy refers to (OrgPolicySecrets), for every member's LegalWork. */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await policyMember(req, true);
    const secrets: OrgPolicySecrets = { schemaVersion: ORG_POLICY_SCHEMA_VERSION, ...(await getOrgPolicySecrets(caller.orgId)) };
    return policyResponse(secrets);
  } catch (error) {
    return policyError(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "desktop");
