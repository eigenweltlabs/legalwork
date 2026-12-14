import { describe, expect, it } from "vitest";
import { backOfficeExternalRefusal, defaultBackOfficeModel, externalSource, type BackOfficeExternal } from "../contract/index.ts";
import { externalRecordId } from "./external-ids.ts";

const key = "8a4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5b";
const source: BackOfficeExternal = { key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address: "https://records.example.test/v1" };

describe("records from another system", () => {
  it("get ids from the source's key, the type and their id, the same as LegalWork derives them", () => {
    // apps/server/src/back-office/external.test.ts expects the same.
    expect(externalRecordId(key, "matters", "A-1")).toBe("c0d465da-3a88-5f92-a7b6-d4e391984cf8");
    expect(externalRecordId(key, "clients", "A-1")).not.toBe(externalRecordId(key, "matters", "A-1"));
  });
  it("are refused to everyone but their writer, in the computer's words", () => {
    const model = defaultBackOfficeModel(), plain = model.objects.find(object => object.id === "matters");
    if (!plain) throw new Error("missing");
    const matters = { ...plain, external: source };
    const marked = { objects: model.objects.map(object => object.id === "matters" ? matters : object) };
    const existing = { objectId: "matters", sourceId: externalSource(key, "A-1") };
    expect(backOfficeExternalRefusal(marked, matters, null, { create: true, fields: [], archive: false }))
      .toBe("Matters come from Kanzleisystem. Add the matter there; it appears here at the next update.");
    expect(backOfficeExternalRefusal(marked, matters, existing, { create: false, fields: ["fileNumber"], archive: false })).toBe("File number comes from Kanzleisystem. Change it there.");
    expect(backOfficeExternalRefusal(marked, matters, existing, { create: false, fields: [], archive: true })).toBe("Matters from Kanzleisystem are removed in Kanzleisystem.");
    expect(backOfficeExternalRefusal(marked, matters, existing, { create: false, fields: ["status"], archive: false })).toBeNull();
  });
});
