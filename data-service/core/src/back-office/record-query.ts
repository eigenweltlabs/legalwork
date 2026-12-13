// The record query at the firm (LegalWork docs/back-office.md, "Record query"): a page of one
// type for one member, as LegalWork's computer answers it (apps/server record-query.ts), from
// the firm's record index and its own evaluation of who reads what (directorySnapshotRecords).
// SQL decides the type, the archive, the ids, who may read (where the entries alone tell) and
// the filters it says exactly; the rest runs on each candidate, read in batches by id, with
// only the page kept (BackOfficeQueryPager).
import { createHash } from "node:crypto";
import { eq, sql, type SQL } from "drizzle-orm";
import {
  BackOfficeModelSchema,
  BackOfficeQueryPager,
  BackOfficeRecordQuerySchema,
  BackOfficeSyncSchema,
  backOfficeCollator,
  backOfficeDisplay,
  backOfficeQueryCursor,
  backOfficeQueryError,
  backOfficeQueryFilters,
  backOfficeQueryFingerprint,
  backOfficeRelationIds,
  backOfficeSearchMatches,
  backOfficeSearchTerm,
  backOfficeSortKey,
  compileBackOfficeFilters,
  readBackOfficeQueryCursor,
  readableBackOfficeRecord,
  upgradeBackOfficeModel,
  type BackOfficeActor,
  type BackOfficeField,
  type BackOfficeFilterCondition,
  type BackOfficeModel,
  type BackOfficeObject,
  type BackOfficeRecord,
  type BackOfficeRecordPage,
  type BackOfficeValue,
} from "../contract/index.ts";
import { db, type Tx } from "../db/client.ts";
import { backOfficeModels } from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";
import { type DataCaller } from "../host/contract.ts";
import { directoryProjectIds, directorySnapshotRecords, parseDirectoryRecord } from "./permissions.ts";
import { accessRecords } from "./sync-page.ts";
import { verifyDirectoryRead } from "./revision-history.ts";
import { applyDirectory, directoryActor } from "./service.ts";
import { isInternalBillingObject } from "./timesheet-storage.ts";

const BATCH = 1000;
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const INTERNAL = sql.raw(["firmTimesheetPolicy", "firmInvoiceDraft", "firmInvoiceTemplate", "firmInvoiceSequence", "projectLinks"].map(id => `'${id}'`).join(","));

/** The record's JSON as the firm stores it, read without parsing it again (it was on write). */
function isStoredRecord(value: unknown): value is BackOfficeRecord {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && "objectId" in value && "ownerId" in value
    && "values" in value && typeof value.values === "object" && value.values !== null;
}

/** A value of a stored record's JSON, as written through the record schema. */
const isStoredValue = (value: unknown): value is BackOfficeValue => value !== undefined && value !== null;

/**
 * Who may read, as far as a record's own index rows tell (the firm's actor reads billing):
 * `candidate` leaves out records only a follower could read that do not follow, and the
 * firm's internal types; `decided` are readable for sure: a direct entry, no matter (or one
 * read the same way), and not a time entry (whose project decides too). The others the
 * firm decides as it serves them (directorySnapshotRecords).
 */
function access(caller: DataCaller) {
  const direct = (alias: string) => sql`(${sql.raw(alias)}.owner_id = ${caller.userId} OR EXISTS (SELECT 1 FROM back_office_record_access a
    WHERE a.org_id = ${sql.raw(alias)}.org_id AND a.record_id = ${sql.raw(alias)}.record_id AND (a.kind = 'firm' OR a.kind = 'user' AND a.principal_id = ${caller.userId})))`;
  const matter = (alias: string) => sql.raw(`(CASE WHEN jsonb_typeof(${alias}.data->'values'->'matter') = 'string' AND ${alias}.data->'values'->>'matter' <> ${alias}.id::text
    THEN ${alias}.data->'values'->>'matter' END)`);
  const candidate = sql`i.object_id NOT IN (${INTERNAL}) AND (${direct("i")} OR i.follows)`;
  const decided = sql`(i.object_id <> 'timeEntries' AND ${direct("i")} AND (${matter("r")} IS NULL OR EXISTS (SELECT 1 FROM back_office_record_index p
    JOIN back_office_records pr ON pr.org_id = p.org_id AND pr.id = p.record_id
    WHERE p.org_id = i.org_id AND p.record_id = (CASE WHEN ${matter("r")} ~ ${UUID} THEN ${matter("r")}::uuid END) AND ${direct("p")} AND ${matter("pr")} IS NULL)))`;
  return { candidate, decided };
}

