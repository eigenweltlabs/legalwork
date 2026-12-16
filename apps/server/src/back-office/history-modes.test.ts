import { afterEach, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqlite, type SqliteHandle } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { memoryBackOfficeAuditStorage, openBackOfficeAuditStorage } from "./audit-storage.js";
import { localBackOfficeHistoryPage } from "./history.js";
import {
  BACK_OFFICE_BUILT_IN_SINCE, BACK_OFFICE_ERASED, BACK_OFFICE_HISTORY, BackOfficeFileSchema, BackOfficeRecordSchema, defaultBackOfficeModel,
  type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSnapshot,
} from "./schema.js";

const owner: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true };
const fixture = new URL("./fixtures/before-history-modes/", import.meta.url);
const PERSON = "11111111-1111-4111-8111-111111111111", TASK = "22222222-2222-4222-8222-222222222222";
const stores: BackOfficeStore[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true });
});

/** The fixture's database, made by the code before migration 6 (a person and a task, each written twice), and its audit directory. */
async function before() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-history-modes-"));
  directories.push(root);
  await cp(new URL("audit", fixture), join(root, "audit"), { recursive: true });
  const db = await openSqlite(join(root, "runtime.sqlite"));
  db.exec(await readFile(new URL("runtime.sql", fixture), "utf8"));
  db.close();
  return root;
}
async function open(root: string) {
  const store = new BackOfficeStore(await openSqlite(join(root, "runtime.sqlite")), await openBackOfficeAuditStorage(join(root, "audit"), true));
  stores.push(store);
  return store;
}
const rows = (db: SqliteHandle, sql: string, params: string[] = []) => db.all(sql, params).map(row => ({ ...row }));
const triggers = (db: SqliteHandle) => Object.fromEntries(db.all("SELECT name,sql FROM sqlite_master WHERE type='trigger'").map(row => [String(row.name), String(row.sql)]));
/** Entries of the active history as their actions, oldest first. */
const actions = (store: BackOfficeStore, scope: string) => store.journal.evidence(scope).entries.map(entry => `${entry.payload.entityType}:${entry.payload.entityId}:${entry.payload.action}`);

