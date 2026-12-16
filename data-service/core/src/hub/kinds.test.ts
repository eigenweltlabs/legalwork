import { describe, expect, it } from "vitest";

import { APP_KIND, HUB_KINDS, KIND_FEATURE, KindSchema, carriesSecret, isAddableKind } from "./kinds.ts";
import { findSecretInPayload } from "./sanitize.ts";

describe("hub kinds", () => {
  it("takes LegalWork apps, on the same plan as workflows", () => {
    expect(KindSchema.parse("app")).toBe(APP_KIND);
    expect(KIND_FEATURE.app).toBe(KIND_FEATURE.workflow);
  });

  it("keeps apps from the list every LegalWork reads, and from what an admin adds on the platform", () => {
    // `GET /api/hub?all=1` lists HUB_KINDS: a LegalWork from before apps reads it.
    expect(HUB_KINDS).toEqual(["skill", "workflow", "mcp", "plugin", "review_set"]);
    expect(isAddableKind(APP_KIND)).toBe(false);
  });

  it("lets an app carry the secrets its publisher shares, as MCP integrations carry their credential", () => {
    expect(carriesSecret(APP_KIND)).toBe(true);
    expect(carriesSecret("mcp")).toBe(true);
    expect(carriesSecret("integration")).toBe(true);
    expect(carriesSecret("skill")).toBe(false);
    expect(carriesSecret("workflow")).toBe(false);
  });

  it("takes Tabular Review prompt sets, on the same plan as workflows", () => {
    expect(KindSchema.parse("review_set")).toBe("review_set");
    expect(KIND_FEATURE.review_set).toBe(KIND_FEATURE.workflow);
  });

  it("does not take a prompt set's questions for a secret", () => {
    const set = {
      name: "NDA",
      description: "Vertraulichkeit prüfen",
      tags: ["NDA"],
      language: "de",
      columns: [
        { key: "password_clause", label: "Passwörter", question: "Regelt der Vertrag die Weitergabe von Zugangsdaten?", kind: "yes_no", options: [], hint: "" },
      ],
    };
    expect(findSecretInPayload({ set }, { allowColumnKeys: true })).toBeNull();
    // Only there: a `key` elsewhere, or a secret in a question, is still refused.
    expect(findSecretInPayload({ set, key: "sk-live" }, { allowColumnKeys: true })).toBe("$.key");
    expect(findSecretInPayload({ set: { ...set, columns: [{ ...set.columns[0], hint: "Bearer abcdefghijklmnop" }] } }, { allowColumnKeys: true })).toBe("$.set.columns[0].hint");
  });
});
