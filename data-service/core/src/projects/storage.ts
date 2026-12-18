// Content storage for LegalWork project documents.
//
// A file is kept in chunks, each one object in object storage
// (storage/object-store.ts), keyed by the project and the whole file's sha256.
// Machines move the bytes themselves over signed links, and the platform
// never carries them. An upload link, a few at a time and for minutes,
// uploads exactly one chunk's size to a staging object below `uploads/`.
// Once the machine confirms it, the platform copies it to a name no link
// ever pointed to and counts it, so a link still valid afterwards cannot
// change a stored chunk. The hash is the machine's to check: of what it
// uploads, and of what it downloads. As with intake-storage.ts, every
// `project_blob_chunks` query stays in here.

import { and, asc, eq, inArray, isNotNull, isNull, lt, notInArray, sql } from "drizzle-orm";

import { db, type Db, type Tx } from "../db/client.ts";
import { projectBlobChunks, projectFileRemovals, projectFiles, projects } from "../db/schema.ts";
import { dropObjects, newObjectKey, objectStore } from "../storage/object-store.ts";
import { discardUntrackedObject } from "../storage/object-deletions.ts";

/** One chunk's size. The desktop splits at the same size. */
export const PROJECT_CHUNK_BYTES = 8 * 1024 * 1024;
/** The largest document a project syncs. */
export const PROJECT_MAX_FILE_BYTES = 256 * 1024 * 1024;
/** Chunks no file has claimed are dropped after this long. */
const STRAY_CHUNK_MS = 24 * 60 * 60_000;
/** Upload links handed out per request: the machine asks again as it goes. */
const UPLOAD_LINKS_PER_REQUEST = 4;

export function chunkCount(size: number): number {
  return Math.ceil(size / PROJECT_CHUNK_BYTES);
}

/** The size chunk `index` of a `size`-byte file has: full, but the last. */
export function chunkSize(size: number, index: number): number {
  return Math.min(PROJECT_CHUNK_BYTES, size - index * PROJECT_CHUNK_BYTES);
}

const ofBlob = (projectId: string, sha256: string) =>
  and(eq(projectBlobChunks.projectId, projectId), eq(projectBlobChunks.sha256, sha256));
const ofChunk = (projectId: string, sha256: string, index: number) =>
  and(ofBlob(projectId, sha256), eq(projectBlobChunks.chunkIndex, index));

/**
 * Upload links for the next few chunks of a file the platform does not have
 * yet; none once it has them all. A chunk asked for again (an interrupted
 * upload) gets a new link to the same staging object: any upload of it
 * carries the same bytes.
 */
export async function chunkUploadLinks(
  projectId: string,
  sha256: string,
  size: number,
): Promise<{ index: number; url: string }[]> {
  const rows = await db
    .select({ index: projectBlobChunks.chunkIndex, objectKey: projectBlobChunks.objectKey, uploadedAt: projectBlobChunks.uploadedAt })
    .from(projectBlobChunks)
    .where(ofBlob(projectId, sha256));
  const known = new Map(rows.map((row) => [row.index, row]));
  const links: { index: number; url: string }[] = [];
  for (let index = 0; index < chunkCount(size) && links.length < UPLOAD_LINKS_PER_REQUEST; index++) {
    const row = known.get(index);
    if (row?.uploadedAt) continue;
    const objectKey = row?.objectKey ?? (await claimChunk(projectId, sha256, index));
    links.push({ index, url: await objectStore().uploadLink(objectKey, chunkSize(size, index)) });
  }
  return links;
}

/** A chunk's row, made now or by a request just before: its staging object's name either way. */
async function claimChunk(projectId: string, sha256: string, index: number): Promise<string> {
  const [made] = await db
    .insert(projectBlobChunks)
    .values({ projectId, sha256, chunkIndex: index, objectKey: newObjectKey(`uploads/projects/${projectId}/${sha256}/${index}`) })
    .onConflictDoNothing()
    .returning({ objectKey: projectBlobChunks.objectKey });
  if (made) return made.objectKey;
  const [existing] = await db
    .select({ objectKey: projectBlobChunks.objectKey })
    .from(projectBlobChunks)
    .where(ofChunk(projectId, sha256, index))
    .limit(1);
  if (!existing) throw new Error("a chunk was removed while it was being claimed");
  return existing.objectKey;
}

