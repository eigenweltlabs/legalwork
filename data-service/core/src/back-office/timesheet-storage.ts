import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { canonicalBackOfficeAudit, type BackOfficeRecord } from "../contract/index.ts";

export const hash = (value: unknown) => createHash("sha256")
  .update(canonicalBackOfficeAudit(z.json().parse(JSON.parse(JSON.stringify(value))))).digest("hex");
export function stableId(value: unknown) {
  const key = hash(value);
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-5${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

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

/** What recordData and withStoredTimeProject put into a time entry's values from its time state. */
export const TIME_STATE_VALUES = ["projectId", "workerId"];

/**
 * A record's JSON (table or alias `r`) as the firm reads it for access: a time entry's project and
 * worker (`values.projectId`, `values.workerId`, no fields: never served) from its time state
 * (time-states.ts) where it has one, as withStoredTimeProject takes them from the key.
 */
export const recordData = (r = "back_office_records") => sql.raw(`CASE WHEN ${r}.object_id = 'timeEntries' THEN COALESCE((SELECT
    CASE WHEN t.project_id IS NULL THEN w.data ELSE jsonb_set(w.data, '{values,projectId}', to_jsonb(t.project_id)) END
  FROM back_office_time_states t CROSS JOIN LATERAL (SELECT CASE WHEN t.kind = 'entry' AND t.worker_id IS NOT NULL
    THEN jsonb_set(${r}.data, '{values,workerId}', to_jsonb(t.worker_id)) ELSE ${r}.data END AS data) w
  WHERE t.org_id = ${r}.org_id AND t.id = ${r}.id), ${r}.data) ELSE ${r}.data END`);
