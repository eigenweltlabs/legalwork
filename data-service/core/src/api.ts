// The control plane's one door to firm data (data-service/core/README.md): what our
// own code (intake, provisioning, sign-in, jobs, dashboard pages) does with
// the data of the firms we host, in this process and database. For a firm
// whose data lives at its own data service none of this applies; callers ask
// the platform where a firm's data is first and use the
// handover queue, the directory feed or the workflow mirror instead.

import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db/client.ts";
import { withServiceDatabase, withTenantDatabase } from "./db/context.ts";
import {
  DATA_EXPORT_DIRECTORY,
  DATA_EXPORT_PAGE_SIZE,
  DATA_EXPORT_TABLES,
  type DataExportPage,
  type DataExportTable,
} from "./contract/index.ts";
import {
  dmsBlobs, dmsChunks, dmsFolderMembers, hubItems, intakeTasks, orgPolicies, orgStorageConnections, projectFolders, projectItems, projectMembers, projects,
} from "./db/schema.ts";
import { dropObjects } from "./storage/object-store.ts";
import { deleteAttachmentsOfEndpoint as deleteEndpointAttachments, putAttachment, listAttachments } from "./tasks/attachment-storage.ts";
import { serializeTasks, taskQuery, type IntakeTaskWire } from "./tasks/wire.ts";
import { eraseOrgProjectFiles } from "./projects/storage.ts";
import { openSecretForMove } from "./secrets/moving.ts";
import { settleIntakeCounts, settleIntakeTask, withTaskRecords } from "./back-office/task-records.ts";

export { isMoveKey, moveKeyDigest } from "./secrets/moving.ts";

export { enforcedOrgPolicy, getOrgPolicy as orgPolicy, getOrgPolicyRevision as policyRevision } from "./org-policy/service.ts";
export { processObjectDeletions } from "./storage/object-deletions.ts";
export { collectCloudCalendarReminders } from "./calendar/service.ts";
export type { IntakeTaskWire } from "./tasks/wire.ts";

// --- Tasks intake files ----------------------------------------------------------

/** A task as intake files it: everything but the clocks the store sets. */
export type IntakeTaskInput = {
  /** Set when the id was chosen before the task reached its store (the handover). */
  id?: string;
  orgId: string;
  endpointId: string | null;
  submissionId: string | null;
  title: string;
  description: string;
  dueDate: Date | null;
  status: (typeof intakeTasks.$inferInsert)["status"];
  priority: number;
  assigneeUserId: string | null;
  assignmentNote: string | null;
  workflowHubItemId: string | null;
  workflowVersion: number | null;
};

export type IntakeTaskFile = { filename: string; contentType: string; bytes: Buffer };

/**
 * Files a task and then its attachments; answers the task's id. Once the firm's tasks are
 * records, the task's record is written with its row, and its counts after the files.
 */
export async function fileIntakeTask(input: IntakeTaskInput, files: readonly IntakeTaskFile[]): Promise<string> {
  const id = input.id ?? randomUUID();
  await settleIntakeTask(input.orgId, id, () => db.insert(intakeTasks).values({ ...input, id }));
  for (const file of files) {
    await putAttachment({ taskId: id, filename: file.filename, contentType: file.contentType, bytes: file.bytes });
  }
  if (files.length) await settleIntakeTask(input.orgId, id);
  return id;
}

/**
 * The attachments of a task filed before that are not stored yet: filing it
 * again after a failure (storage was briefly down) completes it instead of
 * leaving it without them. A file counts as stored when one with its name and
 * content is there.
 */
export async function fileMissingAttachments(taskId: string, files: readonly IntakeTaskFile[]): Promise<number> {
  const stored = (await listAttachments(taskId)).map((attachment) => `${attachment.filename}\u0000${attachment.sha256}`);
  let filed = 0;
  for (const file of files) {
    const key = `${file.filename}\u0000${createHash("sha256").update(file.bytes).digest("hex")}`;
    const at = stored.indexOf(key);
    if (at >= 0) { stored.splice(at, 1); continue; }
    await putAttachment({ taskId, filename: file.filename, contentType: file.contentType, bytes: file.bytes });
    filed += 1;
  }
  // Its record too, when an earlier try stopped before it was complete.
  const [task] = await db.select({ orgId: intakeTasks.orgId }).from(intakeTasks).where(eq(intakeTasks.id, taskId));
  if (task) await settleIntakeTask(task.orgId, taskId);
  return filed;
}

