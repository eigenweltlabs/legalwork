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

export function verifiedTimekeeper(orgId: string, contact: BackOfficeRecord | undefined) {
  const prefix = "eigenwelt-member:";
  if (contact?.objectId !== "people" || !contact.sourceId?.startsWith(prefix)) return;
  const userId = contact.sourceId.slice(prefix.length);
  if (!userId || userId.length > 200) return;
  const hex = createHash("sha256").update(JSON.stringify([orgId, contact.sourceId])).digest("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  if (contact.id === id) return userId;
}
