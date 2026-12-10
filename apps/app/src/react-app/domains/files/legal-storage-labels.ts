import type { LegalworkTaskMember } from "@/app/lib/legalwork-server";
import { currentLocale } from "@/i18n";

/** A moment in the app's language, such as "3 Dec 2026, 14:02". */
export function formatWhen(value: string): string {
  return new Intl.DateTimeFormat(currentLocale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

/** A colleague's name, else their email; empty when the firm does not list them. */
export function memberName(members: LegalworkTaskMember[] | undefined, userId: string): string {
  const member = members?.find((entry) => entry.userId === userId);
  return member?.name?.trim() || member?.email || "";
}

/** Legal storage: what this user may do with an entry or folder; other storages don't say, and leave it to the storage. */
type Permission = { permission?: string };
export const canEdit = (item: Permission) => item.permission !== "viewer" && item.permission !== "limited";
export const canManage = (item: Permission) => item.permission === undefined || item.permission === "manager";
