// Who has finance at a firm (policy key `backOffice.billing`, policy.ts billingMember), read in the
// transaction at hand: for readers whose caller carries no role, and per reader of a record
// (access-changes.ts). Admins are the firm's as its directory names them.
import { and, eq } from "drizzle-orm";
import { parseOrgPolicyEntries } from "../contract/index.ts";
import type { Tx } from "../db/client.ts";
import { dataDirMembers, orgPolicies } from "../db/schema.ts";
import { billingMember } from "./policy.ts";

/** `has`: whether a member has finance; `members`: with the key set, everyone who has (else every member has, and none is listed). */
export async function firmFinance(tx: Tx, orgId: string) {
  const [row] = await tx.select({ entries: orgPolicies.entries }).from(orgPolicies).where(eq(orgPolicies.orgId, orgId));
  const entries = parseOrgPolicyEntries(row?.entries), billing = entries["backOffice.billing"]?.value;
  const admins = billing ? (await tx.select({ userId: dataDirMembers.userId }).from(dataDirMembers)
    .where(and(eq(dataDirMembers.orgId, orgId), eq(dataDirMembers.role, "org:admin")))).map(row => row.userId) : [];
  return { restricted: billing !== undefined, members: billing ? [...new Set([...billing.members, ...admins])] : [],
    has: (userId: string) => billingMember(entries, userId, admins.includes(userId)) };
}
