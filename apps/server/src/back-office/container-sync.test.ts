// Applying protocol 2 answers on the desktop (docs/back-office.md, "Containers and protocol 2").
// The protocol against the firm's own code: data-service.test.ts, "LegalWork's desktops by container".
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { openSqlite } from "../runtime-db.js";
import { BackOfficeStore, type BackOfficeContainerUpdate } from "./store.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { SyncInbox } from "./sync-inbox.js";
import { BackOfficeFileSchema, BackOfficeRecordSchema, backOfficeRecordContainer, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSnapshot } from "./schema.js";

const actor: BackOfficeActor = { userId: "me", model: true, edit: true, finance: true };
const model = defaultBackOfficeModel();
const scope = "firm";
const stores: BackOfficeStore[] = [], inboxes: SyncInbox[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const inbox of inboxes.splice(0)) inbox.close();
});
const at = new Date(0).toISOString();
const record = (objectId: string, values: BackOfficeRecord["values"], extra: Partial<BackOfficeRecord> = {}) => BackOfficeRecordSchema.parse({
  id: randomUUID(), objectId, values, revision: 1, schemaRevision: model.revision, ownerId: "colleague", access: "org", members: [], archivedAt: null, createdAt: at, updatedAt: at, ...extra });
const snapshot = (records: BackOfficeRecord[], cursor = 1): BackOfficeSnapshot => ({ protocol: 1, model, records, views: [], cursor, accepted: [], conflicts: [] });
const held = (...containers: string[]) => [{ position: "opaque", containers }];

/** A desktop holding a client, a matter, a fee agreement on it with an attachment, and a project; an edit waits on the client and the fee agreement. */
async function filled() {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const client = record("clients", { name: "Client" });
  const matter = record("matters", { name: "Matter", clients: [client.id] });
  const fee = record("feeAgreements", { name: "Fee", matter: matter.id });
  const project = record("projects", { name: "Project", matters: [matter.id] });
  store.receive(scope, snapshot([client, matter, fee, project]), actor);
  const file = BackOfficeFileSchema.parse({ id: randomUUID(), recordId: fee.id, fieldId: "signedAgreement", name: "signed.pdf", size: 4, sha256: createHash("sha256").update("file").digest("hex"), contentType: "application/pdf" });
  store.prepareFileManifest(scope, actor, file);
  store.saveRecord(scope, actor, { id: fee.id, objectId: "feeAgreements", revision: fee.revision, values: { signedAgreement: [file], name: "Fee, signed" } });
  store.saveRecord(scope, actor, { id: client.id, objectId: "clients", revision: client.revision, values: { name: "Client, renamed" } });
  return { store, client, matter, fee, project };
}
async function inbox(records: BackOfficeRecord[] = []) {
  const staged = await SyncInbox.open();
  inboxes.push(staged);
  for (const each of records) staged.add([each], () => undefined, backOfficeRecordContainer(each));
  return staged;
}
const state = (store: BackOfficeStore) => ({
  records: store.db.all("SELECT id,data FROM bo_records WHERE scope=? ORDER BY id", [scope]),
  outbox: store.pending(scope, 0).map(entry => ({ error: entry.error, data: entry.change, record: BackOfficeRecordSchema.parse(entry.change.data) })),
  files: store.db.all("SELECT id FROM bo_files WHERE scope=? ORDER BY id", [scope]),
  index: store.db.all("SELECT record_id,container FROM bo_record_index WHERE scope=? ORDER BY record_id", [scope]),
  relations: store.db.all("SELECT record_id,target_id FROM bo_record_relations WHERE scope=? ORDER BY record_id,target_id", [scope]),
});
const apply = (store: BackOfficeStore, staged: SyncInbox, update: Partial<BackOfficeContainerUpdate>) =>
  store.receive(scope, snapshot([], store.syncState(scope).cursor), actor, undefined, false, staged,
    { held: held("core"), reset: new Set(), removed: new Set(), full: false, ...update });

