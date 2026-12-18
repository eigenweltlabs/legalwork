import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BackOfficeStore } from "./store.js";
import {
  BACK_OFFICE_BUILT_IN_SINCE, BACK_OFFICE_TEMPLATE, BackOfficeFieldSchema, BackOfficeObjectSchema, BackOfficeRecordSchema, assertModelChange,
  backOfficeModelBlock, builtInBackOfficeObject, defaultBackOfficeModel, isInternalBackOfficeObject, upgradeBackOfficeModel, type BackOfficeActor, type BackOfficeModel,
} from "./schema.js";

// A type a firm made (through the agent's model tool or the API) under the id of a built-in type a later template brings.
const editor: BackOfficeActor = { userId: "lawyer", model: false, edit: true, finance: false };
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const ownType = (id: string, plural: string, fields: unknown[] = []) => BackOfficeObjectSchema.parse({ id, label: plural, plural,
  fields: [{ id: "name", label: "Name", type: "text", required: true, protected: true }, ...fields] });
const withOwn = (model: BackOfficeModel, ...objects: ReturnType<typeof ownType>[]): BackOfficeModel => ({ ...model, objects: [...model.objects, ...objects] });

// An ordinary firm's model at a template: the shipped one with a field and a type of its own.
const ordinary = (version: number): BackOfficeModel => {
  const shipped = defaultBackOfficeModel(version);
  return { ...shipped, revision: 7, objects: [...shipped.objects.map(object => object.id !== "matters" ? object
    : { ...object, fields: [...object.fields, BackOfficeFieldSchema.parse({ id: "custom_court", label: "Court", type: "text" })] }),
  { ...shipped.objects[0], id: "custom_00000000-0000-4000-8000-000000000001", label: "Expert", plural: "Experts", protected: false, fields: shipped.objects[0].fields.filter(field => field.id === "name") }] };
};

test("the built-in types of templates 9 and later are named by the template that brings each", () => {
  for (const [id, version] of Object.entries(BACK_OFFICE_BUILT_IN_SINCE)) {
    expect(defaultBackOfficeModel(version).objects.some(object => object.id === id)).toBe(true);
    expect(defaultBackOfficeModel(version - 1).objects.some(object => object.id === id)).toBe(false);
  }
  const ids = (version: number) => new Set(defaultBackOfficeModel(version).objects.map(object => object.id));
  for (let version = 9; version <= BACK_OFFICE_TEMPLATE; version++)
    expect([...ids(version)].filter(id => !ids(version - 1).has(id)).every(id => BACK_OFFICE_BUILT_IN_SINCE[id] === version)).toBe(true);
});

test("an ordinary model at templates 8 to 12 upgrades to 14 with folder connections and folder fields", () => {
  // sha256 of the upgrade to 12 by the code before upgrades stopped at a firm's own type (12: the model itself).
  const before: Record<number, string> = {
    8: "a4d6a8da33418e4541f2e9a6a6a5ca0ffa21d3d57b76b29aefb5704d5eeb0aea",
    9: "6c0232d4ead521f17b62f08199f588d9f0a1e237561740d3440cd07c87b5a675",
    10: "00490fcab9ef55069cec9a561015ba2e13523c78990c1796358d24ce6f172fee",
    11: "5e27166cb0160d3397fb546b37019d6ffde6bd6b926f38617feea8cd3dd8c089",
  };
  const connections = defaultBackOfficeModel().objects.find(object => object.id === "folderConnections");
  for (const version of [8, 9, 10, 11, 12]) {
    const model = ordinary(version);
    expect(backOfficeModelBlock(model)).toBeNull();
    const upgraded = upgradeBackOfficeModel(model);
    expect(upgraded.templateVersion).toBe(14);
    expect(upgraded.objects.find(object => object.id === "folderConnections")).toEqual(connections);
    const twelve = { ...upgraded, templateVersion: 12, objects: upgraded.objects.filter(object => !["folderConnections", "folders", "folderLinks"].includes(object.id)) };
    const expected = version === 12 ? { ...model, revision: upgraded.revision } : null;
    expect(createHash("sha256").update(JSON.stringify(twelve)).digest("hex")).toBe(expected ? createHash("sha256").update(JSON.stringify(expected)).digest("hex") : before[version]);
  }
});

