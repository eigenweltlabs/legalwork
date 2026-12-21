// The record query on this computer (docs/back-office.md, "Record query"): a page of one
// type for one reader, from the record index, as the table filters, searches and sorts.
// SQL decides the type, the archive, the ids, who may read (where the entries alone tell)
// and the filters it can say exactly; the rest runs on each candidate as one stream, with
// only the page kept (BackOfficeQueryPager).
import { createHash } from "node:crypto";
import { ApiError } from "../errors.js";
import type { SqlValue } from "../runtime-db.js";
import type { BackOfficeStore } from "./store.js";
import {
  BackOfficeQueryPager,
  BackOfficeRecordSchema,
  BackOfficeRecordQuerySchema,
  backOfficeAccessRule,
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
  isInternalBackOfficeObject,
  readBackOfficeQueryCursor,
  readableBackOfficeRecord,
  type BackOfficeActor,
  type BackOfficeField,
  type BackOfficeFilterCondition,
  type BackOfficeModel,
  type BackOfficeObject,
  type BackOfficeRecord,
  type BackOfficeRecordPage,
  type BackOfficeRecordQuery,
  type BackOfficeValue,
} from "./schema.js";

type Fragment = { sql: string; params: SqlValue[] };
const sql = (text: string, ...params: SqlValue[]): Fragment => ({ sql: text, params });
const join = (parts: Fragment[], separator: string): Fragment => ({ sql: parts.map(part => part.sql).join(separator), params: parts.flatMap(part => part.params) });
const path = (fieldId: string) => `$.values."${fieldId}"`;
const BILLING_OBJECTS = ["feeAgreements", "billingItems", "invoices"];

/** Rows are the store's own JSON, written through its schema: read without parsing them again. */
function isStoredRecord(value: unknown): value is BackOfficeRecord {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && "objectId" in value && "ownerId" in value
    && "values" in value && typeof value.values === "object" && value.values !== null;
}

/**
 * Who may read, as far as a record's own index rows tell (backOfficeRecordRole): `candidate`
 * leaves out only records the actor cannot read: billing they may not read, neither a direct
 * entry nor following on a type whose rule follows, or a matter that is no candidate itself;
 * `decided` are readable for sure: a direct entry and no matter, or a matter the actor reads
 * the same way. Every other candidate is decided by the store (canRead).
 */
function access(actor: BackOfficeActor, model: BackOfficeModel, index = "i", own?: string) {
  const billing = (alias: string) => actor.finance ? sql("1")
    : sql(`(${alias}.object_id NOT IN (${BILLING_OBJECTS.map(id => `'${id}'`).join(",")}) AND (${alias}.object_id<>'timeEntries' OR ${alias}.owner_id=?))`, actor.userId);
  const direct = (alias: string) => sql(`(${alias}.owner_id=? OR EXISTS (SELECT 1 FROM bo_record_access a WHERE a.scope=${alias}.scope AND a.record_id=${alias}.record_id
    AND (a.kind='firm' OR a.kind='user' AND a.principal_id=?)))`, actor.userId, actor.userId);
  // Following opens a record only on a type whose rule follows a relation.
  const following = JSON.stringify(model.objects.filter(object => backOfficeAccessRule(object).follow).map(object => object.id));
  // `own`: a column already holding the record's own direct check.
  const mine = (alias: string) => own && alias === index ? sql(own) : direct(alias);
  const open = (alias: string) => join([billing(alias), sql("AND ("), mine(alias), sql(`OR ${alias}.follows=1 AND ${alias}.object_id IN (SELECT value FROM json_each(?)))`, following)], " ");
  // A record's matter (record-index.ts: its `matter` value, a string other than its own id).
  const candidate = join([open(index), sql(`AND (${index}.matter IS NULL OR EXISTS (SELECT 1 FROM bo_record_index m WHERE m.scope=${index}.scope AND m.record_id=${index}.matter AND`),
    open("m"), sql("))")], " ");
  const decided = join([mine(index), sql(`AND (${index}.matter IS NULL OR EXISTS (SELECT 1 FROM bo_record_index p
    WHERE p.scope=${index}.scope AND p.record_id=${index}.matter AND`), billing("p"), sql("AND"), direct("p"), sql(`AND p.matter IS NULL))`)], " ");
  return { candidate, decided, direct };
}

