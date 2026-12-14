import { ApiError } from "../errors.js";

/**
 * Billing read online (step 10c): in a firm's directory that is billing online, these types are read at the firm;
 * the computer holds only the member's own time entries of them.
 */
export const ONLINE_BILLING_OBJECTS: readonly string[] = ["invoices", "billingItems", "feeAgreements", "timeEntries"];
export const BILLING_OFFLINE = "Billing is read online. Connect to see invoices, rates and colleagues' time.";
export const billingOffline = () => new ApiError(503, "back_office_billing_offline", BILLING_OFFLINE);

/** The firm answers but does not offer its record query (404, 405 or 501 there: a firm rolled back to before it). */
export const BILLING_UNAVAILABLE = "Your firm's server cannot show billing right now. Try again in a few minutes.";
export const billingUnavailable = () => new ApiError(503, "back_office_billing_unavailable", BILLING_UNAVAILABLE);
const notOffered = (error: unknown) => error instanceof ApiError && error.code === "back_office_billing_unavailable";

/** The firm cannot show billing: no answer, a timeout, a gateway's 502/503/504, or its record query is not there. */
export const isUnreachable = (error: unknown) => error instanceof ApiError && (error.code === "intake_unreachable" || notOffered(error) ||
  (error.code === "back_office_sync_failed" && [502, 503, 504].includes(Number(error.details))));
/** The answer for such an error (isUnreachable): billing offline, or not offered by the firm. */
export const billingDown = (error: unknown) => notOffered(error) ? billingUnavailable() : billingOffline();
/** What a page or report says of it: billing offline, and `billingUnavailable` when the firm does not offer it. */
export const billingDownMark = (error: unknown) => notOffered(error) ? { billingOffline: true as const, billingUnavailable: true as const } : { billingOffline: true as const };
