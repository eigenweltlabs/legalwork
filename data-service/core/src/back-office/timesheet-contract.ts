import { z } from "zod";
import {
  TimeDraftSchema, TimePolicySchema, decideTimeCommandSchema,
  reviewTimeCommandSchema, submitTimeCommandSchema, timeSchemaFields,
} from "./timesheet-core.ts";

import { InvoiceDraftInputSchema } from "./timesheet-schema.ts";

export * from "./timesheet-core.ts";

const { id, text, source } = timeSchemaFields;
const ref = z.strictObject({ id, revision: z.number().int().positive() });
export const TimesheetApprovalCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("create"),
    requestId: z.uuid(),
    entry: TimeDraftSchema,
    workerIds: z.array(id).max(100).optional(),
    source: source.optional(),
    proposalDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  ref.extend({ type: z.literal("update"), entry: TimeDraftSchema }),
  ref.extend({ type: z.literal("withdraw") }),
  ref.extend({ type: z.literal("assignBillingClient"), clientId: id }),
  ref.extend({ type: z.literal("declineSuggestion") }),
  reviewTimeCommandSchema,
  submitTimeCommandSchema,
  decideTimeCommandSchema,
  z.strictObject({
    type: z.literal("applyWording"),
    entries: z.array(ref.extend({ before: text, after: text })).min(1).max(1000),
  }),
  z.strictObject({ type: z.literal("policy"), policy: TimePolicySchema }),
  z.strictObject({ type: z.literal("createInvoice"), requestId: z.uuid(), invoice: InvoiceDraftInputSchema }),
]);
export type TimesheetApprovalCommand = z.infer<typeof TimesheetApprovalCommandSchema>;

/**
 * The part of the timesheet an answer holds: LegalWork's window (timesheet-schema.ts, copied), cut by
 * inTimesheetWindow. The firm matches a window of bookings only by the keys the answer shows the
 * caller (firmTimesheet), and refuses a window part given more than once (the route).
 */
export { TimesheetWindowSchema, inTimesheetWindow, type TimesheetWindow } from "./timesheet-schema.ts";
