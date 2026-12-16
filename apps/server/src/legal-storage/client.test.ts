import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dmsClient } from "./client.js";

const temp = await mkdtemp(join(tmpdir(), "legalwork-dms-client-"));
const chunks = new Map<string, ArrayBuffer>();
const confirmed: string[] = [];
const files: { name: string; sha256: string }[] = [];
const folderNames: string[] = [];
const retried = new Set<string>();
const trashItem = (id: string) => ({ kind: "file", id, name: `${id}.txt`, path: ["Acme"], deletedAt: "2026-12-01T10:00:00Z", deletedByUserId: "u1" });
const file = (name: string, sha256: string, size: number) => ({ id: "f1", folderId: "d1", name, revision: files.length, sha256, size, contentType: "text/plain", updatedAt: "2026-12-01T10:00:00Z", updatedByUserId: "u1" });
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    if (url.pathname.startsWith("/store/")) {
      if (request.method === "PUT") chunks.set(url.pathname, await request.arrayBuffer());
      return new Response(request.method === "GET" ? chunks.get(url.pathname) : null);
    }
    const blob = url.pathname.match(/^\/api\/dms\/blobs\/([a-f0-9]{64})(?:\/(\d+))?$/);
    if (blob?.[2]) {
      // Changed underneath once: the client uploads that file again.
      if (blob[1] === "9eac3d05330f8fb67c5027881560b8159bb03ac0fb52a8f149ae4d2392ddced6" && !retried.has(blob[1])) {
        retried.add(blob[1]);
        chunks.delete(`/store/${blob[1]}`);
        return json({ code: "conflict", message: "the content changed meanwhile: try again", reason: "retry" }, 409);
      }
      if (blob[1] === "98ad40408b8372bc0c09b5f5d37fd2a3349f61b9aa57d122a388c233131514cd") return json({ code: "invalid_request", message: "the chunk does not match the one the firm has" }, 422);
      confirmed.push(blob[2]);
      return json({ ok: true });
    }
    if (blob) return json({ uploads: chunks.has(`/store/${blob[1]}`) ? [] : [{ index: 0, url: `${url.origin}/store/${blob[1]}` }] });
    if (url.pathname === "/api/dms/folders/d9/sharing") return json({ folder: null });
    if (url.pathname === "/api/dms/trash") return json(url.searchParams.get("cursor") === "c1" ? { items: [trashItem("t2")], nextCursor: null } : { items: [trashItem("t1")], nextCursor: "c1" });
    if (url.pathname === "/api/dms/files" && request.method === "POST") {
      const body = await request.json();
      if (body.name === "Damaged.txt") return json({ code: "content_mismatch", message: "The chunks are not this file." }, 422);
      const current = files.at(-1);
      if (current && body.ifSha256 !== current.sha256) return json({ code: "conflict", message: "Changed.", file: file(current.name, current.sha256, 1) }, 409);
      files.push({ name: body.name, sha256: body.sha256 });
      return json({ file: file(body.name, body.sha256, body.size) });
    }
    if (url.pathname === "/api/dms/files/f1/content") {
      const current = files.at(-1);
      return json({ size: 0, sha256: current?.sha256, links: [`${url.origin}/store/${current?.sha256}`] });
    }
    if (url.pathname === "/api/dms/folders" && request.method === "POST") {
      const body = await request.json();
      if (folderNames.includes(body.name)) return json({ code: "conflict", message: "Taken." }, 409);
      folderNames.push(body.name);
      return json({ folder: { id: "d2", parentId: null, name: body.name, ownerUserId: "u1", permission: "manager", access: "members", orgRole: "editor", members: [], record: null, shared: false, createdAt: "", updatedAt: "" } });
    }
    return json({ code: "not_found", message: "No route." }, 404);
  },
});
afterAll(async () => {
  server.stop(true);
  await rm(temp, { recursive: true, force: true });
});
const storage = dmsClient({ platformURL: `http://127.0.0.1:${server.port}`, platformToken: "token" });

test("uploads send the chunks the service lacks, then the file; a stale revision is a storage conflict", async () => {
  const source = join(temp, "letter.txt");
  await writeFile(source, "Dear Sir");
  const sha256 = createHash("sha256").update("Dear Sir").digest("hex");
  expect(await storage.upload({ folderId: "d1", name: "Letter.txt", source })).toMatchObject({ name: "Letter.txt", sha256 });
  expect(confirmed).toEqual(["0"]);
  // The same content again needs no chunk.
  await expect(storage.upload({ folderId: "d1", name: "Letter.txt", source, ifSha256: "0".repeat(64) })).rejects.toMatchObject({ status: 409, code: "storage_conflict" });
  expect(confirmed).toEqual(["0"]);

  const target = join(temp, "copy.txt");
  expect(await storage.download("f1", target)).toEqual({ size: 8, sha256 });
  expect(await readFile(target, "utf8")).toBe("Dear Sir");
});

test("a unique folder takes the next free name", async () => {
  await storage.createFolder({ parentId: null, name: "Acme" });
  expect((await storage.createFolder({ parentId: null, name: "Acme", unique: true })).name).toBe("Acme (2)");
  await expect(storage.createFolder({ parentId: null, name: "Acme" })).rejects.toMatchObject({ status: 409 });
});

test("a file whose content the service cannot confirm fails alone; sharing a folder away from oneself answers null", async () => {
  const source = join(temp, "damaged.txt");
  await writeFile(source, "Damaged");
  await expect(storage.upload({ folderId: "d1", name: "Damaged.txt", source })).rejects.toMatchObject({ status: 400, code: "legal_storage_content_mismatch" });
  expect(await storage.share("d9", { access: "members", orgRole: "editor", members: [] })).toBeNull();
});

test("a chunk changed underneath sends the file again; a chunk that is not the firm's fails the file alone; the trash comes in pages", async () => {
  const retry = join(temp, "retry.txt");
  await writeFile(retry, "Retry me");
  expect(await storage.upload({ folderId: "d1", name: "Retry.txt", source: retry, ifSha256: files.at(-1)?.sha256 })).toMatchObject({ name: "Retry.txt" });
  expect(retried.size).toBe(1);
  const bad = join(temp, "bad.txt");
  await writeFile(bad, "Bad chunk");
  await expect(storage.upload({ folderId: "d1", name: "Bad.txt", source: bad })).rejects.toMatchObject({ status: 400 });
  expect((await storage.trash()).map((item) => item.id)).toEqual(["t1", "t2"]);
});