test("a database made before migration 6 verifies its signed history unchanged after it", async () => {
  const root = await before();
  const raw = await openSqlite(join(root, "runtime.sqlite"));
  const entries = rows(raw, "SELECT * FROM bo_journal_entries ORDER BY rowid"), old = triggers(raw);
  raw.close();
  const store = await open(root);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  expect(rows(store.db, "SELECT * FROM bo_journal_entries ORDER BY rowid")).toEqual(entries);
  // The fixture's person is made up (os:1000:demo), signed into its entries.
  expect(new Set(store.journal.evidence("local").entries.flatMap(entry => entry.payload.actor.kind === "user" ? [`${entry.payload.actor.id}|${entry.payload.actor.name}`] : []))).toEqual(new Set(["os:1000:demo|demo"]));
  expect(store.db.get("SELECT version FROM bo_migrations WHERE version=6")).toBeTruthy();
  // Only the captures of records, files and queued changes changed, each for its successor.
  const now = triggers(store.db);
  const gone = Object.keys(old).filter(name => !(name in now)), added = Object.keys(now).filter(name => !(name in old));
  expect(gone.sort()).toEqual(["bo_files_journal_capture_DELETE", "bo_files_journal_capture_INSERT", "bo_files_journal_capture_UPDATE",
    "bo_outbox_journal_capture_DELETE", "bo_outbox_journal_capture_INSERT", "bo_outbox_journal_capture_UPDATE",
    "bo_records_journal_capture_DELETE", "bo_records_journal_capture_INSERT", "bo_records_journal_capture_UPDATE"]);
  expect(added.sort()).toEqual(["bo_erasures_guard_DELETE", "bo_erasures_guard_INSERT", "bo_erasures_guard_UPDATE",
    "bo_files_history_capture_DELETE", "bo_files_history_capture_INSERT", "bo_files_history_capture_UPDATE",
    "bo_files_history_identity_INSERT", "bo_files_history_identity_UPDATE", "bo_files_history_record_UPDATE",
    "bo_history_releases_guard_DELETE", "bo_history_releases_guard_INSERT", "bo_history_releases_guard_UPDATE",
    "bo_outbox_history_capture_DELETE", "bo_outbox_history_capture_INSERT", "bo_outbox_history_capture_UPDATE",
    "bo_outbox_history_identity_INSERT", "bo_outbox_history_identity_UPDATE", "bo_outbox_history_record_UPDATE",
    "bo_outbox_releases_guard_DELETE", "bo_outbox_releases_guard_INSERT", "bo_outbox_releases_guard_UPDATE",
    "bo_records_erased_guard_INSERT", "bo_records_erased_guard_UPDATE",
    "bo_records_history_capture_DELETE", "bo_records_history_capture_INSERT", "bo_records_history_capture_UPDATE",
    "bo_records_history_identity_INSERT", "bo_records_history_identity_UPDATE", "bo_records_history_type_INSERT", "bo_records_history_type_UPDATE"]);
  for (const name of Object.keys(old)) if (name in now) expect(now[name]).toBe(old[name]);

  // Release on first write: the task (signed so far) leaves with one signed entry, then keeps versions; the person stays signed.
  // Upgrade the pre-folder-fields fixture before measuring only record writes.
  expect(store.model("local").templateVersion).toBe(14);
  const signed = actions(store, "local").length;
  const task = store.raw("local", TASK), person = store.raw("local", PERSON);
  store.saveRecord("local", owner, { id: TASK, objectId: "tasks", revision: task?.revision ?? 0, values: { name: "Synthetic task, third" } });
  store.saveRecord("local", owner, { id: TASK, objectId: "tasks", revision: (task?.revision ?? 0) + 1, values: { name: "Synthetic task, fourth" } });
  store.saveRecord("local", owner, { id: PERSON, objectId: "people", revision: person?.revision ?? 0, values: { name: "Synthetic client AG" } });
  expect(actions(store, "local").slice(signed)).toEqual([`record:${TASK}:history.release`, `record:${PERSON}:record.update`]);
  expect(store.versions("local", TASK).map(version => version.data)).toMatchObject([{ values: { name: "Synthetic task, third" } }, { values: { name: "Synthetic task, fourth" } }]);
  // Its history: the versions, newest first, then its signed entries ending with the release.
  const items = localBackOfficeHistoryPage(store, "local", owner, { type: "record", id: TASK }).items;
  expect(items.map(item => [item.source, item.action])).toEqual([["versions", "record.write"], ["versions", "record.write"],
    ["signed", "history.release"], ["signed", "record.update"], ["signed", "record.create"]]);
  expect(items[0].proof).toBeNull();

  // The next start verifies everything from the root.
  store.close();
  stores.splice(stores.indexOf(store), 1);
  expect((await open(root)).checkIntegrity().locallyVerified).toBe(true);
});

/** The pending rows a capture writes for these statements, with its triggers (`sql`) on otherwise bare tables. */
async function pendingRows(sql: string[], statements: string[]) {
  const db = await openSqlite(":memory:");
  db.exec(`CREATE TABLE bo_models (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE bo_records (scope TEXT NOT NULL, id TEXT NOT NULL, object_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id));
    CREATE TABLE bo_files (scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id));
    CREATE TABLE bo_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL, error TEXT);
    CREATE TABLE bo_outbox_releases (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, id TEXT NOT NULL, object_id TEXT NOT NULL, UNIQUE(scope,id));
    CREATE TABLE bo_journal_context (id INTEGER PRIMARY KEY CHECK(id=1), actor TEXT NOT NULL, action TEXT NOT NULL);
    CREATE TABLE bo_journal_pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, before_data TEXT, after_data TEXT, actor TEXT NOT NULL, action TEXT NOT NULL, model_revision INTEGER NOT NULL);
    CREATE TABLE bo_history_releases (seq INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, id TEXT NOT NULL, ahead INTEGER NOT NULL DEFAULT 0, object_id TEXT NOT NULL, UNIQUE(scope,id));
    CREATE TABLE bo_history_changed (scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope,id));
    CREATE TABLE bo_record_versions (scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, recorded_at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id,version));`);
  for (const trigger of sql) db.exec(trigger);
  db.run("INSERT INTO bo_models VALUES('local',?)", [JSON.stringify(defaultBackOfficeModel())]);
  db.run("INSERT INTO bo_journal_context VALUES(1,'{\"id\":\"someone\"}','record.write')");
  for (const statement of statements) db.exec(statement);
  const result = rows(db, "SELECT * FROM bo_journal_pending ORDER BY seq");
  db.close();
  return result;
}

