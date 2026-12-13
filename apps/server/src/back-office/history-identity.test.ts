import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqlite } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { openBackOfficeAuditStorage } from "./audit-storage.js";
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
  expect(() => store.receive("firm", snapshot(ten, [matter], 3), actor)).toThrow();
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
