import { createHash } from "node:crypto";
import type { BackOfficeRecord } from "../contract/index.ts";

// Server-managed attributes never come from a desktop directory mutation.
export const timesheetPolicyObject = "firmTimesheetPolicy";

export function isManagedTimeRecord(value: unknown) {
  return value !== null && typeof value === "object" && "timesheet" in value;
}

export const invoiceDraftObject = "firmInvoiceDraft";
export const invoiceTemplateObject = "firmInvoiceTemplate";
export const invoiceSequenceObject = "firmInvoiceSequence";
export const isInternalBillingObject = (id: string) =>
  [timesheetPolicyObject, invoiceDraftObject, invoiceTemplateObject, invoiceSequenceObject].includes(id);

const memberPrefix = "eigenwelt-member:";
/** A member's contact (People): its source and id, as LegalWork's `timeMemberContact` makes it. */
export const memberSource = (userId: string) => memberPrefix + userId;
export function memberContactId(orgId: string, userId: string) {
  const hex = createHash("sha256").update(JSON.stringify([orgId, memberSource(userId)])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function verifiedTimekeeper(orgId: string, contact: BackOfficeRecord | undefined) {
  if (contact?.objectId !== "people" || !contact.sourceId?.startsWith(memberPrefix)) return;
  const userId = contact.sourceId.slice(memberPrefix.length);
  if (!userId || userId.length > 200) return;
  if (contact.id === memberContactId(orgId, userId)) return userId;
}
