import { describe, expect, it } from "vitest";
import { matterProjectId, uuidV5 } from "./matter-projects.ts";

describe("a matter's automatic project id", () => {
  it("is a UUID v5 of the matter's id, the same as LegalWork derives it", () => {
    expect(uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
    // apps/server/src/back-office/matter-projects.test.ts expects the same.
    expect(matterProjectId("0f8e3c5a-1b2c-4d3e-8f90-123456789abc")).toBe("a2b677aa-b93e-528c-a5d4-475e23a98cd5");
  });
});
