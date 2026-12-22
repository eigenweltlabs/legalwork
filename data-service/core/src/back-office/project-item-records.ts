// A project's notes, Tabular Reviews and their earlier runs as Back Office records at the firm
// (template 12). The rows of `project_items` move into records once; the old rows stay as they are.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  BACK_OFFICE_FILE_LIMIT,
  BackOfficeRecordSchema,
  backOfficeContentSharing,
  backOfficeItemShapeError,
  backOfficeReviewStatusLabel,
  builtInBackOfficeObject,
  noteTitleOf,
  projectItemRecordId,
  validateBackOfficeValues,
  withBackOfficeSharing,
  z,
  type BackOfficeFile,
  type BackOfficeItemKind,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeValue,
} from "../contract/index.ts";
import type { Tx } from "../db/client.ts";
import { backOfficeBackfills, backOfficeFiles, backOfficeRecords, projectItems, projects } from "../db/schema.ts";
import { objectStore } from "../storage/object-store.ts";
import { BACKFILL, asBackfill, backfillPending, sharedProjects } from "./task-records.ts";

export const ITEM_OBJECT = { note: "notes", review: "reviews", run: "reviewRuns" } as const;
export const ITEM_FILE_FIELD = { note: "bodyFile", review: "reviewFile", run: "runFile" } as const;
/** The longest note kept as the record's text: a longer one is its `bodyFile`. */
const TEXT_MAX = 16000;
/** One batch: at most this many rows, and bodies up to this many bytes after its first row. */
const BATCH_ROWS = 100;
const BATCH_BYTES = 32 * 1024 * 1024;
/** What a review's JSON says for its record, read leniently: anything else is its file's alone. */
const ReviewSummarySchema = z.object({
  name: z.string().catch(""), status: z.string().catch(""), documents: z.array(z.unknown()).catch([]), columns: z.array(z.unknown()).catch([]),
});

/** What of a `project_items` row its record is made from. */
type ItemContent = { projectId: string; kind: Exclude<BackOfficeItemKind, "folder">; key: string; id: string; updatedAt: Date; deletedAt: Date | null; ownerId: string };
type Item = ItemContent & { seq: number; bytes: number; stored: string };
type Skip = "large" | "key" | "older" | "unreadable";

export const itemKindOf = (kind: "note" | "review", key: string): Item["kind"] => kind === "note" ? "note" : key.startsWith("history/") ? "run" : "review";
const later = (a: Item, b: Item) => a.seq !== b.seq ? a.seq > b.seq : a.updatedAt.getTime() !== b.updatedAt.getTime() ? a.updatedAt > b.updatedAt : a.stored > b.stored;