/**
 * The machine says it uploaded chunk `index`. It counts once its staging
 * object is there with the size it must have, copied into place; one of the
 * wrong size is removed, so the next upload starts clean.
 */
export async function confirmChunk(
  projectId: string,
  sha256: string,
  index: number,
  size: number,
): Promise<"stored" | "missing" | "wrong_size"> {
  const [row] = await db
    .select({ objectKey: projectBlobChunks.objectKey, uploadedAt: projectBlobChunks.uploadedAt })
    .from(projectBlobChunks)
    .where(ofChunk(projectId, sha256, index))
    .limit(1);
  if (!row) return "missing";
  if (row.uploadedAt) return "stored";
  const store = objectStore();
  const staged = await store.size(row.objectKey);
  if (staged === null) return "missing";
  if (staged !== chunkSize(size, index)) {
    await store.remove([row.objectKey]);
    return "wrong_size";
  }
  const objectKey = newObjectKey(`projects/${projectId}/${sha256}/${index}`);
  await store.copy(row.objectKey, objectKey);
  let placed: boolean;
  try {
    const updated = await db
      .update(projectBlobChunks)
      .set({ objectKey, uploadedAt: new Date() })
      .where(and(ofChunk(projectId, sha256, index), eq(projectBlobChunks.objectKey, row.objectKey), isNull(projectBlobChunks.uploadedAt)))
      .returning({ chunkIndex: projectBlobChunks.chunkIndex });
    placed = updated.length > 0;
  } catch (error) {
    await discardUntrackedObject(objectKey);
    throw error;
  }
  if (placed) {
    await dropObjects([row]);
    return "stored";
  }
  // Confirmed twice at once, or dropped meanwhile: this copy is not needed.
  await discardUntrackedObject(objectKey);
  const [current] = await db
    .select({ uploadedAt: projectBlobChunks.uploadedAt })
    .from(projectBlobChunks)
    .where(ofChunk(projectId, sha256, index))
    .limit(1);
  return current?.uploadedAt ? "stored" : "missing";
}

// --- Batches (sync v2: POST …/sync/plan and …/sync/commit) -------------------------
//
// The same rows and objects as above, for up to hundreds of files per
// request: one query for what is there, storage calls in parallel, one
// statement for what changed. A plan hands out links for every chunk a file
// lacks (not a few at a time); the commit asks storage for what was staged
// and copies it into place, instead of one confirm request per chunk.

/** One file's content: its hash and size. */
export type BlobRef = { sha256: string; size: number };
/** One chunk to upload: its index, its exact size, and the link that takes exactly that. */
export type ChunkUpload = { index: number; size: number; url: string };

/** Storage calls in flight at once for one batch (size checks, copies, link signing). */
const BATCH_STORAGE_CONCURRENCY = 32;
/** How long a plan's upload links work: a whole batch, uploaded several at a time, on a slow line. */
export const PLAN_LINK_SECONDS = 15 * 60;

const blobKey = (blob: BlobRef) => `${blob.sha256}:${blob.size}`;

/** `run` over `items`, at most `limit` at once, results in order. */
export async function eachLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function uniqueBlobs(blobs: BlobRef[]): BlobRef[] {
  return [...new Map(blobs.map((blob) => [blobKey(blob), blob])).values()];
}

