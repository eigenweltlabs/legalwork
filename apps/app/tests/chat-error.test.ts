import { expect, test } from "bun:test";
import type { UIMessage } from "ai";
import type { SessionStatus } from "@opencode/client";
import { keepLiveRetry } from "../src/react-app/domains/session/sync/session-sync";
import { EIGENWELT_SIGN_IN_EXPIRED, chatErrorActions, classifyChatError, parseChatErrorInfo, retryingChatErrorKind, sessionErrorInfo, sessionErrorStates } from "../src/react-app/domains/session/sync/chat-error";
import { createSessionErrorUIMessage, describeChatError } from "../src/react-app/domains/session/sync/usechat-adapter";
import { eigenweltSignInExpiredMessage } from "../src/react-app/domains/session/sync/eigenwelt-provider-error";

test("only failures OpenCode retries itself offer Retry", () => {
  for (const type of ["provider.transport", "provider.rate-limit", "provider.internal", "provider.unknown"])
    expect(classifyChatError({ type })?.action).toBe("retry");
  for (const type of ["provider.content-filter", "provider.auth", "provider.quota", "provider.timeout", "provider.invalid-request", "provider.invalid-output", "provider.no-route"])
    expect(classifyChatError({ type })?.action).not.toBe("retry");
  expect(classifyChatError({ type: "provider.content-filter" })).toEqual({ kind: "blocked", action: "model" });
  expect(classifyChatError({ type: "tool.execution", message: "Tool failed" })).toBeUndefined();
  // Other v2 types are never guessed from their text; untyped and v1 errors are.
  expect(classifyChatError({ type: "tool.execution", message: "fetch failed" })).toBeUndefined();
  expect(classifyChatError({ type: "unknown", message: "ECONNREFUSED 127.0.0.1" })).toBeUndefined();
  expect(classifyChatError({ type: "APIError", status: 503, message: "Service unavailable" })?.action).toBe("retry");
});

test("errors without an OpenCode type are classified by status and message", () => {
  expect(classifyChatError({ message: "exceeded retry limit, last status: 429 Too Many Requests" })?.kind).toBe("busy");
  expect(classifyChatError({ status: 503, message: "Service unavailable" })?.kind).toBe("provider");
  expect(classifyChatError({ message: "Connection lost while reading the response: ECONNRESET" })?.kind).toBe("connection");
  expect(retryingChatErrorKind("Selected model is at capacity. Please try a different model.")).toBe("busy");
  expect(retryingChatErrorKind("Something odd")).toBe("provider");
});

test("a failed turn keeps its category, and dedicated recovery messages keep none", () => {
  const dropped = describeChatError({ type: "provider.transport", message: "Connection lost while reading the response: ECONNRESET", status: 200 }, "Session failed", "eigenwelt");
  expect(dropped.info).toEqual({ kind: "connection", action: "retry" });
  expect(dropped.text).toContain("ECONNRESET");
  expect(sessionErrorInfo(createSessionErrorUIMessage("msg_1", dropped.text, { error: dropped.info }))).toEqual(dropped.info);
  expect(describeChatError({ type: "provider.invalid-request", message: "Request too large", status: 413 }).info).toBeUndefined();
  expect(parseChatErrorInfo({ kind: "connection", action: "model" })).toBeUndefined();
});

test("an expired Eigenwelt sign-in keeps its message and offers the Account page", () => {
  const expired = describeChatError({ type: "provider.auth", message: "Authentication Error, Invalid proxy server token passed.", status: 401 }, "Session failed", "eigenwelt");
  expect(expired).toEqual({ text: eigenweltSignInExpiredMessage(), info: { kind: "signin", action: "account" } });
  expect(sessionErrorInfo(createSessionErrorUIMessage("msg_2", expired.text, { error: expired.info }))).toEqual(expired.info);
  expect(describeChatError({ type: "provider.auth", message: "Incorrect API key provided.", status: 401 }, "Session failed", "openai").info).toEqual({ kind: "auth", action: "settings" });
});

const user = (id: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text: "Question" }] });
const reply = (id: string): UIMessage => ({ id, role: "assistant", parts: [{ type: "text", text: "Answer" }] });
const failure = (id: string, type: string) => createSessionErrorUIMessage(id, "failed", { error: classifyChatError({ type }) });

test("a carried-on failure is recovered, the last failure is latest, earlier ones are superseded", () => {
  const dropped = failure("a1", "provider.transport");
  const blocked = failure("a2", "provider.content-filter");
  const states = sessionErrorStates([user("u1"), reply("a1"), dropped, blocked]);
  expect(states.get(dropped.id)).toBe("recovered");
  expect(states.get(blocked.id)).toBe("latest");

  const retried = failure("a3", "provider.rate-limit");
  expect(sessionErrorStates([user("u1"), retried]).get(retried.id)).toBe("latest");
  expect(sessionErrorStates([user("u1"), retried, reply("a4")]).get(retried.id)).toBe("recovered");
  expect(sessionErrorStates([user("u1"), retried, user("u2"), reply("a5")]).get(retried.id)).toBe("superseded");
  const filtered = failure("a6", "provider.content-filter");
  expect(sessionErrorStates([user("u1"), filtered, user("u2")]).get(filtered.id)).toBe("superseded");
  // OpenCode also continues an answer that stopped early, which has no Retry button.
  const cutOff = failure("a8", "provider.invalid-output");
  expect(sessionErrorStates([user("u1"), cutOff, reply("a9")]).get(cutOff.id)).toBe("recovered");
});

test("a live retry countdown survives busy polls and snapshots until the next attempt", () => {
  const retry: SessionStatus = { type: "retry", attempt: 3, message: "Connection lost", next: Date.now() + 8_000 };
  expect(keepLiveRetry(retry, { type: "busy" })).toBe(retry);
  expect(keepLiveRetry(retry, { type: "idle" })).toEqual({ type: "idle" });
  expect(keepLiveRetry({ type: "busy" }, retry)).toBe(retry);
  expect(keepLiveRetry(undefined, { type: "busy" })).toEqual({ type: "busy" });
  // A countdown whose time has passed (an old saved snapshot) is not brought back.
  const expired: SessionStatus = { type: "retry", attempt: 2, message: "Connection lost", next: Date.now() - 60_000 };
  expect(keepLiveRetry({ type: "busy" }, expired)).toEqual({ type: "busy" });
  expect(keepLiveRetry(expired, { type: "busy" })).toEqual({ type: "busy" });
});

test("every failed card offers Retry after the button that fixes the cause", () => {
  expect(chatErrorActions({ kind: "connection", action: "retry" })).toEqual(["retry"]);
  expect(chatErrorActions({ kind: "busy", action: "retry" })).toEqual(["model", "retry"]);
  expect(chatErrorActions({ kind: "blocked", action: "model" })).toEqual(["model", "retry"]);
  expect(chatErrorActions({ kind: "auth", action: "settings" })).toEqual(["settings", "retry"]);
  expect(chatErrorActions(EIGENWELT_SIGN_IN_EXPIRED)).toEqual(["account", "retry"]);
  expect(chatErrorActions({ kind: "timeout" })).toEqual(["retry"]);
});
