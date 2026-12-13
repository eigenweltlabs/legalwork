import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqlite } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { openBackOfficeAuditStorage } from "./audit-storage.js";
import { localBackOfficeHistoryExport } from "./history.js";
import {
  BackOfficeRecordSchema, defaultBackOfficeModel,
  type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSnapshot,
} from "./schema.js";

// Queued changes (bo_outbox) of a plain type in a firm's directory (docs/back-office.md, "History"): never signed,
// or released with their record by its signed release entry.
const actor: BackOfficeActor = { userId: "lawyer", model: true, edit: true, finance: false };
const stores: BackOfficeStore[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true });
});

const ten = defaultBackOfficeModel(10);
/** Tasks signed: a firm whose model is from before tasks had plain history. */
const nine: BackOfficeModel = { ...ten, templateVersion: 9 };
const snapshot = (model: BackOfficeModel, records: BackOfficeRecord[], cursor: number, answer: Partial<Pick<BackOfficeSnapshot, "accepted" | "conflicts">> = {}): BackOfficeSnapshot =>
  ({ protocol: 1, model, records, views: [], cursor, accepted: [], conflicts: [], ...answer });
const firmRecord = (objectId: string, values: BackOfficeRecord["values"], model: BackOfficeModel, id: string = randomUUID()) => BackOfficeRecordSchema.parse({
  id, objectId, values, revision: 1, schemaRevision: model.revision, ownerId: "lawyer", access: "members", members: [],
  archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });

/** A firm's directory in a database file: `reopen` verifies the whole signed history from its root. */
async function firm(model: BackOfficeModel, records: BackOfficeRecord[] = []) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-history-proposals-"));
  directories.push(root);
  let first = true;
  const open = async () => {
    const store = new BackOfficeStore(await openSqlite(join(root, "runtime.sqlite")), await openBackOfficeAuditStorage(join(root, "audit"), !first));
    first = false;
    stores.push(store);
    return store;
  };
  let store = await open();
  store.receive("firm", snapshot(model, records, 1), actor);
  return {
    get store() { return store; },
    reopen: async () => {
      store.close();
      stores.splice(stores.indexOf(store), 1);
      store = await open();
      expect(store.checkIntegrity().locallyVerified).toBe(true);
      return store;
    },
  };
}
const actions = (store: BackOfficeStore) => store.journal.evidence("firm").entries.map(entry => `${entry.payload.entityType}:${entry.payload.entityId}:${entry.payload.action}`);
const signedText = (store: BackOfficeStore) => JSON.stringify(store.journal.evidence("firm").entries.map(entry => entry.payload));
const queued = (store: BackOfficeStore) => store.pending("firm", 100, actor).map(entry => entry.change.id);
const released = (store: BackOfficeStore) => store.db.all("SELECT id FROM bo_outbox_releases ORDER BY seq").map(row => String(row.id));
const edit = (store: BackOfficeStore, id: string, values: BackOfficeRecord["values"]) =>
  store.saveRecord("firm", actor, { id, objectId: store.raw("firm", id)?.objectId, revision: store.raw("firm", id)?.revision, values });

test("a queued change of a plain item is never signed; a signed type's and a model's are signed as before", async () => {
  const task = firmRecord("tasks", { name: "Synthetic task" }, ten), person = firmRecord("people", { name: "Synthetic person" }, ten);
  const { store, reopen } = await firm(ten, [task, person]);
  const before = actions(store).length;
  edit(store, task.id, { name: "Synthetic task, mine" });
  const made = store.saveRecord("firm", actor, { objectId: "tasks", revision: 0, values: { name: "Synthetic new task" } });
  // A change queued for a task this computer does not hold yet: plain by the model now.
  const ahead = String(store.transaction(() => store.enqueue("firm", actor, "record", 0, firmRecord("tasks", { name: "Synthetic ahead" }, ten), ["name"])));
  edit(store, person.id, { name: "Synthetic person, mine" });
  const model = String(store.transaction(() => store.enqueue("firm", actor, "model", ten.revision, ten)));
  const plain = queued(store).slice(0, 3);
  expect(released(store)).toEqual(plain);
  expect(ahead).toBe(plain[2]);
  expect(actions(store).slice(before)).toEqual([`record:${person.id}:record.update`, `proposal:${queued(store)[3]}:record.write`, `proposal:${model}:proposal.create`]);
  expect(signedText(store)).not.toMatch(/Synthetic task, mine|Synthetic new task|Synthetic ahead/);
  expect(signedText(store)).toContain("Synthetic person, mine");
  // Nothing signed holds it (the firm decides on the rest: sharing).
  expect(store.eraseRefusal("firm", actor, store.raw("firm", made.id)!, false)?.code).not.toBe("back_office_erase_signed");
  await reopen();
});

