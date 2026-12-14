import { randomUUID } from "node:crypto";
import { fetchAnswerWithin, PLATFORM_ANSWER_MS, PLATFORM_UPLOAD_ANSWER_MS } from "./platform-answer-timeout.js";
import { ApiError } from "./errors.js";
import { billingUnavailable } from "./back-office/billing-online.js";
import { eigenweltDataTarget } from "./eigenwelt-endpoints.js";

/**
 * Client for the Eigenwelt platform "Intake" — the firm's shared inbox, where
 * submissions arriving at an org intake address are triaged into tasks. Every
 * call carries `Authorization: Bearer <token>` where the token is the per-firm
 * platformToken minted at sign-in; the token never leaves the server, so the
 * app and the agent tools only ever see the relayed JSON.
 *
 * Only the TASK-facing routes live here. Endpoint, API-key and submission
 * administration is browser-session-only on the platform (a desktop token can
 * never reach it), so relaying it would be dead weight that only widens what a
 * stolen desktop token could do.
 */

// Mirrors the platform's shared shapes (spec of record: Linear EIG-165).
export type IntakeAttachment = {
  id: string;
  filename: string;
  contentType: string;
  size: number;
};

export type IntakeMember = {
  canRecordTimeFor?: boolean;
  userId: string;
  name: string | null;
  email: string | null;
  role: string;
};

export type IntakeTaskNoteSource = "member" | "agent";

/** One entry of a task's history. Written by a member, or by an agent for them. */
export type IntakeTaskNote = {
  id: string;
  body: string;
  source: IntakeTaskNoteSource;
  authorUserId: string;
  authorName: string | null;
  authorEmail: string | null;
  createdAt: string;
};

/** Feature key the platform grants on plans that include Intake. */
export const EIGENWELT_INTAKE_FEATURE = "intake";

/**
 * Relay guards, mirrored client-side. The AUTHORITATIVE attachment limit is the
 * endpoint's own `maxAttachmentBytes` (the platform answers 413 `too_large`);
 * these only stop the relay from buffering an unbounded upload in memory on its
 * way to the platform.
 */
export const EIGENWELT_INTAKE_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const EIGENWELT_INTAKE_MAX_UPLOAD_FILES = 20;
const INTAKE_NOT_ENTITLED_MESSAGE =
  "Intake is not included in your firm's Eigenwelt plan. An organization admin can add it.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Entitlement + client
// ---------------------------------------------------------------------------

export type IntakeClient = {
  platformURL: string;
  platformToken: string;
  signal?: AbortSignal;
  /**
   * The current token for this client's address, refreshed first when `force`
   * (after a 401) or when it is about to run out; null when there is none or
   * the firm's data moved elsewhere. A client with it outlives its first
   * token: a 401 is refreshed once and the request sent again.
   */
  renew?: (force: boolean) => Promise<string | null>;
};

/**
 * Build a platform client from a stored connection, or fail with a clear 403.
 *
 * Deliberately NOT gated on the `intake` feature: the task routes serve every
 * signed-in firm, because a firm's own (desktop) tasks sync with its account
 * on any plan. `intake` only decides whether mail can arrive at the firm's
 * addresses, and the platform enforces that where it matters — its
 * `not_entitled` answers are mapped onto `intake_not_entitled` below.
 */
export function requireIntakeClient(connection: Parameters<typeof eigenweltDataTarget>[0]): IntakeClient {
  // The firm's own data service when it has one, otherwise the platform.
  const target = eigenweltDataTarget(connection);
  const platformURL = target?.url ?? "";
  const platformToken = target?.token ?? "";
  if (!platformURL || !platformToken) {
    throw new ApiError(
      403,
      "intake_not_connected",
      "Syncing tasks needs an Eigenwelt account. Sign in with Eigenwelt to enable it.",
    );
  }
  return { platformURL, platformToken };
}

// ---------------------------------------------------------------------------
// Platform intake HTTP client
// ---------------------------------------------------------------------------

type IntakeFetchInit = {
  /** Bytes routes ask for anything; JSON routes leave this at application/json. */
  accept?: string;
  body?: BodyInit;
  /** Omitted for FormData, so fetch can attach the multipart boundary itself. */
  contentType?: string;
};

let accessOutdated: (() => void) | null = null;

/**
 * What to do when an answer says this computer's access is out of date: the
 * firm's data moved to its own data service, or a token was refused (revoked
 * after a role change, say). A sign-in refresh brings the current ones.
 */