/** Every chunk row of these contents in the project, by `sha256:index`. */
async function chunkRows(projectId: string, blobs: BlobRef[]) {
  const shas = [...new Set(blobs.map((blob) => blob.sha256))];
  if (shas.length === 0) return new Map<string, { objectKey: string; uploadedAt: Date | null }>();
  const rows = await db
    .select({ sha256: projectBlobChunks.sha256, index: projectBlobChunks.chunkIndex, objectKey: projectBlobChunks.objectKey, uploadedAt: projectBlobChunks.uploadedAt })
    .from(projectBlobChunks)
    .where(and(eq(projectBlobChunks.projectId, projectId), inArray(projectBlobChunks.sha256, shas)));
  return new Map(rows.map((row) => [`${row.sha256}:${row.index}`, { objectKey: row.objectKey, uploadedAt: row.uploadedAt }]));
}

/**
 * Upload links for every chunk these files lack, all at once: none for a
 * chunk stored already (a rename or copy costs nothing) or staged already at
 * its size (an interrupted upload resumes). A file whose links would pass
 * `maxLinks` for the batch is `"later"`: the machine plans it again.
 */
export async function planChunkUploads(
  projectId: string,
  blobs: BlobRef[],
  maxLinks: number,
): Promise<Map<string, ChunkUpload[] | "later">> {
  const planned = new Map<string, ChunkUpload[] | "later">();
  const wanted = uniqueBlobs(blobs);
  const known = await chunkRows(projectId, wanted);
  const store = objectStore();
  // Staged before and not counted yet: storage says whether the bytes are there.
  const staged = wanted.flatMap((blob) =>
    Array.from({ length: chunkCount(blob.size) }, (_, index) => ({ blob, index, row: known.get(`${blob.sha256}:${index}`) }))
      .filter((chunk) => chunk.row !== undefined && chunk.row.uploadedAt === null),
  );
  const stagedSizes = await eachLimited(staged, BATCH_STORAGE_CONCURRENCY, (chunk) => store.size(chunk.row!.objectKey));
  const ready = new Set(staged.flatMap((chunk, at) => (stagedSizes[at] === chunkSize(chunk.blob.size, chunk.index) ? [`${chunk.blob.sha256}:${chunk.index}`] : [])));

  let budget = maxLinks;
  const toLink: { blob: BlobRef; index: number; objectKey: string | null }[] = [];
  for (const blob of wanted) {
    const needed = Array.from({ length: chunkCount(blob.size) }, (_, index) => index).filter((index) => {
      const row = known.get(`${blob.sha256}:${index}`);
      return !row?.uploadedAt && !ready.has(`${blob.sha256}:${index}`);
    });
    if (needed.length > budget) {
      planned.set(blobKey(blob), "later");
      continue;
    }
    budget -= needed.length;
    planned.set(blobKey(blob), []);
    for (const index of needed) toLink.push({ blob, index, objectKey: known.get(`${blob.sha256}:${index}`)?.objectKey ?? null });
  }

  // Rows for chunks never asked for before, in one statement; a request just before may have made some.
  const unclaimed = toLink.filter((chunk) => chunk.objectKey === null);
  if (unclaimed.length > 0) {
    const made = await db
      .insert(projectBlobChunks)
      .values(unclaimed.map((chunk) => ({
        projectId,
        sha256: chunk.blob.sha256,
        chunkIndex: chunk.index,
        objectKey: newObjectKey(`uploads/projects/${projectId}/${chunk.blob.sha256}/${chunk.index}`),
      })))
      .onConflictDoNothing()
      .returning({ sha256: projectBlobChunks.sha256, index: projectBlobChunks.chunkIndex, objectKey: projectBlobChunks.objectKey });
    const keys = new Map(made.map((row) => [`${row.sha256}:${row.index}`, row.objectKey]));
    if (made.length < unclaimed.length) {
      for (const [key, row] of await chunkRows(projectId, unclaimed.map((chunk) => chunk.blob))) if (!keys.has(key)) keys.set(key, row.objectKey);
    }
    for (const chunk of unclaimed) {
      const objectKey = keys.get(`${chunk.blob.sha256}:${chunk.index}`);
      if (objectKey === undefined) throw new Error("a chunk was removed while it was being claimed");
      chunk.objectKey = objectKey;
    }
  }

  const links = await eachLimited(toLink, BATCH_STORAGE_CONCURRENCY, (chunk) =>
    store.uploadLink(chunk.objectKey!, chunkSize(chunk.blob.size, chunk.index), PLAN_LINK_SECONDS));
  toLink.forEach((chunk, at) => {
    const list = planned.get(blobKey(chunk.blob));
    if (Array.isArray(list)) list.push({ index: chunk.index, size: chunkSize(chunk.blob.size, chunk.index), url: links[at] });
  });
  return planned;
}

