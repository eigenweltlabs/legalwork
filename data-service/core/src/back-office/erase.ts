// Erase of a private record (LegalWork docs/back-office.md, "History"): its owner
// removes the content of a record of a plain type that nobody else reads. In one
// signed transaction the record leaves the signed history if it has not yet
// (migrations/0014), it becomes a tombstone (backOfficeErasedRecord), its plain
// versions but the tombstone's go, and one signed `directory` entry `erase:<id>`
// says that it was erased, without content; a row in back_office_erasures keeps it so: every later
// write to it, or create under its id, is refused (BACK_OFFICE_ERASED). A Tabular Review takes its earlier
// runs with it, each its own tombstone. Everything else at the firm that holds
// the content goes too (eraseContent). A record of which the signed chain holds an
// entry, or of one of its files, is not erased (signed before its release): the chain
// keeps its content. What stays: the signed chain, without content of the record, its
// access entries, and what belongs to the project or someone else (a project
// document a calendar entry names, a Legal storage folder a connection names).

import { and, eq, inArray, sql } from "drizzle-orm";
import {
  BACK_OFFICE_HISTORY_ACTIONS,
  type BackOfficeRecord,
  backOfficeErasedRecord,
  BackOfficeModelSchema,
  backOfficePrivateRecord,
  projectItemRecordId,
} from "../contract/index.ts";
import { z } from "zod";
import type { Tx } from "../db/client.ts";
import {
  backOfficeErasures, backOfficeFiles, backOfficeModels, backOfficeRecords, calendarFeeds, calendarReminders, intakeAttachments, intakeTaskNotes, intakeTasks,
  nativeRecordLinks, projectCalendarHistory, projectCalendars, projectFolders, projectItems,
} from "../db/schema.ts";
import { resolveIntakeCaller } from "../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../http/errors.ts";
import { parseOrThrow, UuidSchema } from "../http/request.ts";
import { backOfficeAuditEntityKey } from "./audit-integrity.ts";
import { canReadDirectoryRecord } from "./permissions.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { directoryActor } from "./service.ts";
import { accessRecords, erasedRecord, recordsById } from "./sync-page.ts";
import { sharedProjects } from "./task-records.ts";

type Params = { params: Promise<{ id: string }> };
/** A cached feed (calendar/feeds.ts FeedSnapshotSchema) as far as erase reads it. */
const CachedFeed = z.looseObject({ entries: z.array(z.looseObject({ items: z.array(z.looseObject({ id: z.string() })) })) });

/**
 * What holds the content of the erased records `erased` (one project's) besides the records:
 * their files (objects through the deletion queue), a task's notes and attachments (also bytes
 * kept in the row) and its `intake_tasks` row, a calendar entry's rows of the old calendar sync
 * and its reminders, a note's, review's or run's row of the old item sync, a connection's
 * `project_folders` row, native links from them, and the items of cached calendar feeds.
 */
async function eraseContent(tx: Tx, orgId: string, erased: readonly BackOfficeRecord[]) {
  const ids = erased.map(record => record.id.toLowerCase());
  const project = erased[0].values.project;
  await tx.delete(backOfficeFiles).where(and(eq(backOfficeFiles.orgId, orgId), inArray(backOfficeFiles.recordId, ids)));
  for (const id of ids)
    await tx.execute(sql`DELETE FROM back_office_record_versions WHERE org_id = ${orgId} AND record_id = ${id}
      AND version < (SELECT max(version) FROM back_office_record_versions WHERE org_id = ${orgId} AND record_id = ${id})`);
  await tx.delete(intakeTaskNotes).where(and(eq(intakeTaskNotes.orgId, orgId), inArray(intakeTaskNotes.taskId, ids)));
  await tx.delete(intakeAttachments).where(inArray(intakeAttachments.taskId, ids));
  await tx.delete(intakeTasks).where(and(eq(intakeTasks.orgId, orgId), inArray(intakeTasks.id, ids)));
  await tx.delete(nativeRecordLinks).where(and(eq(nativeRecordLinks.orgId, orgId), inArray(nativeRecordLinks.sourceId, ids)));
  await tx.delete(calendarReminders).where(inArray(calendarReminders.itemId, ids));
  if (typeof project === "string") {
    const placed = sql`${project.toLowerCase()}::uuid`;
    await tx.delete(projectCalendars).where(and(eq(projectCalendars.projectId, placed), inArray(projectCalendars.id, ids)));
    await tx.delete(projectCalendarHistory).where(and(eq(projectCalendarHistory.projectId, placed), inArray(projectCalendarHistory.id, ids)));
    const connections = erased.flatMap(record => record.objectId === "folderConnections" && typeof record.values.connectionId === "string" ? [record.values.connectionId.toLowerCase()] : []);
    if (connections.length) await tx.delete(projectFolders).where(and(eq(projectFolders.projectId, placed), inArray(projectFolders.id, connections)));
    // Keys that differ only in case or form are one record: every row of it goes.
    const rows = await tx.select({ kind: projectItems.kind, key: projectItems.key }).from(projectItems)
      .where(and(eq(projectItems.projectId, placed), eq(projectItems.orgId, orgId)));
    const items = rows.filter(row => ids.includes(projectItemRecordId(project, row.kind === "note" ? "note" : row.key.startsWith("history/") ? "run" : "review", row.key.normalize("NFC"))));
    for (const row of items)
      await tx.delete(projectItems).where(and(eq(projectItems.projectId, placed), eq(projectItems.kind, row.kind), eq(projectItems.key, row.key)));
  }
  // A computer's cached feed (its own private items): the erased ones leave it.
  const feeds = await tx.select({ hash: calendarFeeds.hash, snapshot: calendarFeeds.snapshot }).from(calendarFeeds)
    .where(and(eq(calendarFeeds.orgId, orgId), sql`${calendarFeeds.snapshot}::text ~* ${ids.join("|")}`));
  for (const feed of feeds) {
    const snapshot = CachedFeed.parse(feed.snapshot);
    const entries = snapshot.entries.map(entry => ({ ...entry, items: entry.items.filter(item => !ids.includes(item.id.toLowerCase())) }));
    await tx.update(calendarFeeds).set({ snapshot: { ...snapshot, entries } }).where(eq(calendarFeeds.hash, feed.hash));
  }
}

