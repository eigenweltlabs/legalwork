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