/** A plan's answer for one file: its links, or "later". */
export function plannedFor(plan: Map<string, ChunkUpload[] | "later">, blob: BlobRef): ChunkUpload[] | "later" {
  return plan.get(blobKey(blob)) ?? [];
}

/**
 * Count what machines staged for these files: each staged chunk of the right
 * size is copied to a name no link ever pointed to (as a confirm does), all
 * of them in parallel and counted in one statement; one of the wrong size is
 * removed. Returns, per file (`sha256:size`), the chunks still missing.
 * The staging objects left behind are recorded for deletion by the
 * `project_blob_chunks` trigger, and expire with the bucket's rule anyway.
 */
export async function promoteStagedChunks(projectId: string, blobs: BlobRef[]): Promise<Map<string, number[]>> {
  const wanted = uniqueBlobs(blobs);
  const known = await chunkRows(projectId, wanted);
  const present = new Set<string>();
  const candidates: { blob: BlobRef; index: number; staging: string }[] = [];
  for (const blob of wanted) {
    for (let index = 0; index < chunkCount(blob.size); index++) {
      const row = known.get(`${blob.sha256}:${index}`);
      if (row?.uploadedAt) present.add(`${blob.sha256}:${index}`);
      else if (row) candidates.push({ blob, index, staging: row.objectKey });
    }
  }
  const store = objectStore();
  const copied = await eachLimited(candidates, BATCH_STORAGE_CONCURRENCY, async (chunk) => {
    const size = await store.size(chunk.staging);
    if (size === null) return null;
    if (size !== chunkSize(chunk.blob.size, chunk.index)) {
      // As a confirm does: the next upload starts clean.
      await store.remove([chunk.staging]).catch(() => undefined);
      return null;
    }
    const placed = newObjectKey(`projects/${projectId}/${chunk.blob.sha256}/${chunk.index}`);
    try {
      await store.copy(chunk.staging, placed);
    } catch {
      await discardUntrackedObject(placed);
      return null;
    }
    return { ...chunk, placed };
  });
  const promoted = copied.filter((chunk): chunk is NonNullable<typeof chunk> => chunk !== null);
  if (promoted.length > 0) {
    let counted: Set<string>;
    try {
      const values = sql.join(promoted.map((chunk) => sql`(${chunk.blob.sha256}, ${chunk.index}::int, ${chunk.staging}, ${chunk.placed})`), sql`, `);
      const updated = await db.execute<{ sha256: string; chunk_index: number }>(sql`
        UPDATE project_blob_chunks AS chunk SET object_key = v.placed, uploaded_at = now()
        FROM (VALUES ${values}) AS v(sha256, chunk_index, staging, placed)
        WHERE chunk.project_id = ${projectId}::uuid AND chunk.sha256 = v.sha256 AND chunk.chunk_index = v.chunk_index
          AND chunk.object_key = v.staging AND chunk.uploaded_at IS NULL
        RETURNING chunk.sha256, chunk.chunk_index`);
      counted = new Set(updated.rows.map((row) => `${row.sha256}:${Number(row.chunk_index)}`));
    } catch (error) {
      await eachLimited(promoted, BATCH_STORAGE_CONCURRENCY, (chunk) => discardUntrackedObject(chunk.placed));
      throw error;
    }
    for (const key of counted) present.add(key);
    // Counted by a request at the same time, or dropped meanwhile: these copies are not needed.
    const raced = promoted.filter((chunk) => !counted.has(`${chunk.blob.sha256}:${chunk.index}`));
    if (raced.length > 0) {
      await eachLimited(raced, BATCH_STORAGE_CONCURRENCY, (chunk) => discardUntrackedObject(chunk.placed));
      for (const [key, row] of await chunkRows(projectId, raced.map((chunk) => chunk.blob))) if (row.uploadedAt) present.add(key);
    }
  }
  return new Map(wanted.map((blob) => [
    blobKey(blob),
    Array.from({ length: chunkCount(blob.size) }, (_, index) => index).filter((index) => !present.has(`${blob.sha256}:${index}`)),
  ]));
}

