import { ApiError } from "../errors.js";

/**
 * Billing read online (step 10c): in a firm's directory that is billing online, these types are read at the firm;
 * the computer holds only the member's own time entries of them.
 */
export const ONLINE_BILLING_OBJECTS: readonly string[] = ["invoices", "billingItems", "feeAgreements", "timeEntries"];
export const BILLING_OFFLINE = "Billing is read online. Connect to see invoices, rates and colleagues' time.";
export const billingOffline = () => new ApiError(503, "back_office_billing_offline", BILLING_OFFLINE);

/** The firm could not be reached: no answer, a timeout, or a gateway's 502/503/504. */
export const isUnreachable = (error: unknown) => error instanceof ApiError &&
  (error.code === "intake_unreachable" || (error.code === "back_office_sync_failed" && [502, 503, 504].includes(Number(error.details))));
