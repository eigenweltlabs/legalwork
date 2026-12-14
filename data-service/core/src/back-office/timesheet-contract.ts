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
 * The part of the timesheet an answer holds (query `from`, `to`: service dates, both included;
 * `workerIds`, `matterIds`, `groupIds`, `proposalDigests`: comma-separated): the entries in it, and the
 * invoices issued in it for those matters. With `groupIds` or `proposalDigests`, only the entries of
 * these bookings or under these digests, by the keys the answer shows the caller, on any date, and
 * no invoices. A window part given more than once is refused. Without one, all, as always. A firm
 * that honours it names it in the answer (`window`). As LegalWork's (packages/types timesheet.ts).
 */
export const TimesheetWindowSchema = z.strictObject({
  from: z.iso.date().optional(), to: z.iso.date().optional(),
  workerIds: z.array(id).min(1).max(100).optional(), matterIds: z.array(id).min(1).max(100).optional(),
  groupIds: z.array(id).min(1).max(100).optional(),
  proposalDigests: z.array(z.string().regex(/^[a-f\d]{64}$/)).min(1).max(100).optional(),
}).refine(window => !window.from || !window.to || window.from <= window.to, { message: "The window ends before it starts.", path: ["to"] });
export type TimesheetWindow = z.infer<typeof TimesheetWindowSchema>;