test("signed types are captured as before: the same pending rows for every signed table and operation", async () => {
  const root = await before();
  const raw = await openSqlite(join(root, "runtime.sqlite"));
  const old = triggers(raw);
  raw.close();
  const store = await open(root), now = triggers(store.db);
  // The other tables' captures are unchanged (above); records, files and queued changes of signed types, of a model
  // and of a view write what the old captures wrote.
  const captures = (all: Record<string, string>, kind: string) => Object.entries(all).filter(([name]) => /^bo_(records|files|outbox)_/.test(name) && name.includes(kind)).map(([, sql]) => sql);
  const change = (kind: string, data: object, base = 0) => JSON.stringify({ id: randomUUID(), kind, baseRevision: base, schemaRevision: 1, data, changedMetadata: [], authorKey: "someone" }).replaceAll("'", "''");
  const model = defaultBackOfficeModel();
  const person = (name: string) => JSON.stringify({ id: PERSON, objectId: "people", values: { name } });
  const file = (name: string, recordId: string) => JSON.stringify({ id: "33333333-3333-4333-8333-333333333333", recordId, name });
  const statements = [
    // A file ahead of its record, as the files go first.
    `INSERT INTO bo_files VALUES('local','55555555-5555-4555-8555-555555555555','${file("ahead.pdf", PERSON).replace("33333333-3333-4333-8333-333333333333", "55555555-5555-4555-8555-555555555555")}')`,
    `INSERT INTO bo_records VALUES('local','${PERSON}','people','${person("A")}')`,
    `UPDATE bo_records SET data='${person("B")}' WHERE id='${PERSON}'`,
    `UPDATE bo_records SET data='${person("B")}' WHERE id='${PERSON}'`,
    `INSERT INTO bo_files VALUES('local','33333333-3333-4333-8333-333333333333','${file("a.pdf", PERSON)}')`,
    `UPDATE bo_files SET data='${file("b.pdf", PERSON)}'`,
    `INSERT INTO bo_files VALUES('local','44444444-4444-4444-8444-444444444444','${file("c.pdf", randomUUID())}')`,
    `DELETE FROM bo_files`,
    `INSERT INTO bo_outbox(scope,id,data) VALUES('local','p1','${change("record", { id: PERSON, objectId: "people", values: { name: "C" } }, 1)}')`,
    `UPDATE bo_outbox SET data='${change("record", { id: PERSON, objectId: "people", values: { name: "D" } }, 1)}' WHERE id='p1'`,
    `UPDATE bo_outbox SET error='Synthetic conflict' WHERE id='p1'`,
    `INSERT INTO bo_outbox(scope,id,data) VALUES('local','p2','${change("record", { id: randomUUID(), objectId: "people", values: { name: "New" } })}')`,
    `INSERT INTO bo_outbox(scope,id,data) VALUES('local','m1','${change("model", { ...model, objects: model.objects.slice(0, 3) }, model.revision)}')`,
    `INSERT INTO bo_outbox(scope,id,data) VALUES('local','v1','${change("view", { id: randomUUID(), objectId: "tasks", name: "Synthetic view" })}')`,
    `DELETE FROM bo_outbox`,
    `DELETE FROM bo_records`,
  ];
  const expected = await pendingRows(captures(old, "_journal_capture_"), statements);
  expect(expected.length).toBe(20);
  expect(await pendingRows(captures(now, "_history_capture_"), statements)).toEqual(expected);
});