/** `POST /api/back-office/records/:id/erase`: answers the tombstone. */
export const eraseRecord = (req: Request, { params }: Params) => (async () => {
  const caller = await resolveIntakeCaller(req);
  enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
  const id = parseOrThrow(UuidSchema, (await params).id, "record id");
  const actor = await directoryActor(caller);
  return intakeJson(await withBackOfficeRevisions(caller, BACK_OFFICE_HISTORY_ACTIONS.erase, async (tx) => {
    const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId)).for("update");
    const [record] = await recordsById(tx, caller.orgId, [id]);
    const model = root && BackOfficeModelSchema.parse(root.model);
    if (!model || !record || !canReadDirectoryRecord(record, [record, ...(await accessRecords(tx, caller.orgId, model, [record]))], actor, model))
      throw new IntakeError(404, "not_found", "The record is unavailable.");
    // Erased already: the tombstone again, nothing written.
    if (record.ownerId === caller.userId && await erasedRecord(tx, caller.orgId, record)) return { ...record, erased: true };
    if (record.objectId === "projects")
      throw new IntakeError(409, "conflict", "A project is not erased as a record. Remove the project with Remove project, or choose Leave project.");
    if (record.ownerId !== caller.userId) throw new IntakeError(403, "forbidden", "Only its owner can erase a record.");
    const project = record.values.project;
    const shared = typeof project === "string" && (await sharedProjects(tx, caller.orgId, [project], record.objectId)).has(project.toLowerCase());
    if (!backOfficePrivateRecord(record, model, shared))
      throw new IntakeError(409, "conflict", "Only a private record without signed history can be erased.");
    // Intake's tasks are never their members' (task-records.ts INTAKE_OWNER); a submission stays with the firm.
    if (record.objectId === "tasks" && (await tx.select({ id: intakeTasks.id }).from(intakeTasks)
      .where(and(eq(intakeTasks.orgId, caller.orgId), eq(intakeTasks.id, id), sql`${intakeTasks.submissionId} IS NOT NULL`))).length)
      throw new IntakeError(409, "conflict", "A task that came in through Intake cannot be erased.");
    // A review's earlier runs have no life of their own: they go with it.
    const runs = record.objectId === "reviews" ? await recordsById(tx, caller.orgId, (await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords)
      .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.objectId, "reviewRuns"),
        sql`lower(${backOfficeRecords.data}->'values'->>'review') = ${id.toLowerCase()}`))).map(row => row.id)) : [];
    // Refused while the signed history holds content of it or of a file it had: an erase would leave that there.
    const targets = [record, ...runs].map(target => target.id.toLowerCase());
    const files = await tx.execute(sql`SELECT id::text AS id FROM back_office_files WHERE org_id = ${caller.orgId} AND record_id = ANY(${sql.param(targets)}::uuid[])
      UNION SELECT jsonb_path_query(data, '$.values.*[*] ? (exists(@.sha256)).id') #>> '{}' FROM back_office_record_versions
      WHERE org_id = ${caller.orgId} AND record_id = ANY(${sql.param(targets)}::uuid[])`);
    const keys = [...targets.map(target => backOfficeAuditEntityKey(caller.orgId, "record", target)),
      ...files.rows.map(row => backOfficeAuditEntityKey(caller.orgId, "file", String(row.id).toLowerCase()))];
    if ((await tx.execute(sql`SELECT 1 FROM back_office_revision_entries WHERE org_id = ${caller.orgId} AND proof->>'entityKey' = ANY(${sql.param(keys)}::text[]) LIMIT 1`)).rows.length)
      throw new IntakeError(409, "conflict", "Only a private record without signed history can be erased.");
    const at = new Date().toISOString(), seq = root.cursor + 1;
    const erased = [record, ...runs].map(target => backOfficeErasedRecord(target, at));
    for (const target of erased)
      await tx.update(backOfficeRecords).set({ data: target, revision: target.revision, seq })
        .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, target.id)));
    await eraseContent(tx, caller.orgId, erased);
    await tx.insert(backOfficeErasures).values(erased.map(target => ({ orgId: caller.orgId, recordId: target.id })));
    for (const target of erased)
      await tx.execute(sql`INSERT INTO back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
        VALUES (${caller.orgId}, txid_current(), 'directory', ${`erase:${target.id}`}, NULL, ${JSON.stringify({ erasedAt: at, by: caller.userId })}::jsonb,
          current_setting('app.back_office_actor')::jsonb, ${BACK_OFFICE_HISTORY_ACTIONS.erase}, ${model.revision})`);
    await tx.update(backOfficeModels).set({ cursor: seq }).where(eq(backOfficeModels.orgId, caller.orgId));
    return { ...erased[0], erased: true };
  }));
})().catch(intakeErrorResponse);