const comparisons: Partial<Record<BackOfficeFilterCondition["operator"], string>> = { gt: ">", gte: ">=", lt: "<", lte: "<=" };
/** A condition SQL says exactly (compileBackOfficeFilters), or null: it runs on the record. */
function sqlCondition(field: BackOfficeField, condition: BackOfficeFilterCondition): SQL | null {
  const value = sql`(r.data->'values'->${field.id}::text)`;
  const empty = sql`(${value} IS NULL OR jsonb_typeof(${value}) = 'null' OR ${value} = '""'::jsonb OR ${value} = '[]'::jsonb)`;
  if (condition.operator === "empty") return empty;
  if (condition.operator === "not_empty") return sql`NOT ${empty}`;
  const equality = ["number", "date", "boolean", "select", "multiselect"].includes(field.type);
  if ((condition.operator === "is" || condition.operator === "is_not") && (field.type === "relation" || equality)) {
    const found = field.type === "relation"
      ? sql`EXISTS (SELECT 1 FROM back_office_record_relations l WHERE l.org_id = r.org_id AND l.record_id = r.id AND l.field_id = ${field.id}
        AND l.target_id = ANY(${sql.param(condition.values.filter(item => typeof item === "string"))}::text[]))`
      : sql`(jsonb_typeof(${value}) <> 'object' AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(${value}) WHEN 'array' THEN ${value} ELSE jsonb_build_array(${value}) END) e(x)
        WHERE e.x IN (SELECT t::jsonb FROM unnest(${sql.param(condition.values.map(item => JSON.stringify(item)))}::text[]) t)))`;
    return condition.operator === "is" ? found : sql`(NOT ${empty} AND NOT ${found})`;
  }
  const compare = comparisons[condition.operator], expected = condition.values[0];
  if (compare && field.type === "number" && typeof expected === "number")
    return sql`(jsonb_typeof(${value}) = 'number' AND (${value})::numeric ${sql.raw(compare)} ${expected})`;
  if (compare && field.type === "date" && typeof expected === "string")
    return sql`(jsonb_typeof(${value}) = 'string' AND (${value} #>> '{}') COLLATE "C" ${sql.raw(compare)} ${expected})`;
  return null;
}

type Row = { id: string; decided: boolean; sortv: unknown; groupv: unknown; data: unknown };
const rowOf = (row: Record<string, unknown>): Row => ({ id: String(row.id), decided: row.decided === true, sortv: row.sortv, groupv: row.groupv, data: row.data });

/** The records of these ids the member may read, as the firm serves them (trimmed). */
async function readableRecords(tx: Tx, caller: DataCaller, actor: BackOfficeActor, model: BackOfficeModel, projectIds: ReadonlySet<string>, ids: Iterable<string>) {
  const found = new Map<string, BackOfficeRecord>(), all = [...new Set(ids)].filter(id => new RegExp(UUID).test(id));
  const { candidate, decided } = access(caller);
  for (let start = 0; start < all.length; start += BATCH) {
    const rows = await tx.execute(sql`SELECT ${decided} AS decided, r.data FROM back_office_record_index i
      JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id
      WHERE i.org_id = ${caller.orgId} AND i.record_id = ANY(${sql.param(all.slice(start, start + BATCH))}::uuid[]) AND ${candidate}`);
    const undecided: BackOfficeRecord[] = [];
    for (const row of rows.rows) {
      const record = row.decided === true && isStoredRecord(row.data) ? row.data : parseDirectoryRecord(row.data);
      const object = model.objects.find(item => item.id === record.objectId);
      if (row.decided !== true) undecided.push(record);
      else if (object) found.set(record.id, readableBackOfficeRecord(record, object, actor));
    }
    if (undecided.length)
      for (const record of directorySnapshotRecords(model, undecided, actor, projectIds, await accessRecords(tx, caller.orgId, model, undecided))) found.set(record.id, record);
  }
  return found;
}