test("the history list in SQL is the contract's", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const sql = String(store.db.get("SELECT sql FROM sqlite_master WHERE name='bo_records_history_capture_INSERT'")?.sql);
  const since = Object.fromEntries([...sql.matchAll(/WHEN '(\w+)' THEN (\d+)/g)].map(match => [match[1], Number(match[2])]));
  expect(since).toEqual(Object.fromEntries(Object.keys(BACK_OFFICE_HISTORY).map(id => [id, BACK_OFFICE_BUILT_IN_SINCE[id]])));
  expect(sql).toContain("WHEN 'reviewRuns' THEN 'none' ELSE 'versions'");
  expect(Object.entries(BACK_OFFICE_HISTORY).filter(([, mode]) => mode === "none").map(([id]) => id)).toEqual(["reviewRuns"]);
});

test("an unknown trigger still blocks, also an old capture after migration 6, and an older desktop finds the triggers changed", async () => {
  const root = await before();
  const store = await open(root);
  store.db.exec("CREATE TRIGGER bo_records_journal_capture_INSERT AFTER INSERT ON bo_records BEGIN SELECT 1; END;");
  expect(() => store.checkIntegrity()).toThrow("Unexpected Back Office audit security trigger");
  store.db.exec("DROP TRIGGER bo_records_journal_capture_INSERT; CREATE TRIGGER bo_records_extra AFTER INSERT ON bo_records BEGIN SELECT 1; END;");
  expect(() => store.checkIntegrity()).toThrow("Unexpected Back Office audit security trigger");
  store.db.exec("DROP TRIGGER bo_records_extra");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  store.close();
  stores.splice(0);
  // Code that knows no migration 6 expects the old captures: it blocks Back Office.
  const raw = await openSqlite(join(root, "runtime.sqlite"));
  raw.run("DELETE FROM bo_migrations WHERE version=6");
  raw.close();
  expect(open(root)).rejects.toThrow("Back Office audit security triggers were changed or removed. Further changes are blocked.");
});

test("a forged release row fails verification, and a signed type is never released", async () => {
  const root = await before();
  const store = await open(root);
  const forge = (id: string, objectId: string) => {
    store.db.run("INSERT INTO bo_journal_context VALUES(1,'{}','forged')");
    try { store.db.run("INSERT INTO bo_history_releases(scope,id,object_id) VALUES('local',?,?)", [id, objectId]); } finally { store.db.run("DELETE FROM bo_journal_context"); }
  };
  expect(() => store.db.run("INSERT INTO bo_history_releases(scope,id,object_id) VALUES('local',?,'tasks')", [TASK])).toThrow("audited transaction");
  // Of a signed type, or under another type than its record's.
  expect(() => forge(PERSON, "people")).toThrow("Only a record of a type without signed history leaves it");
  expect(() => forge(PERSON, "tasks")).toThrow("Only a record of a type without signed history leaves it");
  // The task is still signed: a release row without its release entry takes an expected row out of the projection.
  forge(TASK, "tasks");
  expect(() => store.checkIntegrity()).toThrow("differ from their recorded history");
  store.close();
  stores.splice(0);
  expect(open(root)).rejects.toThrow();
  const raw = await openSqlite(join(root, "runtime.sqlite"));
  expect(() => raw.run("DELETE FROM bo_history_releases")).toThrow("append-only");
  expect(() => raw.run("UPDATE bo_history_releases SET id=id")).toThrow("append-only");
  raw.close();
});

