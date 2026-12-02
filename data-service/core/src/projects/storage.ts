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
function chunkSize(size: number, index: number): number {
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

/** A deleted firm's project documents, content included. The records stay, empty. */
export async function eraseOrgProjectFiles(orgId: string): Promise<void> {
  const ids = db.select({ id: projects.id }).from(projects).where(eq(projects.orgId, orgId));
  await db.delete(projectFiles).where(inArray(projectFiles.projectId, ids));
  await dropObjects(await db.delete(projectBlobChunks).where(inArray(projectBlobChunks.projectId, ids)).returning(DROPPED));
}
