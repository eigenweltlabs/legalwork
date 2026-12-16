// The record query at the firm (LegalWork docs/back-office.md, "Record query"): a page of one
// type for one member, as LegalWork's computer answers it (apps/server record-query.ts), from
// the firm's record index and its own evaluation of who reads what (directorySnapshotRecords).
// SQL decides the type, the archive, the ids, who may read (where the entries alone tell) and
// the filters it says exactly, in one statement on the index; the rest runs on the records it
// cannot decide or whose JSON a search or filter needs, read in batches by id, with only the
// page kept (BackOfficeQueryPager).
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
  backOfficeRecordDate,
  backOfficeRecordDatesMatch,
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
import { accessRecords, markErased } from "./sync-page.ts";
import { verifyDirectoryRead } from "./revision-history.ts";
import { applyDirectory, directoryActor } from "./service.ts";
import { isInternalBillingObject, recordData } from "./timesheet-storage.ts";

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
 * The candidates among a firm's index rows in `scope`, with who may read them as far as their
 * own index rows tell: candidates leave out billing a member without finance may not read (billingReadable), records only a
 * follower could read that do not follow, and the firm's internal types; `decided` are
 * readable for sure: a direct entry, no matter (or one read the same way), and for a time entry
 * its project (its time state's, else its values') one of `projectIds` or none (migrations/0015; a time entry without a
 * time state is not decided: its project is in its JSON). The others the firm decides as it serves them
 * (directorySnapshotRecords). `matter` is the index's (migrations/0010). The direct check
 * runs once per row, as a probe of the record's access rows (a scalar subquery: Postgres
 * neither hashes nor repeats it), so a scope costs what its rows cost.
 */
function readable(caller: DataCaller, actor: BackOfficeActor, projectIds: ReadonlySet<string>, scope: SQL, { columns = sql``, record = false, filters = [] }: { columns?: SQL; record?: boolean; filters?: SQL[] } = {}) {
  const direct = (alias: string) => sql`(${sql.raw(alias)}.owner_id = ${caller.userId} OR (SELECT 1 FROM back_office_record_access a
    WHERE a.org_id = ${sql.raw(alias)}.org_id AND a.record_id = ${sql.raw(alias)}.record_id AND (a.kind = 'firm' OR a.kind = 'user' AND a.principal_id = ${caller.userId}) LIMIT 1) IS NOT NULL)`;
  const parent = sql`(SELECT 1 FROM back_office_record_index p WHERE p.org_id = i.org_id AND p.record_id = i.parent_id AND ${direct("p")} AND p.matter IS NULL LIMIT 1) IS NOT NULL`;
  // The entry's project as recordData overlays it: the time state's, else one in its values (a jsonb path, not the parsed record).
  const project = sql`EXISTS (SELECT 1 FROM back_office_time_states t JOIN back_office_records v ON v.org_id = t.org_id AND v.id = t.id
    CROSS JOIN LATERAL (SELECT COALESCE(t.project_id, CASE WHEN jsonb_typeof(v.data #> '{values,projectId}') = 'string' THEN v.data #>> '{values,projectId}' END) AS id) p
    WHERE t.org_id = i.org_id AND t.id = i.record_id AND t.kind = 'entry' AND (p.id IS NULL OR p.id = ANY(${sql.param([...projectIds])}::text[])))`;
  return sql`SELECT i.record_id AS id, (i.object_id <> 'folderLinks' AND (i.object_id <> 'timeEntries' OR ${project}) AND i.direct AND (i.matter IS NULL OR ${parent})) AS decided${columns}
    FROM (SELECT i.org_id, i.record_id, i.object_id, i.owner_id, i.created_at, i.updated_at, i.archived_at, i.follows, i.matter, i.name_value, ${direct("i")} AS direct,
        CASE WHEN i.matter ~ ${UUID} THEN i.matter::uuid END AS parent_id
      FROM back_office_record_index i WHERE ${scope} OFFSET 0) i
    ${record ? sql`JOIN back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id` : sql``}
    WHERE ${sql.join([sql`i.object_id NOT IN (${INTERNAL}) AND (i.direct OR i.follows)`, ...actor.finance ? [] : [billing(caller)], ...filters], sql` AND `)}`;
}

/**
 * What a member without finance reads of billing (billingReadable in the contract): none of it but their own time
 * entries, which they own and work (the time state's worker; the firm's writes keep both the same).
 */
const billing = (caller: DataCaller) => sql`i.object_id NOT IN ('invoices', 'billingItems', 'feeAgreements') AND (i.object_id <> 'timeEntries' OR i.owner_id = ${caller.userId}
  AND NOT EXISTS (SELECT 1 FROM back_office_time_states t WHERE t.org_id = i.org_id AND t.id = i.record_id AND t.kind = 'entry' AND t.worker_id <> ${caller.userId}))`;

/** An index date (timestamptz) as the record's ISO string compares; none as no date. */
const indexDate = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);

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

