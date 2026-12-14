import { LegalworkServerError } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";

/** What Erase deletes, said for each kind of item (docs/back-office.md, "Erase"). */
export function eraseHint(objectId: string): string {
  if (objectId === "calendarEntries") return t("back_office.erase.hint_calendar");
  if (objectId === "notes") return t("back_office.erase.hint_note");
  if (objectId === "reviews") return t("back_office.erase.hint_review");
  return t("back_office.erase.hint");
}

/** Why an erase failed, in the user's language when this computer refused it. */
export function eraseFailure(cause: unknown): string {
  if (cause instanceof LegalworkServerError && cause.code === "back_office_erase_running") return t("back_office.erase.running");
  if (cause instanceof LegalworkServerError && cause.code === "back_office_erase_firm_copy") return t("back_office.erase.firm_copy");
  return cause instanceof Error ? cause.message : t("back_office.erase.failed");
}
