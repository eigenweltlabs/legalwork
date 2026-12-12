import type { OrgPolicyEntries, OrgPolicyValue, RecordSyncState } from "../contract/index.ts";

/**
 * Whether a firm's records sync, per area. `records.sync`, once the firm's
 * admin set it, decides for both. Until then Back Office follows
 * `backOffice.sync` (default on), and projects sync: `sharing.projects` only
 * limits sharing them (assertProjectSharing). Back Office needs a subscription.
 */
export function recordSync(entries: OrgPolicyEntries, subscribed: boolean): { backOffice: RecordSyncState; projects: RecordSyncState } {
  const firm = entries["records.sync"]?.value.enabled;
  const state = (allowed: boolean): RecordSyncState => (!allowed ? "off" : subscribed ? "on" : "unsubscribed");
  return { backOffice: state(firm ?? entries["backOffice.sync"]?.value.enabled ?? true), projects: firm === false ? "off" : "on" };
}

// Released desktops check for their own user ID in each list. Resolve firm
// membership per request, including for firms with legacy saved allowlists.
export function backOfficeMemberPolicy(enabled: boolean, userId: string): OrgPolicyValue<"backOffice.sync"> {
  const members = enabled ? [userId] : [];
  return { enabled, modelEditors: members, directoryEditors: members, billingMembers: members };
}
