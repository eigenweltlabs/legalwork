import { afterEach, expect, test } from "bun:test";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { externalRecordId } from "./external-ids.js";
import { unknownRecords } from "./first-sync.js";
import { BackOfficeStore } from "./store.js";
import {
  BackOfficeExternalSchema, BackOfficeModelSchema, assertModelChange, backOfficeExternalFields, backOfficeExternalRefusal, defaultBackOfficeModel, externalChanged,
  externalIndexValues, externalOf, externalSource, withKnownAccessRules, type BackOfficeActor, type BackOfficeExternal, type BackOfficeModel, type BackOfficeRecord,
} from "./schema.js";

const owner: BackOfficeActor = { userId: "owner", model: true, edit: true, finance: true, admin: true };
const agent: BackOfficeActor = { ...owner, agentId: "back-office" };
const key = "8a4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5b";
const source: BackOfficeExternal = { key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address: "https://records.example.test/v1" };
const at = new Date(0).toISOString();
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

/** Matters (and, when asked, clients) from the source, and matters with a field the firm added. */
function marked(clients = false, model = defaultBackOfficeModel()): BackOfficeModel {
  return { ...model, objects: model.objects.map(object => object.id === "matters"
    ? { ...object, external: source, fields: [...object.fields, { id: "ownNote", label: "Own note", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] }
    : object.id === "clients" && clients ? { ...object, external: source } : object) };
}
const record = (objectId: string, values: BackOfficeRecord["values"], sourceId: string | null = null, archivedAt: string | null = null): BackOfficeRecord => ({
  id: crypto.randomUUID(), objectId, values, sourceId, revision: 1, schemaRevision: 1, ownerId: "firm:external", createdAt: at, updatedAt: at, archivedAt,
  sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false }, access: "org", members: [] });
async function firm(records: BackOfficeRecord[], model = marked()) {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive("firm", { protocol: 1, model, records, views: [], cursor: 1, accepted: [], conflicts: [] }, owner);
  return store;
}

test("a record's id comes from the source's key, the type and their id, the same at the firm", () => {
  // Python: uuid.uuid5(uuid.UUID(key), "matters\nA-1").
  expect(externalRecordId(key, "matters", "A-1")).toBe("c0d465da-3a88-5f92-a7b6-d4e391984cf8");
  expect(externalRecordId(key, "clients", "A-1")).not.toBe(externalRecordId(key, "matters", "A-1"));
  expect(externalSource(key, "A-1")).toBe(`external:${key}:A-1`);
});

test("the contract: index fields and values, the marker of the current source, and no place for a key", () => {
  const model = marked(), matters = model.objects.find(object => object.id === "matters");
  if (!matters) throw new Error("missing");
  // Clients count only while clients come from the same source.
  expect(backOfficeExternalFields(model, matters)).toEqual(["name", "fileNumber"]);
  const both = marked(true), linked = both.objects.find(object => object.id === "matters");
  if (!linked) throw new Error("missing");
  expect(backOfficeExternalFields(both, linked)).toEqual(["name", "fileNumber", "clients"]);
  expect(externalIndexValues(both, linked, { id: "A-1", name: "Muster ./. Beispiel", clientIds: ["K-1"] }, (objectId, ids) => ids.map(id => externalRecordId(key, objectId, id))))
    .toEqual({ name: "Muster ./. Beispiel", fileNumber: null, clients: [externalRecordId(key, "clients", "K-1")] });

  expect(externalOf(matters, { objectId: "matters", sourceId: externalSource(key, "A-1") })).toEqual({ key, externalId: "A-1" });
  expect(externalOf(matters, { objectId: "matters", sourceId: externalSource(crypto.randomUUID(), "A-1") })).toBeNull();
  expect(externalOf(matters, { objectId: "matters", sourceId: "A-1" })).toBeNull();

  // A key sent along is dropped; an address cannot carry one.
  const parsed = BackOfficeModelSchema.parse({ ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, external: { ...source, accessKey: "secret-key-123" } } : object) });
  expect(JSON.stringify(parsed)).not.toContain("secret-key-123");
  for (const address of ["https://user:secret-key-123@records.example.test", "https://records.example.test/?key=secret-key-123", "ftp://records.example.test"])
    expect(BackOfficeExternalSchema.safeParse({ ...source, address }).success).toBe(false);

  // Only matters and clients come from another system, never to a creator's rule.
  const tasks = { ...model, objects: model.objects.map(object => object.id === "tasks" ? { ...object, external: source } : object) };
  expect(() => assertModelChange(model, tasks)).toThrow("Only matters and clients can come from another system.");
  const creator = { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, accessRule: { newRecords: "creator" as const } } : object) };
  expect(() => assertModelChange(model, creator)).toThrow("Records from another system have no creator in LegalWork. Choose who sees new matters first.");

  // An older version saves the model without it: it keeps it. Only a change of it counts.
  const plain = defaultBackOfficeModel(), older = { ...model, objects: model.objects.map(({ external: _external, ...object }) => object) };
  expect(withKnownAccessRules(model, older).objects.find(object => object.id === "matters")?.external).toEqual(source);
  expect(externalChanged(model, withKnownAccessRules(model, older))).toBe(false);
  expect(externalChanged(plain, model)).toBe(true);
  expect(externalChanged(model, { objects: model.objects.map(object => object.id === "matters" ? { ...object, external: { ...source, system: "Other" } } : object) })).toBe(true);
  expect(backOfficeExternalRefusal(plain, plain.objects[0], null, { create: true, fields: ["name"], archive: false })).toBeNull();
});

