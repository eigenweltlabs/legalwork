import { createHash } from "node:crypto";
import { backOfficeOwnTimeEntry, type BackOfficeRecord } from "./schema.js";

const prefix = "eigenwelt-member:";
export const memberSource = (userId: string) => prefix + userId;
export const isTimeMemberSource = (sourceId: string | null | undefined) => sourceId?.startsWith(prefix) ?? false;

export function timeMemberContactId(scope: string, userId: string) {
  const hex = createHash("sha256").update(JSON.stringify([scope, memberSource(userId)])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function timeMemberUserId(scope: string, contact: BackOfficeRecord | null) {
  if (contact?.objectId !== "people" || !contact.sourceId?.startsWith(prefix)) return undefined;
  const userId = contact.sourceId.slice(prefix.length);
  if (userId && userId.length <= 200 && contact.id === timeMemberContactId(scope, userId)) return userId;
}

/**
 * A time entry of the member's own "my time": its timekeeper is their contact or, where it names none, they own it.
 * Read online, these are the only billing records this computer keeps (keptBillingRecord).
 */
export function memberTimeEntry(scope: string, userId: string, record: BackOfficeRecord) {
  const contact = record.values.timekeeper;
  return contact ? contact === timeMemberContactId(scope, userId) : record.ownerId === userId;
}
/** Read online: whether this computer keeps a billing record without a change of it waiting (only the member's own time). */
export function keptBillingRecord(scope: string, userId: string, record: BackOfficeRecord) {
  return record.objectId === "timeEntries" && memberTimeEntry(scope, userId, record);
}

/** A time entry of this member, as the firm decides it (the contract's backOfficeOwnTimeEntry): they own it and, where it names its worker, work it. */
export function ownTimeEntry(userId: string, record: BackOfficeRecord) {
  return backOfficeOwnTimeEntry(record, userId);
}
