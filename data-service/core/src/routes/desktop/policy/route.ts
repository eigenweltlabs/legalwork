import { createHash } from "node:crypto";
import { ORG_POLICY_SCHEMA_VERSION, type OrgPolicySnapshot } from "../../../contract/index.ts";
import { backOfficeMemberPolicy, billingMember, recordSync } from "../../../back-office/policy.ts";
import { getOrgPolicy } from "../../../org-policy/service.ts";
import { withTenantRequest, policyMember } from "../../../host/index.ts";
import { policyError, policyHeaders, policyResponse } from "../../../org-policy/wire.ts";

export const dynamic = "force-dynamic";

/**
 * The firm's policy as it applies to the signed-in member (OrgPolicySnapshot).
 * Cache the effective sharing state as well as the revision: a subscription
 * can lapse or resume without an administrator changing the policy.
 * `recordSync` says, per area, whether this member's records sync.
 */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await policyMember(req);
    const policy = await getOrgPolicy(caller.orgId);
    const entries = { ...policy.entries };
    // Older clients reject the whole permission object when it has an unknown tool.
    const permissions = policy.entries["tools.permissions"];
    if (permissions?.value.webfetch !== undefined && req.headers.get("x-legalwork-policy-tools") !== "webfetch") {
      const { webfetch: _, ...known } = permissions.value;
      entries["tools.permissions"] = { ...permissions, value: known };
    }
    // Older desktops read only the keys before `records.sync`: each answers what applies now.
    const sync = recordSync(policy.entries, caller.plan.entitled);
    delete entries["sharing.projects"];
    // Who has finance is the admins' to see; a member reads their own answer in backOffice.sync.billingMembers.
    if (!caller.isAdmin) delete entries["backOffice.billing"];
    const legacySharing = policy.entries["records.sync"] ? undefined : policy.entries["sharing.projects"]?.value.allow;
    if (sync.projects !== "on" || legacySharing === false) entries["sharing.projects"] = { mode: "enforced", value: { allow: false } };
    const snapshot: OrgPolicySnapshot = {
      schemaVersion: ORG_POLICY_SCHEMA_VERSION,
      // The same id as the desktop's account.orgId (the platform's sign-in answer).
      orgId: caller.orgId,
      orgName: caller.orgName,
      revision: policy.revision,
      role: caller.isAdmin ? "admin" : "member",
      updatedAt: policy.updatedAt?.toISOString() ?? null,
      entries: { ...entries, "backOffice.sync": { mode: "enforced", value: backOfficeMemberPolicy(sync.backOffice === "on", caller.userId,
        billingMember(policy.entries, caller.userId, caller.isAdmin)) } },
      recordSync: sync,
    };
    // The response now depends on the member, even at the same firm revision.
    // Old revision-only validators must miss once the new grants take effect.
    const etag = `"${createHash("sha256").update(JSON.stringify(snapshot)).digest("base64url")}"`;
    if (req.headers.get("if-none-match")?.split(",").some((tag) => tag.trim() === etag))
      return new Response(null, { status: 304, headers: { ...policyHeaders, ETag: etag } });
    return policyResponse(snapshot, 200, { ETag: etag });
  } catch (error) {
    return policyError(error);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "desktop");