const comparisons: Partial<Record<BackOfficeFilterCondition["operator"], string>> = { gt: ">", gte: ">=", lt: "<", lte: "<=" };
/** A condition SQL says exactly (compileBackOfficeFilters), or null: it runs on the record. */
function sqlCondition(scope: string, field: BackOfficeField, condition: BackOfficeFilterCondition): Fragment | null {
  const at = path(field.id), type = `json_type(r.data,?)`, value = `json_extract(r.data,?)`;
  const empty = sql(`(${type} IS NULL OR ${type}='null' OR (${type}='text' AND ${value}='') OR (${type}='array' AND json_array_length(r.data,?)=0))`, at, at, at, at, at, at);
  if (condition.operator === "empty") return empty;
  if (condition.operator === "not_empty") return join([sql("NOT"), empty], " ");
  const equality = ["number", "date", "boolean", "select", "multiselect"].includes(field.type);
  if ((condition.operator === "is" || condition.operator === "is_not") && (field.type === "relation" || equality)) {
    const found = field.type === "relation"
      // From the targets' side (bo_record_relations_target), so a link filter reads only the records linked.
      ? sql(`i.record_id IN (SELECT l.record_id FROM bo_record_relations l WHERE l.scope=? AND l.target_id IN (SELECT value FROM json_each(?)) AND l.field_id=?)`,
        scope, JSON.stringify(condition.values), field.id)
      : join([sql(`(${type}<>'object' AND EXISTS (SELECT 1 FROM json_each(r.data,?) e WHERE`, at, at), join(condition.values.map(expected =>
        typeof expected === "boolean" ? sql(`e.type=?`, expected ? "true" : "false")
          : typeof expected === "number" ? sql(`(e.type IN ('integer','real') AND e.value=?)`, expected)
            : typeof expected === "string" ? sql(`(e.type='text' AND e.value=?)`, expected) : sql("0")), " OR "), sql("))")], " ");
    return condition.operator === "is" ? found : join([sql("NOT"), empty, sql("AND NOT"), found], " ");
  }
  const compare = comparisons[condition.operator];
  const expected = condition.values[0];
  if (compare && (field.type === "number" && typeof expected === "number" || field.type === "date" && typeof expected === "string"))
    return sql(`(${type} IN (${typeof expected === "number" ? "'integer','real'" : "'text'"}) AND ${value}${compare}?)`, at, at, expected);
  return null;
}

/** The records of these ids this actor may read, as this computer holds them (not trimmed). */
export function readableRecords(store: BackOfficeStore, scope: string, actor: BackOfficeActor, model: BackOfficeModel, ids: Iterable<string>) {
  const found = new Map<string, BackOfficeRecord>(), all = [...new Set(ids)];
  const { candidate, decided } = access(actor, model);
  for (let start = 0; start < all.length; start += 500) {
    const query = join([sql("SELECT"), decided, sql(`AS decided, r.data FROM bo_record_index i JOIN bo_records r ON r.scope=i.scope AND r.id=i.record_id
      WHERE i.scope=? AND i.record_id IN (SELECT value FROM json_each(?)) AND`, scope, JSON.stringify(all.slice(start, start + 500))), candidate], " ");
    for (const row of store.db.all(query.sql, query.params)) {
      const record: unknown = JSON.parse(String(row.data));
      if (isStoredRecord(record) && (Number(row.decided) || store.canRead(scope, record, actor, model))) found.set(record.id, record);
    }
  }
  return found;
}

/**
 * Every record of a type the actor may read, trimmed, as store.records gives them and in its
 * order (bo_records' rows), read 500 at a time (never the whole type at once). `links`: only those whose field names
 * one of the targets (bo_record_relations).
 */
