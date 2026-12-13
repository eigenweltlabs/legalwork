// Attachment storage for intake tasks.
//
// Bytes live in object storage (storage/object-store.ts), one object per
// attachment. The wire contract pins THIS file as the only place that knows
// that: callers hand over a Buffer and get metadata back. Keep every
// `intake_attachments` query inside it.

import { createHash, randomUUID } from "node:crypto";
import { asc, count, eq, inArray } from "drizzle-orm";

import { db } from "../db/client.ts";
import { intakeAttachments, intakeTasks } from "../db/schema.ts";
import { dropObjects, newObjectKey, objectStore } from "../storage/object-store.ts";
import { discardUntrackedObject } from "../storage/object-deletions.ts";

/** What every caller outside this file is allowed to know about an attachment. */
export type AttachmentMeta = {
  id: string;
  taskId: string;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
};

export type StoredAttachment = AttachmentMeta & { bytes: Buffer };

const META_COLUMNS = {
  id: intakeAttachments.id,
  taskId: intakeAttachments.taskId,
  filename: intakeAttachments.filename,
  contentType: intakeAttachments.contentType,
  size: intakeAttachments.size,
  sha256: intakeAttachments.sha256,
};

/**
 * Store one attachment. Size and content hash are derived here rather than
 * taken from the caller, so they always describe what was actually written.
 * The size CAP is the endpoint's business (413 before we get this far).
 */
export async function putAttachment(input: {
  /** The client's own id, when it keeps a copy under it (the desktop sync). */
  id?: string;
  taskId: string;
  filename: string;
  contentType: string;
  bytes: Buffer;
}): Promise<AttachmentMeta> {
  const id = input.id ?? randomUUID();
  const objectKey = newObjectKey(`tasks/${input.taskId}/${id}`);
  await objectStore().put(objectKey, input.bytes);
  try {
    const [row] = await db
      .insert(intakeAttachments)
      .values({
        id,
        taskId: input.taskId,
        filename: input.filename,
        contentType: input.contentType,
        size: input.bytes.byteLength,
        sha256: createHash("sha256").update(input.bytes).digest("hex"),
        objectKey,
      })
      .returning(META_COLUMNS);
    return row;
  } catch (error) {
    await discardUntrackedObject(objectKey);
    throw error;
  }
}

/**
 * Fetch one attachment WITH its bytes. The row carries its `taskId` so the
 * route can check that the attachment belongs to the task in its URL before
 * streaming anything back.
 */
export async function getAttachment(id: string): Promise<StoredAttachment | null> {
  const [row] = await db
    .select({ ...META_COLUMNS, objectKey: intakeAttachments.objectKey, legacyBytes: intakeAttachments.legacyBytes })
    .from(intakeAttachments)
    .where(eq(intakeAttachments.id, id))
    .limit(1);
  if (!row) return null;
  const { objectKey, legacyBytes, ...meta } = row;
  // A request on the old revision may finish after the pre-deploy backfill.
  const bytes = objectKey ? await objectStore().get(objectKey) : legacyBytes;
  return bytes === null ? null : { ...meta, bytes };
}

/** Metadata for a task's attachments, oldest first — never reads the bytes. */
export async function listAttachments(taskId: string): Promise<AttachmentMeta[]> {
  return db
    .select(META_COLUMNS)
    .from(intakeAttachments)
    .where(eq(intakeAttachments.taskId, taskId))
    .orderBy(asc(intakeAttachments.filename));
}

/** How many attachments each of these tasks has. */
export async function countAttachments(taskIds: string[]): Promise<Map<string, number>> {
  if (taskIds.length === 0) return new Map();
  const rows = await db.select({ taskId: intakeAttachments.taskId, count: count() }).from(intakeAttachments)
    .where(inArray(intakeAttachments.taskId, taskIds)).groupBy(intakeAttachments.taskId);
  return new Map(rows.map((row) => [row.taskId, row.count]));
}

/**
 * Store a small attachment in its row, in the caller's transaction (so it goes
 * if that rolls back, and needs no object storage); nothing if `id` exists.
 */
export async function putAttachmentInRow(input: { id: string; taskId: string; filename: string; contentType: string; bytes: Buffer }): Promise<void> {
  const { bytes, ...meta } = input;
  await db.insert(intakeAttachments).values({ ...meta, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"), legacyBytes: bytes })
    .onConflictDoNothing();
}

const DROPPED = { objectKey: intakeAttachments.objectKey };

/** Remove one attachment. Deleting a task cascades, so this is the manual case. */
export async function deleteAttachment(id: string): Promise<void> {
  await dropObjects(await db.delete(intakeAttachments).where(eq(intakeAttachments.id, id)).returning(DROPPED));
}

/** Remove every attachment of these tasks — a task withdrawn from the platform keeps none. */
export async function deleteAttachmentsOfTasks(taskIds: string[]): Promise<void> {
  if (taskIds.length === 0) return;
  await dropObjects(await db.delete(intakeAttachments).where(inArray(intakeAttachments.taskId, taskIds)).returning(DROPPED));
}

/**
 * Remove the attachments of every task an endpoint received. Called just
 * before the endpoint is deleted: its cascade would drop these rows too, but
 * leave their objects in storage behind.
 */
export async function deleteAttachmentsOfEndpoint(endpointId: string): Promise<{ orgId: string; taskId: string }[]> {
  const tasks = await db.select({ orgId: intakeTasks.orgId, taskId: intakeTasks.id }).from(intakeTasks).where(eq(intakeTasks.endpointId, endpointId));
  const dropped = await db.delete(intakeAttachments).where(inArray(intakeAttachments.taskId, tasks.map(task => task.taskId)))
    .returning({ ...DROPPED, taskId: intakeAttachments.taskId });
  await dropObjects(dropped);
  return tasks.filter(task => dropped.some(row => row.taskId === task.taskId));
}