test("records from the source: no new ones, their fields and archive are the source's, the firm's own fields stay editable", async () => {
  const matter = record("matters", { name: "Muster ./. Beispiel", fileNumber: "12/26" }, externalSource(key, "A-1"));
  const gone = record("matters", { name: "Alt ./. Neu", fileNumber: "3/25" }, externalSource(key, "A-2"), at);
  const before = record("matters", { name: "Eigene Akte", fileNumber: "1/24" });
  const client = record("clients", { name: "Musterfirma" });
  const store = await firm([matter, gone, before, client]);
  const save = (input: Record<string, unknown>, actor = owner) => () => store.saveRecord("firm", actor, input);
  const edit = (target: BackOfficeRecord, values: BackOfficeRecord["values"], more: Record<string, unknown> = {}) =>
    save({ id: target.id, objectId: "matters", revision: store.raw("firm", target.id)?.revision, values, ...more });

  expect(save({ objectId: "matters", revision: 0, values: { name: "Neu" } })).toThrow("Matters come from Kanzleisystem. Add the matter there; it appears here at the next update.");
  expect(save({ objectId: "matters", revision: 0, values: { name: "Neu" } }, agent)).toThrow("Matters come from Kanzleisystem.");
  expect(edit(matter, { fileNumber: "13/26" })).toThrow("File number comes from Kanzleisystem. Change it there.");
  expect(edit(matter, { name: "Anders" })).toThrow("Name comes from Kanzleisystem. Change it there.");
  expect(edit(matter, {}, { archived: true })).toThrow("Matters from Kanzleisystem are removed in Kanzleisystem.");
  expect(edit(gone, {}, { archived: false })).toThrow("Matters from Kanzleisystem are removed in Kanzleisystem.");
  expect(edit(matter, {}, { sourceId: null })).toThrow("Matters from Kanzleisystem are removed in Kanzleisystem.");
  expect(edit(before, {}, { sourceId: externalSource(key, "A-3") })).toThrow("Matters from Kanzleisystem are removed in Kanzleisystem.");
  let refused: unknown;
  try {
    edit(matter, { fileNumber: "13/26" })();
  } catch (error) {
    refused = error;
  }
  expect(refused).toMatchObject({ status: 400, code: "back_office_external_record" });
  // The same values sent back, the firm's own fields and the built-in ones the source does not fill are saved.
  expect(edit(matter, { name: "Muster ./. Beispiel", fileNumber: "12/26", ownNote: "Rückruf", status: "Active", clients: [client.id] })())
    .toMatchObject({ values: { ownNote: "Rückruf", status: "Active", clients: [client.id] } });
  // Records the type had before stay ordinary.
  expect(edit(before, { fileNumber: "2/24" }, { archived: true })()).toMatchObject({ values: { fileNumber: "2/24" } });
  // A marker on another type is refused too.
  expect(save({ id: client.id, objectId: "clients", revision: 1, values: {}, sourceId: externalSource(key, "K-1") })).toThrow("Only records from another system carry this source ID.");
  // The source's own writer writes them.
  const written = store.saveRecord("firm", owner, { id: externalRecordId(key, "matters", "A-4"), create: true, objectId: "matters", revision: 0,
    values: { name: "Neu ./. Alt", fileNumber: "4/26" }, sourceId: externalSource(key, "A-4") }, undefined, undefined, { external: true });
  expect(store.saveRecord("firm", owner, { id: written.id, objectId: "matters", revision: 1, values: { fileNumber: "5/26" }, archived: true }, undefined, undefined, { external: true }))
    .toMatchObject({ values: { fileNumber: "5/26" } });
});

test("with clients from the same source, a matter's client links are the source's", async () => {
  const matter = record("matters", { name: "Muster", clients: [] }, externalSource(key, "A-1"));
  const client = record("clients", { name: "Musterfirma" }, externalSource(key, "K-1"));
  const store = await firm([matter, client], marked(true));
  expect(() => store.saveRecord("firm", owner, { id: matter.id, objectId: "matters", revision: 1, values: { clients: [client.id] } })).toThrow("Clients comes from Kanzleisystem. Change it there.");
  expect(() => store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "Neu" } })).toThrow("Clients come from Kanzleisystem. Add the client there");
});