export function* readableRecordsOf(store: BackOfficeStore, scope: string, actor: BackOfficeActor, objectId: string,
  options: { archived?: boolean; links?: { fieldId: string; targets: readonly string[] }; text?: { fieldId: string; values: readonly string[] };
    prefix?: { fieldIds: readonly string[]; value: string } } = {}): Generator<BackOfficeRecord> {
  store.requireAccount(scope, actor);
  const model = store.model(scope), object = model.objects.find(item => item.id === objectId && !item.archived);
  if (!object) return;
  const { candidate, decided } = access(actor, model);
  const linked = options.links ? [sql(`EXISTS (SELECT 1 FROM bo_record_relations l WHERE l.scope=i.scope AND l.record_id=i.record_id AND l.field_id=?
    AND l.target_id IN (SELECT value FROM json_each(?)))`, options.links.fieldId, JSON.stringify(options.links.targets))] : [];
  // `text`: only those whose field holds one of these strings.
  if (options.text) linked.push(sql(`json_type(r.data,?)='text' AND json_extract(r.data,?) IN (SELECT value FROM json_each(?))`,
    path(options.text.fieldId), path(options.text.fieldId), JSON.stringify(options.text.values)));
  // `prefix`: only those where one of these fields' text starts with the value (a day of a date or a date-time).
  const prefix = options.prefix;
  if (prefix) {
    const any = join(prefix.fieldIds.map(fieldId => sql(`substr(json_extract(r.data,?),1,?)=?`, path(fieldId), prefix.value.length, prefix.value)), " OR ");
    linked.push({ sql: `(${any.sql})`, params: any.params });
  }
  for (let after = 0;;) {
    const query = join([sql("SELECT"), decided, sql(`AS decided, r.rowid AS position, r.data FROM bo_records r JOIN bo_record_index i ON i.scope=r.scope AND i.record_id=r.id
      WHERE r.scope=? AND r.object_id=? AND r.rowid>? AND (i.archived_at IS NOT NULL)=? AND`, scope, objectId, after, Number(Boolean(options.archived))),
    join([candidate, ...linked], " AND "), sql("ORDER BY r.rowid LIMIT 500")], " ");
    const rows = store.db.all(query.sql, query.params);
    for (const row of rows) {
      const record = BackOfficeRecordSchema.parse(JSON.parse(String(row.data)));
      if (Number(row.decided) || store.canRead(scope, record, actor, model)) yield readableBackOfficeRecord(record, object, actor);
    }
    if (rows.length < 500) return;
    after = Number(rows[rows.length - 1].position);
  }
}

/**
 * The records of these ids the actor may read, trimmed, as the whole directory (store.records)
 * lists them and in its order: of active types, and only active ones unless `archived`.
 */
export function readableRecordsById(store: BackOfficeStore, scope: string, actor: BackOfficeActor, ids: Iterable<string>, options: { archived?: boolean } = {}) {
  store.requireAccount(scope, actor);
  const model = store.model(scope), all = [...new Set(ids)], found: { objectId: string; position: number; record: BackOfficeRecord }[] = [];
  const { candidate, decided } = access(actor, model);
  for (let start = 0; start < all.length; start += 500) {
    const query = join([sql("SELECT"), decided, sql(`AS decided, r.rowid AS position, r.data FROM bo_record_index i JOIN bo_records r ON r.scope=i.scope AND r.id=i.record_id
      WHERE i.scope=? AND i.record_id IN (SELECT value FROM json_each(?)) AND (? OR i.archived_at IS NULL) AND`, scope, JSON.stringify(all.slice(start, start + 500)), Number(Boolean(options.archived))), candidate], " ");
    for (const row of store.db.all(query.sql, query.params)) {
      const record = BackOfficeRecordSchema.parse(JSON.parse(String(row.data))), object = model.objects.find(item => item.id === record.objectId && !item.archived);
      if (object && (Number(row.decided) || store.canRead(scope, record, actor, model)))
        found.push({ objectId: record.objectId, position: Number(row.position), record: readableBackOfficeRecord(record, object, actor) });
    }
  }
  return found.sort((a, b) => a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : a.position - b.position).map(item => item.record);
}

/** The type a query may read, or why not. */
export function queryObject(model: BackOfficeModel, actor: BackOfficeActor, objectId: string) {
  const object = model.objects.find(item => item.id === objectId && !item.archived);
  if (!object || isInternalBackOfficeObject(object.id, model) || (!actor.finance && BILLING_OBJECTS.includes(object.id)))
    throw new ApiError(403, "back_office_object_unavailable", "This record type is unavailable.");
  return object;
}

/** What a page's rows link to: the readable records (id, type, title) and the ids the reader may not read. */
export function pageLinks(store: BackOfficeStore, scope: string, actor: BackOfficeActor, model: BackOfficeModel, object: BackOfficeObject, records: readonly BackOfficeRecord[]) {
  const fields = object.fields.filter(field => field.type === "relation" && field.target && !field.target.startsWith("@"));
  const ids = new Set(records.flatMap(record => fields.flatMap(field => backOfficeRelationIds(record.values[field.id]))));
  const readable = readableRecords(store, scope, actor, model, ids);
  const links: BackOfficeRecordPage["links"] = [], restricted: string[] = [];
  for (const id of ids) {
    const record = readable.get(id), type = record && model.objects.find(item => item.id === record.objectId && !item.archived);
    if (!record) restricted.push(id);
    else if (type) {
      const name = readableBackOfficeRecord(record, type, actor).values.name;
      links.push({ id, objectId: record.objectId, title: typeof name === "string" ? name : "", ...(record.archivedAt ? { archived: true as const } : {}) });
    }
  }
  return { links, restricted };
}

