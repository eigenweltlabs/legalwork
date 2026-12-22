// The notes and Tabular Reviews route of LegalWork before records (`/api/projects/:id/items`), which reads
// and writes the firm's note, review and earlier-run records once it has them (old-sync.ts). Its computers know an
// item by its key and the sha256 of its body, and ask what changed after a change number. Those numbers come
// from the firm's cursor here: each is higher than any the old rows had, so a computer that asks with one of
// theirs gets everything once more, what was deleted too, and goes on from there.
//
// A change of a record tells those computers nothing: they find it within five minutes.

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { BackOfficeFilesSchema, backOfficeRoleAllows, projectItemRecordId, type BackOfficeAccessRole, type BackOfficeModel, type BackOfficeRecord } from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeFiles, backOfficeModels, projects } from "../db/schema.ts";
import type { DataCaller } from "../host/contract.ts";
import { IntakeError } from "../http/errors.ts";
import { objectStore } from "../storage/object-store.ts";
import { ensureProjectRecord, recordModel, rolesOn } from "./old-sync.ts";
import { parseDirectoryRecord } from "./permissions.ts";
import { ITEM_FILE_FIELD, ITEM_OBJECT, itemKindOf, itemRecord, storeItemFile } from "./project-item-records.ts";
import { markErased } from "./sync-page.ts";
import { writeContentRecord } from "./task-records.ts";

/** The signed history's action for what the old items route writes. */
export const OLD_ITEMS = "projectItems.legacy";
/** One answer: at most this many items, and bodies up to this many bytes after its first item. */
export const ITEM_PAGE = { items: 500, bytes: 8 * 1024 * 1024 };
/** Record files read at a time. */
const READ = 10;
/** The largest review a gzipped file may hold. */
const BODY_LIMIT = 256 * 1024 * 1024;
/** Fields that hold an item's content or are read from it: an old computer's change sets them all. */
const CONTENT = ["body", "status", "documentCount", "columnCount", ...Object.values(ITEM_FILE_FIELD)];
type Kind = "note" | "review";

/** A change number: the cursor of the record's last change, then the start of its id, as one write can change many. */
const STEP = 2 ** 28;
const NUMBER = sql`(i.sync_seq * ${STEP}::bigint + ('x' || left(i.record_id::text, 7))::bit(28)::int)`;
const RowSchema = z.object({ number: z.coerce.number(), data: z.unknown() });
/** An item's record, unless it is erased or the caller may not read it, with its file's place in the storage. */
type Stored = { number: number; record: BackOfficeRecord | null; role: BackOfficeAccessRole | null; objectKey: string | null };

const fileOf = (record: BackOfficeRecord) => Object.values(ITEM_FILE_FIELD).flatMap(field => BackOfficeFilesSchema.safeParse(record.values[field]).data ?? [])[0];

async function select(tx: Tx, caller: DataCaller, model: BackOfficeModel, where: SQL, limit: number): Promise<Stored[]> {
  const rows = z.array(RowSchema).parse((await tx.execute(sql`SELECT ${NUMBER}::float8 AS number, r.data FROM back_office_record_index i
    JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id
    WHERE i.org_id = ${caller.orgId} AND i.object_id = ANY(${sql.param(Object.values(ITEM_OBJECT))}::text[]) AND ${where} ORDER BY i.sync_seq, i.record_id LIMIT ${limit}`)).rows);
  const records = await markErased(tx, caller.orgId, rows.map((row): BackOfficeRecord & { erased?: true } => parseDirectoryRecord(row.data)));
  const roles = await rolesOn(tx, caller, model, records);
  const files = records.flatMap(record => fileOf(record)?.id ?? []);
  const keys = new Map(files.length ? (await tx.select({ id: backOfficeFiles.id, key: backOfficeFiles.objectKey }).from(backOfficeFiles)
    .where(and(eq(backOfficeFiles.orgId, caller.orgId), inArray(backOfficeFiles.id, files), isNotNull(backOfficeFiles.uploadedAt)))).map(file => [file.id, file.key]) : []);
  return records.map((record, index) => {
    const role = roles.get(record.id) ?? null;
    return { number: rows[index].number, role, record: role && !record.erased ? record : null, objectKey: keys.get(fileOf(record)?.id ?? "") ?? null };
  });
}

/** The text of a record's content, also of an archived one; null when its file is not there or not one of LegalWork's. */
async function contentOf({ record, objectKey }: Stored): Promise<string | null> {
  if (!record) return null;
  if (typeof record.values.body === "string") return record.values.body;
  const bytes = objectKey && await objectStore().get(objectKey);
  if (!bytes) return null;
  if (record.objectId === ITEM_OBJECT.note) return bytes.toString("utf8");
  try {
    return gunzipSync(bytes, { maxOutputLength: BODY_LIMIT }).toString("utf8");
  } catch {
    return null;
  }
}
/** The item's text as the old route has it: none once it is deleted. */
const bodyOf = async (stored: Stored) => stored.record?.archivedAt ? null : contentOf(stored);

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** An item as the old route answers it; null for one those computers cannot have. Who wrote it is in the record's history. */
function wire({ record, number }: Stored, body: string | null) {
  if (!record || typeof record.values.itemKey !== "string" || (body === null && !record.archivedAt)) return null;
  return { kind: record.objectId === ITEM_OBJECT.note ? "note" as const : "review" as const, key: record.values.itemKey, body, sha256: body === null ? null : sha256(body), seq: number,
    updatedByUserId: null, updatedAt: record.updatedAt, deletedAt: record.archivedAt };
}