/** The task each submission became, by submission id (the row links them; its record has its id). */
export async function taskIdsOfSubmissions(orgId: string, submissionIds: readonly string[]): Promise<Map<string, string>> {
  if (submissionIds.length === 0) return new Map();
  const rows = await db
    .select({ id: intakeTasks.id, submissionId: intakeTasks.submissionId })
    .from(intakeTasks)
    .where(and(eq(intakeTasks.orgId, orgId), inArray(intakeTasks.submissionId, [...submissionIds])));
  return new Map(rows.flatMap((row) => (row.submissionId ? [[row.submissionId, row.id] as const] : [])));
}

/** The task one submission became, as the task API shows it (from its record, once tasks are records), for the submission archive. */
export async function taskOfSubmission(orgId: string, submissionId: string): Promise<IntakeTaskWire | null> {
  const rows = await taskQuery()
    .where(and(eq(intakeTasks.orgId, orgId), eq(intakeTasks.submissionId, submissionId)))
    .limit(1);
  return (await serializeTasks(await withTaskRecords(orgId, rows)))[0] ?? null;
}

/** What re-running triage on a submission's task reads (its title and description from its record, once tasks are records). */
export async function taskForRetriage(
  orgId: string,
  submissionId: string,
): Promise<{ id: string; title: string; description: string; attachmentFilenames: string[] } | null> {
  const [row] = await taskQuery()
    .where(and(eq(intakeTasks.orgId, orgId), eq(intakeTasks.submissionId, submissionId)))
    .limit(1);
  if (!row) return null;
  const [{ id, title, description }] = await withTaskRecords(orgId, [row]);
  return { id, title, description, attachmentFilenames: (await listAttachments(id)).map((file) => file.filename) };
}

/**
 * Removes the attachments of every task an endpoint received, just before the endpoint is
 * deleted (its cascade would leave their objects in storage); the records of those tasks
 * get their `attachmentCount` again.
 */
export async function deleteAttachmentsOfEndpoint(endpointId: string): Promise<void> {
  for (const { orgId, taskId } of await deleteEndpointAttachments(endpointId)) await settleIntakeCounts(orgId, taskId);
}

/** Records a fresh triage on a task (and its record) and answers the task as the API shows it. */
export async function applyTriage(
  orgId: string,
  taskId: string,
  assignment: { assigneeUserId: string | null; note: string; workflowHubItemId: string | null; workflowVersion: number | null },
): Promise<IntakeTaskWire | null> {
  await settleIntakeTask(orgId, taskId, () => db
    .update(intakeTasks)
    .set({
      assigneeUserId: assignment.assigneeUserId,
      assignmentNote: assignment.note === "" ? null : assignment.note,
      workflowHubItemId: assignment.workflowHubItemId,
      workflowVersion: assignment.workflowVersion,
      updatedAt: new Date(),
    })
    .where(and(eq(intakeTasks.id, taskId), eq(intakeTasks.orgId, orgId))));
  const rows = await taskQuery().where(and(eq(intakeTasks.id, taskId), eq(intakeTasks.orgId, orgId))).limit(1);
  return (await serializeTasks(await withTaskRecords(orgId, rows)))[0] ?? null;
}

// --- Workflows intake may pick ------------------------------------------------------

export type IntakeWorkflow = { hubItemId: string; name: string; description: string | null; version: number };

/** The firm's published workflows, by name; only `ids` when given. */
export async function listWorkflows(orgId: string, ids?: readonly string[]): Promise<IntakeWorkflow[]> {
  if (ids && ids.length === 0) return [];
  return db
    .select({ hubItemId: hubItems.id, name: hubItems.name, description: hubItems.description, version: hubItems.version })
    .from(hubItems)
    .where(and(eq(hubItems.orgId, orgId), eq(hubItems.kind, "workflow"), ids ? inArray(hubItems.id, [...ids]) : undefined))
    .orderBy(asc(hubItems.name));
}

