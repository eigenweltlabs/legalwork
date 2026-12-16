import { describe, expect, test } from "bun:test";

import { ApiError } from "../errors.js";
import { publishedAs, refusal, standing } from "./firm.js";
import type { AppSummary } from "./schema.js";

// What eigenwelt-hub.ts makes of the data service's answers to `POST /api/hub` (data-service/core/src/routes/hub/route.ts).
const answered = (status: number, message: string, code: string | null = null) =>
  status === 403 ? new ApiError(403, "hub_forbidden", message, { status, code })
    : status === 413 ? new ApiError(413, "hub_payload_too_large", message)
      : new ApiError(502, "hub_request_failed", message, { status, code });

describe("what the firm's server refuses when an app is shared", () => {
  test("each refusal becomes something the member can act on", () => {
    const cases: Array<[ApiError, number, string]> = [
      [answered(400, "an app is { files: [{ path, contentBase64 }] } with 1 to 200 files, each at a relative path", "invalid_payload"), 400, "invalid_payload"],
      [answered(400, "an app has exactly one app.json, at its root", "invalid_app_manifest"), 400, "invalid_app_manifest"],
      [answered(400, "an app is shared under its id: app.json says \"a\", the item is named \"b\"", "app_id_mismatch"), 400, "app_id_mismatch"],
      [answered(403, "Your firm lets only its admins share to the Firm Hub.", "org_policy_hub_admins_only"), 403, "org_policy_hub_admins_only"],
      [answered(413, "payload too large (20 MiB max)"), 413, "app_share_too_large"],
      [answered(413, "request body too large"), 413, "app_share_too_large"],
      [answered(413, "firm hub item limit reached (500)"), 413, "app_share_hub_full"],
      [answered(413, "firm hub storage limit reached (1024 MiB)"), 413, "app_share_hub_full"],
      [answered(400, "payload contains a secret-shaped field ($.apiKey); strip secrets before sharing"), 400, "secret_in_payload"],
      // A firm's server from before apps could carry keys: what the member ticked cannot be shared there yet.
      [answered(400, "credentials may only be attached to MCP integrations"), 409, "app_secrets_not_supported"],
      [answered(400, "invalid item"), 400, "app_share_refused"],
    ];
    for (const [error, status, code] of cases) {
      const mapped = refusal(error);
      expect(mapped instanceof ApiError, error.message).toBe(true);
      expect(mapped).toMatchObject({ status, code });
      // The firm's own words stay in the message.
      if (mapped instanceof ApiError && code !== "org_policy_hub_admins_only" && code !== "app_secrets_not_supported") expect(mapped.message).toContain(error.message.replace(/\.$/, ""));
    }
  });

  test("anything else passes through unchanged", () => {
    const plan = answered(403, "subscription feature admin_hub required");
    expect(refusal(plan)).toBe(plan);
    const unreachable = new ApiError(502, "hub_unreachable", "Could not reach the Eigenwelt platform hub.");
    expect(refusal(unreachable)).toBe(unreachable);
    const other = new Error("boom");
    expect(refusal(other)).toBe(other);
  });
});

describe("which item stands for an app ID shared by several members", () => {
  const item = (id: string, createdByUserId: string) =>
    ({ id, name: "fristen-rechner", description: "", version: 1, installation: "optional" as const, createdByUserId, sharedBy: null, secrets: false });
  const local: Pick<AppSummary, "id" | "origin" | "hub"> = { id: "fristen-rechner", origin: "local", hub: null };
  const apps = (...list: Array<Pick<AppSummary, "id" | "origin" | "hub">>) => list;

  test("the first in the hub's order (pinned, then newest), unless one is the member's own registration here", () => {
    const items = [item("hub-1", "user_ben"), item("hub-2", "user_anna"), item("hub-3", "user_carl")];
    expect(standing(items, [], "user_anna").get("fristen-rechner")?.id).toBe("hub-1");
    expect(standing(items, apps(local), "user_anna").get("fristen-rechner")?.id).toBe("hub-2");
    // A local app shared from here is that item's source, whoever the hub names.
    expect(standing(items, apps({ ...local, hub: { id: "hub-3", version: 1, digest: null, secrets: [] } }), "user_dora").get("fristen-rechner")?.id).toBe("hub-3");
  });
});

describe("what a local app knows of what it published", () => {
  const digest = "a".repeat(64);
  const app: Pick<AppSummary, "id" | "origin" | "hub"> = { id: "fristen-rechner", origin: "local", hub: { id: "hub-1", version: 2, digest, secrets: [] } };

  test("the saved version it published, while the firm has that version; unknown once another is the firm's; nothing once the item is gone", () => {
    expect(publishedAs(app, { id: "hub-1", version: 2 })).toEqual({ id: "hub-1", version: 2, digest, secrets: [] });
    // Published again from another computer, or the item replaced: which saved version the firm has is not known here.
    expect(publishedAs(app, { id: "hub-1", version: 3 })).toEqual({ id: "hub-1", version: 3, digest: null, secrets: [] });
    expect(publishedAs(app, { id: "hub-9", version: 2 })).toEqual({ id: "hub-9", version: 2, digest: null, secrets: [] });
    expect(publishedAs({ ...app, hub: null }, { id: "hub-1", version: 2 })).toEqual({ id: "hub-1", version: 2, digest: null, secrets: [] });
    expect(publishedAs(app, undefined)).toBeNull();
    // Which secrets it shares with the firm stays with the item it shares them with.
    const keyed = { ...app, hub: { id: "hub-1", version: 2, digest, secrets: ["PEP_API_KEY"] } };
    expect(publishedAs(keyed, { id: "hub-1", version: 3 })?.secrets).toEqual(["PEP_API_KEY"]);
    expect(publishedAs(keyed, { id: "hub-9", version: 1 })?.secrets).toEqual([]);
  });
});