test("a firm's existing folder types retain their records and block only template 14", () => {
  for (const id of ["folders","folderLinks"]) {
    const model = withOwn(ordinary(13), ownType(id, "Documents"));
    expect(upgradeBackOfficeModel(model)).toBe(model);
    expect(backOfficeModelBlock(model)).toMatchObject({objectId:id,templateVersion:14});
    expect(builtInBackOfficeObject(model,id)).toBeUndefined();
  }
});

test("a firm's own folder connections at template 12 hold the upgrade back at 12", () => {
  const model = withOwn(ordinary(12), ownType("folderConnections", "Ordner"));
  expect(upgradeBackOfficeModel(model)).toBe(model);
  expect(backOfficeModelBlock(model)).toEqual({ objectId: "folderConnections", label: "Ordner", plural: "Ordner", templateVersion: 13 });
  expect(builtInBackOfficeObject(model, "folderConnections")).toBeUndefined();
  expect(builtInBackOfficeObject(model, "notes")?.id).toBe("notes");
});

test("an internal type is LegalWork's own: a firm's own type under its id is shown", () => {
  const own = withOwn(ordinary(12), ownType("folderConnections", "Ordner"), ownType("reviewRuns", "Läufe"));
  expect(["folderConnections", "reviewRuns", "projectLinks"].map(id => isInternalBackOfficeObject(id, own))).toEqual([false, true, true]);
  expect(isInternalBackOfficeObject("reviewRuns", withOwn(ordinary(11), ownType("reviewRuns", "Läufe")))).toBe(false);
  expect(isInternalBackOfficeObject("folderConnections", defaultBackOfficeModel())).toBe(true);
  // Without the model: by the id alone.
  expect(isInternalBackOfficeObject("folderConnections")).toBe(true);
});

test("a firm's own notes at template 11 hold the upgrade back without an error, with harmless fields or a clashing one", () => {
  for (const fields of [[{ id: "author", label: "Author", type: "text" }], [{ id: "project", label: "Project", type: "text" }]]) {
    const model = withOwn(ordinary(11), ownType("notes", "Notizen", fields));
    expect(upgradeBackOfficeModel(model)).toBe(model);
    expect(backOfficeModelBlock(model)).toEqual({ objectId: "notes", label: "Notizen", plural: "Notizen", templateVersion: 12 });
    expect(builtInBackOfficeObject(model, "notes")).toBeUndefined();
    expect(builtInBackOfficeObject(model, "tasks")?.id).toBe("tasks");
  }
});

test("a firm's own tasks at template 9 keep the model at 9 and the firm without built-in tasks", () => {
  const model = withOwn(ordinary(9), ownType("tasks", "To-dos"));
  expect(upgradeBackOfficeModel(model)).toBe(model);
  expect(backOfficeModelBlock(model)?.templateVersion).toBe(10);
  expect(builtInBackOfficeObject(model, "tasks")).toBeUndefined();
  expect(builtInBackOfficeObject(model, "projects")?.id).toBe("projects");
});

test("a firm's own calendar entries at template 8 let the upgrade reach 10, not 11; once it is gone the next upgrade reaches 14", () => {
  const model = withOwn(ordinary(8), ownType("calendarEntries", "Termine"));
  const ten = upgradeBackOfficeModel(model);
  expect(ten.templateVersion).toBe(10);
  expect(ten.objects.find(object => object.id === "calendarEntries")).toEqual(model.objects.find(object => object.id === "calendarEntries"));
  expect(builtInBackOfficeObject(ten, "tasks")?.id).toBe("tasks");
  expect(builtInBackOfficeObject(ten, "calendarEntries")).toBeUndefined();
  expect(upgradeBackOfficeModel(ten)).toBe(ten);
  const deleted = { ...ten, objects: ten.objects.filter(object => object.id !== "calendarEntries") };
  expect(() => assertModelChange(ten, deleted)).not.toThrow();
  const twelve = upgradeBackOfficeModel(deleted);
  expect(twelve.templateVersion).toBe(14);
  expect(builtInBackOfficeObject(twelve, "calendarEntries")?.fields.some(field => field.id === "ical")).toBe(true);
  expect(backOfficeModelBlock(twelve)).toBeNull();
});

