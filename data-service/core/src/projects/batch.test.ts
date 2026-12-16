import { afterEach, describe, expect, it } from "vitest";

import { objectStore } from "../storage/object-store.ts";
import { eachLimited, PLAN_LINK_SECONDS } from "./storage.ts";

describe("eachLimited", () => {
  it("keeps the order of the results and never runs more than the limit at once", async () => {
    let running = 0, most = 0;
    const results = await eachLimited(Array.from({ length: 50 }, (_, i) => i), 8, async (item) => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, item % 3));
      running--;
      return item * 2;
    });
    expect(results).toEqual(Array.from({ length: 50 }, (_, i) => i * 2));
    expect(most).toBe(8);
  });

  it("does nothing for nothing, and fails as the first failure does", async () => {
    expect(await eachLimited([], 8, async () => 1)).toEqual([]);
    await expect(eachLimited([1, 2, 3], 2, async (item) => {
      if (item === 2) throw new Error("storage said no");
      return item;
    })).rejects.toThrow("storage said no");
  });
});

describe("upload links of a plan", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("last as long as the plan says (15 minutes) and still sign the chunk's exact size", async () => {
    Object.assign(process.env, {
      STORAGE_S3_ENDPOINT: "http://127.0.0.1:9",
      STORAGE_S3_REGION: "europe-west3",
      STORAGE_S3_BUCKET: "eigenwelt-test",
      STORAGE_S3_ACCESS_KEY_ID: "test-access-key",
      STORAGE_S3_SECRET_ACCESS_KEY: "test-secret-key",
    });
    const planned = new URL(await objectStore().uploadLink("uploads/projects/p/s/0/u", 1234, PLAN_LINK_SECONDS));
    expect(planned.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(planned.searchParams.get("X-Amz-SignedHeaders")).toContain("content-length");
    // The first version's links stay as they were.
    const single = new URL(await objectStore().uploadLink("uploads/projects/p/s/0/u", 1234));
    expect(single.searchParams.get("X-Amz-Expires")).toBe("300");
  });
});
