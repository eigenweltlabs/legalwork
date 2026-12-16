import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { utimesSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IntakeClient } from "./eigenwelt-intake.js";
import type { BatchPut } from "./project-file-sync.js";
import { forgetProjectSyncProtocols, projectSyncV2, projectSyncV2Limits, type SyncLimits } from "./project-sync-v2.js";

const PLATFORM = "https://platform.test";
const PROJECT = "3b1e0f6e-5c1a-4c8e-9d43-0b7f2a1c9e10";
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

type Stored = { path: string; sha256: string; size: number };
type Request = { method: string; url: string; body: unknown; token: string };

/**
 * The second version's two routes and storage, in memory, by the contract's
 * rules: same tables as the first version (a path holds one version), content
 * kept per project by sha256, chunks staged by PUT and counted by the commit.
 */
function fakeServer(options: { v2?: boolean; chunkBytes?: number } = {}) {
  const chunkBytes = options.chunkBytes ?? 8 * 1024 * 1024;
  const files = new Map<string, Stored>();
  const content = new Set<string>();
  const staged = new Map<string, Set<number>>();
  const requests: Request[] = [];
  const hooks = {
    v2: options.v2 ?? true,
    /** Answers before the route runs: a status (and body) to send instead. */
    before: (_request: Request): { status: number; body?: unknown } | null => null,
    put: (_url: string): number | null => null,
    later: new Set<string>(),
    /** Runs between plan and commit: another machine writing, say. */
    betweenPlanAndCommit: () => {},
  };
  const limits: SyncLimits = { maxFiles: 500, maxLinks: 1024, maxBodyBytes: 1_048_576, chunkBytes, maxFileBytes: 268_435_456, uploadConcurrency: 8 };
  const chunksOf = (size: number) => Math.ceil(size / chunkBytes);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const request = { method, url, body, token: headers.get("authorization")?.replace(/^Bearer /, "") ?? "" };
    requests.push(request);
    if (url.startsWith("https://storage.test/")) {
      const refused = hooks.put(url);
      if (refused !== null) return new Response("", { status: refused });
      const [hash, index] = new URL(url).pathname.slice(1).split("/");
      const bytes = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
      if (String(bytes) !== headers.get("content-length")) return new Response("", { status: 400 });
      staged.set(hash, (staged.get(hash) ?? new Set()).add(Number(index)));
      return new Response("", { status: 200 });
    }
    const replaced = hooks.before(request);
    if (replaced) return json(replaced.status, replaced.body ?? { code: "error", message: "refused" });
    if (!hooks.v2) return new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } });
    if (url.endsWith("/sync/plan")) {
      const answers = (body.files as { path: string; sha256: string; size: number; ifMatch: string | null }[]).map((file) => {
        const current = files.get(file.path.toLowerCase());
        if (current?.sha256 === file.sha256) return { path: file.path, status: "same" };
        if (current && current.sha256 !== file.ifMatch) return { path: file.path, status: "conflict", current: { ...current, contentType: "text/plain", updatedByUserId: "user_x", updatedAt: new Date().toISOString() } };
        if (!current && file.ifMatch !== null) return { path: file.path, status: "conflict", current: null };
        if (hooks.later.delete(file.path)) return { path: file.path, status: "later" };
        const have = staged.get(file.sha256) ?? new Set<number>();
        const missing = content.has(file.sha256) ? [] : Array.from({ length: chunksOf(file.size) }, (_, index) => index).filter((index) => !have.has(index));
        return {
          path: file.path,
          status: "upload",
          chunks: missing.map((index) => {
            const size = Math.min(chunkBytes, file.size - index * chunkBytes);
            return { index, size, url: `https://storage.test/${file.sha256}/${index}`, method: "PUT", headers: { "content-length": String(size) } };
          }),
        };
      });
      return json(200, { protocol: 2, seq: 0, linkExpiresAt: new Date(Date.now() + 900_000).toISOString(), limits, files: answers });
    }
    if (url.endsWith("/sync/commit")) {
      hooks.betweenPlanAndCommit();
      hooks.betweenPlanAndCommit = () => {};
      const results = (body.operations as { op: string; path: string; sha256?: string; size?: number; ifMatch: string | null }[]).map((operation) => {
        const key = operation.path.toLowerCase();
        const current = files.get(key) ?? null;
        const wire = current && { ...current, contentType: "text/plain", updatedByUserId: "user_x", updatedAt: new Date().toISOString() };
        if (operation.op === "delete") {
          if (!current) return { path: operation.path, status: "deleted" };
          if (current.sha256 !== operation.ifMatch) return { path: operation.path, status: "changed", current: wire };
          files.delete(key);
          return { path: operation.path, status: "deleted" };
        }
        const hash = operation.sha256 ?? "", size = operation.size ?? 0;
        if (current?.sha256 === hash) return { path: operation.path, status: "unchanged", file: wire };
        if ((current?.sha256 ?? null) !== operation.ifMatch) return { path: operation.path, status: "changed", current: wire };
        if (!content.has(hash)) {
          const have = staged.get(hash) ?? new Set<number>();
          const missing = Array.from({ length: chunksOf(size) }, (_, index) => index).filter((index) => !have.has(index));
          if (missing.length > 0) return { path: operation.path, status: "incomplete", missing };
          content.add(hash);
        }
        files.set(key, { path: operation.path, sha256: hash, size });
        return { path: operation.path, status: "committed", file: { ...files.get(key), contentType: "text/plain", updatedByUserId: "user_x", updatedAt: new Date().toISOString() } };
      });
      return json(200, { protocol: 2, seq: 1, results });
    }
    return json(404, { code: "not_found", message: "no such route" });
  };
  return { files, content, staged, requests, hooks, limits, fetchMock, platformRequests: () => requests.filter((request) => request.url.startsWith(PLATFORM)) };
}

