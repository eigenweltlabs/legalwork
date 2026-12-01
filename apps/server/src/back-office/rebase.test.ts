import { afterEach, expect, test } from "bun:test";
import { openSqlite } from "../runtime-db.js";
import { BACK_OFFICE_REBASE_NOTICE, BackOfficeStore } from "./store.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BackOfficeModelSchema, BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSnapshot } from "./schema.js";

const admin: BackOfficeActor = { userId: "admin", model: true, edit: true, finance: true };
const editor: BackOfficeActor = { userId: "lawyer", model: false, edit: true, finance: false };
const reader: BackOfficeActor = { userId: "reader", model: false, edit: false, finance: false };
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const plain = defaultBackOfficeModel();
const custom: BackOfficeModel = BackOfficeModelSchema.parse({
  ...plain,
  revision: plain.revision + 1,
  objects: plain.objects.map(object => object.id === "companies"
    ? { ...object, fields: [...object.fields, { id: "clientRef", label: "Client reference", type: "text" }] }
    : object),
});
const snapshot = (records: BackOfficeRecord[], cursor: number, model = plain, accepted: string[] = []): BackOfficeSnapshot =>
  ({ protocol: 1, model, records, views: [], cursor, accepted, conflicts: [] });

async function firm(actor: BackOfficeActor, model = plain) {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive("firm", snapshot([], 10, model), actor);
  const record = (name: string, values: BackOfficeRecord["values"] = {}): BackOfficeRecord => BackOfficeRecordSchema.parse({
    id: crypto.randomUUID(), objectId: "companies", values: { name, ...values }, revision: 3, schemaRevision: model.revision,
    ownerId: "colleague", access: "org", members: [], archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  });
  return { store, record };
}
const queued = (store: BackOfficeStore) => store.pending("firm").map(entry => ({ kind: entry.change.kind, base: entry.change.baseRevision, id: (entry.change.data as { id?: string }).id }));

test("a new, empty firm server: nothing it lacks is deleted here, and it is put back", async () => {
  const { store, record } = await firm(editor);
  const kept = record("Client A"), there = record("Client B");
  store.receive("firm", snapshot([kept, there], 50), editor);

  // The new server knows only one of them, at a cursor before this computer's.
  expect(store.isBehind("firm", 2, false)).toBe(true);
  expect(store.isBehind("firm", 2, true)).toBe(false);
  store.startRebase("firm");
  store.receive("firm", snapshot([there], 2), editor);
  expect(store.raw("firm", kept.id)?.values.name).toBe("Client A");
  expect(queued(store)).toEqual([{ kind: "record", base: 0, id: kept.id }]);
  expect(store.syncState("firm", editor).error).toBe(BACK_OFFICE_REBASE_NOTICE);

  // The record is put back (here or by a colleague): the rebase is over, and a whole listing deletes again.
  store.receive("firm", snapshot([kept, there], 4, plain, [store.pending("firm")[0].change.id]), editor);
  expect(store.pending("firm")).toEqual([]);
  expect(store.rebaseState("firm")).toBeNull();
  expect(store.syncState("firm", editor).error).toBeNull();
  store.receive("firm", snapshot([kept], 6), editor);
  expect(store.raw("firm", there.id)).toBeNull();
});

test("another dataset is read whole even when its cursor is ahead, and keeps what it lacks", async () => {
  const { store, record } = await firm(editor);
  const kept = record("Client A");
  store.receive("firm", snapshot([kept], 50), editor);
  store.startRebase("firm");
  // Colleagues already wrote a lot to the new server: its cursor passed this computer's.
  store.receive("firm", snapshot([], 80), editor);
  expect(store.raw("firm", kept.id)).not.toBeNull();
  expect(queued(store)).toEqual([{ kind: "record", base: 0, id: kept.id }]);
});

test("a member who may not edit keeps the records the server lacks without sending them", async () => {
  const { store, record } = await firm(reader);
  const kept = record("Client A");
  store.receive("firm", snapshot([kept], 50), reader);
  store.startRebase("firm");
  store.receive("firm", snapshot([], 1), reader);
  store.receive("firm", snapshot([], 3), reader);
  expect(store.raw("firm", kept.id)).not.toBeNull();
  expect(store.pending("firm")).toEqual([]);
  expect(store.syncState("firm", reader).error).toBe(BACK_OFFICE_REBASE_NOTICE);
});

test("unsent edits go back with the kept record instead of failing against it", async () => {
  const { store, record } = await firm(editor);
  const kept = record("Client A");
  store.receive("firm", snapshot([kept], 50), editor);
  store.saveRecord("firm", editor, { ...store.raw("firm", kept.id)!, values: { name: "Client A renamed" } });
  expect(queued(store)).toEqual([{ kind: "record", base: 3, id: kept.id }]);
  store.startRebase("firm");
  store.receive("firm", snapshot([], 1), editor);
  expect(queued(store)).toEqual([{ kind: "record", base: 0, id: kept.id }]);
  expect(BackOfficeRecordSchema.parse(store.pending("firm")[0].change.data).values.name).toBe("Client A renamed");
});

test("a model admin puts the firm model back first, then the records that need it", async () => {
  const { store, record } = await firm(admin, custom);
  const kept = record("Client A", { clientRef: "K-17" });
  store.receive("firm", snapshot([kept], 50, custom), admin);

  // The new server has the plain model: this computer keeps the firm's, sends it, and holds the record back.
  store.startRebase("firm");
  store.receive("firm", snapshot([], 1, plain), admin);
  expect(store.model("firm").objects.find(object => object.id === "companies")?.fields.some(field => field.id === "clientRef")).toBe(true);
  expect(queued(store)).toEqual([{ kind: "model", base: plain.revision, id: undefined }]);
  expect(store.raw("firm", kept.id)?.values.clientRef).toBe("K-17");

  // The server took the model: now the record goes.
  const restored = { ...custom, revision: plain.revision + 1 };
  store.receive("firm", snapshot([], 2, restored, [store.pending("firm")[0].change.id]), admin);
  expect(queued(store)).toEqual([{ kind: "record", base: 0, id: kept.id }]);
  expect(store.rebaseState("firm")?.model).toBeUndefined();
});

test("a server restored to an older backup gets this computer's newer versions back", async () => {
  const { store, record } = await firm(editor);
  const older = record("Client A");
  store.receive("firm", snapshot([{ ...older, revision: 5, values: { name: "Client A, renamed later" } }], 50), editor);
  store.startRebase("firm");
  store.receive("firm", snapshot([older], 30), editor);
  expect(store.raw("firm", older.id)?.values.name).toBe("Client A, renamed later");
  expect(queued(store)).toEqual([{ kind: "record", base: 3, id: older.id }]);
});