// --- Members and firms leaving ------------------------------------------------------

/** Off the firm's projects and Legal storage folders, so rejoining later does not bring them back. */
export async function removeMemberFromFirmData(orgId: string, userId: string): Promise<void> {
  await db.delete(dmsFolderMembers).where(and(eq(dmsFolderMembers.orgId, orgId), eq(dmsFolderMembers.userId, userId)));
  await db
    .delete(projectMembers)
    .where(
      and(
        eq(projectMembers.userId, userId),
        inArray(projectMembers.projectId, db.select({ id: projects.id }).from(projects).where(eq(projects.orgId, orgId))),
      ),
    );
}

/**
 * What goes with a firm that leaves: storage settings, policies, project documents, the notes and reviews of the
 * old item sync, Legal storage's contents. Not Back Office: since template 12 a project's notes and reviews are its
 * records and record files, which this does not erase (CHANGELOG, "a firm that leaves").
 */
export async function eraseFirmData(orgId: string): Promise<void> {
  await db.delete(orgStorageConnections).where(eq(orgStorageConnections.orgId, orgId));
  // With its history and encrypted secrets (cascade).
  await db.delete(orgPolicies).where(eq(orgPolicies.orgId, orgId));
  // The firm's project documents are client files: they go with the firm.
  await eraseOrgProjectFiles(orgId);
  await db.delete(projectItems).where(eq(projectItems.orgId, orgId));
  await db.delete(projectFolders).where(eq(projectFolders.orgId, orgId));
  // A content is no longer the firm's verified one first: only then may its chunks go.
  await db.delete(dmsBlobs).where(eq(dmsBlobs.orgId, orgId));
  await dropObjects(await db.delete(dmsChunks).where(eq(dmsChunks.orgId, orgId)).returning({ objectKey: dmsChunks.objectKey }));
}

export { hubPageItems, hubSharers, type HubPageItem } from "./hub/items.ts";

// --- Moving a firm's data to its own data service -------------------------------------

/** Tables with their own `org_id`; the others belong to a firm through their parent. */
const ORG_COLUMN_TABLES = new Set<string>([
  "projects", "calendar_feeds", "hub_items", "hub_secrets", "org_storage_connections", "org_policies",
  "org_policy_revisions", "org_policy_secrets", "desktop_settings", "intake_tasks", "intake_task_notes",
  "back_office_models", "back_office_records", "native_record_links", "native_link_receipts",
  "back_office_operations", "back_office_audit", "back_office_files", "back_office_history_releases", "back_office_erasures", "back_office_record_versions", "back_office_time_states", "back_office_invoice_numbers",
  "back_office_external_sources", "back_office_external_records", "back_office_external_passes", "data_dir_submissions",
  "dms_folders", "dms_folder_members", "dms_files", "dms_revisions", "dms_chunks", "dms_blobs", "dms_audit", "project_folders", "project_items",
]);
/** Where rows keep the object-store keys of their bytes. */
const OBJECT_KEY_TABLES = new Set<string>(["project_blob_chunks", "intake_attachments", "back_office_files", "dms_chunks"]);
/** A folder comes after the folder it is in, as the copy inserts them. */
const FOLDER_DEPTH = sql`(with recursive up(id, parent_id, depth) as (
    select t.id, t.parent_id, 0 union all select p.id, p.parent_id, up.depth + 1 from dms_folders p join up on p.id = up.parent_id where up.depth < 1000
  ) select max(depth) from up)`;
/** Objects only an upload link wrote, never confirmed: nothing to copy, and possibly gone already (docs/data-service.md, Object storage). */
const STAGING_PREFIX = "uploads/";
/** Rows per page where a row can carry a whole file: old attachments kept inline (up to 25 MB each). */
const PAGE_SIZE: Record<string, number> = { intake_attachments: 4 };

