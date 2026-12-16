/**
 * Plain-language categories for chat errors, keyed by the error type OpenCode
 * records on the failed assistant message (`provider.transport`, ...).
 *
 * `action` is the button that fixes the cause. Every failed turn's card also
 * offers Retry; `retry` marks the failures OpenCode retries itself (rate
 * limits, provider failures, dropped connections, unrecognized provider
 * failures), where Retry is the only button.
 */
import type { UIMessage } from "ai";
import { SYNTHETIC_SESSION_ERROR_MESSAGE_PREFIX } from "../../../../app/types";

export type ChatErrorKind =
  | "connection"
  | "busy"
  | "provider"
  | "timeout"
  | "blocked"
  | "auth"
  | "signin"
  | "quota"
  | "model"
  | "request"
  | "output";

export type ChatErrorAction = "retry" | "model" | "settings" | "account";

export type ChatErrorInfo = { kind: ChatErrorKind; action?: ChatErrorAction };

/** Where a failed turn's card stands in the transcript. */
export type ChatErrorCardState = "latest" | "superseded" | "recovered";

/** OpenCode's own note when it continues an interrupted turn (`CONTINUE_AFTER_INCOMPLETE_STREAM`). */
export const RETRY_TURN_PROMPT =
  "The previous response was interrupted. Continue from where you left off without repeating completed content.";

const BY_TYPE: Record<string, ChatErrorInfo> = {
  "provider.transport": { kind: "connection", action: "retry" },
  "provider.rate-limit": { kind: "busy", action: "retry" },
  "provider.internal": { kind: "provider", action: "retry" },
  "provider.unknown": { kind: "provider", action: "retry" },
  "provider.timeout": { kind: "timeout" },
  "provider.content-filter": { kind: "blocked", action: "model" },
  "provider.auth": { kind: "auth", action: "settings" },
  ProviderAuthError: { kind: "auth", action: "settings" },
  "provider.quota": { kind: "quota", action: "settings" },
  "provider.free-limit": { kind: "quota", action: "settings" },
  "provider.no-route": { kind: "model", action: "model" },
  "provider.unsupported-operation": { kind: "model", action: "model" },
  "provider.invalid-request": { kind: "request" },
  "provider.invalid-output": { kind: "output" },
};

const CONNECTION = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket|connection (?:lost|reset|closed|refused)|network|fetch failed/i;
const BUSY = /\b429\b|too many requests|rate.?limit|at capacity|overloaded/i;
const PROVIDER = /\b5\d\d\b|service unavailable|internal server error|bad gateway|gateway timeout/i;

/** The Eigenwelt key behind this device was replaced or revoked; signing in again on the Account page fixes it. */
export const EIGENWELT_SIGN_IN_EXPIRED: ChatErrorInfo = { kind: "signin", action: "account" };

/** The failed card's buttons: the one that fixes the cause, then Retry. */
export function chatErrorActions(info: ChatErrorInfo): ChatErrorAction[] {
  // A busy model may stay busy; another model answers now.
  const fix = info.kind === "busy" ? "model" : info.action;
  return fix && fix !== "retry" ? [fix, "retry"] : ["retry"];
}

/** The category stored on a synthetic error message, if it is one this module knows. */
export function parseChatErrorInfo(value: unknown): ChatErrorInfo | undefined {
  if (!value || typeof value !== "object" || !("kind" in value)) return undefined;
  const action = "action" in value ? value.action : undefined;
  return [...Object.values(BY_TYPE), EIGENWELT_SIGN_IN_EXPIRED].find((info) => info.kind === value.kind && info.action === action);
}

/** Category from the HTTP status or message alone, for errors without an OpenCode type. */
function fromText(status: number | null, message: string): ChatErrorInfo | undefined {
  if (status === 429 || BUSY.test(message)) return BY_TYPE["provider.rate-limit"];
  if ((status !== null && status >= 500) || PROVIDER.test(message)) return BY_TYPE["provider.internal"];
  if (CONNECTION.test(message)) return BY_TYPE["provider.transport"];
  if (status === 401) return BY_TYPE["provider.auth"];
  return undefined;
}

export function classifyChatError(input: { type?: string | null; status?: number | null; message?: string | null }): ChatErrorInfo | undefined {
  const known = input.type ? BY_TYPE[input.type] : undefined;
  if (known) return known;
  // Other OpenCode v2 types ("tool.execution", "unknown", ...) are not provider
  // failures OpenCode retries. Only untyped and v1 errors ("APIError") are read
  // from their status and text.
  if (input.type && /^[a-z]/.test(input.type)) return undefined;
  return fromText(input.status ?? null, input.message ?? "");
}

/** What a retry card should call an error OpenCode is retrying, which carries only its message. */
export function retryingChatErrorKind(message: string): ChatErrorKind {
  return fromText(null, message)?.kind ?? "provider";
}

export function sessionErrorInfo(message: UIMessage): ChatErrorInfo | undefined {
  const metadata = message.metadata;
  if (!metadata || typeof metadata !== "object" || !("opencode" in metadata)) return undefined;
  const opencode = metadata.opencode;
  return opencode && typeof opencode === "object" && "chatError" in opencode ? parseChatErrorInfo(opencode.chatError) : undefined;
}

/**
 * Where each failed turn stands. A failure followed by more of the same turn
 * was carried on (by OpenCode or the Retry button); a later user message
 * supersedes it; only the last failure is "latest".
 */
export function sessionErrorStates(messages: UIMessage[]) {
  const states = new Map<string, ChatErrorCardState>();
  let later = false;
  let laterInTurn = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const failure = message.id.startsWith(SYNTHETIC_SESSION_ERROR_MESSAGE_PREFIX);
    if (failure)
      states.set(message.id, !later ? "latest" : laterInTurn ? "recovered" : "superseded");
    if (message.role === "user") laterInTurn = false;
    else if (failure || message.parts.length > 0) laterInTurn = true;
    later = later || message.role === "user" || failure || message.parts.length > 0;
  }
  return states;
}