/** The chunks one file still lacks after `promoteStagedChunks`. */
export function missingFor(missing: Map<string, number[]>, blob: BlobRef): number[] {
  return missing.get(blobKey(blob)) ?? Array.from({ length: chunkCount(blob.size) }, (_, index) => index);
}

/** Which of a file's chunks are not uploaded and confirmed yet. */
export async function missingChunks(projectId: string, sha256: string, size: number): Promise<number[]> {
  const rows = await db
    .select({ index: projectBlobChunks.chunkIndex })
    .from(projectBlobChunks)
    .where(and(ofBlob(projectId, sha256), isNotNull(projectBlobChunks.uploadedAt)));
  const present = new Set(rows.map((row) => row.index));
  return Array.from({ length: chunkCount(size) }, (_, index) => index).filter((index) => !present.has(index));
}

/** Download links for a stored file's chunks, in order; null when any is missing. */
export async function chunkDownloadLinks(projectId: string, sha256: string, size: number): Promise<string[] | null> {
  const rows = await db
    .select({ objectKey: projectBlobChunks.objectKey })
    .from(projectBlobChunks)
    .where(and(ofBlob(projectId, sha256), isNotNull(projectBlobChunks.uploadedAt)))
    .orderBy(asc(projectBlobChunks.chunkIndex));
  if (rows.length !== chunkCount(size)) return null;
  return Promise.all(rows.map((row) => objectStore().downloadLink(row.objectKey)));
}

/** A stored file's chunk objects, in order; null when any is missing. For the firm's own copy (layout-move.ts), never a link. */
export async function storedChunkKeys(projectId: string, sha256: string, size: number): Promise<string[] | null> {
  const rows = await db
    .select({ objectKey: projectBlobChunks.objectKey })
    .from(projectBlobChunks)
    .where(and(ofBlob(projectId, sha256), isNotNull(projectBlobChunks.uploadedAt)))
    .orderBy(asc(projectBlobChunks.chunkIndex));
  return rows.length === chunkCount(size) ? rows.map((row) => row.objectKey) : null;
}

const DROPPED = { objectKey: projectBlobChunks.objectKey };

/**
 * Drop content no file of the project names any more: the versions just
 * replaced or deleted (`shas`), and chunks of uploads that were never
 * committed and are old enough to be abandoned.
 */
export async function dropUnreferenced(projectId: string, shas: string[]): Promise<void> {
  const referenced = db
    .select({ sha256: projectFiles.sha256 })
    .from(projectFiles)
    .where(eq(projectFiles.projectId, projectId));
  if (shas.length > 0) {
    const replaced = await db
      .delete(projectBlobChunks)
      .where(
        and(
          eq(projectBlobChunks.projectId, projectId),
          inArray(projectBlobChunks.sha256, shas),
          notInArray(projectBlobChunks.sha256, referenced),
        ),
      )
      .returning(DROPPED);
    await dropObjects(replaced);
  }
  const abandoned = await db
    .delete(projectBlobChunks)
    .where(
      and(
        eq(projectBlobChunks.projectId, projectId),
        lt(projectBlobChunks.createdAt, new Date(Date.now() - STRAY_CHUNK_MS)),
        notInArray(projectBlobChunks.sha256, referenced),
      ),
    )
    .returning(DROPPED);
  await dropObjects(abandoned);
}

/**
 * Take the next `count` numbers of a project's file changes (the last is
 * returned), moving its time as any change does. Under the project row's
 * lock until the transaction ends, so numbers follow the order of commits:
 * whoever lists what changed since a number never misses one committed later
 * under a smaller number. `resetListing`: what the project carries changed,
 * and machines list everything again from here.
 */