const EXPORTABLE = new Set<string>([...DATA_EXPORT_TABLES, ...DATA_EXPORT_DIRECTORY]);

const exportOrders = new Map<string, string[]>();

/** The columns pages are ordered by: the table's primary key; a directory view has none and is ordered by `id`. */
async function exportOrder(table: string): Promise<string[]> {
  const known = exportOrders.get(table);
  if (known) return known;
  const result = await withServiceDatabase("data-service/export-order", async () => await db.execute<{ name: string }>(sql`
    SELECT a.attname AS name FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = to_regclass(${`public.${table}`}) AND i.indisprimary
    ORDER BY array_position(i.indkey::int2[], a.attnum)`));
  const columns = result.rows.length > 0 ? result.rows.map((row) => row.name) : ["id"];
  exportOrders.set(table, columns);
  return columns;
}

/**
 * One page of a firm's rows of one table, as Postgres renders them in JSON
 * (bytea as \x-hex, timestamps ISO), so the copy inserts them back exactly
 * with json_populate_recordset. Pages follow the primary key, which views
 * have too (unlike a physical row order), and the firm's routes are closed
 * meanwhile, so no row moves between pages.
 */
export async function exportFirmRows(
  orgId: string,
  table: DataExportTable | (typeof DATA_EXPORT_DIRECTORY)[number],
  offset: number,
  /** The public half of the data service's move key; secrets are sealed to it. */
  moveKey: string,
): Promise<DataExportPage> {
  if (!EXPORTABLE.has(table)) throw new Error(`not an exportable table: ${table}`);
  const page = PAGE_SIZE[table] ?? DATA_EXPORT_PAGE_SIZE;
  const order = sql.join([
    ...(table === "dms_folders" ? [FOLDER_DEPTH] : []),
    ...(await exportOrder(table)).map((column) => sql`t.${sql.identifier(column)}`),
  ], sql`, `);
  const read = async () => await db.execute<{ row: Record<string, unknown> }>(sql`
    SELECT row_to_json(t) AS row FROM ${sql.identifier(table)} t
    ${ORG_COLUMN_TABLES.has(table) ? sql`WHERE t.org_id = ${orgId}` : sql``}
    ORDER BY ${order} LIMIT ${page + 1} OFFSET ${offset}`);
  // Tables with an org_id are filtered by it with service authority (desktop
  // settings are scoped to each member, not the firm); child tables reach the
  // firm through their parents' row security.
  const result = ORG_COLUMN_TABLES.has(table)
    ? await withServiceDatabase("data-service/export", read)
    : await withTenantDatabase({ orgId }, read);
  // Secrets go out sealed to the data service's move key, which seals them with its own key ring.
  const rows = result.rows.map((entry) => {
    const row = openSecretForMove(table, entry.row, moveKey);
    // An attachment in storage needs no inline copy of its bytes as well.
    if (table === "intake_attachments" && typeof row.object_key === "string") delete row.bytes;
    return row;
  });
  const more = rows.length > page;
  if (more) rows.pop();
  const objectKeys = OBJECT_KEY_TABLES.has(table)
    ? rows.flatMap((row) => (typeof row.object_key === "string" && !row.object_key.startsWith(STAGING_PREFIX) ? [row.object_key] : []))
    : [];
  return { table, rows, objectKeys, nextOffset: more ? offset + page : null };
}

