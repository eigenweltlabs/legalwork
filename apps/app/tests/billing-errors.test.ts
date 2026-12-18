import { afterEach, expect, test } from "bun:test";
import { LegalworkServerError } from "../src/app/lib/legalwork-server";
import { setLocale } from "../src/i18n";
import { billingErrorText } from "../src/react-app/domains/back-office/billing-errors";

afterEach(() => setLocale("en"));

test("a firm that cannot show billing, and the firm's own refusals, are said in the user's language, never in the firm's words", () => {
  setLocale("de");
  expect(billingErrorText(new LegalworkServerError(503, "back_office_billing_unavailable", "Your firm's server cannot show billing right now. Try again in a few minutes.")))
    .toBe("Der Server Ihrer Kanzlei kann die Abrechnung gerade nicht anzeigen. Bitte versuchen Sie es in einigen Minuten noch einmal.");
  for (const code of ["back_office_firm_refused", "back_office_query_cursor"]) {
    const text = billingErrorText(new LegalworkServerError(400, code, "relation \"back_office_records\" does not exist"));
    expect(text).toBe("Der Server Ihrer Kanzlei konnte dies nicht anzeigen. Bitte versuchen Sie es in einigen Minuten noch einmal.");
  }
  expect(billingErrorText(new LegalworkServerError(500, "internal", "Something else"))).toBeNull();
});