/** The records of these ids the member may read, as the firm serves them (trimmed). */
async function readableRecords(tx: Tx, caller: DataCaller, actor: BackOfficeActor, model: BackOfficeModel, projectIds: ReadonlySet<string>, ids: Iterable<string>) {
  const found = new Map<string, BackOfficeRecord>(), all = [...new Set(ids)].filter(id => new RegExp(UUID).test(id));
  for (let start = 0; start < all.length; start += BATCH) {
    const rows = await tx.execute(readable(caller, actor, projectIds, sql`i.org_id = ${caller.orgId} AND i.record_id = ANY(${sql.param(all.slice(start, start + BATCH))}::uuid[])`,
      { columns: sql`, ${recordData("r")} AS data`, record: true }));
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

/** Which of these records the member may read, archived ones too: the decision sync and the record query make. */
export async function readableIds(tx: Tx, caller: DataCaller, actor: BackOfficeActor, model: BackOfficeModel, ids: Iterable<string>) {
  const all = [...ids];
  return new Set(all.length ? (await readableRecords(tx, caller, actor, model, await directoryProjectIds(tx, caller), all)).keys() : []);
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
  if (!object || object.id === "projectLinks" || isInternalBillingObject(object.id) || !actor.finance && ["invoices", "billingItems", "feeAgreements"].includes(object.id))
    throw new IntakeError(403, "forbidden", "This record type is unavailable.");
  const error = backOfficeQueryError(object, query, actor.finance);
  if (error) throw new IntakeError(400, "invalid_request", error);
  const fingerprint = createHash("sha256").update(backOfficeQueryFingerprint(query, [caller.orgId, caller.userId, ...actor.finance ? [] : [false]], model.revision)).digest("base64url");
  const after = query.cursor === null ? null : readBackOfficeQueryCursor(query.cursor, fingerprint);
  if (query.cursor !== null && !after)
    throw new IntakeError(400, "back_office_query_cursor", "This page belongs to another query, reader or model version. Start again without a cursor.");
  // One statement reads a whole type: compiling it (JIT) would cost more than running it.
  await tx.execute(sql`SET LOCAL jit = off`);
  const projectIds = await directoryProjectIds(tx, caller);
  const fields = new Map(object.fields.map(field => [field.id, field]));
  const criteria = backOfficeQueryFilters(query);
  const conditions = criteria.conditions.map(condition => ({ condition, sql: sqlCondition(fields.get(condition.fieldId)!, condition) }));
  const inSql = criteria.mode === "all" ? conditions.filter(item => item.sql) : conditions.every(item => item.sql) ? conditions : [];
  const inRecord = conditions.filter(item => !inSql.includes(item)).map(item => item.condition);
  // `and`: besides the filters, always all of them; the record's own dates come from the index.
  const dates = query.and.filter(condition => backOfficeRecordDate(object, condition.fieldId));
  const required = query.and.filter(condition => !dates.includes(condition)).map(condition => ({ condition, sql: sqlCondition(fields.get(condition.fieldId)!, condition) }));
  const requiredInRecord = required.filter(item => !item.sql).map(item => item.condition);
  const matches = inRecord.length ? compileBackOfficeFilters(object, { mode: criteria.mode, conditions: inRecord }) : null;
  const also = requiredInRecord.length ? compileBackOfficeFilters(object, { mode: "all", conditions: requiredInRecord }) : null;
  const filter = matches || also ? (record: BackOfficeRecord) => (!matches || matches(record)) && (!also || also(record)) : null;
  const term = backOfficeSearchTerm(query.query);
  const sortField = fields.get(query.sortField)!;
  const scope = sql.join([sql`i.org_id = ${caller.orgId} AND i.object_id = ${object.id} AND (i.archived_at IS NOT NULL) = ${query.archived}::boolean`,
    ...(query.ids ? [sql`i.record_id = ANY(${sql.param(query.ids)}::uuid[])`] : [])], sql` AND `);
  const filters = [...inSql.length ? [sql`(${sql.join(inSql.flatMap(item => item.sql ?? []), sql.raw(criteria.mode === "all" ? " AND " : " OR "))})`] : [],
    ...required.flatMap(item => item.sql ? [item.sql] : [])];
  const names = new Map<string, BackOfficeValue | undefined>();
  const shown = (objectId: string, archived: boolean) => model.objects.some(item => item.id === objectId && !item.archived) && (!archived || query.archived && objectId === object.id);
  const resolve = async (records: readonly { values: Record<string, BackOfficeValue> }[], relations: BackOfficeField[]) => {
    const wanted = [...new Set(records.flatMap(record => relations.flatMap(field => backOfficeRelationIds(record.values[field.id]))).filter(id => !names.has(id)))];
    if (!wanted.length) return;
    // A decided record's name from the index, as readableBackOfficeRecord would leave it; the others as the firm serves them.
    const ids = wanted.filter(id => new RegExp(UUID).test(id)), undecided: string[] = [];
    for (let start = 0; start < ids.length; start += BATCH) {
      const rows = await tx.execute(readable(caller, actor, projectIds, sql`i.org_id = ${caller.orgId} AND i.record_id = ANY(${sql.param(ids.slice(start, start + BATCH))}::uuid[])`,
        { columns: sql`, i.object_id, i.owner_id, i.archived_at IS NOT NULL AS archived, i.name_value` }));
      for (const row of rows.rows) {
        const id = String(row.id), objectId = String(row.object_id);
        if (row.decided !== true) { undecided.push(id); continue; }
        const field = model.objects.find(item => item.id === objectId)?.fields.find(item => item.id === "name");
        const visible = field && (field.visibility === "private" ? row.owner_id === caller.userId : field.visibility !== "finance" || actor.finance);
        names.set(id, shown(objectId, row.archived === true) && visible && isStoredValue(row.name_value) ? row.name_value : undefined);
      }
    }
    const found = undecided.length ? await readableRecords(tx, caller, actor, model, projectIds, undecided) : new Map<string, BackOfficeRecord>();
    for (const id of wanted) {
      if (names.has(id)) continue;
      const record = found.get(id);
      names.set(id, record && shown(record.objectId, Boolean(record.archivedAt)) ? record.values.name : undefined);
    }
  };
  const display = (values: Record<string, BackOfficeValue>, fieldId: string) => backOfficeDisplay(fields.get(fieldId), values[fieldId], id => names.get(id));
  const relations = object.fields.filter(field => field.type === "relation");
  const pager = new BackOfficeQueryPager(query, backOfficeCollator(), after);
  const everything = Boolean(term || filter || query.sumFields.length);
  const add = async (candidates: { id: string; values: Record<string, BackOfficeValue> }[]) => {
    await resolve(candidates, term ? relations : sortField.type === "relation" ? [sortField] : []);
    for (const row of candidates) {
      if (term && !backOfficeSearchMatches(object, term, id => display(row.values, id))) continue;
      pager.add(row.id, backOfficeSortKey(display(row.values, sortField.id), row.values[sortField.id]), query.groupField && row.values[query.groupField], row.values);
    }
  };
  // The type's candidates in one statement, decided on the index; a decided row keeps only its sort and group values
  // (the name from the index). The JSON is read, by id in batches, only for the search, a filter SQL does not say, and
  // the rows the firm decides as it serves them.
  const value = (fieldId: string) => sql`r.data->'values'->${fieldId}::text`;
  const record = filters.length > 0 || !everything && (sortField.id !== "name" || query.groupField !== null);
  const rows = (await tx.execute(readable(caller, actor, projectIds, scope, { record, filters,
    columns: sql`, i.created_at AS createdv, i.updated_at AS updatedv${everything ? sql`` : sql`, ${sortField.id === "name" ? sql`i.name_value` : value(sortField.id)} AS sortv, ${query.groupField ? value(query.groupField) : sql`NULL`} AS groupv`}` }))).rows
    .filter(row => !dates.length || backOfficeRecordDatesMatch(dates, { createdAt: indexDate(row.createdv), updatedAt: indexDate(row.updatedv) }));
  const decided: { id: string; values: Record<string, BackOfficeValue> }[] = [], read: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    if (everything || row.decided !== true) { read.push(id); continue; }
    const values: Record<string, BackOfficeValue> = {};
    if (isStoredValue(row.sortv)) values[sortField.id] = row.sortv;
    if (query.groupField && isStoredValue(row.groupv)) values[query.groupField] = row.groupv;
    decided.push({ id, values });
  }
  for (let start = 0; start < decided.length; start += BATCH) await add(decided.slice(start, start + BATCH));
  const isDecided = new Set(rows.flatMap(row => row.decided === true ? [String(row.id)] : []));
  for (let start = 0; start < read.length; start += BATCH) {
    const batch = (await tx.execute(sql`SELECT r.id, ${recordData("r")} AS data FROM back_office_records r WHERE r.org_id = ${caller.orgId} AND r.id = ANY(${sql.param(read.slice(start, start + BATCH))}::uuid[])`)).rows;
    const undecided = batch.filter(row => !isDecided.has(String(row.id))).map(row => parseDirectoryRecord(row.data));
    const served = new Map(undecided.length ? directorySnapshotRecords(model, undecided, actor, projectIds, await accessRecords(tx, caller.orgId, model, undecided)).map(item => [item.id, item]) : []);
    const candidates: { id: string; values: Record<string, BackOfficeValue> }[] = [];
    for (const row of batch) {
      const id = String(row.id);
      const visible = isDecided.has(id) ? isStoredRecord(row.data) ? readableBackOfficeRecord(row.data, object, actor) : undefined : served.get(id);
      if (!visible || filter && !filter(visible)) continue;
      candidates.push({ id, values: visible.values });
    }
    await add(candidates);
  }
  const page = pager.page();
  const records = page.ids.length ? [...(await readableRecords(tx, caller, actor, model, projectIds, page.ids)).values()] : [];
  const byId = new Map(records.map(record => [record.id, record]));
  const ordered = page.ids.flatMap(id => byId.get(id) ?? []);
  return {
    records: await markErased(tx, caller.orgId, ordered),
    ...(await pageLinks(tx, caller, actor, model, projectIds, object, ordered)),
    total: pager.total,
    nextCursor: page.last && backOfficeQueryCursor(fingerprint, page.last),
    ...(page.groups ? { groups: page.groups } : {}),
    ...(page.sums ? { sums: page.sums } : {}),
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
