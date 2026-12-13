// The record index: what each record's JSON holds about its links, owner,
// access and dates, as rows later steps can query (docs/back-office.md,
// "Record index"). Derived data: bo_records stays the source and the signed
// history covers only it. The index is rewritten inside the same transaction
// as every record or model write, found through the journal's captured
// changes, and rebuilt from the JSON when its version changes.
import type { SqliteHandle } from "../runtime-db.js";
import { BackOfficeAccessKindSchema, BackOfficeAccessRoleSchema, BackOfficeRecordSchema, backOfficeRecordContainer } from "./schema.js";

/** Raise to rebuild every device's index once, when what it derives changes. */
export const RECORD_INDEX_VERSION = 4;
const values = (options: readonly string[]) => options.map(option => `'${option}'`).join(",");
export const RECORD_INDEX_TABLES = `
CREATE TABLE IF NOT EXISTS bo_record_index (scope TEXT NOT NULL, record_id TEXT NOT NULL, object_id TEXT NOT NULL, owner_id TEXT, container TEXT NOT NULL,
  created_at TEXT, updated_at TEXT, archived_at TEXT, follows INTEGER NOT NULL DEFAULT 0, matter TEXT, name TEXT, PRIMARY KEY(scope,record_id));
CREATE INDEX IF NOT EXISTS bo_record_index_object ON bo_record_index(scope,object_id);
CREATE INDEX IF NOT EXISTS bo_record_index_owner ON bo_record_index(scope,owner_id);
CREATE INDEX IF NOT EXISTS bo_record_index_container ON bo_record_index(scope,container);
CREATE TABLE IF NOT EXISTS bo_record_relations (scope TEXT NOT NULL, record_id TEXT NOT NULL, field_id TEXT NOT NULL, target_id TEXT NOT NULL,
  PRIMARY KEY(scope,record_id,field_id,target_id));
CREATE INDEX IF NOT EXISTS bo_record_relations_target ON bo_record_relations(scope,target_id,field_id);
CREATE TABLE IF NOT EXISTS bo_record_access (scope TEXT NOT NULL, record_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN (${values(BackOfficeAccessKindSchema.options)})), principal_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN (${values(BackOfficeAccessRoleSchema.options)})), PRIMARY KEY(scope,record_id,kind,principal_id));
CREATE INDEX IF NOT EXISTS bo_record_access_principal ON bo_record_access(scope,kind,principal_id);
CREATE TABLE IF NOT EXISTS bo_record_index_state (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);`;

/** Records of a scope (null: every scope), only `ids` when given. */
const chosen = (alias: string, id = "id") =>
  `(?1 IS NULL OR ${alias}scope=?1) AND (?2 IS NULL OR ${alias}${id} IN (SELECT value FROM json_each(?2)))`;

/**
 * Rewrites the index of these records from their JSON. Relations follow the
 * scope's model: a field is a link while the model says it is a relation.
 * Access entries are the record's `sharing` (a `firm` entry names the scope);
 * a record without it is shared as `access` and `members` say: `org` everyone
 * in the firm, each member a person, every entry with `edit`.
 */
