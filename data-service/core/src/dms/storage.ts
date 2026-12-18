// Legal storage's contents, as projects keep theirs (projects/storage.ts):
// 8 MiB chunks, one object each, that machines upload over signed links to a
// staging object and the firm copies into place once confirmed. Contents
// are addressed by their sha256 per firm, so a copy, move or restore never
// uploads again. Knowing a hash must not open a content: a chunk counts as
// there for whoever uploaded those bytes, and for whoever may read a
// revision with that content. Each uploader stages under their own name, and
// a chunk the firm has already takes a new uploader only with the same bytes.
// The first revision naming a content makes the firm hash its chunks; after
// that they never change (a trigger keeps them).
// Only an ObjectStore carries bytes; every `dms_chunks` and `dms_blobs` query
// stays in here.

import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";

import { db } from "../db/client.ts";
import { dmsBlobs, dmsChunks, dmsFiles, dmsRevisions } from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";
import { chunkCount, chunkSize } from "../projects/storage.ts";
import { discardUntrackedObject } from "../storage/object-deletions.ts";
import { dropObjects, newObjectKey, objectStore } from "../storage/object-store.ts";
import { type DmsCaller, loadChains, rankIn } from "./access.ts";

/** Upload links handed out per request: the machine asks again as it goes. */
const UPLOAD_LINKS_PER_REQUEST = 4;

const ofContent = (orgId: string, sha256: string) => and(eq(dmsChunks.orgId, orgId), eq(dmsChunks.sha256, sha256));
const ofChunk = (orgId: string, sha256: string, index: number) => and(ofContent(orgId, sha256), eq(dmsChunks.chunkIndex, index));

/** Where the caller uploads a chunk: their own staging object, which nobody else's upload replaces. */
function stagingKey(caller: DmsCaller, sha256: string, index: number): string {
  return `uploads/dms/${caller.orgId}/${sha256}/${index}/${createHash("sha256").update(caller.userId).digest("hex").slice(0, 32)}`;
}

/** The caller may read some revision with this content. */
async function readsContent(caller: DmsCaller, sha256: string): Promise<boolean> {
  const rows = await db.selectDistinct({ folderId: dmsFiles.folderId }).from(dmsRevisions)
    .innerJoin(dmsFiles, eq(dmsFiles.id, dmsRevisions.fileId))
    .where(and(eq(dmsRevisions.orgId, caller.orgId), eq(dmsRevisions.sha256, sha256))).limit(100);
  const chains = await loadChains(caller, rows.map((row) => row.folderId));
  return [...chains.values()].some((chain) => rankIn(chain, caller.userId) > 0);
}

/** The chunks of a content that are not there for the caller. */
export async function missingChunks(caller: DmsCaller, sha256: string, size: number): Promise<number[]> {
  const rows = await db.select({ index: dmsChunks.chunkIndex, uploadedBy: dmsChunks.uploadedBy }).from(dmsChunks).where(ofContent(caller.orgId, sha256));
  const stored = new Map(rows.map((row) => [row.index, row.uploadedBy]));
  const missing = Array.from({ length: chunkCount(size) }, (_, index) => index).filter((index) => !stored.get(index)?.includes(caller.userId));
  if (missing.length > 0 && missing.every((index) => stored.has(index)) && await readsContent(caller, sha256)) return [];
  return missing;
}

/** Upload links for the next few chunks the caller has to upload; none once they are all there. */
export async function uploadLinks(caller: DmsCaller, sha256: string, size: number): Promise<{ index: number; url: string }[]> {
  const next = (await missingChunks(caller, sha256, size)).slice(0, UPLOAD_LINKS_PER_REQUEST);
  return Promise.all(next.map(async (index) => ({ index, url: await objectStore().uploadLink(stagingKey(caller, sha256, index), chunkSize(size, index)) })));
}

async function verified(orgId: string, sha256: string): Promise<{ size: number } | undefined> {
  const [blob] = await db.select({ size: dmsBlobs.size }).from(dmsBlobs).where(and(eq(dmsBlobs.orgId, orgId), eq(dmsBlobs.sha256, sha256)));
  return blob;
}