test("the model: an older version's save keeps the marker, and nobody sets, changes or removes it with the model", async () => {
  const store = await firm([]);
  const current = store.model("firm");
  const older = { ...current, objects: current.objects.map(({ external: _external, ...object }) => object) };
  expect(store.saveModel("firm", owner, older, current.revision).objects.find(object => object.id === "matters")?.external).toEqual(source);
  const next = store.model("firm");
  const changed = { ...next, objects: next.objects.map(object => object.id === "matters" ? { ...object, external: { ...source, address: "https://other.example.test" } } : object) };
  for (const actor of [owner, agent]) expect(() => store.saveModel("firm", actor, changed, next.revision)).toThrow("Connect or disconnect another system in the type's Settings.");
  const clients = { ...next, objects: next.objects.map(object => object.id === "clients" ? { ...object, external: source } : object) };
  expect(() => store.saveModel("firm", owner, clients, next.revision)).toThrow("Connect or disconnect another system");
  expect(() => store.saveModel("local", owner, marked(false, store.model("local")), store.model("local").revision)).toThrow("Connect or disconnect another system");
});

test("records from another system in this computer's own directory are not published at the first sync", async () => {
  const store = await firm([], defaultBackOfficeModel());
  const own = store.saveRecord("local", owner, { objectId: "matters", revision: 0, values: { name: "Eigene Akte" } });
  const indexed = store.saveRecord("local", owner, { id: externalRecordId(key, "matters", "A-1"), create: true, objectId: "matters", revision: 0,
    values: { name: "Aus dem Kanzleisystem" }, sourceId: externalSource(key, "A-1") }, undefined, undefined, { external: true });
  const ids = unknownRecords(store, "firm").map(row => String(row.id));
  expect(ids).toContain(own.id);
  expect(ids).not.toContain(indexed.id);
});

test("the first sync gives a type the firm takes from another system nothing: no new records, no changed links; this computer's own stay here", async () => {
  const matter = record("matters", { name: "Muster", clients: [] }, externalSource(key, "A-1"));
  const client = record("clients", { name: "Musterfirma" }, externalSource(key, "K-1"));
  const store = await firm([matter, client], marked(true));
  const own = store.saveRecord("local", owner, { objectId: "matters", revision: 0, values: { name: "Eigene Akte" } });
  const note = store.saveRecord("local", owner, { objectId: "people", revision: 0, values: { name: "Erika Beispiel" } });
  // Not offered for publishing; other types are.
  const offered = unknownRecords(store, "firm").map(row => String(row.id));
  expect(offered).not.toContain(own.id);
  expect(offered).toContain(note.id);
  // Even when handed over, nothing of the type is written or queued.
  const fresh = record("matters", { name: "Neu lokal" });
  store.transaction(() => store.stagePublish("firm", owner, [fresh, { ...matter, values: { ...matter.values, clients: [client.id] } }]), { actor: owner, action: "directory.publish" });
  expect(store.raw("firm", fresh.id)).toBeNull();
  expect(store.raw("firm", matter.id)?.values.clients).toEqual([]);
  expect(store.pending("firm", 10, owner)).toEqual([]);
  expect(store.raw("local", own.id)?.values.name).toBe("Eigene Akte");
});

test("a change the firm refuses for a record from another system shows the firm's words, as other conflicts do", async () => {
  const matter = record("matters", { name: "Muster", fileNumber: "1/26" }, externalSource(key, "A-1"));
  const store = await firm([matter]);
  // As a change queued before the connection (or a rebase) would be.
  store.transaction(() => store.enqueue("firm", owner, "record", 1, { ...matter, values: { ...matter.values, fileNumber: "2/26" }, revision: 2 }, ["fileNumber"]),
    { actor: owner, action: "record.write" });
  const [queued] = store.pending("firm", 10, owner);
  const message = "File number comes from Kanzleisystem. Change it there.";
  store.receive("firm", { protocol: 1, model: marked(), records: [matter], views: [], cursor: 2, accepted: [], conflicts: [{ id: queued.change.id, message }] }, owner);
  expect(store.pending("firm", 10, owner).map(entry => entry.error)).toEqual([message]);
});

test("a computer in two firms: only the firm that takes matters from another system goes without this computer's own", async () => {
  const store = await firm([]);
  store.receive("other", { protocol: 1, model: defaultBackOfficeModel(), records: [], views: [], cursor: 1, accepted: [], conflicts: [] }, owner);
  const own = store.saveRecord("local", owner, { objectId: "matters", revision: 0, values: { name: "Eigene Akte" } });
  expect(unknownRecords(store, "other").map(row => String(row.id))).toContain(own.id);
  expect(unknownRecords(store, "firm").map(row => String(row.id))).not.toContain(own.id);
});
