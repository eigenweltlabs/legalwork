import { afterEach, expect, test } from "bun:test";
import { openSqlite } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSnapshot } from "./schema.js";

// Tasks ship with template 10; their refused changes merge field by field.
const model = defaultBackOfficeModel(10);
const editor: BackOfficeActor = { userId: "lawyer", model: false, edit: true, finance: false };
const member: BackOfficeActor = { ...editor, edit: false };
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const snapshot = (records: BackOfficeRecord[], cursor: number, conflicts: BackOfficeSnapshot["conflicts"] = []): BackOfficeSnapshot =>
  ({ protocol: 1, model, records, views: [], cursor, accepted: [], conflicts });
const firmRecord = (objectId: string, values: BackOfficeRecord["values"]) => BackOfficeRecordSchema.parse({
  id: crypto.randomUUID(), objectId, values, revision: 1, schemaRevision: model.revision, ownerId: "colleague", access: "org", members: [],
  archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
});
const later = new Date(Date.now() + 60_000).toISOString(), earlier = new Date(1000).toISOString();

async function computer(actor = editor, values: BackOfficeRecord["values"] = { name: "Letter to the client about the contract", status: "Open", priority: "Low" }) {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const task = firmRecord("tasks", values);
  store.receive("firm", snapshot([task], 1), actor);
  /** This computer's change, then the firm's refusal with its record moved on to `values`, written at `updatedAt`. */
  const refused = (mine: BackOfficeRecord["values"], theirs: BackOfficeRecord["values"], updatedAt = later) => {
    store.saveRecord("firm", actor, { id: task.id, objectId: "tasks", revision: 1, values: mine });
    const [queued] = store.pending("firm", 100, actor);
    store.receive("firm", snapshot([{ ...task, revision: 2, updatedAt, values: { ...task.values, ...theirs } }], 2,
      [{ id: queued.change.id, message: "The record changed on another device." }]), actor);
  };
  return { store, task, refused, queued: () => store.pending("firm", 100, actor) };
}

test("two computers changing different fields of a task both win", async () => {
  const { store, task, refused, queued } = await computer();
  refused({ priority: "High" }, { status: "Done" });
  const [entry] = queued();
  expect(entry.error).toBeNull();
  expect(entry.change).toMatchObject({ baseRevision: 2, changedFields: ["priority"] });
  expect(BackOfficeRecordSchema.parse(entry.change.data).values).toEqual({ priority: "High" });
  expect(store.raw("firm", task.id)?.values).toMatchObject({ status: "Done", priority: "High" });
});

test("a field the firm left keeps mine; one both changed goes to whoever wrote last", async () => {
  const firmLater = await computer();
  firmLater.refused({ status: "In progress", priority: "High" }, { priority: "Urgent" });
  expect(firmLater.queued().map(entry => entry.change.changedFields)).toEqual([["status"]]);
  expect(firmLater.store.raw("firm", firmLater.task.id)?.values).toMatchObject({ status: "In progress", priority: "Urgent" });

  const mineLater = await computer();
  mineLater.refused({ status: "In progress", priority: "High" }, { priority: "Urgent" }, earlier);
  expect(mineLater.queued().map(entry => entry.change.changedFields)).toEqual([["status", "priority"]]);
  expect(mineLater.store.raw("firm", mineLater.task.id)?.values).toMatchObject({ status: "In progress", priority: "High" });
});

test("a title both changed in different places is merged", async () => {
  const { store, task, refused, queued } = await computer();
  refused({ name: "Email to the client about the contract" }, { name: "Letter to the client about the lease" });
  expect(BackOfficeRecordSchema.parse(queued()[0].change.data).values).toEqual({ name: "Email to the client about the lease" });
  expect(store.raw("firm", task.id)?.values.name).toBe("Email to the client about the lease");
  expect(store.takeTextConflicts("firm")).toEqual([]);
});

test("a title both changed in the same words keeps the firm's and reports the conflict", async () => {
  const { store, task, refused, queued } = await computer();
  refused({ name: "Email to the client about the contract" }, { name: "Call to the client about the contract" });
  // Nothing else was changed: the change is dropped, without an error to show.
  expect(queued()).toEqual([]);
  expect(store.syncState("firm", editor).error).toBeNull();
  expect(store.raw("firm", task.id)?.values.name).toBe("Call to the client about the contract");
  expect(store.takeTextConflicts("firm")).toEqual([{ recordId: task.id, fieldId: "name",
    mine: "Email to the client about the contract", theirs: "Call to the client about the contract", base: "Letter to the client about the contract" }]);
  expect(store.takeTextConflicts("firm")).toEqual([]);
});

test("any member writes tasks, and their refused changes merge too", async () => {
  const { store, task, refused, queued } = await computer(member);
  refused({ priority: "High" }, { status: "Done" });
  store.restrictTeamAccess("firm", member);
  expect(queued().map(entry => [entry.error, entry.change.changedFields])).toEqual([[null, ["priority"]]]);
  expect(store.raw("firm", task.id)?.values).toMatchObject({ status: "Done", priority: "High" });
  expect(() => store.saveRecord("firm", member, { objectId: "companies", revision: 0, values: { name: "Not mine to add" } })).toThrow("permission");
});

test("any member saves a project record, and restricting the cache keeps its change sendable", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive("firm", snapshot([], 1), member);
  const project = store.saveRecord("firm", member, { id: crypto.randomUUID(), objectId: "projects", revision: 0, create: true, values: { name: "Meier ./. Schulz" } });
  store.restrictTeamAccess("firm", member);
  expect(store.pending("firm", 100, member).map(entry => [entry.error, BackOfficeRecordSchema.parse(entry.change.data).id])).toEqual([[null, project.id]]);
  expect(store.raw("firm", project.id)?.values.name).toBe("Meier ./. Schulz");
});

test("other types still rebase a change as a whole", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const company = firmRecord("companies", { name: "Acme", email: "old@example.test", phone: "1" });
  store.receive("firm", snapshot([company], 1), editor);
  store.saveRecord("firm", editor, { id: company.id, objectId: "companies", revision: 1, values: { email: "mine@example.test", phone: "2" } });
  const [queued] = store.pending("firm");
  expect(JSON.parse(String(store.db.get("SELECT data FROM bo_outbox")?.data)).fieldBase).toBeUndefined();
  store.receive("firm", snapshot([{ ...company, revision: 2, updatedAt: earlier, values: { ...company.values, email: "theirs@example.test" } }], 2,
    [{ id: queued.change.id, message: "The record changed on another device." }]), editor);
  const [entry] = store.pending("firm");
  expect(entry.error).toBe("The record changed on another device.");
  expect(entry.change).toMatchObject({ baseRevision: 1, changedFields: ["email", "phone"] });
});
