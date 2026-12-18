import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqlite } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { memoryBackOfficeAuditStorage, openBackOfficeAuditStorage } from "./audit-storage.js";
import { localBackOfficeHistoryPage } from "./history.js";
import {
  BackOfficeFileSchema, BackOfficeRecordSchema, defaultBackOfficeModel,
  type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSnapshot,
} from "./schema.js";

// A release row belongs to one record of one type; a row says what its data says; only the firm marks a record erased
// (docs/back-office.md, "History", "Erase"). Each test failed before its fix.
const actor: BackOfficeActor = { userId: "lawyer", model: true, edit: true, finance: false };
const stores: BackOfficeStore[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true });
});
const ten = defaultBackOfficeModel(10);
const nine: BackOfficeModel = { ...ten, templateVersion: 9 };
const snapshot = (model: BackOfficeModel, records: BackOfficeRecord[], cursor: number): BackOfficeSnapshot =>
  ({ protocol: 1, model, records, views: [], cursor, accepted: [], conflicts: [] });
const firmRecord = (objectId: string, values: BackOfficeRecord["values"], model: BackOfficeModel, id: string = randomUUID()) => BackOfficeRecordSchema.parse({
  id, objectId, values, revision: 1, schemaRevision: model.revision, ownerId: "lawyer", access: "members", members: [],
  archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
async function firm(model: BackOfficeModel, records: BackOfficeRecord[] = []) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-history-identity-"));
  directories.push(root);
  let first = true;
  const open = async () => {
    const store = new BackOfficeStore(await openSqlite(join(root, "runtime.sqlite")), await openBackOfficeAuditStorage(join(root, "audit"), !first));
    first = false;
    stores.push(store);
    return store;
  };
  const store = await open();
  store.receive("firm", snapshot(model, records, 1), actor);
  return { store, open };
}
/** SQL written by hand in an audited transaction: past LegalWork's code, not past its guards. */
const byHand = (store: BackOfficeStore, write: () => void) => {
  store.db.run("INSERT INTO bo_journal_context VALUES(1,'{}','by-hand')");
  try { write(); } finally { store.db.run("DELETE FROM bo_journal_context"); }
};
const signedText = (store: BackOfficeStore) => JSON.stringify(store.journal.evidence("firm").entries.map(entry => entry.payload));

test("a signed record cannot take a released record's id", async () => {
  const task = firmRecord("tasks", { name: "Synthetic task" }, ten);
  const { store } = await firm(ten, [task]);
  const matter = firmRecord("matters", { name: "Synthetic matter" }, ten, task.id);
  expect(() => byHand(store, () => {
    store.db.run("DELETE FROM bo_records WHERE scope='firm' AND id=?", [task.id]);
    store.db.run("INSERT INTO bo_records VALUES('firm',?,'matters',?)", [task.id, JSON.stringify(matter)]);
  })).toThrow("A record cannot change its history mode.");
  // Nor through the store, after the firm dropped the task.
  store.receive("firm", snapshot(ten, [], 2), actor);
  store.receive("firm", snapshot(ten, [matter], 3), actor);
  expect(store.raw("firm", task.id)).toBeNull();
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a task whose file came first keeps syncing when the firm's model calls tasks signed", async () => {
  const { store } = await firm(ten);
  const id = randomUUID();
  store.prepareFileManifest("firm", actor, BackOfficeFileSchema.parse({ id: randomUUID(), recordId: id, fieldId: "attachments", name: "Synthetic.pdf", contentType: "application/pdf", size: 3, sha256: "a".repeat(64) }), "tasks");
  const task = firmRecord("tasks", { name: "Synthetic file first" }, ten, id);
  store.receive("firm", snapshot(ten, [task], 2), actor);
  store.receive("firm", snapshot(nine, [task], 3), actor);
  store.receive("firm", snapshot(nine, [{ ...task, revision: 2, values: { name: "Synthetic, later" } }], 4), actor);
  expect(store.raw("firm", id)?.values.name).toBe("Synthetic, later");
  expect(signedText(store)).not.toContain("Synthetic, later");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a row's type and id are its data's, for records, files and queued changes", async () => {
  const { store } = await firm(ten);
  const matter = firmRecord("matters", { name: "Synthetic matter" }, ten);
  expect(() => byHand(store, () => store.db.run("INSERT INTO bo_records VALUES('firm',?,'tasks',?)", [matter.id, JSON.stringify(matter)])))
    .toThrow("A row differs from its own data.");
  expect(() => byHand(store, () => store.db.run("INSERT INTO bo_records VALUES('firm',?,'matters',?)", [randomUUID(), JSON.stringify(matter)])))
    .toThrow("A row differs from its own data.");
  const file = BackOfficeFileSchema.parse({ id: randomUUID(), recordId: randomUUID(), fieldId: "attachments", name: "Synthetic.pdf", contentType: "application/pdf", size: 3, sha256: "a".repeat(64) });
  expect(() => byHand(store, () => store.db.run("INSERT INTO bo_files VALUES('firm',?,?)", [randomUUID(), JSON.stringify(file)]))).toThrow("A row differs from its own data.");
  expect(() => byHand(store, () => store.db.run("INSERT INTO bo_outbox(scope,id,data) VALUES('firm',?,?)", [randomUUID(), JSON.stringify({ id: randomUUID(), kind: "record", data: matter })])))
    .toThrow("A row differs from its own data.");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a queued change keeps its type", async () => {
  const { store, open } = await firm(ten);
  const op = String(store.transaction(() => store.enqueue("firm", actor, "record", 0, firmRecord("tasks", { name: "Synthetic ahead" }, ten), ["name"])));
  const row = BackOfficeRecordSchema.parse(JSON.parse(String(store.db.get("SELECT json_extract(data,'$.data') AS d FROM bo_outbox WHERE id=?", [op])?.d)));
  const forged = (objectId: string) => JSON.stringify({ ...JSON.parse(String(store.db.get("SELECT data FROM bo_outbox WHERE id=?", [op])?.data)), data: { ...row, objectId, values: { name: "Synthetic forged" } } });
  expect(() => byHand(store, () => store.db.run("UPDATE bo_outbox SET data=? WHERE id=?", [forged("matters"), op]))).toThrow("A queued change stays with its record.");
  // A change queued under a signed type for a released record is signed, not plain.
  const task = firmRecord("tasks", { name: "Synthetic task" }, ten);
  store.receive("firm", snapshot(ten, [task], 2), actor);
  const signed = String(store.transaction(() => store.enqueue("firm", actor, "record", 1, { ...task, objectId: "matters", values: { name: "Synthetic matter change" } }, ["name"])));
  expect(store.db.get("SELECT 1 FROM bo_outbox_releases WHERE id=?", [signed])).toBeFalsy();
  expect(signedText(store)).toContain("Synthetic matter change");
  store.close();
  stores.splice(stores.indexOf(store), 1);
  expect((await open()).checkIntegrity().locallyVerified).toBe(true);
});

test("only the firm's mark makes a record erased: an archived task named Erased is an ordinary one", async () => {
  const task = firmRecord("tasks", { name: "Erased" }, ten);
  const { store } = await firm(ten, [task]);
  const at = new Date().toISOString();
  store.receive("firm", snapshot(ten, [{ ...task, revision: 2, archivedAt: at, updatedAt: at }], 2), actor);
  expect(store.isErased("firm", task.id)).toBe(false);
  // The firm restores it: it comes back here.
  store.receive("firm", snapshot(ten, [{ ...task, revision: 3, archivedAt: null, values: { name: "Synthetic restored" } }], 3), actor);
  expect(store.raw("firm", task.id)).toMatchObject({ archivedAt: null, values: { name: "Synthetic restored" } });
  // Marked by the firm, whatever its shape: erased here, its content not kept.
  store.receive("firm", snapshot(ten, [{ ...task, revision: 4, archivedAt: at, values: { name: "Synthetic restored", description: "Synthetic text" }, erased: true }], 4), actor);
  expect(store.isErased("firm", task.id)).toBe(true);
  expect(store.raw("firm", task.id)?.values).toEqual({ name: "Erased" });
  // This computer never sends the mark.
  const other = firmRecord("tasks", { name: "Synthetic other" }, ten);
  store.receive("firm", snapshot(ten, [store.raw("firm", task.id)!, other], 5), actor);
  const op = String(store.transaction(() => store.enqueue("firm", actor, "record", 1, { ...other, erased: true }, ["name"])));
  expect(String(store.db.get("SELECT data FROM bo_outbox WHERE id=?", [op])?.data)).not.toContain("erased");
});

test("a record of another type under an id held here is skipped, and the rest of the firm's answer arrives", async () => {
  const task = firmRecord("tasks", { name: "Synthetic task" }, ten), person = firmRecord("people", { name: "Synthetic person" }, ten);
  const { store } = await firm(ten, [task, person]);
  const other = firmRecord("people", { name: "Synthetic newcomer" }, ten);
  const bad = [firmRecord("matters", { name: "Synthetic matter" }, ten, task.id), firmRecord("matters", { name: "Synthetic matter two" }, ten, person.id)];
  for (const cursor of [2, 3]) {
    store.receive("firm", snapshot(ten, [...bad.map(record => ({ ...record, revision: cursor })), { ...person, revision: cursor, values: { name: `Synthetic person ${cursor}` } }, other], cursor), actor);
    expect(store.raw("firm", person.id)?.values.name).toBe(`Synthetic person ${cursor}`);
  }
  expect(store.raw("firm", task.id)).toMatchObject({ objectId: "tasks", values: { name: "Synthetic task" } });
  expect(store.raw("firm", other.id)?.values.name).toBe("Synthetic newcomer");
  const state = store.syncState("firm");
  expect(state.cursor).toBe(3);
  expect(state.error).toContain(task.id);
  expect(state.error).toContain(person.id);
  expect(signedText(store)).not.toContain("Synthetic matter");
  // The firm sends it right again: the round is quiet.
  store.receive("firm", snapshot(ten, [task, { ...person, revision: 3, values: { name: "Synthetic person 3" } }, other], 4), actor);
  expect(store.syncState("firm").error).toBeNull();
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a firm's mark on a record not taken as erased is not kept", async () => {
  const matter = firmRecord("matters", { name: "Synthetic matter" }, ten);
  const { store } = await firm(ten, [matter]);
  store.receive("firm", snapshot(ten, [{ ...matter, revision: 2, values: { name: "Synthetic matter, later" }, erased: true }], 2), actor);
  expect(store.isErased("firm", matter.id)).toBe(false);
  expect(store.raw("firm", matter.id)?.values.name).toBe("Synthetic matter, later");
  expect(String(store.db.get("SELECT data FROM bo_records WHERE id=?", [matter.id])?.data)).not.toContain("erased");
  expect(signedText(store)).not.toContain('"erased"');
  expect(store.eraseRefusal("firm", actor, store.raw("firm", matter.id)!, false)?.code).not.toBe("back_office_erased");
});

test("a template upgrade signs the model before the records it rewrites, and their entries read", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const five = defaultBackOfficeModel(5), person = { ...firmRecord("people", { name: "Synthetic person" }, five), access: "org" as const };
  // As a computer kept them at template 5: a person without "active".
  store.transaction(() => {
    store.db.run("INSERT INTO bo_models VALUES('local',?)", [JSON.stringify(five)]);
    store.db.run("INSERT INTO bo_records VALUES('local',?,'people',?)", [person.id, JSON.stringify(person)]);
  }, { actor, action: "test.seed" });
  const upgraded = store.model("local");
  expect(upgraded.revision).toBeGreaterThan(five.revision);
  const entries = store.journal.evidence("local").entries.map(entry => entry.payload);
  const model = entries.findIndex(entry => entry.entityType === "model" && historyRevision(entry.after) === upgraded.revision);
  const record = entries.findIndex(entry => entry.entityId === person.id && historyRevision(entry.after, "schemaRevision") === upgraded.revision);
  expect(model).toBeGreaterThan(-1);
  expect(model).toBeLessThan(record);
  const items = localBackOfficeHistoryPage(store, "local", { ...actor, model: true }, { type: "record", id: person.id }).items;
  expect(items.map(item => item.after && JSON.stringify(item.after).includes('"active":true'))).toEqual([true, false]);
});
test("a local chain that signed a record before the model revision it names reads completely", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const model = store.model("local"), next = { ...model, revision: model.revision + 1 };
  const person = { ...firmRecord("people", { name: "Synthetic person" }, next), access: "org" as const };
  // As LegalWork upgraded a template before: the record first, then the model it was written under.
  store.transaction(() => {
    store.db.run("INSERT INTO bo_records VALUES('local',?,'people',?)", [person.id, JSON.stringify(person)]);
    store.db.run("UPDATE bo_models SET data=? WHERE scope='local'", [JSON.stringify(next)]);
  }, { actor, action: "test.seed" });
  const items = localBackOfficeHistoryPage(store, "local", { ...actor, model: true }, { type: "record", id: person.id }).items;
  expect(items.map(item => item.after)).toEqual([expect.objectContaining({ id: person.id, values: { name: "Synthetic person" } })]);
});
const historyRevision = (value: unknown, key = "revision") =>
  value && typeof value === "object" && key in value ? Number(Reflect.get(value, key)) : null;
