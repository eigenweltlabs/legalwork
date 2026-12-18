import { z } from "zod";
import { ApiError } from "../errors.js";
import { renderEml } from "../email-drafts/eml.js";
import type { EmailDraft } from "../email-drafts/schema.js";
import { parseNative } from "./native.js";
import type { StreamingConnectorRequest } from "./request.js";

// Microsoft Graph accepts at most 4 MB per request. A MIME draft is sent base64-encoded
// and a small attachment as base64 JSON, so each stays below 3 MB before encoding.
// https://learn.microsoft.com/graph/outlook-large-attachments
const REQUEST_BYTES = 3 * 1024 * 1024;
const UPLOAD_HOSTS = ["outlook.office.com", "outlook.office365.com"];
const immutableIds = { Prefer: 'IdType="ImmutableId"' };
const savedMessage = z.object({ id: z.string(), changeKey: z.string(), webLink: z.string().optional() });
const attachmentPage = z.object({ value: z.array(z.object({ id: z.string() })), "@odata.nextLink": z.string().optional() });

async function createFromMime(request: StreamingConnectorRequest, mime: Buffer) {
  return parseNative(savedMessage, await request("/v1.0/me/messages", { method: "POST", rawBody: new Blob([mime.toString("base64")]), headers: { "Content-Type": "text/plain", ...immutableIds } }));
}

/** Save a reviewed draft in Outlook. A draft too large for one Graph request is created
 * without attachments first; each attachment from the reviewed snapshot then follows
 * separately. An incomplete draft is removed so it is never left in the mailbox. */
export async function saveOutlookDraft(request: StreamingConnectorRequest, draft: EmailDraft, mime: Buffer) {
  if (mime.length <= REQUEST_BYTES) return createFromMime(request, mime);
  const { default: PostalMime } = await import("postal-mime");
  const { attachments } = await PostalMime.parse(mime, { attachmentEncoding: "arraybuffer" });
  const message = Buffer.from(renderEml(draft, []));
  if (message.length > REQUEST_BYTES) throw new ApiError(413, "connector_email_size", "This email's text is too large for Outlook. Shorten it or export the draft.");
  const saved = await createFromMime(request, message);
  const path = `/v1.0/me/messages/${encodeURIComponent(saved.id)}`;
  try {
    for (const item of attachments) {
      if (typeof item.content === "string") throw new ApiError(500, "connector_attachment_invalid", "An attachment could not be read.");
      await addAttachment(request, path, item.filename ?? "attachment", item.mimeType, item.content instanceof ArrayBuffer ? Buffer.from(item.content) : Buffer.from(item.content));
    }
    let stored = 0;
    for (let page: string | undefined = `${path}/attachments?$select=id&$top=100`; page;) {
      const result: z.infer<typeof attachmentPage> = parseNative(attachmentPage, await request(page, { headers: immutableIds }));
      stored += result.value.length;
      // Graph lists at most 100 attachments per page. Its next-page link never leaves Graph.
      const next: URL | undefined = result["@odata.nextLink"] ? new URL(result["@odata.nextLink"]) : undefined;
      page = next?.origin === "https://graph.microsoft.com" ? `${next.pathname}${next.search}` : undefined;
    }
    if (stored !== attachments.length) throw new ApiError(502, "connector_api_invalid", "Outlook did not keep every attachment.");
    const current = parseNative(z.object({ changeKey: z.string(), isDraft: z.boolean() }), await request(`${path}?$select=changeKey,isDraft`, { headers: immutableIds }));
    if (!current.isDraft) throw new ApiError(502, "connector_api_invalid", "Outlook did not keep the email as a draft.");
    return { ...saved, changeKey: current.changeKey };
  } catch (error) {
    // DELETE would only move the incomplete draft to Deleted Items.
    const removed = await request(`${path}/permanentDelete`, { method: "POST", empty: true, headers: immutableIds })
      .then(() => true, (cleanup: unknown) => cleanup instanceof ApiError && cleanup.status === 404);
    if (!removed) throw new ApiError(502, "connector_draft_incomplete", "Outlook kept this draft without all of its attachments. Delete it from Outlook Drafts, then try again.");
    // Nothing remains in the mailbox, so the reviewed draft can be saved again.
    if (error instanceof ApiError && error.code === "connector_request_rejected") throw new ApiError(error.status, error.code, "Outlook rejected an attachment. The email may exceed your mailbox's size limit. Reduce its attachments or export the draft.", error.details);
    if (error instanceof ApiError && error.status < 500) throw error;
    throw new ApiError(409, "connector_attachment_upload_failed", "Outlook could not store the attachments, so no draft was kept. Try again, or export the draft.");
  }
}

