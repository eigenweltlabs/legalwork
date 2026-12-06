import { expect, test } from "bun:test";
import { cachedCanonicalPath, clearCanonicalPathCache } from "./canonical-path-cache.js";

test("canonical paths are resolved once per cache period and again after it", async () => {
  clearCanonicalPathCache();
  let calls = 0;
  const resolvePath = async (path: string) => { calls += 1; return `${path}-canonical`; };
  expect(await cachedCanonicalPath("t", "/a", resolvePath, 1_000)).toBe("/a-canonical");
  expect(await cachedCanonicalPath("t", "/a", resolvePath, 30_000)).toBe("/a-canonical");
  expect(calls).toBe(1);
  await cachedCanonicalPath("other", "/a", resolvePath, 30_000);
  expect(calls).toBe(2);
  await cachedCanonicalPath("t", "/a", resolvePath, 62_000);
  expect(calls).toBe(3);
});

test("a failed resolution is not remembered", async () => {
  clearCanonicalPathCache();
  let fail = true;
  const resolvePath = async (path: string) => { if (fail) throw new Error("unavailable"); return path; };
  await expect(cachedCanonicalPath("t", "/b", resolvePath, 1_000)).rejects.toThrow("unavailable");
  fail = false;
  expect(await cachedCanonicalPath("t", "/b", resolvePath, 1_001)).toBe("/b");
});
