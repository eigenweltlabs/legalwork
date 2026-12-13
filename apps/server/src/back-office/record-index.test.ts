import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { RECORD_INDEX_VERSION, rebuildRecordIndex } from "./record-index.js";
import { BackOfficeModelSchema, BackOfficeRecordSchema, backOfficeRecordContainer, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSnapshot } from "./schema.js";

const owner: BackOfficeActor = { userId: "owner", model: true, edit: true, finance: true };
const stores: BackOfficeStore[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function open(path = ":memory:", storage = memoryBackOfficeAuditStorage()) {
  const store = new BackOfficeStore(await openSqlite(path), storage);
  stores.push(store);
  return store;
}
const rows = (store: BackOfficeStore, scope: string) => ({
  index: store.db.all("SELECT record_id,object_id,owner_id,container,created_at,updated_at,archived_at FROM bo_record_index WHERE scope=? ORDER BY record_id", [scope]),
  relations: store.db.all("SELECT record_id,field_id,target_id FROM bo_record_relations WHERE scope=? ORDER BY record_id,field_id,target_id", [scope]),
  access: store.db.all("SELECT record_id,kind,principal_id,role FROM bo_record_access WHERE scope=? ORDER BY record_id,kind,principal_id", [scope]),
});
/** The index as every write left it equals the index rebuilt from the JSON alone. */
function fresh(store: BackOfficeStore, scope: string) {
  const kept = rows(store, scope);
  rebuildRecordIndex(store.db);
  expect(rows(store, scope)).toEqual(kept);
  return kept;
}
const links = (store: BackOfficeStore, scope: string, id: string) =>
  fresh(store, scope).relations.filter(row => row.record_id === id).map(row => `${row.field_id}:${row.target_id}`);
const access = (store: BackOfficeStore, scope: string, id: string) =>
  fresh(store, scope).access.filter(row => row.record_id === id).map(row => `${row.kind}:${row.principal_id}:${row.role}`);
const save = (store: BackOfficeStore, input: Record<string, unknown>) => store.saveRecord("local", owner, input);

test("local writes keep the index equal to a rebuild from the JSON", async () => {
  const store = await open();
  const a = save(store, { objectId: "clients", revision: 0, values: { name: "Client A" } });
  const b = save(store, { objectId: "clients", revision: 0, values: { name: "Client B" } });
  const lawyer = save(store, { objectId: "people", revision: 0, values: { name: "Lawyer" } });
  let matter = save(store, { objectId: "matters", revision: 0, values: { name: "Matter", clients: [a.id], leadLawyer: lawyer.id } });
  expect(links(store, "local", matter.id)).toEqual([`clients:${a.id}`, `leadLawyer:${lawyer.id}`].sort());
  expect(access(store, "local", matter.id)).toEqual(["firm:local:edit"]);
  const [indexed] = fresh(store, "local").index.filter(row => row.record_id === matter.id);
  expect(indexed).toEqual({ record_id: matter.id, object_id: "matters", owner_id: "owner", container: "core", created_at: matter.createdAt, updated_at: matter.updatedAt, archived_at: null });

  // One client, then two, then none; a single link cleared.
  matter = save(store, { id: matter.id, objectId: "matters", revision: matter.revision, values: { clients: [a.id, b.id] } });
  expect(links(store, "local", matter.id)).toEqual([`clients:${a.id}`, `clients:${b.id}`, `leadLawyer:${lawyer.id}`].sort());
  matter = save(store, { id: matter.id, objectId: "matters", revision: matter.revision, values: { clients: [], leadLawyer: null } });
  expect(links(store, "local", matter.id)).toEqual([]);

  // Sharing: members only, then a list of people.
  matter = save(store, { id: matter.id, objectId: "matters", revision: matter.revision, values: {}, access: "members", members: ["colleague", "partner"] });
  expect(access(store, "local", matter.id)).toEqual(["user:colleague:edit", "user:partner:edit"]);

  matter = save(store, { id: matter.id, objectId: "matters", revision: matter.revision, values: {}, archived: true });
  expect(fresh(store, "local").index.find(row => row.record_id === matter.id)?.archived_at).toBe(matter.archivedAt);
  matter = save(store, { id: matter.id, objectId: "matters", revision: matter.revision, values: {}, archived: false });
  expect(fresh(store, "local").index.find(row => row.record_id === matter.id)?.archived_at).toBeNull();
});

test("any audited write is indexed, and a failed one leaves the index as it was", async () => {
  const store = await open();
  const client = save(store, { objectId: "clients", revision: 0, values: { name: "Client" } });
  store.transaction(() => store.db.run(
    "UPDATE bo_records SET data=json_set(json_remove(data,'$.sharing'),'$.ownerId','someone','$.members',json('[\"x\"]'),'$.access','members') WHERE scope='local' AND id=?", [client.id]));
  expect(access(store, "local", client.id)).toEqual(["user:x:edit"]);
  expect(fresh(store, "local").index.find(row => row.record_id === client.id)?.owner_id).toBe("someone");

  const before = rows(store, "local");
  expect(() => store.transaction(() => {
    store.db.run("DELETE FROM bo_records WHERE scope='local' AND id=?", [client.id]);
    throw new Error("stop");
  })).toThrow("stop");
  expect(fresh(store, "local")).toEqual(before);
  store.transaction(() => store.db.run("DELETE FROM bo_records WHERE scope='local' AND id=?", [client.id]));
  expect(fresh(store, "local").index.some(row => row.record_id === client.id)).toBe(false);
});

test("a model change re-reads which fields are links", async () => {
  const store = await open();
  const client = save(store, { objectId: "clients", revision: 0, values: { name: "Client" } });
  const add = (model: BackOfficeModel, type: "relation" | "text") => BackOfficeModelSchema.parse({ ...model, objects: model.objects.map(object => object.id !== "matters" ? object
    : { ...object, fields: [...object.fields.filter(field => field.id !== "referrer"), { id: "referrer", label: "Referred by", type, target: "clients" }] }) });
  let model = store.saveModel("local", owner, add(store.model("local"), "relation"), store.model("local").revision);
  const matter = save(store, { objectId: "matters", revision: 0, values: { name: "Matter", referrer: client.id } });
  expect(links(store, "local", matter.id)).toEqual([`referrer:${client.id}`]);
  model = store.saveModel("local", owner, add(model, "text"), model.revision);
  expect(links(store, "local", matter.id)).toEqual([]);
  store.saveModel("local", owner, add(model, "relation"), model.revision);
  expect(links(store, "local", matter.id)).toEqual([`referrer:${client.id}`]);
});

const firmRecord = (model: BackOfficeModel, objectId: string, values: BackOfficeRecord["values"], extra: Partial<BackOfficeRecord> = {}) => BackOfficeRecordSchema.parse({
  id: crypto.randomUUID(), objectId, values, revision: 1, schemaRevision: model.revision, ownerId: "colleague", access: "org", members: [], archivedAt: null,
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), ...extra,
});
const snapshot = (model: BackOfficeModel, records: BackOfficeRecord[], cursor: number): BackOfficeSnapshot => ({ protocol: 1, model, records, views: [], cursor, accepted: [], conflicts: [] });