/** The id of a backfilled item's file: derived from the record, the field and the bytes, so a second run finds the same. */
function itemFileId(recordId: string, fieldId: string, sha256: string) {
  const hex = createHash("sha256").update(JSON.stringify(["project-item", recordId, fieldId, sha256])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** An item's body as its record's file: a note's text as Markdown, a review's or run's JSON gzipped (level 9, no time in the header). */
function bodyFile(item: ItemContent, body: string): { file: BackOfficeFile; bytes: Buffer } | "large" {
  const bytes = item.kind === "note" ? Buffer.from(body) : gzipSync(body, { level: 9 });
  if (bytes.byteLength > BACK_OFFICE_FILE_LIMIT) return "large";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const fieldId = ITEM_FILE_FIELD[item.kind];
  return { bytes, file: { id: itemFileId(item.id, fieldId, sha256), recordId: item.id, fieldId, name: item.kind === "note" ? item.key : "review.json.gz", size: bytes.byteLength, sha256,
    contentType: item.kind === "note" ? "text/markdown" : "application/octet-stream" } };
}

/** One `project_items` row as its record (id projectItemRecordId), as LegalWork's screens write one; a reason when it cannot be one. */
export function itemRecord(model: BackOfficeModel, item: ItemContent, body: string | null, shared: boolean): { record: BackOfficeRecord; file: { file: BackOfficeFile; bytes: Buffer } | null } | Skip {
  const object = model.objects.find(entry => entry.id === ITEM_OBJECT[item.kind] && !entry.archived);
  if (!object) return "unreadable";
  const live = item.deletedAt === null ? body ?? "" : null;
  let summary: z.infer<typeof ReviewSummarySchema> | null = null;
  if (live !== null && item.kind !== "note") {
    try {
      const parsed = ReviewSummarySchema.safeParse(JSON.parse(live));
      if (!parsed.success) return "unreadable";
      summary = parsed.data;
    } catch {
      return "unreadable";
    }
  }
  const file = live !== null && (item.kind !== "note" || live.length > TEXT_MAX) ? bodyFile(item, live) : null;
  if (file === "large") return "large";
  const name = item.kind === "note" ? (noteTitleOf(item.key) || item.key).slice(0, 255) : summary?.name.trim().slice(0, 180) || "Tabular Review";
  // An unknown status is left out (the field's options are fixed).
  const status = summary && backOfficeReviewStatusLabel(summary.status);
  const known = status !== null && object.fields.some(field => field.id === "status" && field.options.includes(status));
  const all: Record<string, BackOfficeValue | null> = {
    name, project: item.projectId, itemKey: item.key,
    ...(item.kind === "note" ? { body: live !== null && !file ? live : null } : {}),
    ...(item.kind === "review" && summary ? { status: known ? status : null, documentCount: summary.documents.length, columnCount: summary.columns.length } : {}),
    ...(item.kind === "run" ? { review: projectItemRecordId(item.projectId, "review", `${item.key.slice(8, 44)}.json`) } : {}),
    [ITEM_FILE_FIELD[item.kind]]: file ? [file.file] : null,
  };
  const values = Object.fromEntries(Object.entries(all).filter((pair): pair is [string, BackOfficeValue] => pair[1] !== null));
  const at = item.updatedAt.toISOString();
  const parsed = BackOfficeRecordSchema.safeParse({ id: item.id, objectId: object.id, values, revision: 1, schemaRevision: model.revision, ownerId: item.ownerId,
    createdAt: at, updatedAt: at, archivedAt: item.deletedAt?.toISOString() ?? null });
  if (!parsed.success) return "unreadable";
  if (backOfficeItemShapeError(parsed.data)) return "key";
  try {
    validateBackOfficeValues(object, values);
  } catch {
    return "unreadable";
  }
  return { record: withBackOfficeSharing(parsed.data, backOfficeContentSharing(object, parsed.data, shared, null)), file };
}

/** Stores an item's file for its `record`, as uploaded by `userId`. */
export async function storeItemFile(tx: Tx, orgId: string, record: BackOfficeRecord, { file, bytes }: { file: BackOfficeFile; bytes: Buffer }, userId: string) {
  const objectKey = `back-office/${encodeURIComponent(orgId)}/${file.id}/${file.sha256}`;
  await objectStore().put(objectKey, bytes);
  await tx.insert(backOfficeFiles).values({ orgId, id: file.id, recordId: record.id, fieldId: file.fieldId, objectId: record.objectId, data: file, createdBy: userId,
    objectKey, uploadedAt: new Date() }).onConflictDoNothing();
}

/**
 * The rows of `project_items` as notes, Tabular Reviews and earlier runs records (ids
 * projectItemRecordId), written at `seq`, as the work of `userId` (`projectItems.backfill`): a row
 * whose project has no record yet waits for it (call again with `only.projectId` then); a record
 * already there (a computer wrote it first) is left as it is. Owner: the project's owner; sharing
 * from the project's switch. Keys that differ only in case or Unicode form are one record: the
 * newest row (highest change number) wins, the others stay. Without `only` it runs once per firm,
 * guarded by the `back_office_backfills` row `projectItems` written at the end. In batches, in the
 * caller's transaction; past `until` (a time) it stops after a batch, unfinished: the next call carries on.
 */
export async function backfillProjectItems(tx: Tx, orgId: string, model: BackOfficeModel, seq: number, userId: string, only?: { projectId: string }, until = Infinity) {
  const none = { records: [], unfinished: false };
  if (!builtInBackOfficeObject(model, "notes") || (!only && !(await backfillPending(tx, orgId, model, "notes")))) return none;
  const rows = await tx.select({ projectId: projectItems.projectId, kind: projectItems.kind, key: projectItems.key, seq: projectItems.seq, updatedAt: projectItems.updatedAt,
    deletedAt: projectItems.deletedAt, bytes: sql<number>`coalesce(octet_length(${projectItems.body}), 0)`, ownerId: projects.ownerUserId })
    .from(projectItems).innerJoin(projects, eq(projects.id, projectItems.projectId))
    .where(and(eq(projects.orgId, orgId), only ? eq(projectItems.projectId, only.projectId) : undefined));
  const projectIds = [...new Set(rows.map(row => row.projectId))];
  const placed = new Set(projectIds.length ? (await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
    eq(backOfficeRecords.objectId, "projects"), inArray(backOfficeRecords.id, projectIds)))).map(row => row.id) : []);
  const skipped: Record<Skip, number> = { large: 0, key: 0, older: 0, unreadable: 0 };
  // One item per record id: the newest row of keys that differ only in case or form.
  const items = new Map<string, Item>();
  for (const row of rows) {
    if (!placed.has(row.projectId)) continue;
    const kind = itemKindOf(row.kind, row.key), key = row.key.normalize("NFC");
    const item = { ...row, kind, key, stored: row.key, bytes: Number(row.bytes), id: projectItemRecordId(row.projectId, kind, key) };
    const other = items.get(item.id);
    if (other) skipped.older++;
    if (!other || later(item, other)) items.set(item.id, item);
  }
  const present = new Set((await tx.select({ id: backOfficeRecords.id }).from(backOfficeRecords).where(and(eq(backOfficeRecords.orgId, orgId),
    inArray(backOfficeRecords.objectId, Object.values(ITEM_OBJECT))))).map(row => row.id));
  const todo = [...items.values()].filter(item => !present.has(item.id)).sort((a, b) => a.id < b.id ? -1 : 1);
  const shared = { notes: await sharedProjects(tx, orgId, [...placed], "notes"), reviews: await sharedProjects(tx, orgId, [...placed], "reviews") };
  const written: BackOfficeRecord[] = [];
  let unfinished = false;
  await asBackfill(tx, async () => {
    for (let start = 0; start < todo.length;) {
      if (start > 0 && Date.now() > until) {
        unfinished = true;
        break;
      }
      let end = start + 1;
      for (let bytes = todo[start].bytes; end < todo.length && end - start < Math.min(BATCH_ROWS, BACKFILL.batch) && bytes + todo[end].bytes <= BATCH_BYTES; end++) bytes += todo[end].bytes;
      const batch = todo.slice(start, end);
      start = end;
      const bodies = await tx.select({ projectId: projectItems.projectId, kind: projectItems.kind, key: projectItems.key, body: projectItems.body }).from(projectItems)
        .where(or(...batch.map(item => and(eq(projectItems.projectId, item.projectId), eq(projectItems.kind, item.kind === "note" ? "note" : "review"), eq(projectItems.key, item.stored)))));
      const records: BackOfficeRecord[] = [];
      for (const item of batch) {
        const body = bodies.find(row => row.projectId === item.projectId && row.key === item.stored && row.kind === (item.kind === "note" ? "note" : "review"))?.body ?? null;
        const made = itemRecord(model, item, body, shared[item.kind === "note" ? "notes" : "reviews"].has(item.projectId.toLowerCase()));
        if (typeof made === "string") {
          skipped[made]++;
          continue;
        }
        // Storage failing fails the request: the item is moved by the next.
        if (made.file) await storeItemFile(tx, orgId, made.record, made.file, userId);
        records.push(made.record);
      }
      if (!records.length) continue;
      await tx.insert(backOfficeRecords).values(records.map(record => ({ orgId, id: record.id, objectId: record.objectId, data: record, revision: record.revision, seq })))
        .onConflictDoNothing();
      written.push(...records);
    }
  }, "projectItems.backfill");
  // Counted, never named: what stays in project_items only.
  const left = skipped.large + skipped.key + skipped.older + skipped.unreadable;
  if (left) console.warn(`Back Office: ${left} note(s) or Tabular Review(s) stay in project_items: ${skipped.large} too large, ${skipped.key} with a key that does not fit, `
    + `${skipped.older} older under a name that differs only in case or form, ${skipped.unreadable} unreadable.`);
  if (!only && !unfinished) await tx.insert(backOfficeBackfills).values({ orgId, name: "projectItems" }).onConflictDoNothing();
  return { records: written, unfinished };
}