export function onAccessOutdated(handler: (() => void) | null): void {
  accessOutdated = handler;
}

export async function intakeFetch(
  client: IntakeClient,
  method: string,
  path: string,
  init: IntakeFetchInit = {},
): Promise<Response> {
  const used = client.platformToken;
  try {
    return await intakeSend(client, method, path, init);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401) || !client.renew) throw error;
    // Expired between rounds or mid-round: refresh once, and send it again with the new token.
    const fresh = client.platformToken !== used ? client.platformToken : await client.renew(true).catch(() => null);
    if (!fresh || fresh === used) throw error;
    client.platformToken = fresh;
    return intakeSend(client, method, path, init);
  }
}

async function intakeSend(
  client: IntakeClient,
  method: string,
  path: string,
  init: IntakeFetchInit,
): Promise<Response> {
  const timesheet = path === "/api/back-office/timesheet" || path.startsWith("/api/back-office/timesheet?");
  const requestId = timesheet ? randomUUID() : undefined;
  let response: Response;
  try {
    response = await fetchAnswerWithin(`${client.platformURL}${path}`, {
      method,
      // The platform never redirects an API call: a redirect is a gate turning
      // the request away (to its sign-in page, say), and following it would
      // hand back an HTML page with a 200.
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${client.platformToken}`,
        Accept: init.accept ?? "application/json",
        ...(requestId ? { "X-Request-Id": requestId } : {}),
        ...(init.contentType === undefined ? {} : { "Content-Type": init.contentType }),
      },
      body: init.body,
      signal: client.signal,
    }, init.body === undefined ? PLATFORM_ANSWER_MS : PLATFORM_UPLOAD_ANSWER_MS);
  } catch {
    throw new ApiError(502, "intake_unreachable", "Could not reach the Eigenwelt intake service.");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new ApiError(
      502,
      "intake_redirected",
      "The Eigenwelt intake service redirected the request instead of answering it.",
    );
  }
  if (!response.ok) {
    if (requestId && response.status >= 500) {
      const upstreamId = response.headers.get("x-request-id");
      console.warn("[back-office] Model API timesheet request failed", {
        requestId, status: response.status,
        ...(upstreamId && upstreamId !== requestId && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(upstreamId)
          ? { upstreamRequestId: upstreamId } : {}),
      });
    }
    throw await intakeFailure(response, path);
  }
  return response;
}

export async function intakeRequest(
  client: IntakeClient,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await intakeFetch(client, method, path, {
    body: body === undefined ? undefined : JSON.stringify(body),
    contentType: body === undefined ? undefined : "application/json",
  });
  const text = await response.text();
  return text ? parseJsonBody(text) : null;
}

/** A 2xx body that is not JSON came from the wrong responder (an HTML page, a
 *  proxy). It must fail, not read as "nothing there". */
function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(
      502,
      "intake_bad_response",
      "The Eigenwelt intake service sent a response LegalWork could not read.",
    );
  }
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Read the platform's `{ code, message }` error body, tolerating a non-JSON body. */
function errorFrom(text: string): { code: string; message: string } {
  const json = text ? safeParseJson(text) : null;
  if (isRecord(json)) {
    const code = typeof json.code === "string" ? json.code : "";
    const message =
      typeof json.message === "string" ? json.message : typeof json.error === "string" ? json.error : "";
    return { code, message };
  }
  return { code: "", message: text.trim().slice(0, 500) };
}

async function intakeFailure(response: Response, path: string): Promise<ApiError> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    // A truncated error body still maps by status below.
  }
  const { code, message } = errorFrom(text);
  const json = text ? safeParseJson(text) : null;
  if (response.status === 501 && (path === "/api/back-office/timesheet" || /^\/api\/back-office\/timesheet[/?]/.test(path)))
    return new ApiError(501, "timesheet_service_unavailable", "The firm has not implemented the timesheet service.");
  if (response.status === 422 && path.split("?")[0] === "/api/back-office/timesheet")
    return new ApiError(422, "intake_invalid_request", message || "The timesheet request was rejected.");
  // Checked before the status switch: the plan gate is the one 403 the app
  // renders differently (an upsell rather than "you can't do that").
  if (code === "not_entitled") {
    return new ApiError(403, "intake_not_entitled", message || INTAKE_NOT_ENTITLED_MESSAGE);
  }
  // The firm's data moved to its own data service: the next sign-in refresh names it.
  if (response.status === 409 && code === "data_service_required") {
    accessOutdated?.();
    return new ApiError(409, "data_service_required", "Your firm's data moved to its own server. LegalWork is switching over.");
  }
  if (response.status === 401) accessOutdated?.();
  // The firm's record query (billing read online): its own refusal; a refused cursor (its 400 says so in words) as the computer's own.
  if (path === "/api/back-office/query" && response.status === 403 && code === "forbidden")
    return new ApiError(403, "back_office_type_unavailable", message || "This record type is unavailable.");
  if (path === "/api/back-office/billing-members" && response.status === 403)
    return new ApiError(403, "back_office_billing_admin_only", message || "Only a firm administrator can choose who sees billing.");
  // A firm that does not offer the record query (rolled back to before it): billing cannot be shown, as without the firm.
  if (path === "/api/back-office/query" && [404, 405, 501].includes(response.status)) return billingUnavailable();
  if (path === "/api/back-office/query" && ![401, 403, 429, 502, 503, 504].includes(response.status) && message)
    return new ApiError(response.status >= 500 ? 502 : response.status, code === "back_office_query_cursor" || message.startsWith("This page belongs to another query") ? "back_office_query_cursor" : "back_office_firm_refused", message);
  // Records from other systems: the firm's answer says why (`reason`), and back-office/external.ts reads it by its status.
  if (response.status !== 401 && path.startsWith("/api/back-office/external"))
    return new ApiError(response.status, code || "back_office_external_failed", message || `Your firm's server refused the request (HTTP ${response.status}).`,
      { code, message, ...(isRecord(json) && typeof json.reason === "string" ? { reason: json.reason } : {}) });
  switch (response.status) {
    case 400:
      return new ApiError(400, "intake_invalid_request", message || "The intake request was rejected.");
    case 401:
      return new ApiError(401, "intake_unauthorized", message || "This Eigenwelt session can no longer reach intake.");
    case 403:
      return new ApiError(403, "intake_forbidden", message || "Your firm's plan does not allow this intake action.");
    case 404:
      return new ApiError(404, "intake_not_found", message || "That intake task no longer exists.");
    case 409:
      // The body says what conflicted (a document's newer version, the upload
      // chunks still missing); the sync reads it from the details.
      return new ApiError(
        409,
        "intake_conflict",
        message || "That intake task changed since you loaded it.",
        isRecord(json) ? json : undefined,
      );
    case 413:
      return new ApiError(413, "intake_too_large", message || "That attachment is larger than this endpoint allows.");
    case 429:
      // `details.retryAfter`: the seconds the answer asks to wait (Retry-After), when it says so.
      return new ApiError(429, "intake_rate_limited", message || "Too many intake requests. Please try again shortly.",
        { retryAfter: Number(response.headers.get("retry-after")) || null });
    default:
      if (path === "/api/back-office" || path.startsWith("/api/back-office/")) {
        return new ApiError(502, "back_office_sync_failed", `Back Office could not sync with the firm (HTTP ${response.status}).`, response.status);
      }
      return new ApiError(502, "intake_request_failed", message || `The intake request failed (HTTP ${response.status}).`);
  }
}

// ---------------------------------------------------------------------------
// Response parsing — field by field, so a half-shaped task never reaches the app
// ---------------------------------------------------------------------------

function toText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toNullableText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function toAttachments(value: unknown): IntakeAttachment[] {
  if (!Array.isArray(value)) return [];
  const attachments: IntakeAttachment[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = toText(entry.id);
    if (!id) continue;
    attachments.push({
      id,
      filename: toText(entry.filename),
      contentType: toText(entry.contentType) || "application/octet-stream",
      size: typeof entry.size === "number" && Number.isFinite(entry.size) ? entry.size : 0,
    });
  }
  return attachments;
}

/** A task's history, oldest first, as the platform sends it. Entries without an
 * id or a body are dropped rather than shown as blank rows. */
function toTaskNotes(value: unknown): IntakeTaskNote[] {
  if (!Array.isArray(value)) return [];
  const notes: IntakeTaskNote[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = toText(entry.id);
    const body = toText(entry.body);
    if (!id || !body) continue;
    notes.push({
      id,
      body,
      source: entry.source === "agent" ? "agent" : "member",
      authorUserId: toText(entry.authorUserId),
      authorName: toNullableText(entry.authorName),
      authorEmail: toNullableText(entry.authorEmail),
      createdAt: toText(entry.createdAt),
    });
  }
  return notes;
}

function parseIntakeMember(value: unknown): IntakeMember | null {
  if (!isRecord(value)) return null;
  const userId = toText(value.userId);
  if (!userId) return null;
  return {
    userId,
    name: toNullableText(value.name),
    email: toNullableText(value.email),
    role: toText(value.role),
    ...(value.canRecordTimeFor === true ? { canRecordTimeFor: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// A task's parts at the firm: notes, attachments, the intake submission
// ---------------------------------------------------------------------------

const recordPath = (taskId: string) => `/api/back-office/records/${encodeURIComponent(taskId)}`;

/** The attachment a write answered with: the item, `{ attachment }`, or `{ attachments: [it] }`. */
function writtenAttachment(json: unknown): IntakeAttachment | null {
  if (!isRecord(json)) return null;
  return toAttachments([json])[0] ?? toAttachments([json.attachment])[0] ?? toAttachments(json.attachments)[0] ?? null;
}

export async function recordListNotes(client: IntakeClient, taskId: string): Promise<IntakeTaskNote[]> {
  const json = await intakeRequest(client, "GET", `${recordPath(taskId)}/notes`);
  return toTaskNotes(isRecord(json) ? json.notes : null);
}

/** One note of the task's history, under the computer's own id: sent again, it is still one note. */
/** A note with who wrote it: the member, or the agent for them (the firm's default is the member). */
export async function recordAddNote(client: IntakeClient, taskId: string, note: { id: string; body: string; createdAt: string; source: IntakeTaskNoteSource }): Promise<void> {
  await intakeRequest(client, "POST", `${recordPath(taskId)}/notes`, note);
}

export async function recordListAttachments(client: IntakeClient, taskId: string): Promise<IntakeAttachment[]> {
  const json = await intakeRequest(client, "GET", `${recordPath(taskId)}/attachments`);
  return toAttachments(isRecord(json) ? json.attachments : null);
}

/**
 * Upload ONE attachment under the computer's own id (form field `id` and `files[]`).
 * The same upload sent again comes back as the attachment that exists already.
 */
export async function recordUploadAttachment(
  client: IntakeClient,
  taskId: string,
  file: { id: string; filename: string; contentType: string; bytes: Uint8Array },
): Promise<IntakeAttachment | null> {
  if (file.bytes.byteLength > EIGENWELT_INTAKE_MAX_UPLOAD_BYTES) {
    throw new ApiError(413, "intake_too_large", `"${file.filename}" is larger than 25 MiB.`);
  }
  const form = new FormData();
  form.append("id", file.id);
  form.append("files[]", new File([file.bytes as BlobPart], file.filename, { type: file.contentType }), file.filename);
  const response = await intakeFetch(client, "POST", `${recordPath(taskId)}/attachments`, { body: form });
  const text = await response.text();
  return writtenAttachment(text ? parseJsonBody(text) : null);
}

export async function recordDeleteAttachment(client: IntakeClient, taskId: string, attachmentId: string): Promise<void> {
  await intakeRequest(client, "DELETE", `${recordPath(taskId)}/attachments/${encodeURIComponent(attachmentId)}`);
}

/** One attachment's bytes. */
export async function recordDownloadAttachment(client: IntakeClient, taskId: string, attachmentId: string): Promise<Uint8Array> {
  const response = await intakeFetch(client, "GET", `${recordPath(taskId)}/attachments/${encodeURIComponent(attachmentId)}`, { accept: "*/*" });
  return new Uint8Array(await response.arrayBuffer());
}

/** The submission an Intake task was filed from; null when the task came from no submission. */
export async function recordIntakeSubmission(client: IntakeClient, taskId: string): Promise<unknown> {
  try {
    const json = await intakeRequest(client, "GET", `${recordPath(taskId)}/intake`);
    return isRecord(json) ? json.submission ?? null : null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function intakeListMembers(client: IntakeClient): Promise<IntakeMember[]> {
  const json = await intakeRequest(client, "GET", "/api/intake/members");
  // The contract returns a bare array; tolerate a `{ members }` envelope too.
  const raw = Array.isArray(json) ? json : isRecord(json) && Array.isArray(json.members) ? json.members : [];
  const members: IntakeMember[] = [];
  for (const entry of raw) {
    const member = parseIntakeMember(entry);
    if (member) members.push(member);
  }
  return members;
}
