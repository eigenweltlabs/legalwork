import { describe, expect, it } from "vitest";

import { KIND_FEATURE, KindSchema } from "./kinds.ts";
import { findSecretInPayload } from "./sanitize.ts";

describe("hub kinds", () => {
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
