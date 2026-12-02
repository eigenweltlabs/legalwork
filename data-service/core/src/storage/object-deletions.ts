import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { databaseContext, withServiceDatabase } from "../db/context.ts";
import { objectDeletions } from "../db/schema.ts";
import { dropObjects, objectStore } from "./object-store.ts";

const BATCH_SIZE = 32;
const CONCURRENCY = 8;
const DELETE_TIMEOUT_MS = 2_000;

/** A copy/write that failed before it could acquire a SQL pointer. */
export async function discardUntrackedObject(objectKey: string): Promise<void> {
  try {
    await withServiceDatabase("record-failed-storage-write-cleanup", async () =>
      await db.insert(objectDeletions).values({ objectKey }).onConflictDoNothing());
  } catch {
    // Both stores unavailable: still attempt immediate cleanup and preserve
    // the caller's original error. Unrecorded in-flight uploads require a
    // separate inventory reconciliation; they are not pointer deletions.
    console.error("object storage: could not record failed-write cleanup");
  }
  await dropObjects([{ objectKey }]);
}

/** Called only by verified service jobs; never grants a tenant queue access. */
export async function processObjectDeletions() {
  if (databaseContext.getStore()?.kind !== "service") throw new Error("Storage cleanup requires a service context");
  const leaseToken = randomUUID();
  const claimed = await db.execute<{ object_key: string; attempts: number }>(sql`
    WITH due AS (
      SELECT object_key FROM object_deletions
      WHERE available_at <= now() AND (lease_until IS NULL OR lease_until <= now())
      ORDER BY available_at, created_at, object_key LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
    )
    UPDATE object_deletions AS work
    SET lease_token = ${leaseToken}::uuid, lease_until = now() + interval '1 minute',
        attempts = least(work.attempts, 1000000) + 1
    FROM due WHERE work.object_key = due.object_key
    RETURNING work.object_key, work.attempts`);
  let deleted = 0, failed = 0, deferred = 0;
  const remove = async (row: { object_key: string; attempts: number }) => {
    // Object names are immutable and never reused. Still fail closed if a
    // legacy/shared pointer remains, rather than deleting readable content.
    const live = await db.execute<{ referenced: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM project_blob_chunks WHERE object_key = ${row.object_key}
        UNION ALL SELECT 1 FROM intake_attachments WHERE object_key = ${row.object_key}
        UNION ALL SELECT 1 FROM back_office_files WHERE object_key = ${row.object_key}
      ) AS referenced`);
    if (live.rows[0].referenced) {
      deferred++;
      await db.execute(sql`UPDATE object_deletions SET lease_token = NULL, lease_until = NULL,
        available_at = now() + interval '1 hour'
        WHERE object_key = ${row.object_key} AND lease_token = ${leaseToken}::uuid`);
      return;
    }
    try {
      await objectStore().remove([row.object_key], AbortSignal.timeout(DELETE_TIMEOUT_MS));
    } catch {
      failed++;
      const retrySeconds = Math.min(3600, 60 * 2 ** Math.min(row.attempts - 1, 6));
      await db.execute(sql`UPDATE object_deletions SET lease_token = NULL, lease_until = NULL,
        available_at = now() + ${retrySeconds} * interval '1 second', last_failure_at = now()
        WHERE object_key = ${row.object_key} AND lease_token = ${leaseToken}::uuid`);
      return;
    }
    await db.execute(sql`DELETE FROM object_deletions
      WHERE object_key = ${row.object_key} AND lease_token = ${leaseToken}::uuid`);
    deleted++;
  };
  for (let start = 0; start < claimed.rows.length; start += CONCURRENCY) {
    const settled = await Promise.allSettled(claimed.rows.slice(start, start + CONCURRENCY).map(remove));
    const rejected = settled.find(result => result.status === "rejected");
    if (rejected?.status === "rejected") throw rejected.reason;
  }
  const backlog = await db.execute<{ pending: string; oldest_seconds: number | null; max_attempts: number | null }>(sql`
    SELECT count(*) AS pending, greatest(0, extract(epoch FROM now() - min(created_at))) AS oldest_seconds,
      max(attempts) AS max_attempts FROM object_deletions`);
  const metrics = {
    attempted: claimed.rows.length, deleted, failed, deferred,
    pending: Number(backlog.rows[0].pending), oldestPendingSeconds: Number(backlog.rows[0].oldest_seconds ?? 0),
    maxAttempts: Number(backlog.rows[0].max_attempts ?? 0),
  };
  if (metrics.attempted || metrics.pending) {
    const log = metrics.failed || metrics.oldestPendingSeconds >= 3600 ? console.warn : console.info;
    log(JSON.stringify({ event: "object_deletions", ...metrics }));
  }
  return metrics;
}
