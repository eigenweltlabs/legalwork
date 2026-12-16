import { describe, test, expect, mock } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Windows semantics on any OS: replacing a file fails with EPERM while it is open for reading.
const open = new Map<string, number>(); const actual = { ...fs };
let transientFailures = 0;
mock.module("node:fs/promises", () => ({
  ...actual,
  readFile: async (...args: Parameters<typeof fs.readFile>) => {
    const path = String(args[0]); open.set(path, (open.get(path) ?? 0) + 1);
    try { await new Promise(resolve => setTimeout(resolve, 3)); return await actual.readFile(...args); }
    finally { open.set(path, open.get(path)! - 1); }
  },
  rename: async (from: string, to: string) => {
    if ((open.get(to) ?? 0) > 0 || transientFailures-- > 0) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
    return actual.rename(from, to);
  },
}));
const { ReviewStore } = await import("./storage.js");
const { SavedReviewSchema } = await import("./schema.js");
// A review the size of the 100 x 20 one in the finding is not needed: the race does not depend on size.
const review = (id: string) => SavedReviewSchema.parse({ id, name: "PERF review", revision: 0, createdAt: 0, updatedAt: 0,
  settings: { mode: "llm", jev: null, llm: { providerId: "fixture", model: "fixture" } }, columns: [], cells: [], status: "draft", runId: null,
  documents: Array.from({ length: 50 }, (_, index) => ({ id: String(index), name: `${index}.pdf`, path: `${index}.pdf`, sourceHash: null, status: "pending" })) });

describe("review storage under Windows file sharing rules", () => {
  test("cell writes never fail while the update poll reads the same review", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "review-windows-")), store = new ReviewStore(workspace), id = randomUUID();
    await store.create(review(id));
    let failures = 0, writes = 0, stop = false;
    const poll = (async () => { while (!stop) { await store.read(id); await new Promise(resolve => setTimeout(resolve, 1)); } })();
    await Promise.all(Array.from({ length: 60 }, async (_, i) => {
      try { await store.update(id, current => { current.name = `PERF review ${i}`; }); writes++; } catch { failures++; }
    }));
    stop = true; await poll;
    expect({ failures, writes }).toEqual({ failures: 0, writes: 60 });
    expect((await store.read(id)).revision).toBe(60);
  });

  test("a short sharing violation by another process is retried", async () => {
    const { atomicJson } = await import("./storage.js");
    const path = join(await mkdtemp(join(tmpdir(), "review-retry-")), "file.json");
    transientFailures = 3;
    await atomicJson(path, { ok: true });
    expect(JSON.parse(await actual.readFile(path, "utf8"))).toEqual({ ok: true });
    expect((await actual.readdir(join(path, ".."))).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  test("a lasting sharing violation fails the write and leaves no temporary file", async () => {
    const { atomicJson } = await import("./storage.js");
    const directory = await mkdtemp(join(tmpdir(), "review-retry-")), path = join(directory, "file.json");
    transientFailures = 1000;
    await expect(atomicJson(path, { ok: true })).rejects.toThrow("EPERM");
    transientFailures = 0;
    expect(await actual.readdir(directory)).toEqual([]);
  });
});