test("a new plain record is released at its insert, or ahead of it by its first file: no signed entry, versions only", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.model("local");
  const fileOf = (recordId: string, name: string) => BackOfficeFileSchema.parse({ id: randomUUID(), recordId, fieldId: "attachments", name, contentType: "application/pdf", size: 3, sha256: "a".repeat(64) });
  const signed = actions(store, "local").length;
  // The files go first: given the record's type, a plain one's leave the signed history ahead of it.
  const id = randomUUID(), file = fileOf(id, "Synthetic-ahead.pdf");
  store.prepareFileManifest("local", owner, file, "tasks");
  store.prepareFileManifest("local", owner, fileOf(id, "Synthetic-ahead-2.pdf"), "tasks");
  store.saveRecord("local", owner, { id, create: true, objectId: "tasks", revision: 0, values: { name: "Synthetic" } });
  expect(actions(store, "local").slice(signed)).toEqual([]);
  expect(store.versions("local", id)).toHaveLength(1);
  expect(store.db.get("SELECT 1 FROM bo_record_index WHERE record_id=?", [id])).toBeTruthy();
  expect(store.eraseRefusal("local", owner, store.raw("local", id) as BackOfficeRecord, false)).toBeNull();
  // A signed type's file ahead is signed as before (the capture test above), and a signed record never comes under a released id.
  const person = randomUUID();
  store.prepareFileManifest("local", owner, fileOf(person, "Synthetic-signed.pdf"), "people");
  expect(actions(store, "local").slice(signed)).toEqual([expect.stringMatching(/^file:.*:file\.prepare$/)]);
  expect(() => store.saveRecord("local", owner, { id, objectId: "people", revision: 0, values: { name: "Synthetic" } })).toThrow();
  const other = randomUUID();
  store.prepareFileManifest("local", owner, fileOf(other, "Synthetic-other.pdf"), "tasks");
  expect(() => store.saveRecord("local", owner, { id: other, create: true, objectId: "people", revision: 0, values: { name: "Synthetic" } })).toThrow("A record cannot change its history mode.");
  // A caller that does not know the type: the file is signed, then leaves with the record by its entry; the record is not erased.
  const late = randomUUID(), untyped = fileOf(late, "Synthetic-untyped.pdf");
  store.prepareFileManifest("local", owner, untyped);
  store.saveRecord("local", owner, { id: late, create: true, objectId: "tasks", revision: 0, values: { name: "Synthetic" } });
  expect(actions(store, "local").slice(signed + 1)).toEqual([`file:${untyped.id}:file.prepare`, `file:${untyped.id}:history.release`]);
  expect(store.eraseRefusal("local", owner, store.raw("local", late) as BackOfficeRecord, false)?.code).toBe("back_office_erase_signed");
  // A file whose record never comes: its row and its release row stay; nothing signed names it.
  expect(JSON.stringify(store.journal.evidence("local").entries.map(entry => entry.payload))).not.toMatch(/Synthetic-ahead|Synthetic-other/);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a release ahead written by hand does not hide signed content", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.model("local");
  const forge = (id: string, bypass = false) => {
    const guard = String(store.db.get("SELECT sql FROM sqlite_master WHERE name='bo_history_releases_guard_INSERT'")?.sql);
    if (bypass) store.db.exec("DROP TRIGGER bo_history_releases_guard_INSERT");
    store.db.run("INSERT INTO bo_journal_context VALUES(1,'{}','forged')");
    try { store.db.run("INSERT INTO bo_history_releases(scope,id,ahead,object_id) VALUES('local',?,1,'tasks')", [id]); } finally {
      store.db.run("DELETE FROM bo_journal_context");
      if (bypass) store.db.exec(guard);
    }
  };
  // For a signed type's record yet to come: its insert aborts.
  const coming = randomUUID();
  forge(coming);
  expect(() => store.saveRecord("local", owner, { id: coming, create: true, objectId: "people", revision: 0, values: { name: "Synthetic" } })).toThrow("A record cannot change its history mode.");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  // For an id whose file is signed: refused, and past the guard the next check finds it.
  const id = randomUUID();
  store.prepareFileManifest("local", owner, BackOfficeFileSchema.parse({ id: randomUUID(), recordId: id, fieldId: "attachments", name: "Synthetic.pdf", contentType: "application/pdf", size: 3, sha256: "a".repeat(64) }));
  expect(() => forge(id)).toThrow("Only a record not here yet is released ahead of it");
  forge(id, true);
  expect(() => store.checkIntegrity()).toThrow(/differs? from/);
});

