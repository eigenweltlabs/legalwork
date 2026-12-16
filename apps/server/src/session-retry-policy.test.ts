import { expect, test } from "bun:test";
import { retryStopReason } from "./session-retry-policy.js";

test("transient errors keep OpenCode's full retry schedule", () => {
  for (const message of ["503 Service unavailable", "Connection reset", "429 Too Many Requests"]) {
    expect(retryStopReason({ type: "retry", message })).toBeNull();
  }
  expect(retryStopReason({ type: "idle" })).toBeNull();
});

test("terminal authentication, quota and unavailable usage pricing stop on their first retry", () => {
  for (const message of ["Invalid API key", "Budget exceeded", "Usage pricing is unavailable, HTTP 503"]) {
    expect(retryStopReason({ type: "retry", message })).toContain(message);
  }
});