/** What changed in the project's items after `asked` (0: every live one), as the old route pages it; null while the old rows are the items. */
export async function listItemRecords(caller: DataCaller, projectId: string, asked: number) {
  const found = await db.transaction(async tx => {
    const model = await recordModel(tx, caller.orgId, "notes");
    if (!model) return null;
    const [root] = await tx.select({ cursor: backOfficeModels.cursor }).from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId));
    const end = (root.cursor + 1) * STEP - 1, reset = asked > end, since = reset ? 0 : asked;
    // A few more than a page: items that share a number stay on one.
    const rows = await select(tx, caller, model, sql`i.container = ${`project:${projectId}`} AND i.sync_seq >= ${Math.floor(since / STEP)} AND ${NUMBER} > ${since}::bigint
      AND ${since === 0 ? sql`i.archived_at IS NULL` : sql`true`}`, ITEM_PAGE.items + 10);
    return { rows, end, reset };
  });
  if (!found) return null;
  const { rows, end, reset } = found, bodies: (string | null)[] = [];
  let count = 0;
  for (let bytes = 0; count < rows.length; count++) {
    const tied = rows[count].number === rows[count - 1]?.number;
    if (count >= ITEM_PAGE.items && !tied) break;
    if (count === bodies.length) bodies.push(...await Promise.all(rows.slice(count, count + READ).map(bodyOf)));
    bytes += Buffer.byteLength(bodies[count] ?? "");
    if (count > 0 && bytes > ITEM_PAGE.bytes && !tied) break;
  }
  // Written since the cursor was read: it has a higher number.
  const more = count < rows.length, last = rows[count - 1]?.number ?? 0;
  return { items: rows.slice(0, count).flatMap((row, index) => wire(row, bodies[index]) ?? []), seq: more ? last : Math.max(end, last), more, ...(reset ? { reset } : {}) };
}

/** The item with this key as a record, for a change of it: refused with what the firm has when that is not what the computer saw. */
async function current(tx: Tx, caller: DataCaller, model: BackOfficeModel, projectId: string, kind: Kind, key: string) {
  await ensureProjectRecord(tx, caller, model, projectId);
  const id = projectItemRecordId(projectId, itemKindOf(kind, key), key);
  const load = async () => {
    const [stored] = await select(tx, caller, model, sql`i.record_id = ${id}`, 1);
    return stored && { ...stored, item: wire(stored, await bodyOf(stored)) };
  };
  const stored = await load();
  const conflict = () => new IntakeError(409, "conflict", "the item changed meanwhile", { item: stored?.item ?? null });
  // Erased, or someone's own: nothing those computers can write over.
  if (stored && (!stored.record || !backOfficeRoleAllows(stored.role, "edit"))) throw conflict();
  return { id, stored, record: stored?.record ?? undefined, item: stored?.item ?? null, conflict, load };
}

const touch = (tx: Tx, projectId: string) => tx.update(projects).set({ updatedAt: new Date() }).where(eq(projects.id, projectId));

/** Writes an item an old computer changed into its record, over the body named `ifSha256` (none: only when there is no live one). */
export async function putItemRecord(tx: Tx, caller: DataCaller, model: BackOfficeModel, projectId: string, input: { kind: Kind; key: string; body: string; ifSha256?: string }) {
  const { id, stored, record, item, conflict, load } = await current(tx, caller, model, projectId, input.kind, input.key);
  const live = record && !record.archivedAt, kind = itemKindOf(input.kind, input.key);
  if (live && item?.sha256 === sha256(input.body) && item.key === input.key) return { created: false, item };
  if (input.ifSha256 !== (live ? item?.sha256 ?? undefined : undefined)) throw conflict();
  const made = itemRecord(model, { projectId, kind, key: input.key, id, updatedAt: new Date(), deletedAt: null, ownerId: caller.userId }, input.body, true);
  if (made === "large") throw new IntakeError(413, "too_large", "This note or Tabular Review is too large to sync.");
  if (typeof made === "string") throw new IntakeError(400, "invalid_request", "invalid note or Tabular Review");
  // An earlier run is written once: a deleted one comes back as it was.
  if (stored && kind === "run" && await contentOf(stored) !== input.body) throw conflict();
  if (made.file) await storeItemFile(tx, caller.orgId, made.record, made.file, caller.userId);
  const kept = record && Object.fromEntries(Object.entries(record.values).filter(([field]) => !CONTENT.includes(field)));
  // A note or run keeps the name it was given.
  await writeContentRecord(tx, caller.orgId, record ? { ...record, archivedAt: null, values: { ...kept, ...made.record.values, ...(kind === "review" ? {} : { name: record.values.name }) } } : made.record, { existing: record });
  await touch(tx, projectId);
  const written = (await load())?.item;
  if (!written) throw new Error("A note or Tabular Review was not written.");
  return { created: !live, item: written };
}

/** Archives the item's record, while `expected` (if any) is its content; gone already is fine. */
export async function deleteItemRecord(tx: Tx, caller: DataCaller, model: BackOfficeModel, projectId: string, kind: Kind, key: string, expected?: string) {
  const { record, item, conflict } = await current(tx, caller, model, projectId, kind, key);
  if (!record || record.archivedAt) return;
  if (expected !== undefined && expected !== item?.sha256) throw conflict();
  await writeContentRecord(tx, caller.orgId, { ...record, archivedAt: new Date().toISOString() }, { existing: record });
  await touch(tx, projectId);
}