test("erase in this computer's directory leaves a tombstone, one signed entry without content and only its version", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const task = store.saveRecord("local", owner, { objectId: "tasks", revision: 0, values: { name: "Synthetic secret", description: "Do not keep" } });
  store.saveRecord("local", owner, { id: task.id, objectId: "tasks", revision: task.revision, values: { name: "Synthetic secret, later" } });
  const person = store.saveRecord("local", owner, { objectId: "people", revision: 0, values: { name: "Synthetic person" } });
  expect(store.eraseRefusal("local", owner, person, false)?.message).toBe("Only a private record without signed history can be erased.");
  expect(store.eraseRefusal("local", owner, task, false)).toBeNull();
  expect(store.eraseRefusal("local", { ...owner, userId: "someone" }, task, false)?.status).toBe(403);
  const erased = store.erase("local", owner, task.id);
  expect(store.eraseRefusal("local", owner, store.raw("local", task.id) ?? task, false)?.message).toBe(BACK_OFFICE_ERASED);
  expect(erased).toMatchObject({ values: { name: "Erased" }, revision: task.revision + 2 });
  expect(erased.archivedAt).toBeTruthy();
  expect(store.versions("local", task.id).map(version => version.data)).toEqual([JSON.parse(String(store.db.get("SELECT data FROM bo_records WHERE id=?", [task.id])?.data))]);
  const erase = store.journal.evidence("local").entries.find(entry => entry.payload.entityId === `erase:${task.id}`);
  expect(erase?.payload).toMatchObject({ entityType: "directory", action: "record.erase", before: null, after: { by: expect.any(String) } });
  expect(JSON.stringify(store.journal.evidence("local").entries.map(entry => entry.payload))).not.toContain("Synthetic secret");
  expect(localBackOfficeHistoryPage(store, "local", owner, { type: "record", id: task.id }).items.map(item => item.source)).toEqual(["versions"]);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

const firmActor: BackOfficeActor = { userId: "lawyer", model: false, edit: true, finance: false };
const snapshot = (model: BackOfficeModel, records: BackOfficeRecord[], cursor: number, conflicts: BackOfficeSnapshot["conflicts"] = []): BackOfficeSnapshot =>
  ({ protocol: 1, model, records, views: [], cursor, accepted: [], conflicts });

test("erase in a firm's directory: the firm's tombstone, nothing shredded, an erased change never sent nor signed, a tombstone that arrives is erased here", async () => {
  const storage = memoryBackOfficeAuditStorage();
  const store = new BackOfficeStore(await openSqlite(":memory:"), storage);
  stores.push(store);
  const model = defaultBackOfficeModel(10);
  const task = BackOfficeRecordSchema.parse({ id: randomUUID(), objectId: "tasks", values: { name: "Synthetic firm task" }, revision: 1, schemaRevision: model.revision,
    ownerId: "lawyer", access: "members", members: [], archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  store.receive("firm", snapshot(model, [task], 1), firmActor);
  expect(store.journal.holdsContent("firm", task.id)).toBe(false);
  const stream = String(store.db.get("SELECT stream_id FROM bo_journal_active WHERE scope='firm'")?.stream_id);

  // A queued change the firm refuses as erased goes, and never again; the item is erased here by the erase's own routine. Of a released record it was never signed.
  const edited = BackOfficeRecordSchema.parse({ ...task, id: randomUUID(), values: { name: "Synthetic edited" } });
  store.receive("firm", snapshot(model, [task, edited], 2), firmActor);
  store.saveRecord("firm", firmActor, { id: edited.id, objectId: "tasks", revision: 1, values: { name: "Synthetic, mine" } });
  const [queued] = store.pending("firm", 100, firmActor);
  store.receive("firm", snapshot(model, [task, edited], 3, [{ id: queued.change.id, message: BACK_OFFICE_ERASED }]), firmActor);
  expect(store.pending("firm", 100, firmActor)).toEqual([]);
  expect(store.isErased("firm", edited.id)).toBe(true);
  expect(store.raw("firm", edited.id)?.values.name).toBe("Erased");
  // Asked again, Erase answers the same each time, as for a tombstone that arrived; it is no longer offered.
  for (const _ of [1, 2]) {
    expect(store.eraseRefusal("firm", firmActor, store.raw("firm", edited.id) ?? edited, false)).toMatchObject({ status: 409, code: "back_office_erased" });
    expect(() => store.erase("firm", firmActor, edited.id)).toThrow("This item was erased.");
  }
  expect(JSON.stringify(store.journal.evidence("firm").entries.map(entry => entry.payload))).not.toContain("Synthetic, mine");

  const at = new Date().toISOString();
  const tombstone = { ...task, values: { name: "Erased" }, revision: 2, updatedAt: at, archivedAt: at, erased: true };
  // Only the tombstone of this record is taken.
  for (const answer of [{ ...tombstone, values: { name: "Erased", description: "Synthetic firm task" } }, { ...tombstone, id: randomUUID() }, { ...tombstone, archivedAt: null }, { record: tombstone }])
    expect(() => store.erase("firm", firmActor, task.id, answer)).toThrow("The firm's server answered with another record.");
  expect(store.raw("firm", task.id)?.values.name).toBe("Synthetic firm task");
  expect(store.erase("firm", firmActor, task.id, tombstone)).toMatchObject({ values: { name: "Erased" }, revision: 2 });
  expect(storage.key(stream)).not.toBeNull();
  expect(store.db.get("SELECT stream_id FROM bo_journal_active WHERE scope='firm'")?.stream_id).toBe(stream);
  expect(JSON.stringify(store.journal.evidence("firm").entries.map(entry => entry.payload))).not.toContain("Synthetic firm task");
  expect(store.versions("firm", task.id).map(version => version.data)).toMatchObject([{ values: { name: "Erased" } }]);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  expect(store.eraseRefusal("firm", firmActor, store.raw("firm", task.id) ?? task, false)?.message).toBe(BACK_OFFICE_ERASED);

  // Erased on another computer: its tombstone arrives, and this computer keeps nothing else of it.
  const other = BackOfficeRecordSchema.parse({ ...task, id: randomUUID(), values: { name: "Synthetic other", description: "Synthetic text" } });
  store.receive("firm", snapshot(model, [store.raw("firm", task.id) ?? task, other], 4), firmActor);
  store.saveRecord("firm", firmActor, { id: other.id, objectId: "tasks", revision: 1, values: { name: "Synthetic other, mine" } });
  const gone = BackOfficeRecordSchema.parse({ ...other, values: { name: "Erased" }, revision: 2, updatedAt: at, archivedAt: at, erased: true });
  store.receive("firm", snapshot(model, [store.raw("firm", task.id) ?? task, gone], 5), firmActor);
  expect(store.isErased("firm", other.id)).toBe(true);
  expect(store.raw("firm", other.id)?.values).toEqual({ name: "Erased" });
  expect(store.pending("firm", 100, firmActor)).toEqual([]);
  expect(JSON.stringify(store.versions("firm", other.id))).not.toContain("Synthetic");
  // And stays so: the firm's copy with content again is not taken.
  store.receive("firm", snapshot(model, [store.raw("firm", task.id) ?? task, { ...other, revision: 3 }], 6), firmActor);
  expect(store.raw("firm", other.id)?.values).toEqual({ name: "Erased" });
  // An archived task merely named so is not a tombstone: only the firm's mark says erased.
  const { erased: _erased, ...unmarked } = gone;
  expect(store.eraseRefusal("firm", firmActor, { ...unmarked, id: randomUUID() }, false)?.code).not.toBe("back_office_erased");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});
