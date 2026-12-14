/** The data service's own code on Azure Blob Storage instead of S3: project
 * files over both sync versions' links, sent as LegalWork sends them, then
 * counted, downloaded and dropped; and the backup, streamed up in parts.
 * Against Azurite (`AZURITE_BLOB_URL`) or, keyless, a real storage account
 * (STORAGE_AZURE_ACCOUNT_URL and STORAGE_AZURE_CONTAINER); skipped without either. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenantDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { objectStore, STREAM_PART_BYTES } from "@teameigenweltlabs/data-service-core/storage/object-store";
import {
  chunkDownloadLinks, chunkUploadLinks, confirmChunk, dropUnreferenced, missingChunks, missingFor, planChunkUploads, plannedFor,
  PLAN_LINK_SECONDS, PROJECT_CHUNK_BYTES, promoteStagedChunks,
} from "@teameigenweltlabs/data-service-core/projects/storage";
import { azureTestStorage } from "@teameigenweltlabs/data-service-core/testing/azure";
import { backUpOnRequest } from "../database/backup";
import { ownerTransaction } from "../database/owner";

const azure = azureTestStorage();
const orgId = `org_${randomUUID()}`;
const projectId = randomUUID();
const asMember = <T>(run: () => Promise<T>) => withTenantDatabase({ orgId, userId: "user_owner" }, run);
const file = (size: number) => {
  const bytes = randomBytes(size);
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), size };
};
const chunkOf = (bytes: Buffer, index: number) => new Uint8Array(bytes.subarray(index * PROJECT_CHUNK_BYTES, (index + 1) * PROJECT_CHUNK_BYTES));

async function downloaded(sha256: string, size: number): Promise<Buffer> {
  const links = await asMember(() => chunkDownloadLinks(projectId, sha256, size));
  expect(links).not.toBeNull();
  const parts: Buffer[] = [];
  for (const link of links ?? []) {
    const response = await fetch(link);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe("attachment");
    parts.push(Buffer.from(await response.arrayBuffer()));
  }
  return Buffer.concat(parts);
}

describe.runIf(azure !== null)("project files and backups on Azure Blob Storage", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const name of ["STORAGE_S3_ENDPOINT", "STORAGE_S3_REGION", "STORAGE_S3_BUCKET", "STORAGE_S3_ACCESS_KEY_ID", "STORAGE_S3_SECRET_ACCESS_KEY"]) vi.stubEnv(name, "");
    for (const [name, value] of Object.entries(azure?.settings ?? {})) vi.stubEnv(name, value);
    await azure?.prepare();
    await ownerTransaction(async (client) => {
      await client.query("INSERT INTO data_dir_firms (org_id, name) VALUES ($1, 'Kanzlei Azure')", [orgId]);
      await client.query(`INSERT INTO projects (id, org_id, owner_user_id, name, scope) VALUES ($1, $2, 'user_owner', 'Azure', '{"documents": true}')`, [projectId, orgId]);
    });
  });
  afterAll(async () => {
    const keys = await ownerTransaction(async (client) =>
      (await client.query<{ object_key: string }>("DELETE FROM project_blob_chunks WHERE project_id = $1 RETURNING object_key", [projectId])).rows);
    await objectStore().remove(keys.map((row) => row.object_key));
    vi.unstubAllEnvs();
  });

  it("takes a file over the first version's links, a plain PUT and a confirm per chunk", async () => {
    const { bytes, sha256, size } = file(PROJECT_CHUNK_BYTES + 1000);
    for (let round = 0; round < 3; round++) {
      const uploads = await asMember(() => chunkUploadLinks(projectId, sha256, size));
      if (uploads.length === 0) break;
      for (const { index, url } of uploads) {
        expect((await fetch(url, { method: "PUT", body: chunkOf(bytes, index) })).status).toBe(201);
        expect(await asMember(() => confirmChunk(projectId, sha256, index, size))).toBe("stored");
      }
    }
    expect(await asMember(() => missingChunks(projectId, sha256, size))).toEqual([]);
    expect((await downloaded(sha256, size)).equals(bytes)).toBe(true);
  });

  it("counts no chunk of the wrong size", async () => {
    const { bytes, sha256, size } = file(100);
    const [{ url }] = await asMember(() => chunkUploadLinks(projectId, sha256, size));
    const wrong = await fetch(url, { method: "PUT", body: new Uint8Array(Buffer.concat([bytes, Buffer.from("!")])) });
    if (azure?.pinned) {
      // Keyless, storage refuses it already.
      expect(wrong.status).toBe(403);
      expect(await asMember(() => confirmChunk(projectId, sha256, 0, size))).toBe("missing");
    } else {
      expect(wrong.status).toBe(201);
      expect(await asMember(() => confirmChunk(projectId, sha256, 0, size))).toBe("wrong_size");
    }
    // A new link to the same staging object starts clean.
    const [again] = await asMember(() => chunkUploadLinks(projectId, sha256, size));
    expect((await fetch(again.url, { method: "PUT", body: new Uint8Array(bytes) })).status).toBe(201);
    expect(await asMember(() => confirmChunk(projectId, sha256, 0, size))).toBe("stored");
    expect((await downloaded(sha256, size)).equals(bytes)).toBe(true);
  });

  it("takes a batch over the second version's plan and commit, resuming what was staged", async () => {
    const twoChunks = file(PROJECT_CHUNK_BYTES + 10);
    const oneChunk = file(4096);
    const blobs = [twoChunks, oneChunk].map(({ sha256, size }) => ({ sha256, size }));
    const plan = await asMember(() => planChunkUploads(projectId, blobs, 100));
    const first = plannedFor(plan, blobs[0]);
    if (first === "later") throw new Error("planned for later");
    expect(first.map((chunk) => [chunk.index, chunk.size])).toEqual([[0, PROJECT_CHUNK_BYTES], [1, 10]]);
    expect(new URL(first[0].url).searchParams.get("se")).toBeTruthy();
    // Interrupted after the first chunk, sent with the plan's method and headers.
    const put = (url: string, body: Uint8Array<ArrayBuffer>) => fetch(url, { method: "PUT", headers: { "content-length": String(body.byteLength) }, body });
    expect((await put(first[0].url, chunkOf(twoChunks.bytes, 0))).status).toBe(201);

    // Planned again: the staged chunk needs no new link.
    const again = await asMember(() => planChunkUploads(projectId, blobs, 100));
    const rest = plannedFor(again, blobs[0]);
    const other = plannedFor(again, blobs[1]);
    if (rest === "later" || other === "later") throw new Error("planned for later");
    expect([rest, other].map((chunks) => chunks.map((chunk) => chunk.index))).toEqual([[1], [0]]);
    expect((Date.parse(new URL(rest[0].url).searchParams.get("se") ?? "") - Date.now()) / 1000).toBeGreaterThan(PLAN_LINK_SECONDS - 60);
    expect((await put(rest[0].url, chunkOf(twoChunks.bytes, 1))).status).toBe(201);
    expect((await put(other[0].url, new Uint8Array(oneChunk.bytes))).status).toBe(201);

    const missing = await asMember(() => promoteStagedChunks(projectId, blobs));
    expect(blobs.map((blob) => missingFor(missing, blob))).toEqual([[], []]);
    expect((await downloaded(twoChunks.sha256, twoChunks.size)).equals(twoChunks.bytes)).toBe(true);
    expect((await downloaded(oneChunk.sha256, oneChunk.size)).equals(oneChunk.bytes)).toBe(true);

    // No file names them: dropped, rows and objects.
    const stored = await ownerTransaction(async (client) =>
      (await client.query<{ object_key: string }>("SELECT object_key FROM project_blob_chunks WHERE project_id = $1 AND sha256 = $2", [projectId, oneChunk.sha256])).rows);
    expect(stored).toHaveLength(1);
    await asMember(() => dropUnreferenced(projectId, [oneChunk.sha256]));
    expect(await objectStore().size(stored[0].object_key)).toBeNull();
  });

  it("streams a backup up in parts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "data-service-azure-backup-"));
    try {
      const pgDump = join(dir, "pg_dump");
      // More than one part, as a firm's database is.
      await writeFile(pgDump, `#!/bin/sh\nhead -c ${STREAM_PART_BYTES + 4096} /dev/zero\n`);
      await chmod(pgDump, 0o755);
      const key = await backUpOnRequest(process.env.DATABASE_URL, pgDump);
      expect(key).toMatch(/^backups\/data-service\/[^/]+\.dump$/);
      expect(await objectStore().size(key)).toBe(STREAM_PART_BYTES + 4096);
      await objectStore().remove([key]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
