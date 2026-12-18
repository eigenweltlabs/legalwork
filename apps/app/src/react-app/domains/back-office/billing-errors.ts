// What a screen says for the server's billing answers (billing read online), in the app's language, never the server's English.
import { LegalworkServerError } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";

const TEXTS = {
  back_office_billing_offline: "back_office.billing_offline",
  back_office_billing_unavailable: "back_office.billing_unavailable",
  // The firm's own refusal: its words are not shown.
  back_office_firm_refused: "back_office.firm_refused",
  back_office_query_cursor: "back_office.firm_refused",
  back_office_report_too_large: "back_office.report_too_large",
  back_office_firm_busy: "back_office.firm_busy",
  back_office_billing_admin_only: "back_office.billing_members.admin_only",
  back_office_type_unavailable: "back_office.type_unavailable",
} as const;
const known = (code: string): code is keyof typeof TEXTS => Object.hasOwn(TEXTS, code);

/** The screen's text for a billing answer of the server, or null for any other error. */
export function billingErrorText(error: unknown) {
  return error instanceof LegalworkServerError && known(error.code) ? t(TEXTS[error.code]) : null;
}