let dir = "";
let server: ReturnType<typeof fakeServer>;
let restore = () => {};

beforeEach(async () => {
  forgetProjectSyncProtocols();
  dir = await mkdtemp(join(tmpdir(), "legalwork-sync-v2-"));
  server = fakeServer();
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(server.fetchMock, { preconnect: globalThis.fetch.preconnect }));
  restore = () => spy.mockRestore();
});
afterEach(async () => {
  restore();
  await rm(dir, { recursive: true, force: true });
});

const client = (overrides: Partial<IntakeClient> = {}): IntakeClient => ({ platformURL: PLATFORM, platformToken: "tok_1", ...overrides });

async function local(path: string, text: string, ifMatch: string | null = null): Promise<BatchPut> {
  const abs = join(dir, path.replaceAll("/", "_"));
  await writeFile(abs, text);
  const info = await stat(abs);
  return { key: path.toLowerCase(), path, abs, sha256: sha(text), size: info.size, mtimeMs: info.mtimeMs, contentType: "text/plain", ifMatch };
}

describe("capability probe", () => {
  test("a server with the second version answers the empty plan; one without it is asked again only later", async () => {
    expect(await projectSyncV2Limits(client(), PROJECT)).toMatchObject({ maxFiles: 500, uploadConcurrency: 8 });
    expect(server.requests.at(-1)?.body).toEqual({ files: [] });
    // Known now: no second probe.
    await projectSyncV2Limits(client(), PROJECT);
    expect(server.platformRequests()).toHaveLength(1);

    const old = fakeServer({ v2: false });
    restore();
    const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(old.fetchMock, { preconnect: globalThis.fetch.preconnect }));
    restore = () => spy.mockRestore();
    const elsewhere = client({ platformURL: "https://firm-data.test" });
    expect(await projectSyncV2Limits(elsewhere, PROJECT)).toBeNull();
    expect(await projectSyncV2Limits(elsewhere, PROJECT)).toBeNull();
    expect(old.requests).toHaveLength(1);
    // After half an hour it asks again, and takes the second version once the server has it.
    const later = spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
    try {
      old.hooks.v2 = true;
      expect(await projectSyncV2Limits(elsewhere, PROJECT)).not.toBeNull();
    } finally { later.mockRestore(); }
  });

  test("an error other than a missing route decides nothing", async () => {
    server.hooks.before = () => ({ status: 503 });
    expect(await projectSyncV2Limits(client(), PROJECT)).toBeNull();
    server.hooks.before = () => null;
    expect(await projectSyncV2Limits(client(), PROJECT)).not.toBeNull();
  });
});

