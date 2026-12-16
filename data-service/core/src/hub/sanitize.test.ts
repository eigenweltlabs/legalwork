import { describe, expect, it } from "vitest";
import { containsSecret, findSecretInPayload } from "./sanitize.ts";

describe("findSecretInPayload — clean payloads", () => {
  it("passes null / primitives / empty structures", () => {
    expect(findSecretInPayload(null)).toBeNull();
    expect(findSecretInPayload(42)).toBeNull();
    expect(findSecretInPayload("just a string")).toBeNull();
    expect(findSecretInPayload({})).toBeNull();
    expect(findSecretInPayload([])).toBeNull();
  });

  it("passes a typical workflow bundle (base64 file contents, no secrets)", () => {
    const payload = {
      files: [
        { path: "SKILL.md", contentBase64: "IyBIZWxsbw==" },
        { path: "scripts/run.py", contentBase64: "cHJpbnQoJ2hpJyk=" },
      ],
    };
    expect(findSecretInPayload(payload)).toBeNull();
  });

  it("passes a preset settings fragment with innocuous keys", () => {
    const payload = {
      model: "claude-opus",
      temperature: 0.2,
      providers: [{ name: "eigenwelt", region: "eu" }],
    };
    expect(findSecretInPayload(payload)).toBeNull();
  });

  it("does NOT treat a bare `key` field as secret (integration payload contract)", () => {
    // integration payload is { mcp: {...}, key: string } — `key` is not
    // secret-shaped (the regex requires an api/access/private/client prefix).
    const payload = { mcp: { command: "npx", args: ["server"] }, key: "wf_public_ref_123" };
    expect(findSecretInPayload(payload, { allowTopLevelStructuralKey: true })).toBeNull();
    expect(findSecretInPayload(payload)).toBe("$.key");
  });

  it("rejects nested generic keys and credentials embedded in URLs or commands", () => {
    const options = { allowTopLevelStructuralKey: true };
    expect(findSecretInPayload({ key: "server-name", mcp: { key: "long-secret-value" } }, options)).toBe("$.mcp.key");
    expect(findSecretInPayload({ key: "server-name", mcp: { url: "https://user:pass@example.com/mcp" } }, options)).toBe("$.mcp.url");
    expect(findSecretInPayload({ key: "server-name", mcp: { url: "https://example.com/mcp?api_key=secret" } }, options)).toBe("$.mcp.url");
    expect(findSecretInPayload({ key: "server-name", mcp: { type: "local", command: ["server", "--token", "secret"] } }, options)).toBe("$.mcp.command");
  });

  it("passes a stripped integration: headers/env present but blank", () => {
    const payload = {
      mcp: {
        command: "npx",
        headers: { Authorization: "", "X-Api-Key": "" },
        env: { OPENAI_API_KEY: "" },
      },
      key: "public-ref",
    };
    expect(findSecretInPayload(payload, { allowTopLevelStructuralKey: true })).toBeNull();
    expect(containsSecret(payload, { allowTopLevelStructuralKey: true })).toBe(false);
  });

  it("ignores non-string secret-shaped values (e.g. a boolean `token` flag)", () => {
    expect(findSecretInPayload({ tokenRequired: true, hasSecret: false })).toBeNull();
    // a secret-shaped key with a whitespace-only string is treated as empty
    expect(findSecretInPayload({ api_key: "   " })).toBeNull();
  });
});

describe("findSecretInPayload — trigger 1: secret-shaped key with a value", () => {
  it("catches common secret key names anywhere in the tree", () => {
    for (const key of [
      "apiKey",
      "api_key",
      "api-key",
      "secret",
      "token",
      "password",
      "authorization",
      "bearer",
      "credential",
      "privateKey",
      "private_key",
      "clientSecret",
      "client_secret",
      "accessToken",
      "access_token",
    ]) {
      expect(containsSecret({ [key]: "leaked-value" })).toBe(true);
    }
  });

  it("catches a secret nested deep inside objects and arrays", () => {
    const payload = {
      files: [{ path: "a", contentBase64: "x" }],
      config: { nested: { deeper: [{ apiKey: "sk-live-123" }] } },
    };
    const hit = findSecretInPayload(payload);
    expect(hit).not.toBeNull();
    expect(hit).toContain("apiKey");
  });

  it("is case-insensitive on the key name", () => {
    expect(containsSecret({ ACCESS_TOKEN: "abc" })).toBe(true);
    expect(containsSecret({ Client_Secret: "abc" })).toBe(true);
  });

  it("matches secret-shaped substrings (e.g. stripeSecretKey)", () => {
    expect(containsSecret({ stripeSecretKey: "sk_test_1" })).toBe(true);
    expect(containsSecret({ userPasswordHash: "$2b$..." })).toBe(true);
  });
});

describe("findSecretInPayload — trigger 2: non-empty headers/env container", () => {
  it("catches a leaked Authorization header even nested under mcp", () => {
    const payload = {
      mcp: { command: "npx", headers: { Authorization: "Bearer sk-123" } },
    };
    expect(containsSecret(payload)).toBe(true);
  });

  it("catches an env var value even under an innocuous name the regex misses", () => {
    // MY_ENDPOINT is not secret-shaped, but any non-empty string inside `env`
    // is rejected as potential secret material.
    const payload = { mcp: { env: { MY_ENDPOINT: "https://internal.example" } } };
    const hit = findSecretInPayload(payload);
    expect(hit).not.toBeNull();
    expect(hit).toContain("env");
  });

  it("is case-insensitive on the container key (Headers / ENV)", () => {
    expect(containsSecret({ Headers: { "X-Thing": "value" } })).toBe(true);
    expect(containsSecret({ ENV: { FOO: "bar" } })).toBe(true);
  });

  it("does not fire on an empty or all-blank headers/env map", () => {
    expect(containsSecret({ headers: {} })).toBe(false);
    expect(containsSecret({ env: { FOO: "", BAR: "  " } })).toBe(false);
  });
});