/** What a page's rows link to: the readable records (id, type, title) and the ids the member may not read. */
async function pageLinks(tx: Tx, caller: DataCaller, actor: BackOfficeActor, model: BackOfficeModel, projectIds: ReadonlySet<string>, object: BackOfficeObject, records: readonly BackOfficeRecord[]) {
  const fields = object.fields.filter(field => field.type === "relation" && field.target && !field.target.startsWith("@"));
  const ids = new Set(records.flatMap(record => fields.flatMap(field => backOfficeRelationIds(record.values[field.id]))));
  const readable = await readableRecords(tx, caller, actor, model, projectIds, ids);
  const links: BackOfficeRecordPage["links"] = [], restricted: string[] = [];
  for (const id of ids) {
    const record = readable.get(id);
    if (!record) restricted.push(id);
    else if (model.objects.some(item => item.id === record.objectId && !item.archived))
      links.push({ id, objectId: record.objectId, title: typeof record.values.name === "string" ? record.values.name : "", ...(record.archivedAt ? { archived: true as const } : {}) });
  }
  return { links, restricted };
}

async function answer(tx: Tx, caller: DataCaller, actor: BackOfficeActor, raw: unknown): Promise<BackOfficeRecordPage | null> {
  const query = BackOfficeRecordQuerySchema.parse(raw);
  const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId));
  if (!root) return null;
  const model = BackOfficeModelSchema.parse(root.model);
  if (upgradeBackOfficeModel(model) !== model || !(await verifyDirectoryRead(tx, caller.orgId))) return null;
  const object = model.objects.find(item => item.id === query.objectId && !item.archived);
  if (!object || object.id === "projectLinks" || isInternalBillingObject(object.id)) throw new IntakeError(403, "forbidden", "This record type is unavailable.");
  const error = backOfficeQueryError(object, query, actor.finance);
  if (error) throw new IntakeError(400, "invalid_request", error);
  const fingerprint = createHash("sha256").update(backOfficeQueryFingerprint(query, [caller.orgId, caller.userId], model.revision)).digest("base64url");
  const after = query.cursor === null ? null : readBackOfficeQueryCursor(query.cursor, fingerprint);
  if (query.cursor !== null && !after)
    throw new IntakeError(400, "invalid_request", "This page belongs to another query, reader or model version. Start again without a cursor.");
  const projectIds = await directoryProjectIds(tx, caller);
  const fields = new Map(object.fields.map(field => [field.id, field]));
  const criteria = backOfficeQueryFilters(query);
  const conditions = criteria.conditions.map(condition => ({ condition, sql: sqlCondition(fields.get(condition.fieldId)!, condition) }));
  const inSql = criteria.mode === "all" ? conditions.filter(item => item.sql) : conditions.every(item => item.sql) ? conditions : [];
  const inRecord = conditions.filter(item => !inSql.includes(item)).map(item => item.condition);
  const filter = inRecord.length ? compileBackOfficeFilters(object, { mode: criteria.mode, conditions: inRecord }) : null;
  const term = backOfficeSearchTerm(query.query);
  const sortField = fields.get(query.sortField)!;
  const { candidate, decided } = access(caller);
  const where = [
    sql`i.org_id = ${caller.orgId} AND i.object_id = ${object.id} AND (COALESCE(r.data->>'archivedAt', '') <> '') = ${query.archived}::boolean`, candidate,
    ...(query.ids ? [sql`i.record_id = ANY(${sql.param(query.ids)}::uuid[])`] : []),
    ...(inSql.length ? [sql`(${sql.join(inSql.flatMap(item => item.sql ?? []), sql.raw(criteria.mode === "all" ? " AND " : " OR "))})`] : []),
  ];
  const names = new Map<string, BackOfficeValue | undefined>();
  const resolve = async (records: readonly { values: Record<string, BackOfficeValue> }[], relations: BackOfficeField[]) => {
    const wanted = new Set(records.flatMap(record => relations.flatMap(field => backOfficeRelationIds(record.values[field.id]))).filter(id => !names.has(id)));
    if (!wanted.size) return;
    const found = await readableRecords(tx, caller, actor, model, projectIds, wanted);
    for (const id of wanted) {
      const record = found.get(id);
      const shown = record && model.objects.some(item => item.id === record.objectId && !item.archived) && (!record.archivedAt || query.archived && record.objectId === object.id);
      names.set(id, shown ? record.values.name : undefined);
    }
  };
  const display = (values: Record<string, BackOfficeValue>, fieldId: string) => backOfficeDisplay(fields.get(fieldId), values[fieldId], id => names.get(id));
  const relations = object.fields.filter(field => field.type === "relation");
  const pager = new BackOfficeQueryPager(query, backOfficeCollator(), after);
  const everything = Boolean(term || filter);
  let last: string | null = null;
  for (;;) {
    const batch: Row[] = (await tx.execute(sql`SELECT r.id, r.data->'values'->${sortField.id}::text AS sortv, r.data->'values'->${query.groupField ?? ""}::text AS groupv,
      ${decided} AS decided, CASE WHEN ${everything}::boolean OR NOT ${decided} THEN r.data END AS data
      FROM back_office_record_index i JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id
      WHERE ${sql.join([...where, ...(last ? [sql`i.record_id > ${last}::uuid`] : [])], sql` AND `)} ORDER BY i.record_id LIMIT ${BATCH}`)).rows.map(rowOf);
    if (!batch.length) break;
    last = batch[batch.length - 1].id;
    const candidates: { id: string; values: Record<string, BackOfficeValue> }[] = [];
    const undecided = batch.filter(row => !row.decided).map(row => parseDirectoryRecord(row.data));
    const served = new Map(undecided.length ? directorySnapshotRecords(model, undecided, actor, projectIds, await accessRecords(tx, caller.orgId, model, undecided)).map(record => [record.id, record]) : []);
    for (const row of batch) {
      if (row.decided && !everything) {
        const values: Record<string, BackOfficeValue> = {};
        if (isStoredValue(row.sortv)) values[sortField.id] = row.sortv;
        if (query.groupField && isStoredValue(row.groupv)) values[query.groupField] = row.groupv;
        candidates.push({ id: row.id, values });
        continue;
      }
      const visible = row.decided ? isStoredRecord(row.data) ? readableBackOfficeRecord(row.data, object, actor) : undefined : served.get(row.id);
      if (!visible || filter && !filter(visible)) continue;
      candidates.push({ id: row.id, values: visible.values });
    }
    await resolve(candidates, term ? relations : sortField.type === "relation" ? [sortField] : []);
    for (const row of candidates) {
      if (term && !backOfficeSearchMatches(object, term, id => display(row.values, id))) continue;
      pager.add(row.id, backOfficeSortKey(display(row.values, sortField.id), row.values[sortField.id]), query.groupField && row.values[query.groupField]);
    }
    if (batch.length < BATCH) break;
  }
  const page = pager.page();
  const records = page.ids.length ? [...(await readableRecords(tx, caller, actor, model, projectIds, page.ids)).values()] : [];
  const byId = new Map(records.map(record => [record.id, record]));
  const ordered = page.ids.flatMap(id => byId.get(id) ?? []);
  return {
    records: ordered,
    ...(await pageLinks(tx, caller, actor, model, projectIds, object, ordered)),
    total: pager.total,
    nextCursor: page.last && backOfficeQueryCursor(fingerprint, page.last),
    ...(page.groups ? { groups: page.groups } : {}),
  };
}

/** A page of a record query for the caller (BackOfficeRecordQuerySchema), for the members who may sync the directory. */
export async function queryDirectory(caller: DataCaller, raw: unknown): Promise<BackOfficeRecordPage> {
  const actor = await directoryActor(caller);
  const read = () => db.transaction(tx => answer(tx, caller, actor, raw), { isolationLevel: "repeatable read", accessMode: "read only" });
  const page = await read();
  if (page) return page;
  // A firm without its directory yet: made as its first sync makes it.
  await applyDirectory(caller, BackOfficeSyncSchema.parse({ protocol: 1, cursor: 0, changes: [] }));
  const made = await read();
  if (!made) throw new Error("The directory did not finish initializing.");
  return made;
}
