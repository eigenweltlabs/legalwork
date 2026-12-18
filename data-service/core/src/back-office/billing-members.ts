// Who has finance at the firm (policy key `backOffice.billing`, back-office/policy.ts billingMember):
// read and set by its admins from LegalWork's billing settings, saved as the Policies page saves the
// firm's policy (signed, migrations/0007).
import { z } from "zod";
import { orgPolicyDefinitions } from "../contract/index.ts";
import { type DataCaller } from "../host/contract.ts";
import { IntakeError } from "../http/errors.ts";
import { getOrgPolicy, OrgPolicyError, saveOrgPolicy } from "../org-policy/service.ts";
import { directoryActor } from "./service.ts";

export const BillingMembersUpdateSchema = z.strictObject({
  revision: z.number().int().min(0),
  members: orgPolicyDefinitions["backOffice.billing"].schema.shape.members.nullable(),
});

async function admin(caller: DataCaller) {
  await directoryActor(caller);
  if (caller.orgRole !== "org:admin") throw new IntakeError(403, "forbidden", "Only a firm administrator can choose who sees billing.");
}

/** `members`: null while unset (every member has finance). */
export async function readBillingMembers(caller: DataCaller) {
  await admin(caller);
  const policy = await getOrgPolicy(caller.orgId);
  return { revision: policy.revision, members: policy.entries["backOffice.billing"]?.value.members ?? null };
}

/** The firm's policy with only `backOffice.billing` replaced (null: removed). */
export async function saveBillingMembers(caller: DataCaller, raw: unknown) {
  await admin(caller);
  const input = BillingMembersUpdateSchema.parse(raw);
  const { ["backOffice.billing"]: _, ...entries } = (await getOrgPolicy(caller.orgId)).entries;
  try {
    await saveOrgPolicy(caller.orgId, caller.userId, { revision: input.revision,
      entries: input.members ? { ...entries, "backOffice.billing": { mode: "enforced", value: { members: input.members } } } : entries });
  } catch (error) {
    if (error instanceof OrgPolicyError && error.status === 409) throw new IntakeError(409, "conflict", "The firm's policy changed. Load it again.");
    throw error;
  }
  return readBillingMembers(caller);
}