test("a change signed before the update leaves with its record by one signed entry, and keeps it from being erased", async () => {
  const task = firmRecord("tasks", { name: "Synthetic task", description: "Synthetic text" }, nine);
  const { store, reopen } = await firm(nine, [task]);
  edit(store, task.id, { name: "Synthetic signed change" });
  edit(store, task.id, { name: "Synthetic signed change, again" });
  const signed = queued(store);
  expect(signed.length).toBeGreaterThan(0);
  expect(signedText(store)).toContain("Synthetic signed change, again");
  expect(store.checkIntegrity().locallyVerified).toBe(true);

  // The update: the firm's model rises. The record's next write releases it and its waiting changes, each by one entry.
  store.receive("firm", snapshot(ten, [task], 2), actor);
  const before = actions(store).length;
  edit(store, task.id, { name: "Synthetic plain change" });
  expect(actions(store).slice(before)).toEqual([`record:${task.id}:history.release`, ...signed.map(id => `proposal:${id}:history.release`)]);
  expect(released(store)).toEqual(queued(store));
  expect(signedText(store)).not.toContain("Synthetic plain change");
  expect(store.checkIntegrity().locallyVerified).toBe(true);

  // Its content stays signed: erase is refused, and nothing changes.
  const entries = actions(store).length, record = store.raw("firm", task.id), waiting = queued(store);
  expect(store.eraseRefusal("firm", actor, record!, false)?.code).toBe("back_office_erase_signed");
  const at = new Date().toISOString();
  expect(() => store.erase("firm", actor, task.id, { ...task, values: { name: "Erased" }, revision: 2, updatedAt: at, archivedAt: at })).toThrow("Only a private record without signed history can be erased.");
  expect([actions(store).length, store.raw("firm", task.id), queued(store)]).toEqual([entries, record, waiting]);

  // The flush: the firm takes them. A released change goes without an entry.
  store.receive("firm", snapshot(ten, [{ ...task, revision: 3, values: { name: "Synthetic plain change" } }], 3, { accepted: waiting }), actor);
  expect(queued(store)).toEqual([]);
  expect(actions(store).filter(action => waiting.some(id => action.startsWith(`proposal:${id}:`)) && !/:(history\.release|baseline\.\w+)$/.test(action))).toEqual([]);
  await reopen();
});

test("a conflict that rewrites or drops a queued change keeps each on its side", async () => {
  const signedTask = firmRecord("tasks", { name: "Synthetic one", description: "Synthetic text" }, nine);
  const { store, reopen } = await firm(nine, [signedTask]);
  edit(store, signedTask.id, { name: "Synthetic one, mine" });
  const [signed] = queued(store);
  // The firm changed another field meanwhile: the change is rewritten on its revision, signed (its type is signed here).
  store.receive("firm", snapshot(nine, [{ ...signedTask, revision: 2, values: { ...signedTask.values, description: "Synthetic firm text" } }], 2,
    { conflicts: [{ id: signed, message: "The record changed on another device." }] }), actor);
  expect(queued(store)).toEqual([signed]);
  expect(actions(store).filter(action => action.startsWith(`proposal:${signed}:`)).length).toBe(2);
  expect(store.checkIntegrity().locallyVerified).toBe(true);

  // Plain from now: rewritten and dropped without an entry.
  store.receive("firm", snapshot(ten, [{ ...signedTask, revision: 2, values: { ...signedTask.values, description: "Synthetic firm text" } }], 3), actor);
  edit(store, signedTask.id, { name: "Synthetic one, plain" });
  const plainTask = firmRecord("tasks", { name: "Synthetic two", description: "Synthetic text" }, ten);
  store.receive("firm", snapshot(ten, [store.raw("firm", signedTask.id)!, plainTask], 4), actor);
  edit(store, plainTask.id, { name: "Synthetic two, mine" });
  const entries = actions(store).length;
  const waiting = queued(store);
  store.receive("firm", snapshot(ten, [store.raw("firm", signedTask.id)!, { ...plainTask, revision: 2, values: { name: "Synthetic two, mine", description: "Synthetic firm text" } }], 5,
    { conflicts: waiting.map(id => ({ id, message: "The record changed on another device." })) }), actor);
  expect(actions(store).length).toBe(entries);
  expect(signedText(store)).not.toMatch(/Synthetic one, plain|Synthetic two, mine/);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  await reopen();
});

test("a rebase puts a plain item back without signing it", async () => {
  const task = firmRecord("tasks", { name: "Synthetic kept" }, ten);
  const { store, reopen } = await firm(ten, [task]);
  store.receive("firm", snapshot(ten, [task], 50), actor);
  edit(store, task.id, { name: "Synthetic kept, mine" });
  const before = actions(store).length;
  store.startRebase("firm");
  store.receive("firm", snapshot(ten, [], 2), actor);
  expect(store.pending("firm", 100, actor).map(entry => entry.change.kind)).toContain("record");
  expect(actions(store).slice(before).filter(action => action.startsWith("proposal:"))).toEqual([]);
  expect(signedText(store)).not.toContain("Synthetic kept, mine");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  await reopen();
});

