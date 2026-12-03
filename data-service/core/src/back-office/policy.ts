import type { OrgPolicyValue } from "../contract/index.ts";

export function backOfficeSyncEnabled(
  configured: OrgPolicyValue<"backOffice.sync"> | undefined,
  subscribed: boolean,
) {
  return subscribed && (configured?.enabled ?? true);
}

// Released desktops check for their own user ID in each list. Resolve firm
// membership per request, including for firms with legacy saved allowlists.
export function backOfficeMemberPolicy(enabled: boolean, userId: string): OrgPolicyValue<"backOffice.sync"> {
  const members = enabled ? [userId] : [];
  return { enabled, modelEditors: members, directoryEditors: members, billingMembers: members };
}