test("records and models applied from sync are indexed, and removed ones leave it", async () => {
  const store = await open();
  const plain = defaultBackOfficeModel();
  const client = firmRecord(plain, "clients", { name: "Client" });
  let matter = firmRecord(plain, "matters", { name: "Matter", clients: [client.id] });
  store.receive("firm", snapshot(plain, [client, matter], 1), owner);
  expect(links(store, "firm", matter.id)).toEqual([`clients:${client.id}`]);
  expect(access(store, "firm", matter.id)).toEqual(["firm:firm:edit"]);

  // Another owner and people list, from the firm.
  matter = { ...matter, revision: 2, ownerId: "partner", access: "members", members: ["owner"] };
  store.receive("firm", snapshot(plain, [client, matter], 2), owner);
  expect(access(store, "firm", matter.id)).toEqual(["user:owner:edit"]);
  expect(fresh(store, "firm").index.find(row => row.record_id === matter.id)?.owner_id).toBe("partner");

  // The firm's model no longer calls `clients` a relation.
  const retyped = BackOfficeModelSchema.parse({ ...plain, revision: plain.revision + 1, objects: plain.objects.map(object => object.id !== "matters" ? object
    : { ...object, fields: object.fields.filter(field => field.id !== "clients") }) });
  store.receive("firm", snapshot(retyped, [client, { ...matter, values: { name: "Matter" } }], 3), owner);
  expect(links(store, "firm", matter.id)).toEqual([]);

  store.receive("firm", snapshot(retyped, [client], 4), owner);
  expect(fresh(store, "firm").index.map(row => row.record_id)).toEqual([client.id]);
  expect(rows(store, "firm").access.map(row => row.record_id)).toEqual([client.id]);

  // A project's record is in its own container, as the firm's index has it; the rest in the core.
  const project = firmRecord(retyped, "projects", { name: "Project", matters: [] }, { id: crypto.randomUUID().toUpperCase() });
  store.receive("firm", snapshot(retyped, [client, project], 5), owner);
  expect(Object.fromEntries(fresh(store, "firm").index.map(row => [row.record_id, row.container])))
    .toEqual({ [client.id]: "core", [project.id]: backOfficeRecordContainer(project) });
  expect(backOfficeRecordContainer(project)).toBe(`project:${project.id.toLowerCase()}`);
});

test("a task is placed record by record: in its project's container, without one in the core", async () => {
  const store = await open();
  const model = defaultBackOfficeModel(10);
  const project = firmRecord(model, "projects", { name: "Project" });
  const loose = firmRecord(model, "tasks", { name: "Loose" });
  let placed = firmRecord(model, "tasks", { name: "Placed", project: project.id.toUpperCase() });
  store.receive("firm", snapshot(model, [project, loose, placed], 1), owner);
  const containers = () => Object.fromEntries(fresh(store, "firm").index.map(row => [row.record_id, row.container]));
  expect(containers()).toEqual({ [project.id]: `project:${project.id}`, [loose.id]: "core", [placed.id]: `project:${project.id}` });

  // Taken out of its project, it moves to the core.
  placed = { ...placed, revision: 2, values: { name: "Placed" } };
  store.receive("firm", snapshot(model, [project, loose, placed], 2), owner);
  expect(containers()[placed.id]).toBe("core");
});

test("a store from before the index is indexed when it opens", async () => {
  const folder = mkdtempSync(join(tmpdir(), "bo-index-"));
  folders.push(folder);
  const path = join(folder, "runtime.sqlite"), storage = memoryBackOfficeAuditStorage();
  const store = await open(path, storage);
  const client = save(store, { objectId: "clients", revision: 0, values: { name: "Client" } });
  const matter = save(store, { objectId: "matters", revision: 0, values: { name: "Matter", clients: [client.id] } });
  const expected = rows(store, "local");
  store.db.exec("DROP TABLE bo_record_index; DROP TABLE bo_record_relations; DROP TABLE bo_record_access; DROP TABLE bo_record_index_state;");
  store.close();

  const reopened = await open(path, storage);
  expect(rows(reopened, "local")).toEqual(expected);
  expect(links(reopened, "local", matter.id)).toEqual([`clients:${client.id}`]);
  expect(reopened.db.get("SELECT version FROM bo_record_index_state")?.version).toBe(RECORD_INDEX_VERSION);
});
