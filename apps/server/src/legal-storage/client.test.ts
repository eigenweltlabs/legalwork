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
      confirmed.push(blob[2]);
      return json({ ok: true });
    }
    if (blob) return json({ uploads: chunks.has(`/store/${blob[1]}`) ? [] : [{ index: 0, url: `${url.origin}/store/${blob[1]}` }] });
    if (url.pathname === "/api/dms/files" && request.method === "POST") {
      const body = await request.json();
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