test("a model change may not add a type under a built-in type's id; another id, or one the model has, is fine", () => {
  const nine = ordinary(9);
  for (const id of ["tasks", "notes", "reviewRuns"])
    expect(() => assertModelChange(nine, withOwn(nine, ownType(id, "Mine")))).toThrow(`LegalWork keeps the ID “${id}”`);
  // The id of a type from before template 9 too, when the model lacks it.
  const lacking = { ...nine, objects: nine.objects.filter(object => object.id !== "invoices") };
  expect(() => assertModelChange(lacking, withOwn(lacking, ownType("invoices", "Rechnungen")))).toThrow("LegalWork keeps the ID “invoices”");
  for (const id of ["custom_7c2f9a40-5d1e-4b8a-9f3c-2e6d8b1a0c55", "experts"])
    expect(() => assertModelChange(nine, withOwn(nine, ownType(id, "Mine")))).not.toThrow();
  // Saved again with a firm's own type that has the id already: unchanged in that respect.
  const blocked = withOwn(nine, ownType("tasks", "To-dos"));
  expect(() => assertModelChange(blocked, { ...blocked, objects: blocked.objects.map(object => object.id === "matters" ? { ...object, label: "Akte" } : object) })).not.toThrow();
  // The built-in types arrive with an upgrade.
  for (const version of [8, 9, 10, 11]) expect(() => assertModelChange(ordinary(version), upgradeBackOfficeModel(ordinary(version)))).not.toThrow();
});

test("a computer keeps a blocked firm's model as received and its records syncing, and refuses a new type under a built-in id here", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const model = withOwn(ordinary(11), ownType("notes", "Notizen", [{ id: "project", label: "Project", type: "text" }]));
  const at = new Date(0).toISOString();
  const record = (objectId: string, values: Record<string, string>) => BackOfficeRecordSchema.parse({ id: crypto.randomUUID(), objectId, values, revision: 1,
    schemaRevision: model.revision, ownerId: "colleague", access: "org", members: [], archivedAt: null, createdAt: at, updatedAt: at });
  const matter = record("matters", { name: "Meier ./. Schulz" }), note = record("notes", { name: "Telefonat", project: "Akte 12" });
  store.receive("firm", { protocol: 1, model, records: [matter, note], views: [], cursor: 1, accepted: [], conflicts: [] }, editor);
  expect(store.model("firm")).toEqual(model);
  expect(store.raw("firm", note.id)?.values).toEqual(note.values);
  // The firm's other records keep coming.
  const client = record("clients", { name: "Meier GmbH" });
  store.receive("firm", { protocol: 1, model, records: [matter, note, client], views: [], cursor: 2, accepted: [], conflicts: [] }, editor);
  expect(store.raw("firm", client.id)?.values.name).toBe("Meier GmbH");
  expect(store.model("firm")).toEqual(model);
  // A new type under a built-in id is refused, also when the change claims a later template; a type of the firm's own is not.
  const admin = { ...editor, model: true };
  const reviews = { ...withOwn(model, ownType("reviews", "Prüfungen")), templateVersion: 12 };
  expect(() => store.saveModel("firm", admin, reviews, model.revision)).toThrow("LegalWork keeps the ID “reviews”");
  expect(store.previewModel("firm", admin, reviews, model.revision).errors.join(" ")).toContain("LegalWork keeps the ID “reviews”");
  const saved = store.saveModel("firm", admin, withOwn(model, ownType("custom_5b1e0f7a-2c4d-4e8f-9a1b-3c5d7e9f0a12", "Gutachten")), model.revision);
  expect(saved.templateVersion).toBe(11);
  expect(saved.objects.find(object => object.id === "notes")).toEqual(model.objects.find(object => object.id === "notes"));
});
