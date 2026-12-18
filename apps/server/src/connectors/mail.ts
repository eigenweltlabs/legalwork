import { z } from "zod";
import { ApiError } from "../errors.js";
import type { ConnectorRequest, StreamingConnectorRequest } from "./request.js";
import { nativePagePath } from "./native.js";
import { checkSignature, isSmimeMessage, isSmimePart, openSmime, responseBuffer } from "./smime.js";

const account = { connectionId: z.string().min(1).max(500).optional() };
const outlookReadOptions = { headers: { Prefer: 'IdType="ImmutableId"' } };
export const mailListInput = z.object({ ...account, query: z.string().max(1000).optional(), folderId: z.string().min(1).max(1000).optional(), labelIds: z.array(z.string().min(1).max(1000)).max(100).optional(), maxResults: z.number().int().min(1).max(50).default(10), pageToken: z.string().max(8192).optional() }).strict();
export const mailMessageInput = z.object({ ...account, messageId: z.string().min(1).max(1000) }).strict();
export const mailAttachmentInput = mailMessageInput.extend({ attachmentId: z.string().min(1).max(1000) }).strict();
export const mailDraftInput = z.object({ ...account,
  to: z.array(z.email()).min(1).max(100), cc: z.array(z.email()).max(100).default([]), bcc: z.array(z.email()).max(100).default([]),
  subject: z.string().max(500).refine((value) => !/[\r\n]/.test(value), "Subject must be a single line."),
  body: z.string().max(200_000),
}).strict();
export const mailStatusInput = z.object(account).strict();

export type MailAttachment = {
  filename: string; mimeType: string | null; expectedSize: number | null;
  response: Response; encoding: "binary" | "base64url-json";
};