describe("batches", () => {
  test("new files: one plan, their chunks straight to storage, one commit", async () => {
    const puts = await Promise.all([local("a.md", "A"), local("Akte/b.md", "B"), local("Akte/c.md", "C")]);
    const outcomes = await projectSyncV2(client(), PROJECT, server.limits).apply(puts, []);
    expect([...outcomes.values()].map((outcome) => outcome.status)).toEqual(["synced", "synced", "synced"]);
    expect(server.platformRequests().map((request) => request.url.split("/").at(-1))).toEqual(["plan", "commit"]);
    expect(server.requests.filter((request) => request.url.startsWith("https://storage.test/"))).toHaveLength(3);
    // No credentials go to storage.
    expect(server.requests.filter((request) => request.url.startsWith("https://storage.test/") && request.token !== "")).toEqual([]);
    expect(server.files.get("akte/b.md")?.sha256).toBe(sha("B"));
  });

  test("a large file goes up chunk by chunk, and an interrupted upload sends only what is missing", async () => {
    server = fakeServer({ chunkBytes: 4 });
    restore();
    const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(server.fetchMock, { preconnect: globalThis.fetch.preconnect }));
    restore = () => spy.mockRestore();
    const put = await local("big.bin", "0123456789");
    let refused = 0;
    server.hooks.put = (url) => (url.endsWith("/2") && refused++ < 4 ? 503 : null);
    const first = await projectSyncV2(client(), PROJECT, server.limits).apply([put], []);
    expect(first.get(put.key)).toMatchObject({ status: "retry" });
    expect(server.staged.get(put.sha256)).toEqual(new Set([0, 1]));
    const puts = () => server.requests.filter((request) => request.url.startsWith("https://storage.test/")).length;
    const before = puts();
    const second = await projectSyncV2(client(), PROJECT, server.limits).apply([put], []);
    expect(second.get(put.key)).toEqual({ status: "synced" });
    expect(puts() - before).toBe(1);
  }, 20_000);

  test("a rename is a delete and a put of the same content in one commit, with nothing uploaded", async () => {
    const original = await local("Alt/Brief.md", "Inhalt");
    await projectSyncV2(client(), PROJECT, server.limits).apply([original], []);
    const uploadsBefore = server.requests.filter((request) => request.url.startsWith("https://storage.test/")).length;
    const moved = await local("Neu/Brief.md", "Inhalt");
    const outcomes = await projectSyncV2(client(), PROJECT, server.limits).apply([moved], [{ key: "alt/brief.md", path: "Alt/Brief.md", ifMatch: sha("Inhalt") }]);
    expect(outcomes.get("neu/brief.md")).toEqual({ status: "synced" });
    expect(outcomes.get("alt/brief.md")).toEqual({ status: "deleted" });
    expect(server.requests.filter((request) => request.url.startsWith("https://storage.test/")).length).toBe(uploadsBefore);
    const commit = server.platformRequests().at(-1);
    expect(commit?.body).toMatchObject({ operations: [{ op: "put", path: "Neu/Brief.md" }, { op: "delete", path: "Alt/Brief.md" }] });
    expect([...server.files.keys()]).toEqual(["neu/brief.md"]);
  });

  test("someone else's newer version is a conflict, at the plan or at the commit, and is never overwritten", async () => {
    server.files.set("x.md", { path: "x.md", sha256: sha("theirs"), size: 6 });
    server.content.add(sha("theirs"));
    const early = await local("x.md", "mine", sha("old"));
    expect((await projectSyncV2(client(), PROJECT, server.limits).apply([early], [])).get("x.md")).toEqual({ status: "conflict" });
    expect(server.platformRequests().map((request) => request.url.split("/").at(-1))).toEqual(["plan"]);

    const late = await local("y.md", "mine");
    server.hooks.betweenPlanAndCommit = () => server.files.set("y.md", { path: "y.md", sha256: sha("theirs"), size: 6 });
    expect((await projectSyncV2(client(), PROJECT, server.limits).apply([late], [])).get("y.md")).toEqual({ status: "conflict" });
    expect(server.files.get("y.md")?.sha256).toBe(sha("theirs"));
  });

  test("an older delete never removes a newer edit", async () => {
    server.files.set("z.md", { path: "z.md", sha256: sha("edited"), size: 6 });
    const outcomes = await projectSyncV2(client(), PROJECT, server.limits).apply([], [{ key: "z.md", path: "z.md", ifMatch: sha("old") }]);
    expect(outcomes.get("z.md")).toEqual({ status: "conflict" });
    expect(server.files.has("z.md")).toBe(true);
  });

  test("a refused link is planned again; a file saved again while it was sent waits for the next round", async () => {
    const put = await local("a.md", "A");
    let refused = false;
    server.hooks.put = () => (refused ? null : ((refused = true), 403));
    expect((await projectSyncV2(client(), PROJECT, server.limits).apply([put], [])).get("a.md")).toEqual({ status: "synced" });
    expect(server.platformRequests().map((request) => request.url.split("/").at(-1))).toEqual(["plan", "plan", "commit"]);

    const changing = await local("b.md", "B");
    server.hooks.put = () => {
      utimesSync(changing.abs, new Date(), new Date(Date.now() + 5_000));
      return null;
    };
    const outcome = (await projectSyncV2(client(), PROJECT, server.limits).apply([changing], [])).get("b.md");
    expect(outcome).toMatchObject({ status: "retry" });
    expect(server.files.has("b.md")).toBe(false);
  });

  test("an expired token mid-round is refreshed once and the request sent again; without a fresh one the round stops", async () => {
    let expired = true;
    server.hooks.before = (request) => (expired && request.token === "tok_1" && request.url.endsWith("/commit") ? { status: 401, body: { code: "unauthorized", reason: "token_expired" } } : null);
    let renewed = 0;
    const renewing = client({ renew: async (force) => (force ? (renewed++, "tok_2") : null) });
    const put = await local("a.md", "A");
    expect((await projectSyncV2(renewing, PROJECT, server.limits).apply([put], [])).get("a.md")).toEqual({ status: "synced" });
    expect(renewed).toBe(1);
    expect(server.platformRequests().map((request) => `${request.url.split("/").at(-1)} ${request.token}`)).toEqual(["plan tok_1", "commit tok_1", "commit tok_2"]);

    expired = true;
    const other = await local("b.md", "B");
    await expect(projectSyncV2(client(), PROJECT, server.limits).apply([other], [])).rejects.toMatchObject({ status: 401 });
  });

  test("files the plan leaves for later go in the next batch; a file incomplete twice waits for the next round", async () => {
    const puts = await Promise.all([local("a.md", "A"), local("b.md", "B")]);
    server.hooks.later.add("b.md");
    const outcomes = await projectSyncV2(client(), PROJECT, server.limits).apply(puts, []);
    expect(outcomes.get("b.md")).toEqual({ status: "synced" });
    expect(server.platformRequests().map((request) => request.url.split("/").at(-1))).toEqual(["plan", "commit", "plan", "commit"]);

    const lost = await local("c.md", "C");
    // Storage takes the PUT but never keeps it.
    server.hooks.put = () => 200;
    expect((await projectSyncV2(client(), PROJECT, server.limits).apply([lost], [])).get("c.md")).toMatchObject({ status: "retry" });
    expect(server.files.has("c.md")).toBe(false);
  });

  test("a commit whose answer was lost is sent again and reads as done", async () => {
    const put = await local("a.md", "A");
    let lost = true;
    server.hooks.before = (request) => {
      if (!lost || !request.url.endsWith("/commit")) return null;
      lost = false;
      // The server committed; the answer never arrived.
      server.content.add(put.sha256);
      server.files.set("a.md", { path: "a.md", sha256: put.sha256, size: put.size });
      return { status: 502 };
    };
    expect((await projectSyncV2(client(), PROJECT, server.limits).apply([put], [])).get("a.md")).toEqual({ status: "synced" });
  }, 10_000);

  test("a server that lost the routes mid-session makes the next round ask again", async () => {
    const limits = await projectSyncV2Limits(client(), PROJECT);
    expect(limits).not.toBeNull();
    server.hooks.v2 = false;
    await expect(projectSyncV2(client(), PROJECT, server.limits).apply([await local("a.md", "A")], [])).rejects.toMatchObject({ status: 404 });
    expect(await projectSyncV2Limits(client(), PROJECT)).toBeNull();
  });
});
