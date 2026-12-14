/**
 * Billing read online (step 10c): in a firm's directory that is billing online, these types are read at the firm;
 * the computer holds only the member's own time entries of them.
 */
export const ONLINE_BILLING_OBJECTS: readonly string[] = ["invoices", "billingItems", "feeAgreements", "timeEntries"];
