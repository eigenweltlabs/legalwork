import { expect, test } from "bun:test";
import type { SessionActive, SessionMessageInfo } from "@opencode/client";
import { sessionStatus } from "./session-read-model.js";

const assistant = (completed: number | undefined, retryAt: number): SessionMessageInfo => ({
  id: "msg_reply", type: "assistant", agent: "legalwork", model: { providerID: "fixture", id: "fixture" },
  time: { created: 100, ...(completed === undefined ? {} : { completed }) }, content: [],
  retry: { attempt: 3, at: retryAt, error: { type: "provider.transport", message: "Connection lost" } },
});

test("a reply cut off mid-answer reports its pending retry until the retry time", () => {
  const active = { type: "running" } satisfies SessionActive;
  const later = Date.now() + 60_000;
  expect(sessionStatus(active, [assistant(200, later)])).toEqual({ type: "retry", attempt: 3, next: later, message: "Connection lost" });
  expect(sessionStatus(active, [assistant(undefined, later)])).toMatchObject({ type: "retry" });
  expect(sessionStatus(active, [assistant(200, Date.now() - 1)])).toEqual({ type: "busy" });
  expect(sessionStatus(undefined, [assistant(200, later)])).toEqual({ type: "idle" });
});