/** Whether an object belongs to the firm: some row of its data names the key. */
export async function firmOwnsObject(orgId: string, key: string): Promise<boolean> {
  const result = await withTenantDatabase({ orgId }, async () => await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM project_blob_chunks WHERE object_key = ${key})
      OR EXISTS (SELECT 1 FROM intake_attachments WHERE object_key = ${key})
      OR EXISTS (SELECT 1 FROM back_office_files WHERE object_key = ${key} AND org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM dms_chunks WHERE object_key = ${key} AND org_id = ${orgId}) AS found`));
  return result.rows[0]?.found === true;
}

/** Whether the firm has anything here that its own data service must copy first. */
export async function firmHasHostedData(orgId: string): Promise<boolean> {
  const result = await withServiceDatabase("data-service/has-hosted-data", async () => await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM projects WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM hub_items WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM intake_tasks WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM back_office_records WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM back_office_models WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM back_office_operations WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM back_office_audit WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM back_office_files WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM org_policies WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM org_storage_connections WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM desktop_settings WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM dms_folders WHERE org_id = ${orgId})
      OR EXISTS (SELECT 1 FROM dms_chunks WHERE org_id = ${orgId})
      -- A link kept after the copy went holds nothing but where to send calendar apps.
      OR EXISTS (SELECT 1 FROM calendar_feeds WHERE org_id = ${orgId} AND (project_id IS NOT NULL OR snapshot IS NOT NULL)) AS found`));
  return result.rows[0]?.found === true;
}

/**
 * Where calendar apps find the subscription links a firm's data service made:
 * each link's hash and member, nothing of the calendar. Links gone there go
 * here too; rows of a copy still kept here are left alone.
 */
export async function recordCalendarFeedLinks(orgId: string, feeds: readonly { hash: string; userId: string }[]): Promise<void> {
  const hashes = feeds.map((feed) => feed.hash);
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM calendar_feeds WHERE org_id = ${orgId} AND project_id IS NULL AND snapshot IS NULL
      AND NOT (hash = ANY(${sql.param(hashes)}::text[]))`);
    if (feeds.length === 0) return;
    // A hash another firm holds stays theirs.
    await tx.execute(sql`INSERT INTO calendar_feeds (hash, org_id, user_id)
      SELECT hash, ${orgId}, user_id FROM unnest(${sql.param(hashes)}::text[], ${sql.param(feeds.map((feed) => feed.userId))}::text[]) AS feed(hash, user_id)
      ON CONFLICT (hash) DO NOTHING`);
  });
}

/**
 * Deletes the copy of a moved firm's data kept here, once its admin confirmed
 * that the firm's data service has it. Child rows go with their parents and
 * the objects behind them through the deletion queue. The transaction names
 * the firm, which is what lets the Back Office triggers accept the deletes
 * (erase_moved_firm_back_office); the signed revision stream stays without its content key.
 * Tasks' notes and attachments are deleted by name: since 0011 they hang on a row or a record.
 */
export async function eraseHostedCopy(orgId: string): Promise<void> {
  await withServiceDatabase("data-service/erase-hosted-copy", async () => await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.erase_moved_firm', ${orgId}, true)`);
    // A task's attachments (their objects through the deletion queue) and notes, of its row or its record: nothing cascades to them (0011).
    await tx.execute(sql`DELETE FROM intake_attachments WHERE task_id IN (SELECT id FROM intake_tasks WHERE org_id = ${orgId}
      UNION ALL SELECT id FROM back_office_records WHERE org_id = ${orgId})`);
    for (const table of [
      "intake_task_notes",
      "native_link_receipts", "native_record_links", "back_office_files", "back_office_operations", "back_office_record_versions", "back_office_time_states", "back_office_invoice_numbers",
      "back_office_external_records", "back_office_external_passes", "back_office_external_sources",
      "back_office_records", "back_office_history_releases", "back_office_erasures", "back_office_models",
      "intake_tasks", "desktop_settings", "hub_items", "org_storage_connections", "org_policies",
      // Legal storage, with what is in it (cascade); its history, revisions and chunks only in this transaction.
      "dms_folders", "dms_blobs", "dms_chunks", "dms_audit",
    ]) {
      await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${orgId}`);
    }
    // Calendar apps subscribed before the move still ask here: keep only where
    // to send them (the link's hash and the firm), not what the feed showed.
    await tx.execute(sql`UPDATE calendar_feeds SET project_id = NULL, snapshot = NULL WHERE org_id = ${orgId}`);
    // Audit rows and the content key: no runtime role may delete them directly.
    await tx.execute(sql`SELECT public.erase_moved_firm_back_office(${orgId})`);
    await eraseOrgProjectFiles(orgId);
    await tx.execute(sql`DELETE FROM projects WHERE org_id = ${orgId}`);
  }));
}
