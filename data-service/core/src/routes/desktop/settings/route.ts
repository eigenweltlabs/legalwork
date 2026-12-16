import { readLimitedJson } from "../../../hub/request.ts";
import { OrgPolicyError } from "../../../org-policy/service.ts";
import { DesktopSettingsUpdateSchema, getDesktopSettings, updateDesktopSettings } from "../../../desktop/settings.ts";
import { withTenantRequest, policyMember } from "../../../host/index.ts";
import { policyError, policyResponse } from "../../../org-policy/wire.ts";
import { enforceHubRateLimit } from "../../../hub/errors.ts";

export const dynamic = "force-dynamic";
async function caller(req: Request) {
  const member = await policyMember(req);
  if (!member.plan.features.includes("settings_presets")) throw new OrgPolicyError(403, "settings_sync_plan_required");
  return member;
}
async function GETWithDatabase(req: Request) {
  try {
    const { orgId, userId } = await caller(req);
    return policyResponse(await getDesktopSettings(orgId, userId));
  } catch (error) { return policyError(error); }
}
async function PUTWithDatabase(req: Request) {
  try {
    const member = await caller(req);
    enforceHubRateLimit(member, "write");
    const input = DesktopSettingsUpdateSchema.safeParse(await readLimitedJson(req, 4096));
    if (!input.success) throw new OrgPolicyError(400, "invalid_desktop_settings");
    return policyResponse(await updateDesktopSettings(member.orgId, member.userId, input.data));
  } catch (error) { return policyError(error); }
}

export const GET = withTenantRequest(GETWithDatabase, "desktop");
export const PUT = withTenantRequest(PUTWithDatabase, "desktop");