/** In a transaction: what changes a content's chunks or verifies it, one at a time per content. */
async function contentLock(orgId: string, sha256: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtext('legalwork.dms.content'), hashtext(${`${orgId}/${sha256}`}))`);
}

const changedMeanwhile = () => new IntakeError(409, "conflict", "the content changed meanwhile: try again", { reason: "retry" });

/**
 * The firm puts a chunk it holds elsewhere (a project's, layout-move.ts) where the caller's
 * upload of it would go, without the bytes passing through the service; confirmChunk takes it from there.
 */
export async function stageChunkCopy(caller: DmsCaller, sha256: string, index: number, from: string): Promise<void> {
  await objectStore().copy(from, stagingKey(caller, sha256, index));
}

/**
 * The caller uploaded chunk `index` to their staging object. A chunk the firm
 * has already counts as theirs too only with the same bytes; nobody's chunk
 * is ever replaced.
 */
export async function confirmChunk(caller: DmsCaller, sha256: string, index: number, size: number): Promise<void> {
  const store = objectStore();
  const staged = stagingKey(caller, sha256, index);
  const stagedSize = await store.size(staged);
  if (stagedSize === null) throw new IntakeError(409, "conflict", "the chunk is not in storage", { reason: "missing" });
  if (stagedSize !== chunkSize(size, index)) {
    await store.remove([staged]);
    throw new IntakeError(400, "invalid_request", "the chunk has the wrong size");
  }
  const [observed] = await db.select().from(dmsChunks).where(ofChunk(caller.orgId, sha256, index));
  if (observed?.uploadedBy.includes(caller.userId)) {
    await store.remove([staged]);
    return;
  }
  if (observed) {
    const [mine, stored] = await Promise.all([store.get(staged), store.get(observed.objectKey)]);
    if (!mine || !stored || !mine.equals(stored)) {
      await store.remove([staged]);
      throw new IntakeError(422, "invalid_request", "the chunk does not match the one the firm has");
    }
  }
  const objectKey = observed ? null : newObjectKey(`dms/${caller.orgId}/${sha256}/${index}`);
  if (objectKey !== null) await store.copy(staged, objectKey);
  let placed = false;
  try {
    placed = await db.transaction(async () => {
      await contentLock(caller.orgId, sha256);
      const [current] = await db.select({ objectKey: dmsChunks.objectKey }).from(dmsChunks).where(ofChunk(caller.orgId, sha256, index));
      if (current?.objectKey !== observed?.objectKey) return false;
      if (objectKey === null) {
        await db.update(dmsChunks).set({ uploadedBy: sql`array_append(${dmsChunks.uploadedBy}, ${caller.userId}::text)` })
          .where(and(ofChunk(caller.orgId, sha256, index), sql`not (${caller.userId}::text = any(${dmsChunks.uploadedBy}))`));
      } else {
        await db.insert(dmsChunks).values({ orgId: caller.orgId, sha256, chunkIndex: index, objectKey, size: stagedSize, uploadedBy: [caller.userId] });
      }
      return true;
    });
  } finally {
    if (!placed && objectKey !== null) await discardUntrackedObject(objectKey);
  }
  if (!placed) throw changedMeanwhile();
  await store.remove([staged]);
}

/**
 * The caller may name this content in a revision: every chunk is there for
 * them. The first revision naming it makes the firm hash its chunks, which
 * must be exactly this size's. A content that is not what its hash says is
 * refused, and the caller's own uploads of it are taken back (nobody
 * else's), so they upload it again.
 */
export async function ensureContent(caller: DmsCaller, sha256: string, size: number): Promise<void> {
  const missing = await missingChunks(caller, sha256, size);
  if (missing.length > 0) throw new IntakeError(409, "conflict", "upload the content first", { reason: "missing", missing });
  const blob = await verified(caller.orgId, sha256);
  const mismatch = () => new IntakeError(422, "invalid_request", "the content does not match its hash or size");
  if (blob) {
    if (blob.size !== size) throw mismatch();
    return;
  }
  const rows = await db.select({ index: dmsChunks.chunkIndex, objectKey: dmsChunks.objectKey, size: dmsChunks.size })
    .from(dmsChunks).where(ofContent(caller.orgId, sha256)).orderBy(asc(dmsChunks.chunkIndex));
  if (rows.length !== chunkCount(size) || rows.some((row, index) => row.index !== index || row.size !== chunkSize(size, index))) throw mismatch();
  const hash = createHash("sha256");
  let read = 0;
  for (const row of rows) {
    const bytes = await objectStore().get(row.objectKey);
    if (bytes === null) break;
    hash.update(bytes);
    read += bytes.byteLength;
  }
  const matches = read === size && hash.digest("hex") === sha256;
  const hashed = rows.map((row) => row.objectKey);
  const outcome = await db.transaction(async () => {
    await contentLock(caller.orgId, sha256);
    const now = await db.select({ objectKey: dmsChunks.objectKey }).from(dmsChunks).where(ofContent(caller.orgId, sha256)).orderBy(asc(dmsChunks.chunkIndex));
    if (now.length !== hashed.length || now.some((row, index) => row.objectKey !== hashed[index])) return null;
    if (matches) {
      await db.insert(dmsBlobs).values({ orgId: caller.orgId, sha256, size }).onConflictDoNothing();
      return { dropped: [] };
    }
    await db.update(dmsChunks).set({ uploadedBy: sql`array_remove(${dmsChunks.uploadedBy}, ${caller.userId}::text)` })
      .where(and(ofContent(caller.orgId, sha256), sql`${caller.userId}::text = any(${dmsChunks.uploadedBy})`, sql`cardinality(${dmsChunks.uploadedBy}) > 1`));
    return {
      dropped: await db.delete(dmsChunks).where(and(ofContent(caller.orgId, sha256), sql`${dmsChunks.uploadedBy} = array[${caller.userId}::text]`))
        .returning({ objectKey: dmsChunks.objectKey }),
    };
  });
  if (outcome === null) throw changedMeanwhile();
  if (!matches) {
    await dropObjects(outcome.dropped);
    throw mismatch();
  }
}

/** Download links for a content's chunks, in order. */
export async function contentLinks(orgId: string, sha256: string, size: number): Promise<string[]> {
  const rows = await db.select({ objectKey: dmsChunks.objectKey }).from(dmsChunks).where(ofContent(orgId, sha256))
    .orderBy(asc(dmsChunks.chunkIndex)).limit(chunkCount(size));
  if (rows.length !== chunkCount(size)) throw new Error(`Legal storage: the content ${sha256} is incomplete`);
  return Promise.all(rows.map((row) => objectStore().downloadLink(row.objectKey)));
}
