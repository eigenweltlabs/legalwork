import { describe, expect, test, afterEach, spyOn } from "bun:test";

import {
  intakeListMembers,
  intakeRequest,
  requireIntakeClient,
  type IntakeClient,
} from "./eigenwelt-intake.js";

const client: IntakeClient = { platformURL: "https://platform.test", platformToken: "tok_secret" };

type FetchCall = { url: string; init: RequestInit };

const originalFetch = globalThis.fetch;
const originalPlatformUrl = process.env.EIGENWELT_PLATFORM_URL;
const calls: FetchCall[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  calls.length = 0;
  if (originalPlatformUrl === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
  else process.env.EIGENWELT_PLATFORM_URL = originalPlatformUrl;
});

/**
 * Record every request and answer with one canned response. `preconnect` is
 * carried over so the stub still satisfies the runtime's fetch type.
 */
function stubFetch(respond: (call: FetchCall) => Response | Promise<Response>): void {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { url: String(input), init: init ?? {} };
      calls.push(call);
      return respond(call);
    },
    { preconnect: originalFetch.preconnect },
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function headerOf(call: FetchCall, name: string): string | undefined {
  const headers = call.init.headers;
  if (!headers || Array.isArray(headers) || headers instanceof Headers) return undefined;
  return headers[name];
}

describe("requireIntakeClient", () => {
  test("rejects a stored URL outside the trusted deployment allowlist", () => {
    process.env.EIGENWELT_PLATFORM_URL = "https://platform.test";
    expect(() => requireIntakeClient({ platformURL: "https://evil.example", platformToken: "tok_secret" })).toThrow();
    expect(requireIntakeClient({ platformURL: "https://platform.test", platformToken: "tok_secret" }))
      .toEqual({ platformURL: "https://platform.test", platformToken: "tok_secret" });
  });

  test("does not gate on the plan: a signed-in firm without intake still syncs its own tasks", () => {
    // The stored entitlements block is not even consulted — the platform decides.
    expect(requireIntakeClient({ platformURL: null, platformToken: "tok_secret" }).platformToken).toBe("tok_secret");
  });

  test("refuses when no platform token is stored", () => {
    try {
      requireIntakeClient({ platformURL: null, platformToken: null });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toMatchObject({ status: 403, code: "intake_not_connected" });
    }
  });
});

describe("platform answers that are not intake answers", () => {
  test("logs a timesheet request ID without logging the error body", async () => {
    const requestId = "54b80509-d718-4ac7-9fe0-319324c039f6";
    stubFetch(() => Response.json({ code: "timesheet_internal_error", message: "Private data" }, {
      status: 500, headers: { "X-Request-Id": requestId },
    }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(intakeRequest(client, "GET", "/api/back-office/timesheet")).rejects.toMatchObject({
        status: 502,
        code: "back_office_sync_failed",
      });
      const outboundId = headerOf(calls[0], "X-Request-Id");
      expect(outboundId).toMatch(/^[a-f0-9-]{36}$/);
      expect(warn.mock.calls).toEqual([["[back-office] Model API timesheet request failed", {
        requestId: outboundId, status: 500, upstreamRequestId: requestId,
      }]]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a firm's refusal of a timesheet read stays a refusal, with or without a window", async () => {
    stubFetch(() => Response.json({ message: "Check the window." }, { status: 422 }));
    for (const path of ["/api/back-office/timesheet", "/api/back-office/timesheet?from=2026-03-01&to=2026-03-31"])
      await expect(intakeRequest(client, "GET", path)).rejects.toMatchObject({
        status: 422, code: "intake_invalid_request", message: "Check the window.",
      });
  });

  test("refuses a redirect instead of following it to the sign-in page", async () => {
    stubFetch(() => new Response(null, { status: 307, headers: { Location: "/sign-in" } }));
    await expect(intakeListMembers(client)).rejects.toMatchObject({
      status: 502,
      code: "intake_redirected",
    });
    expect(calls[0]?.init.redirect).toBe("manual");
  });

  test("fails on a non-JSON body instead of reading it as an empty list", async () => {
    stubFetch(
      () =>
        new Response("<!doctype html><title>Sign in</title>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    );
    await expect(intakeListMembers(client)).rejects.toMatchObject({
      status: 502,
      code: "intake_bad_response",
    });
  });
});

describe("intakeListMembers", () => {
  test("reads the bare array and skips members without a user id", async () => {
    stubFetch(() =>
      jsonResponse([
        { userId: "user_1", name: "Ada", email: "ada@example.com", role: "org:admin" },
        { name: "nobody" },
      ]),
    );
    const members = await intakeListMembers(client);
    expect(calls[0].url).toBe("https://platform.test/api/intake/members");
    expect(members).toEqual([
      { userId: "user_1", name: "Ada", email: "ada@example.com", role: "org:admin" },
    ]);
  });
});

describe("error mapping", () => {
  test("maps the platform's 403 not_entitled onto intake_not_entitled", async () => {
    stubFetch(() =>
      jsonResponse({ code: "not_entitled", message: "Your plan does not include Intake." }, 403),
    );
    await expect(intakeListMembers(client)).rejects.toMatchObject({
      status: 403,
      code: "intake_not_entitled",
      message: "Your plan does not include Intake.",
    });
  });

  test("keeps a plain 403 distinct from the plan gate", async () => {
    stubFetch(() => jsonResponse({ code: "forbidden", message: "Not your task." }, 403));
    await expect(intakeListMembers(client)).rejects.toMatchObject({
      status: 403,
      code: "intake_forbidden",
    });
  });

  test("maps the contract's status codes", async () => {
    const cases: Array<[number, string, string]> = [
      [400, "invalid_request", "intake_invalid_request"],
      [401, "unauthorized", "intake_unauthorized"],
      [404, "not_found", "intake_not_found"],
      [409, "duplicate", "intake_conflict"],
      [413, "too_large", "intake_too_large"],
      [429, "rate_limited", "intake_rate_limited"],
    ];
    for (const [status, platformCode, expected] of cases) {
      stubFetch(() => jsonResponse({ code: platformCode, message: "nope" }, status));
      await expect(intakeListMembers(client)).rejects.toMatchObject({ status, code: expected });
    }
  });

  test("turns an unexpected status or a non-JSON body into a 502", async () => {
    stubFetch(() => new Response("<html>gateway</html>", { status: 500 }));
    await expect(intakeListMembers(client)).rejects.toMatchObject({
      status: 502,
      code: "intake_request_failed",
      message: "<html>gateway</html>",
    });
  });

  test("turns a transport failure into intake_unreachable", async () => {
    stubFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    await expect(intakeListMembers(client)).rejects.toMatchObject({
      status: 502,
      code: "intake_unreachable",
    });
  });
});