/**
 * A page of `input` (BackOfficeRecordQuerySchema) for this actor. The pages of a query put
 * together are exactly: every record of the type the actor may read (store.records), filtered,
 * searched and sorted as the record table does, ties by id.
 */
/** `keep`: only records it keeps are listed and counted (before totals, sums and groups). */
export function queryBackOfficeRecords(store: BackOfficeStore, scope: string, actor: BackOfficeActor, input: unknown, keep?: (record: BackOfficeRecord) => boolean): BackOfficeRecordPage {
  const query = BackOfficeRecordQuerySchema.parse(input);
  const model = store.model(scope), object = queryObject(model, actor, query.objectId);
  const error = backOfficeQueryError(object, query, actor.finance);
  if (error) throw new ApiError(400, "back_office_query", error);
  const fingerprint = createHash("sha256").update(backOfficeQueryFingerprint(query, [scope, actor.userId, actor.principalKey ?? null, actor.finance], model.revision)).digest("base64url");
  const after = query.cursor === null ? null : readBackOfficeQueryCursor(query.cursor, fingerprint);
  if (query.cursor !== null && !after)
    throw new ApiError(400, "back_office_query_cursor", "This page belongs to another query, reader or model version. Start again without a cursor.");
  const fields = new Map(object.fields.map(field => [field.id, field]));
  const criteria = backOfficeQueryFilters(query);
  const conditions = criteria.conditions.map(condition => ({ condition, sql: sqlCondition(scope, fields.get(condition.fieldId)!, condition) }));
  const inSql = criteria.mode === "all" ? conditions.filter(item => item.sql) : conditions.every(item => item.sql) ? conditions : [];
  const inRecord = conditions.filter(item => !inSql.includes(item)).map(item => item.condition);
  // `and`: besides the filters, always all of them; the record's own dates come from the index.
  const dates = query.and.filter(condition => backOfficeRecordDate(object, condition.fieldId));
  const required = query.and.filter(condition => !dates.includes(condition)).map(condition => ({ condition, sql: sqlCondition(scope, fields.get(condition.fieldId)!, condition) }));
  const requiredInRecord = required.filter(item => !item.sql).map(item => item.condition);
  const matches = inRecord.length ? compileBackOfficeFilters(object, { mode: criteria.mode, conditions: inRecord }) : null;
  const also = requiredInRecord.length ? compileBackOfficeFilters(object, { mode: "all", conditions: requiredInRecord }) : null;
  const filter = matches || also ? (record: BackOfficeRecord) => (!matches || matches(record)) && (!also || also(record)) : null;
  const term = backOfficeSearchTerm(query.query);
  const sortField = fields.get(query.sortField)!;
  const { candidate, decided, direct } = access(actor, model, "i", "i.own");
  const filters = [...inSql.length ? [join([sql("("), join(inSql.map(item => item.sql!), criteria.mode === "all" ? " AND " : " OR "), sql(")")], "")] : [],
    ...required.flatMap(item => item.sql ? [item.sql] : [])];
  // The record's JSON is read only where a filter, the search, a total, the sort or the group needs it
  // (the name is in the index); decided rows without search or filter bring only their values.
  const withData = Boolean(term || filter || query.sumFields.length || keep), joined = withData || filters.length > 0 || sortField.id !== "name" || Boolean(query.groupField);
  const statement = join([
    sql("SELECT record_id AS id,"), decided, sql("AS decided, sortv, groupv, data, createdv, updatedv FROM (SELECT i.scope, i.record_id, i.object_id, i.owner_id, i.follows, i.matter, i.created_at AS createdv, i.updated_at AS updatedv,"),
    direct("i"),
    sql(`AS own, ${sortField.id === "name" ? "i.name" : "r.data -> ?"} AS sortv, ${query.groupField ? "r.data -> ?" : "NULL"} AS groupv, ${withData ? "r.data" : "NULL"} AS data
      FROM bo_record_index i ${joined ? "JOIN bo_records r ON r.scope=i.scope AND r.id=i.record_id" : ""}
      WHERE i.scope=? AND i.object_id=? AND (i.archived_at IS NOT NULL)=?`,
      ...sortField.id === "name" ? [] : [path(sortField.id)], ...query.groupField ? [path(query.groupField)] : [], scope, object.id, Number(query.archived)),
    ...(query.ids ? [sql("AND i.record_id IN (SELECT value FROM json_each(?))", JSON.stringify(query.ids))] : []),
    ...filters.flatMap(item => [sql("AND"), item]),
    // Not flattened (OFFSET): each row's own check is worked out once; rows still stream.
    sql("LIMIT -1 OFFSET 0) i WHERE"), candidate,
  ], " ");
  // Linked names for the display, as the table resolves them: readable records, the active
  // ones (and in the archive, that type's archived ones too).
  const names = new Map<string, BackOfficeValue | undefined>();
  const resolve = (records: readonly { values: Record<string, BackOfficeValue> }[], relations: BackOfficeField[]) => {
    const wanted = new Set(records.flatMap(record => relations.flatMap(field => backOfficeRelationIds(record.values[field.id]))).filter(id => !names.has(id)));
    if (!wanted.size) return;
    const found = readableRecords(store, scope, actor, model, wanted);
    for (const id of wanted) {
      const record = found.get(id), type = record && model.objects.find(item => item.id === record.objectId && !item.archived);
      names.set(id, record && type && (!record.archivedAt || query.archived && record.objectId === object.id) ? readableBackOfficeRecord(record, type, actor).values.name : undefined);
    }
  };
  const display = (values: Record<string, BackOfficeValue>, fieldId: string) => backOfficeDisplay(fields.get(fieldId), values[fieldId], id => names.get(id));
  const relations = object.fields.filter(field => field.type === "relation");
  const pager = new BackOfficeQueryPager(query, backOfficeCollator(), after);
  const fragment = (value: unknown): BackOfficeValue | undefined => typeof value === "string" ? JSON.parse(value) : undefined;
  type Candidate = { id: string; values: Record<string, BackOfficeValue> };
  let chunk: Candidate[] = [];
  const flush = () => {
    resolve(chunk, term ? relations : sortField.type === "relation" ? [sortField] : []);
    for (const row of chunk) {
      if (term && !backOfficeSearchMatches(object, term, id => display(row.values, id))) continue;
      pager.add(row.id, backOfficeSortKey(display(row.values, sortField.id), row.values[sortField.id]), query.groupField && row.values[query.groupField], row.values);
    }
    chunk = [];
  };
  store.db.exec("SAVEPOINT bo_record_query");
  try {
    for (const row of store.db.iterate(statement.sql, statement.params)) {
      const id = String(row.id);
      if (dates.length && !backOfficeRecordDatesMatch(dates, { createdAt: String(row.createdv), updatedAt: String(row.updatedv) })) continue;
      // An undecided row without its JSON: read it to decide.
      const data = typeof row.data === "string" || Number(row.decided) ? row.data : store.db.get("SELECT data FROM bo_records WHERE scope=? AND id=?", [scope, id])?.data;
      if (typeof data !== "string") {
        const values: Record<string, BackOfficeValue> = {};
        const sort = fragment(row.sortv), group = fragment(row.groupv);
        if (sort !== undefined) values[sortField.id] = sort;
        if (query.groupField && group !== undefined) values[query.groupField] = group;
        chunk.push({ id, values });
      } else {
        const record: unknown = JSON.parse(data);
        if (!isStoredRecord(record) || !Number(row.decided) && !store.canRead(scope, record, actor, model) || keep && !keep(record)) continue;
        const visible = readableBackOfficeRecord(record, object, actor);
        if (filter && !filter(visible)) continue;
        chunk.push({ id, values: visible.values });
      }
      if (chunk.length >= 500) flush();
    }
    flush();
    const page = pager.page();
    const records = page.ids.flatMap(id => {
      const record = store.raw(scope, id);
      return record ? [readableBackOfficeRecord(record, object, actor)] : [];
    });
    return {
      records,
      ...pageLinks(store, scope, actor, model, object, records),
      total: pager.total,
      nextCursor: page.last && backOfficeQueryCursor(fingerprint, page.last),
      ...(page.groups ? { groups: page.groups } : {}),
      ...(page.sums ? { sums: page.sums } : {}),
    };
  } finally {
    store.db.exec("RELEASE bo_record_query");
  }
}