async function addAttachment(request: StreamingConnectorRequest, path: string, name: string, contentType: string, data: Buffer) {
  if (data.length < REQUEST_BYTES) {
    await request(`${path}/attachments`, { method: "POST", headers: immutableIds, body: { "@odata.type": "#microsoft.graph.fileAttachment", name, contentType, contentBytes: data.toString("base64") } });
    return;
  }
  const session = parseNative(z.object({ uploadUrl: z.string() }), await request(`${path}/attachments/createUploadSession`, { method: "POST", headers: immutableIds,
    body: { AttachmentItem: { attachmentType: "file", name, size: data.length, contentType, isInline: false } } }));
  const url = uploadUrl(session.uploadUrl);
  let offset = 0;
  while (offset < data.length) {
    // Recheck the account and write permission before each range, as for other long uploads.
    await request.assertWrite();
    const end = Math.min(offset + REQUEST_BYTES, data.length);
    const response = await uploadRange(url, data, offset, end);
    if (response.status === 201) {
      await response.body?.cancel();
      if (end === data.length) return;
      break;
    }
    const next = parseNative(z.object({ nextExpectedRanges: z.array(z.string()).min(1) }), await response.json().catch(() => null)).nextExpectedRanges[0];
    const start = Number(/^\d+/.exec(next)?.[0]);
    if (!Number.isSafeInteger(start) || start <= offset || start >= data.length) break;
    offset = start;
  }
  throw new ApiError(502, "connector_api_invalid", "Outlook did not confirm an attachment upload.");
}

/** Graph returns a pre-authenticated Outlook URL. Never send the OAuth token to it. */
function uploadUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new ApiError(502, "connector_api_invalid", "Outlook returned an invalid upload address."); }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !UPLOAD_HOSTS.includes(url.hostname)) {
    throw new ApiError(502, "connector_api_invalid", "Outlook returned an invalid upload address.");
  }
  return url;
}

async function uploadRange(url: URL, data: Buffer, start: number, end: number) {
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, { method: "PUT", redirect: "error", signal: AbortSignal.timeout(120_000), body: new Uint8Array(data.subarray(start, end)),
        headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes ${start}-${end - 1}/${data.length}` } });
    } catch { response = undefined; }
    if (response?.ok) return response;
    await response?.body?.cancel();
    // Resend the same range after a network failure, throttling or a server error.
    if (attempt >= 3 || (response && response.status !== 429 && response.status < 500)) {
      console.warn(`[connectors] Outlook Email attachment upload returned ${response?.status ?? "no response"}`);
      // Outlook refused the range, for example because the email is over the mailbox's size limit.
      if (response && response.status >= 400 && response.status < 500 && response.status !== 429) throw new ApiError(400, "connector_request_rejected", "Outlook rejected an attachment.", { providerStatus: response.status });
      throw new ApiError(502, "connector_api_failed", "Outlook could not store an attachment.");
    }
    const retryAfter = Number(response?.headers.get("Retry-After"));
    await new Promise(resolve => setTimeout(resolve, Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 1000 * 2 ** attempt));
  }
}