test("a directory read again, a model that comes back older and a change whose record never comes stay verifiable", async () => {
  const task = firmRecord("tasks", { name: "Synthetic task" }, ten);
  const { store, reopen } = await firm(ten, [task]);
  edit(store, task.id, { name: "Synthetic waiting" });
  // Read again from the start: the record goes and comes back; its change stays plain.
  store.transaction(() => store.db.run("DELETE FROM bo_records WHERE scope='firm' AND id=?", [task.id]), { action: "directory.reset" });
  store.receive("firm", snapshot(ten, [{ ...task, revision: 2 }], 2), actor);
  expect(store.checkIntegrity().locallyVerified).toBe(true);

  // The firm's model comes back older while changes wait: the released record's stay plain, a change for a task not here yet is signed.
  store.receive("firm", snapshot(nine, [store.raw("firm", task.id)!], 3), actor);
  edit(store, task.id, { name: "Synthetic under the older model" });
  const coming = firmRecord("tasks", { name: "Synthetic coming" }, nine), never = firmRecord("tasks", { name: "Synthetic never" }, nine);
  const signed = String(store.transaction(() => store.enqueue("firm", actor, "record", 0, coming, ["name"])));
  const orphan = String(store.transaction(() => store.enqueue("firm", actor, "record", 0, never, ["name"])));
  expect(signedText(store)).not.toMatch(/Synthetic waiting|Synthetic under the older model/);
  expect(signedText(store)).toContain("Synthetic coming");
  expect(store.checkIntegrity().locallyVerified).toBe(true);

  // The model rises again and the task arrives: released at its insert, its signed change with it (by its release
  // entry, in the history this model change retires).
  store.receive("firm", snapshot(ten, [store.raw("firm", task.id)!, { ...coming, schemaRevision: ten.revision }], 4), actor);
  expect(released(store)).toContain(signed);
  expect(actions(store).filter(action => action.startsWith("proposal:"))).toEqual([`proposal:${orphan}:baseline.proposal`]);
  // The record that never comes: its signed change goes as any (signed deletion).
  store.discardQueued("firm", orphan, actor);
  expect(actions(store).at(-1)).toStartWith(`proposal:${orphan}:`);
  expect(queued(store)).not.toContain(orphan);
  await reopen();
});

test("a release row of a signed type's change written by hand is found", async () => {
  const person = firmRecord("people", { name: "Synthetic person" }, ten);
  const { store } = await firm(ten, [person]);
  edit(store, person.id, { name: "Synthetic person, mine" });
  const [change] = queued(store);
  const forge = () => {
    store.db.run("INSERT INTO bo_journal_context VALUES(1,'{}','forged')");
    try { store.db.run("INSERT INTO bo_outbox_releases(scope,id,object_id) VALUES('firm',?,'people')", [change]); } finally { store.db.run("DELETE FROM bo_journal_context"); }
  };
  expect(() => store.db.run("INSERT INTO bo_outbox_releases(scope,id,object_id) VALUES('firm',?,'people')", [change])).toThrow("audited transaction");
  expect(() => forge()).toThrow("Only a queued change of a record without signed history leaves it");
  // Past the guard (dropped and put back word for word): the projection lacks a signed change.
  const guard = String(store.db.get("SELECT sql FROM sqlite_master WHERE name='bo_outbox_releases_guard_INSERT'")?.sql);
  store.db.exec("DROP TRIGGER bo_outbox_releases_guard_INSERT");
  forge();
  store.db.exec(guard);
  expect(() => store.checkIntegrity()).toThrow(/differs? from/);
});

test("a tombstone that arrives for an item whose content this computer signed is applied; what is signed stays", async () => {
  const task = firmRecord("tasks", { name: "Synthetic signed here" }, nine);
  const { store, reopen } = await firm(nine, [task]);
  edit(store, task.id, { name: "Synthetic signed change" });
  store.receive("firm", snapshot(ten, [task], 2), actor);
  const at = new Date().toISOString();
  store.receive("firm", snapshot(ten, [{ ...task, values: { name: "Erased" }, revision: 2, updatedAt: at, archivedAt: at, erased: true }], 3), actor);
  expect(store.isErased("firm", task.id)).toBe(true);
  expect(store.raw("firm", task.id)?.values).toEqual({ name: "Erased" });
  expect(queued(store)).toEqual([]);
  // The signed history keeps what it holds of it, here and in the export.
  expect(signedText(store)).toContain("Synthetic signed change");
  expect(JSON.stringify(localBackOfficeHistoryExport(store, "firm", actor, { type: "record", id: task.id }))).toContain("Synthetic signed change");
  await reopen();
});