export async function nextFileSeq(tx: Db | Tx, projectId: string, count = 1, resetListing = false): Promise<number> {
  const next = sql`${projects.fileSeq} + ${count}`;
  const [row] = await tx
    .update(projects)
    .set({ fileSeq: next, updatedAt: new Date(), ...(resetListing ? { listingResetSeq: next } : {}) })
    .where(eq(projects.id, projectId))
    .returning({ seq: projects.fileSeq });
  if (!row) throw new Error(`project ${projectId} is gone`);
  return row.seq;
}

/** Documents gone from a project, each at its own change number (the last is `lastSeq`). */
export async function recordRemovals(tx: Tx, projectId: string, gone: { pathKey: string; path: string }[], lastSeq: number): Promise<void> {
  if (gone.length === 0) return;
  await tx
    .insert(projectFileRemovals)
    .values(gone.map((row, index) => ({ projectId, pathKey: row.pathKey, path: row.path, seq: lastSeq - gone.length + 1 + index })))
    .onConflictDoUpdate({
      target: [projectFileRemovals.projectId, projectFileRemovals.pathKey],
      set: { path: sql`excluded.path`, seq: sql`excluded.seq` },
    });
}

/** Remove a project's documents — all, or those `category` picks — content included. */
export async function dropProjectFiles(projectId: string, category?: (path: string) => boolean): Promise<void> {
  const gone = await db.transaction(async (tx) => {
    // The project's lock first, as every write of its files takes it.
    await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for("update");
    const rows = await tx
      .select({ pathKey: projectFiles.pathKey, sha256: projectFiles.sha256, path: projectFiles.path })
      .from(projectFiles)
      .where(eq(projectFiles.projectId, projectId))
      .orderBy(asc(projectFiles.pathKey));
    const picked = category === undefined ? rows : rows.filter((row) => category(row.path));
    if (picked.length === 0) return picked;
    await tx.delete(projectFiles).where(
      and(
        eq(projectFiles.projectId, projectId),
        inArray(
          projectFiles.pathKey,
          picked.map((row) => row.pathKey),
        ),
      ),
    );
    await recordRemovals(tx, projectId, picked, await nextFileSeq(tx, projectId, picked.length));
    return picked;
  });
  if (category === undefined) {
    await dropObjects(await db.delete(projectBlobChunks).where(eq(projectBlobChunks.projectId, projectId)).returning(DROPPED));
    return;
  }
  if (gone.length > 0) await dropUnreferenced(projectId, [...new Set(gone.map((row) => row.sha256))]);
}

/**
 * Every file of a project leaves it, in the caller's transaction, which holds the project's lock
 * (layout-move.ts): machines learn each as removed and list everything again. Its content goes
 * with the deletions the chunks' rows queue (object_deletions), once the transaction commits.
 */
export async function clearProjectFiles(tx: Tx, projectId: string): Promise<void> {
  const gone = await tx.delete(projectFiles).where(eq(projectFiles.projectId, projectId)).returning({ pathKey: projectFiles.pathKey, path: projectFiles.path });
  gone.sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0));
  if (gone.length > 0) await recordRemovals(tx, projectId, gone, await nextFileSeq(tx, projectId, gone.length));
  await nextFileSeq(tx, projectId, 1, true);
  await tx.delete(projectBlobChunks).where(eq(projectBlobChunks.projectId, projectId));
}

/** A deleted firm's project documents, content included. The records stay, empty. */
export async function eraseOrgProjectFiles(orgId: string): Promise<void> {
  const ids = db.select({ id: projects.id }).from(projects).where(eq(projects.orgId, orgId));
  await db.delete(projectFiles).where(inArray(projectFiles.projectId, ids));
  await dropObjects(await db.delete(projectBlobChunks).where(inArray(projectBlobChunks.projectId, ids)).returning(DROPPED));
}