type GmailPart = { partId?: string; mimeType?: string; filename?: string; headers?: { name: string; value: string }[]; body?: { data?: string; attachmentId?: string; size?: number }; parts?: GmailPart[] };
const gmailPart: z.ZodType<GmailPart> = z.lazy(() => z.object({
  partId: z.string().optional(), mimeType: z.string().optional(), filename: z.string().optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  body: z.object({ data: z.string().optional(), attachmentId: z.string().optional(), size: z.number().optional() }).optional(),
  parts: z.array(gmailPart).optional(),
}));
const gmailMessage = z.object({ id: z.string(), threadId: z.string().optional(), snippet: z.string().optional(), labelIds: z.array(z.string()).optional(), payload: gmailPart.optional() });
const outlookAddress = z.object({ emailAddress: z.object({ name: z.string().optional(), address: z.string() }) });
const outlookMessage = z.object({ id: z.string(), subject: z.string().nullish(), from: outlookAddress.nullish(),
  toRecipients: z.array(outlookAddress).nullish(), receivedDateTime: z.string().nullish(), hasAttachments: z.boolean().nullish(),
  bodyPreview: z.string().nullish(), conversationId: z.string().nullish(),
  parentFolderId: z.string().optional(), categories: z.array(z.string()).default([]), isRead: z.boolean().optional(), flag: z.object({ flagStatus: z.string() }).optional(),
  body: z.object({ contentType: z.string(), content: z.string() }).nullish(),
  internetMessageHeaders: z.array(z.object({ name: z.string(), value: z.string() })).nullish(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ApiError(502, "connector_api_invalid", "The email provider returned an invalid response.");
  return result.data;
}

function gmailSummary(message: z.infer<typeof gmailMessage>) {
  const header = (name: string) => message.payload?.headers?.find((entry) => entry.name.toLowerCase() === name)?.value ?? null;
  return { id: message.id, threadId: message.threadId ?? null, subject: header("subject"), from: header("from"), to: header("to"), date: header("date"), snippet: message.snippet ?? "", labels: message.labelIds ?? [],
    isRead: !(message.labelIds ?? []).includes("UNREAD"), starred: (message.labelIds ?? []).includes("STARRED"), inInbox: (message.labelIds ?? []).includes("INBOX") };
}

function gmailBody(part: GmailPart | undefined, mimeType: string): string {
  if (!part) return "";
  if (part.mimeType === mimeType && !part.filename && part.body?.data) return Buffer.from(part.body.data, "base64url").toString("utf8");
  return (part.parts ?? []).map((child) => gmailBody(child, mimeType)).filter(Boolean).join("\n");
}

/** A thread for project suggestions contains every message body and no attachment data. */
export async function gmailThread(request: ConnectorRequest, id: string, signal: AbortSignal) {
  const thread = parse(z.object({ messages: z.array(gmailMessage.extend({ internalDate: z.string() })).min(1) }),
    await request("/gmail/v1/users/me/threads/" + encodeURIComponent(id) + "?format=full", { signal }));
  return thread.messages.map(message => {
    const { subject, from, to } = gmailSummary(message);
    const text = gmailBody(message.payload, "text/plain");
    const html = text ? "" : gmailBody(message.payload, "text/html");
    if (!text && !html) throw new Error("Missing message body");
    return { subject, from, to, date: Number(message.internalDate), body: text || html, html: Boolean(html) };
  });
}

function gmailAttachments(part: GmailPart | undefined): { id: string; providerId: string; filename: string; mimeType: string | null; size: number | null }[] {
  if (!part) return [];
  const own = part.filename && part.body?.attachmentId
    ? [{ id: part.partId === undefined ? part.body.attachmentId : `part:${part.partId}`, providerId: part.body.attachmentId, filename: part.filename, mimeType: part.mimeType ?? null, size: part.body.size ?? null }] : [];
  return [...own, ...(part.parts ?? []).flatMap(gmailAttachments)];
}

/** Read S/MIME email from its full MIME and check its signature. Its attachments get smime:<n> identifiers. */
async function smimeView(load: () => Promise<Buffer>) {
  try {
    const content = await openSmime(await load());
    return { body: content.text || content.html, bodyType: content.text ? "text" : "html",
      attachments: content.attachments.map((item, index) => ({ id: `smime:${index}`, filename: item.filename, mimeType: item.mimeType, size: item.content.length })),
      smime: { encrypted: content.encrypted, signed: content.signed, signature: await checkSignature(content) } };
  } catch (error) {
    if (error instanceof ApiError && error.code.startsWith("smime_")) return { smime: { error: error.message } };
    throw error;
  }
}

async function smimeAttachment(load: () => Promise<Buffer>, attachmentId: string): Promise<MailAttachment> {
  const index = /^smime:(\d{1,4})$/.exec(attachmentId)?.[1];
  const item = index === undefined ? undefined : (await openSmime(await load())).attachments[Number(index)];
  if (!item) throw new ApiError(404, "connector_item_not_found", "The requested attachment was not found in this email.");
  return { filename: item.filename, mimeType: item.mimeType, expectedSize: item.content.length, encoding: "binary", response: new Response(new Uint8Array(item.content)) };
}

const gmailMime = async (request: ConnectorRequest, id: string) => Buffer.from(parse(z.object({ raw: z.string() }),
  await request(`/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=raw&fields=raw`)).raw, "base64url");
const outlookMime = async (request: StreamingConnectorRequest, id: string) => responseBuffer(
  await request.response(`/v1.0/me/messages/${encodeURIComponent(id)}/$value`, { ...outlookReadOptions, bytes: true }));

function outlookSummary(message: z.infer<typeof outlookMessage>) {
  return { id: message.id, threadId: message.conversationId ?? null, subject: message.subject ?? "",
    from: message.from?.emailAddress.address ?? null, to: message.toRecipients?.map((item) => item.emailAddress.address) ?? [],
    date: message.receivedDateTime ?? null, snippet: message.bodyPreview ?? "", hasAttachments: message.hasAttachments ?? false,
    folderId: message.parentFolderId ?? null, categories: message.categories, isRead: message.isRead ?? null, flag: message.flag?.flagStatus ?? null };
}

export const gmailAdapter = {
  async test(request: ConnectorRequest) {
    parse(z.object({ emailAddress: z.string() }), await request("/gmail/v1/users/me/profile?fields=emailAddress"));
    return { ok: true, message: "Gmail access verified directly with Google." };
  },
  async list(request: ConnectorRequest, input: z.infer<typeof mailListInput>) {
    if (input.folderId) throw new ApiError(400, "invalid_payload", "Gmail uses labelIds instead of folderId.");
    const query = new URLSearchParams({ maxResults: String(input.maxResults) });
    for (const id of input.labelIds ?? []) query.append("labelIds", id);
    if (input.query) query.set("q", input.query);
    if (input.pageToken) query.set("pageToken", input.pageToken);
    const page = parse(z.object({ messages: z.array(z.object({ id: z.string() })).default([]), nextPageToken: z.string().optional(), resultSizeEstimate: z.number().optional() }),
      await request(`/gmail/v1/users/me/messages?${query}`));
    const messages = await Promise.all(page.messages.map(async ({ id }) => gmailSummary(parse(gmailMessage,
      await request(`/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`)))));
    return { messages, nextPageToken: page.nextPageToken ?? null, resultSizeEstimate: page.resultSizeEstimate ?? null };
  },
  async get(request: ConnectorRequest, input: z.infer<typeof mailMessageInput>) {
    const message = parse(gmailMessage, await request(`/gmail/v1/users/me/messages/${encodeURIComponent(input.messageId)}?format=full`));
    const text = gmailBody(message.payload, "text/plain");
    const result = { ...gmailSummary(message), body: text || gmailBody(message.payload, "text/html"), bodyType: text ? "text" : "html",
      attachments: gmailAttachments(message.payload).map(({ providerId: _providerId, ...attachment }) => attachment) };
    const contentType = message.payload?.headers?.find((header) => header.name.toLowerCase() === "content-type")?.value ?? message.payload?.mimeType;
    return isSmimeMessage(contentType) ? { ...result, ...await smimeView(() => gmailMime(request, input.messageId)) } : result;
  },
  async attachment(request: StreamingConnectorRequest, input: z.infer<typeof mailAttachmentInput>): Promise<MailAttachment> {
    if (input.attachmentId.startsWith("smime:")) return smimeAttachment(() => gmailMime(request, input.messageId), input.attachmentId);
    const path = `/gmail/v1/users/me/messages/${encodeURIComponent(input.messageId)}`;
    const message = parse(gmailMessage, await request(`${path}?format=full&fields=id,payload`));
    const attachment = gmailAttachments(message.payload).find((item) => item.id === input.attachmentId || item.providerId === input.attachmentId);
    if (!attachment && input.attachmentId.startsWith("part:")) throw new ApiError(404, "connector_item_not_found", "The requested attachment was not found in this email.");
    // Gmail can issue a different opaque token on each message read. Stable
    // MIME-part IDs resolve to the current token; older callers can still use
    // their token directly, without requiring equality with a fresh listing.
    return { filename: attachment?.filename ?? "attachment", mimeType: attachment?.mimeType ?? null, expectedSize: attachment?.size ?? null, encoding: "base64url-json",
      response: await request.response(`${path}/attachments/${encodeURIComponent(attachment?.providerId ?? input.attachmentId)}?fields=data`, { bytes: true }) };
  },
  async draft(request: ConnectorRequest, input: z.infer<typeof mailDraftInput>) {
    const headers = [`To: ${input.to.join(", ")}`];
    if (input.cc.length) headers.push(`Cc: ${input.cc.join(", ")}`);
    if (input.bcc.length) headers.push(`Bcc: ${input.bcc.join(", ")}`);
    headers.push(`Subject: =?UTF-8?B?${Buffer.from(input.subject).toString("base64")}?=`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64");
    const body = Buffer.from(input.body).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
    const raw = Buffer.from(`${headers.join("\r\n")}\r\n\r\n${body}`).toString("base64url");
    const result = parse(z.object({ id: z.string(), message: z.object({ id: z.string() }) }), await request("/gmail/v1/users/me/drafts", { method: "POST", body: { message: { raw } } }));
    return { id: result.id, messageId: result.message.id, sent: false };
  },
};

export const outlookAdapter = {
  async test(request: ConnectorRequest) {
    parse(z.object({ value: z.array(z.object({ id: z.string() })) }), await request("/v1.0/me/messages?$top=1&$select=id"));
    return { ok: true, message: "Outlook access verified directly with Microsoft." };
  },
  async list(request: ConnectorRequest, input: z.infer<typeof mailListInput>) {
    if (input.labelIds) throw new ApiError(400, "invalid_payload", "Outlook uses folderId instead of labelIds.");
    const endpoint = input.folderId ? `/v1.0/me/mailFolders/${encodeURIComponent(input.folderId)}/messages` : "/v1.0/me/messages";
    const query = new URLSearchParams({ "$top": String(input.maxResults), "$select": "id,subject,from,toRecipients,receivedDateTime,bodyPreview,hasAttachments,conversationId,parentFolderId,categories,isRead,flag" });
    if (input.query) query.set("$search", `"${input.query.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    const path = input.pageToken ? nativePagePath(input.pageToken, "https://graph.microsoft.com", endpoint) : `${endpoint}?${query}`;
    const page = parse(z.object({ value: z.array(outlookMessage), "@odata.nextLink": z.string().optional() }), await request(path, outlookReadOptions));
    if (page["@odata.nextLink"]) nativePagePath(page["@odata.nextLink"], "https://graph.microsoft.com", endpoint);
    return { messages: page.value.map(outlookSummary), nextPageToken: page["@odata.nextLink"] ?? null };
  },
  async get(request: StreamingConnectorRequest, input: z.infer<typeof mailMessageInput>) {
    const message = parse(outlookMessage, await request(`/v1.0/me/messages/${encodeURIComponent(input.messageId)}?$select=id,subject,from,toRecipients,receivedDateTime,body,bodyPreview,hasAttachments,conversationId,parentFolderId,categories,isRead,flag,internetMessageHeaders`, outlookReadOptions));
    // Graph shows S/MIME email as an empty body with a smime.p7m attachment.
    const attachments = message.hasAttachments || !message.body?.content.trim() ? parse(z.object({ value: z.array(z.object({ id: z.string(), name: z.string(), contentType: z.string(), size: z.number(), "@odata.type": z.string().optional() })) }),
      await request(`/v1.0/me/messages/${encodeURIComponent(input.messageId)}/attachments?$select=id,name,contentType,size`, outlookReadOptions)).value : [];
    const result = { ...outlookSummary(message), body: message.body?.content ?? "", bodyType: message.body?.contentType ?? "text",
      attachments: attachments.map((entry) => ({ id: entry.id, filename: entry.name, mimeType: entry.contentType, size: entry.size })) };
    const contentType = message.internetMessageHeaders?.find((header) => header.name.toLowerCase() === "content-type")?.value;
    // Outlook shows an S/MIME email as one smime.p7m attachment; other .p7m files are signed documents.
    return isSmimeMessage(contentType) || attachments.some((entry) => isSmimePart(null, entry.name))
      ? { ...result, ...await smimeView(() => outlookMime(request, input.messageId)) } : result;
  },
  async attachment(request: StreamingConnectorRequest, input: z.infer<typeof mailAttachmentInput>): Promise<MailAttachment> {
    if (input.attachmentId.startsWith("smime:")) return smimeAttachment(() => outlookMime(request, input.messageId), input.attachmentId);
    const path = `/v1.0/me/messages/${encodeURIComponent(input.messageId)}/attachments/${encodeURIComponent(input.attachmentId)}`;
    const attachment = parse(z.object({ "@odata.type": z.string(), name: z.string(), contentType: z.string() }),
      await request(`${path}?$select=id,name,contentType,size`, outlookReadOptions));
    if (attachment["@odata.type"] !== "#microsoft.graph.fileAttachment") throw new ApiError(400, "attachment_not_file", "This Outlook attachment is not a downloadable file.");
    return { filename: attachment.name, mimeType: attachment.contentType, expectedSize: null, encoding: "binary",
      response: await request.response(`${path}/$value`, { ...outlookReadOptions, bytes: true }) };
  },
  async draft(request: ConnectorRequest, input: z.infer<typeof mailDraftInput>) {
    const recipients = (values: string[]) => values.map((address) => ({ emailAddress: { address } }));
    const draft = parse(z.object({ id: z.string() }), await request("/v1.0/me/messages", { method: "POST", body: {
      subject: input.subject, body: { contentType: "Text", content: input.body },
      toRecipients: recipients(input.to), ccRecipients: recipients(input.cc), bccRecipients: recipients(input.bcc),
    } }));
    return { id: draft.id, messageId: draft.id, sent: false };
  },
};
