import { z } from "zod";

export const requestAssignmentsPage = z.object({
  cursor:z.string().regex(/^[0-9]+$/), hasMore:z.boolean(),
  assignments:z.array(z.object({id:z.uuid(),server:z.string(),subject:z.string(),sequence:z.string().regex(/^[0-9]+$/)})),
});
export type RequestAssignmentsPage = z.infer<typeof requestAssignmentsPage>;

export const requestStatus = z.enum(["new", "in_progress", "waiting", "done"]);
export type RequestStatus = z.infer<typeof requestStatus>;
const requestRow = z.object({
  client:z.string().nullish(),clientName:z.string().nullish(),submitter:z.string().nullish(),submitterName:z.string().nullish(),
  id: z.uuid(),
  subject: z.string(),
  status: requestStatus,
  assignee: z.string().nullish(),
  createdAt: z.iso.datetime({ offset: true }),
});
export const legacyClientRequestsPage = z.object({
  servers: z.array(z.object({ slug: z.string(), title: z.string() })),
  server: z.string().nullable(),
  requests: z.array(requestRow),
  nextCursor: z.string().nullable(),
});
export const clientRequestsPage = z.object({
  clients:z.array(z.object({id:z.string().nullable(),name:z.string().nullable()})).default([]),
  servers: z.array(z.object({ slug: z.string(), title: z.string() })),
  requests: z.array(
    requestRow.extend({ server: z.string(), serverTitle: z.string() }),
  ),
  nextCursor: z.string().nullable(),
  previousCursor: z.string().nullable().optional(),
  statusCounts: z.record(requestStatus, z.int().nonnegative()),
});
export type ClientRequestsPage = z.infer<typeof clientRequestsPage> & {
  origin: string;
};
const historyPage = z.object({
  total: z.int().nonnegative(),
  nextCursor: z.string().nullable(),
});
export const clientRequestDetail = requestRow.extend({
  question: z.string().nullish(),
  receipt: z.uuid(),
  fields: z.record(z.string(), z.json()),
  messages: z.array(
    z.object({
      id: z.uuid(),
      text: z.string(),
      from: z.string(),
      at: z.string(),
    }),
  ),
  files: z.array(z.object({ id: z.uuid(), name: z.string() })),
  messagesPage: historyPage,
  filesPage: historyPage,
});
export const requestAttachment = z.object({
  id: z.uuid(),
  name: z.string(),
  mimeType: z.string(),
  data: z.string(),
});
export const requestReply = z.strictObject({
  text: z.string().trim().min(1).max(16384),
  idempotencyKey: z.uuid(),
});
export type ClientRequestDetail = z.infer<typeof clientRequestDetail>;
export type RequestAttachment = z.infer<typeof requestAttachment>;