function indexRecords(db: SqliteHandle, scope: string | null, ids: string[] | null) {
  const params = [scope, ids && JSON.stringify(ids)];
  for (const table of ["bo_record_index", "bo_record_relations", "bo_record_access"])
    db.run(`DELETE FROM ${table} WHERE ${chosen("", "record_id")}`, params);
  db.run(`INSERT INTO bo_record_index SELECT scope,id,object_id,json_extract(data,'$.ownerId'),'core',
    json_extract(data,'$.createdAt'),json_extract(data,'$.updatedAt'),json_extract(data,'$.archivedAt'),
    coalesce(json_extract(data,'$.sharing.follows'),0),
    CASE WHEN json_type(data,'$.values.matter')='text' AND json_extract(data,'$.values.matter')<>id THEN json_extract(data,'$.values.matter') END,
    data -> '$.values."name"'
    FROM bo_records WHERE ${chosen("")}`, params);
  // The container, as the firm's index has it (backOfficeRecordContainer): a type whose records
  // are not all in the core (as an empty record of it says) is read record by record.
  const placed = db.all(`SELECT DISTINCT object_id FROM bo_records WHERE ${chosen("")}`, params).map(row => String(row.object_id))
    .filter(objectId => backOfficeRecordContainer({ id: "00000000-0000-0000-0000-000000000000", objectId, values: {}, ownerId: "-" }) !== "core");
  for (const row of placed.length ? db.all(`SELECT scope,data FROM bo_records WHERE object_id IN (SELECT value FROM json_each(?3)) AND ${chosen("")}`, [...params, JSON.stringify(placed)]) : []) {
    const record = BackOfficeRecordSchema.parse(JSON.parse(String(row.data)));
    db.run("UPDATE bo_record_index SET container=? WHERE scope=? AND record_id=?", [backOfficeRecordContainer(record), String(row.scope), record.id]);
  }
  db.run(`WITH links AS MATERIALIZED (SELECT m.scope,json_extract(o.value,'$.id') AS object_id,json_extract(f.value,'$.id') AS field_id
      FROM bo_models m, json_each(m.data,'$.objects') o, json_each(o.value,'$.fields') f
      WHERE json_extract(f.value,'$.type')='relation' AND (?1 IS NULL OR m.scope=?1))
    INSERT OR IGNORE INTO bo_record_relations SELECT r.scope,r.id,l.field_id,t.value
    FROM bo_records r JOIN links l ON l.scope=r.scope AND l.object_id=r.object_id, json_each(r.data,'$.values."'||l.field_id||'"') t
    WHERE t.type='text' AND ${chosen("r.")}`, params);
  db.run(`INSERT OR IGNORE INTO bo_record_access SELECT r.scope,r.id,json_extract(e.value,'$.kind'),
    CASE json_extract(e.value,'$.kind') WHEN 'firm' THEN r.scope ELSE json_extract(e.value,'$.id') END,json_extract(e.value,'$.role')
    FROM bo_records r, json_each(r.data,'$.sharing.entries') e WHERE ${chosen("r.")}`, params);
  db.run(`INSERT OR IGNORE INTO bo_record_access SELECT scope,id,'firm',scope,'edit' FROM bo_records
    WHERE json_type(data,'$.sharing') IS NULL AND coalesce(json_extract(data,'$.access'),'org')='org' AND ${chosen("")}`, params);
  db.run(`INSERT OR IGNORE INTO bo_record_access SELECT r.scope,r.id,'user',m.value,'edit' FROM bo_records r, json_each(r.data,'$.members') m
    WHERE json_type(r.data,'$.sharing') IS NULL AND m.type='text' AND ${chosen("r.")}`, params);
}

/**
 * Before an audited transaction commits: the records and models it changed,
 * as the journal captured them. A changed model re-indexes its whole scope.
 */
export function refreshRecordIndex(db: SqliteHandle) {
  const changed = db.all("SELECT scope,max(kind='model') AS model,json_group_array(target) AS ids FROM bo_journal_pending WHERE kind IN ('record','model') GROUP BY scope");
  for (const row of changed)
    indexRecords(db, String(row.scope), Number(row.model) ? null : JSON.parse(String(row.ids)));
}

/** The whole index again from the JSON: once per index version, and to repair it. */
export function rebuildRecordIndex(db: SqliteHandle) {
  indexRecords(db, null, null);
  db.run("INSERT INTO bo_record_index_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version", [RECORD_INDEX_VERSION]);
}

/** When the store opens: a store from before this index, or from another index version, is indexed now (its tables made anew). */
export function ensureRecordIndex(db: SqliteHandle) {
  if (Number(db.get("SELECT version FROM bo_record_index_state WHERE id=1")?.version) === RECORD_INDEX_VERSION) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of ["bo_record_index", "bo_record_relations", "bo_record_access"]) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.exec(RECORD_INDEX_TABLES);
    rebuildRecordIndex(db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