test("a record removed by protocol 2 goes as a revoked one does under protocol 1: its waiting change, attachment and index rows; another waiting change stays", async () => {
  const one = await filled(), two = await filled();
  // Protocol 1: the whole directory again, without the fee agreement.
  one.store.receive(scope, snapshot([one.client, one.matter, one.project], 2), actor);
  // Protocol 2: the fee agreement's id among the removals, nothing else.
  apply(two.store, await inbox(), { held: held("core", backOfficeRecordContainer(two.project)), removed: new Set([two.fee.id]) });
  const [after, expected] = [state(two.store), state(one.store)];
  const ids = (rows: { [key: string]: unknown }[], key = "id") => rows.map(row => row[key]);
  expect(ids(after.records)).not.toContain(two.fee.id);
  expect(after.files).toEqual([]);
  expect(ids(after.index, "record_id")).not.toContain(two.fee.id);
  // Its waiting change is held back without the file, as after a revocation; the client's goes as before.
  expect(after.outbox.map(row => row.error === null)).toEqual(expected.outbox.map(row => row.error === null));
  expect(after.outbox.map(row => row.record.values)).toEqual(expected.outbox.map(row => row.record.values));
  expect(after.outbox.at(-1)?.error).toBeNull();
  expect(BackOfficeRecordSchema.parse(JSON.parse(String(after.records.find(row => row.id === two.client.id)?.data))).values.name).toBe("Client, renamed");
  expect(after.files).toEqual(expected.files);
  expect(after.relations.length).toBe(expected.relations.length);
});

test("a container no longer held goes with its records; one read from the start keeps what came again and loses the rest", async () => {
  const { store, client, matter, project } = await filled();
  const container = backOfficeRecordContainer(project);
  expect(store.db.get("SELECT container FROM bo_record_index WHERE scope=? AND record_id=?", [scope, project.id])?.container).toBe(container);
  // The project's container is no longer listed: its record goes, the core stays as it is.
  apply(store, await inbox(), { held: held("core") });
  expect(store.raw(scope, project.id)).toBeNull();
  expect(store.raw(scope, matter.id)).not.toBeNull();
  // The core read from the start: the client and matter come again, the fee agreement does not.
  apply(store, await inbox([client, { ...matter, revision: 2, values: { ...matter.values, name: "Matter 2" } }]), { reset: new Set(["core"]) });
  expect(store.db.all("SELECT id FROM bo_records WHERE scope=?", [scope]).map(row => row.id).sort()).toEqual([client.id, matter.id].sort());
  expect(store.raw(scope, matter.id)?.values.name).toBe("Matter 2");
  // The client's waiting edit is still shown and still waits.
  expect(store.raw(scope, client.id)?.values.name).toBe("Client, renamed");
  expect(store.pending(scope, 0).some(entry => BackOfficeRecordSchema.parse(entry.change.data).id === client.id)).toBe(true);
});

test("moving from protocol 1 to 2: the first read from nothing replaces what is there, without duplicates, keeping waiting changes", async () => {
  const { store, client, matter, fee, project } = await filled(), twin = await filled();
  const before = state(store);
  const staged = await inbox([client, matter, fee, project]);
  apply(store, staged, { held: held("core", backOfficeRecordContainer(project)), reset: new Set(["core", backOfficeRecordContainer(project)]), full: true });
  // As the same records read again whole by protocol 1 leave it.
  twin.store.receive(scope, snapshot([twin.client, twin.matter, twin.fee, twin.project], 2), actor);
  const after = state(store), expected = state(twin.store);
  expect(after.records).toEqual(before.records);
  expect(after.files).toEqual(before.files);
  expect(after.index).toEqual(before.index);
  const shape = (rows: typeof after.outbox) => rows.map(row => [row.error, row.data.changedFields, Object.keys(row.record.values)]);
  expect(shape(after.outbox)).toEqual(shape(expected.outbox));
  expect(after.outbox.map(row => row.record.id)).toEqual(before.outbox.map(row => row.record.id));
  // A record this computer made that the firm does not have yet stays too.
  const fresh = store.saveRecord(scope, actor, { objectId: "clients", revision: 0, values: { name: "New here" } });
  apply(store, await inbox([client, matter, fee, project]), { held: held("core", backOfficeRecordContainer(project)), reset: new Set(["core"]), full: true });
  expect(store.raw(scope, fresh.id)?.values.name).toBe("New here");
});
