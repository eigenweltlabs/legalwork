import { expect, test } from "bun:test";
import {
  BACK_OFFICE_BODY_FIELDS, BACK_OFFICE_ITEM_SCREEN_FIELDS, BACK_OFFICE_PLACED_TYPES, BACK_OFFICE_PLUMBING_FIELDS, BACK_OFFICE_TEMPLATE, PROJECT_ITEM_NAMESPACE,
  backOfficeItemShapeError, backOfficeReviewStatusLabel, backOfficeReviewStatusOf, noteTitleOf, projectItemRecordId, BackOfficeFieldSchema, BackOfficeFilesSchema, BackOfficeModelSchema, BackOfficeRecordSchema, assertModelChange, backOfficeContentSharing,
  backOfficeFirmOnlyFields, backOfficeIcalMissing, backOfficeRecordContainer, backOfficeRecordLinks, backOfficeRecordRole, backOfficeSharingFromProject,
  defaultBackOfficeModel, isInternalBackOfficeObject, upgradeBackOfficeModel, validateBackOfficeValues, withBackOfficeSharing,
  type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSharing,
} from "./schema.js";
import { uuidV5 } from "./matter-projects.js";

// Tasks (template 10) and calendar entries (11): a project's content.
const model = defaultBackOfficeModel(11);
const record = (objectId: string, values: BackOfficeRecord["values"], extra: Partial<BackOfficeRecord> = {}) => BackOfficeRecordSchema.parse({
  id: crypto.randomUUID(), objectId, values, revision: 1, schemaRevision: model.revision, ownerId: "anna", access: "members", members: [],
  archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), ...extra,
});
const object = (id: string, from: BackOfficeModel = model) => {
  const found = from.objects.find(item => item.id === id);
  if (!found) throw new Error(`No ${id}`);
  return found;
};
const actor = (userId: string): BackOfficeActor => ({ userId, model: false, edit: true, finance: false });

test("tasks come with template 10, calendar entries with 11, both visible types", () => {
  const ids = (version: number) => defaultBackOfficeModel(version).objects.map(item => item.id).filter(id => id === "tasks" || id === "calendarEntries");
  expect(BACK_OFFICE_TEMPLATE).toBe(14);
  expect(ids(9)).toEqual([]);
  expect(ids(BACK_OFFICE_TEMPLATE)).toEqual(["tasks", "calendarEntries"]);
  expect(ids(10)).toEqual(["tasks"]);
  expect(ids(11)).toEqual(["tasks", "calendarEntries"]);
  expect([isInternalBackOfficeObject("tasks"), isInternalBackOfficeObject("calendarEntries")]).toEqual([false, false]);
  for (const version of [10, 11]) {
    const next = upgradeBackOfficeModel(defaultBackOfficeModel(version - 1), defaultBackOfficeModel(version));
    expect(BackOfficeModelSchema.parse(next)).toEqual(next);
    expect(() => assertModelChange(defaultBackOfficeModel(version - 1), next)).not.toThrow();
  }
  expect(object("tasks").fields.find(field => field.id === "name")?.label).toBe("Title");
  validateBackOfficeValues(object("tasks"), { name: "Draft the reply", status: "Open", priority: "Urgent", dueDate: "2026-12-20T09:00:00.000Z", tags: ["court"], origin: "Desktop" });
  validateBackOfficeValues(object("calendarEntries"), { name: "Hearing", kind: "Deadline", status: "Active", start: "2026-12-20T09:00:00", day: "2026-12-20", verified: false, provenance: "Manual", reminders: ["60"] });
  for (const start of ["2026-12-20", "2026-12-20T09:00:00Z", "2026-12-20T09:00:00+01:00"]) validateBackOfficeValues(object("calendarEntries"), { name: "Hearing", start, end: start });
  expect(() => validateBackOfficeValues(object("calendarEntries"), { name: "Hearing", start: "next Monday" })).toThrow("Start");
  expect(() => validateBackOfficeValues(object("calendarEntries"), { name: "Hearing", end: "2026-13-40" })).toThrow("End");
  expect(() => validateBackOfficeValues(object("tasks"), { name: "x".repeat(501) })).toThrow("500");
  expect(() => validateBackOfficeValues(object("tasks"), { name: "Task", status: "Waiting" })).toThrow("Status");
});

test("a task or calendar entry is in its project's container, without one in the core", () => {
  const project = crypto.randomUUID();
  expect(BACK_OFFICE_PLACED_TYPES).toEqual(["projects", "tasks", "calendarEntries", "notes", "reviews", "reviewRuns", "folderConnections"]);
  for (const objectId of ["tasks", "calendarEntries"]) {
    expect(backOfficeRecordContainer(record(objectId, { name: "In it", project: project.toUpperCase() }))).toBe(`project:${project}`);
    expect(backOfficeRecordContainer(record(objectId, { name: "Without" }))).toBe("core");
    expect(backOfficeRecordContainer(record(objectId, { name: "Not an id", project: "ws_123" }))).toBe("core");
  }
  // Moved to another project, it is in that one's.
  const other = crypto.randomUUID();
  expect(backOfficeRecordContainer(record("tasks", { name: "Moved", project: other }))).toBe(`project:${other}`);
  expect(backOfficeRecordContainer(record("matters", { name: "Matter", project }))).toBe("core");
});

test("a task's sharing follows its project, is its owner's with the switch off, and is the rule's plus the assignee without one", () => {
  const project = record("projects", { name: "Project" }, { sharing: { entries: [{ kind: "user", id: "ben", role: "manage" }], follows: false } });
  const lookup = { record: (id: string) => (id === project.id ? project : undefined), linking: (objectId: string, fieldId: string, id: string) =>
    [project].filter(item => backOfficeRecordLinks(item, objectId, fieldId, id)) };
  const tasks = object("tasks");
  const inProject = record("tasks", { name: "Task", project: project.id });
  const role = (sharing: ReturnType<typeof backOfficeContentSharing>, userId: string) =>
    backOfficeRecordRole(withBackOfficeSharing(inProject, sharing), actor(userId), model, lookup);

  const on = backOfficeContentSharing(tasks, inProject, true, "carl");
  expect(on).toEqual({ entries: [], follows: true });
  expect([role(on, "ben"), role(on, "anna"), role(on, "carl")]).toEqual(["edit", "manage", null]);
  const off = backOfficeContentSharing(tasks, inProject, false, "carl");
  expect(off).toEqual({ entries: [], follows: false });
  expect([role(off, "ben"), role(off, "anna")]).toEqual([null, "manage"]);
  expect(backOfficeSharingFromProject(inProject)).toBe(true);

  // Without a project: the rule's entries (tasks: everyone; calendar entries: the creator) and the assignee.
  const loose = record("tasks", { name: "Task" });
  expect(backOfficeSharingFromProject(loose)).toBe(false);
  expect(backOfficeContentSharing(tasks, loose, true, "carl")).toEqual({ entries: [{ kind: "firm", role: "edit" }, { kind: "user", id: "carl", role: "edit" }], follows: false });
  expect(backOfficeContentSharing(object("calendarEntries"), record("calendarEntries", { name: "Hearing" }), true, "carl"))
    .toEqual({ entries: [{ kind: "user", id: "carl", role: "edit" }], follows: false });
  expect(backOfficeContentSharing({ id: "tasks", accessRule: { newRecords: "creator" } }, loose, true, "anna")).toEqual({ entries: [], follows: false });
  // Another assignee swaps only theirs; a share at view becomes edit for the assignee.
  const sharing: BackOfficeSharing = { entries: [{ kind: "user", id: "dora", role: "view" }, { kind: "user", id: "carl", role: "edit" }], follows: false };
  const shared = { ...loose, sharing };
  expect(backOfficeContentSharing(tasks, loose, true, "dora", { record: shared, assigneeUserId: "carl" }))
    .toEqual({ entries: [{ kind: "user", id: "dora", role: "edit" }], follows: false });
  expect(backOfficeContentSharing(tasks, loose, true, "eva", { record: shared, assigneeUserId: "carl" }))
    .toEqual({ entries: [{ kind: "user", id: "dora", role: "view" }, { kind: "user", id: "eva", role: "edit" }], follows: false });
  // Taken out of its project: what a new record gets.
  expect(backOfficeContentSharing(tasks, loose, true, null, { record: withBackOfficeSharing(inProject, on), assigneeUserId: "carl" }))
    .toEqual({ entries: [{ kind: "firm", role: "edit" }], follows: false });
});

test("tasks and calendar entries link to matters, clients, people and organisations; a model without those links gets them", () => {
  const links = (model: BackOfficeModel, id: string) => model.objects.find(item => item.id === id)?.fields
    .filter(field => field.type === "relation" && field.multiple && field.id !== "tasks").map(field => [field.id, field.target]);
  const expected = [["matters", "matters"], ["clients", "clients"], ["people", "people"], ["companies", "companies"]];
  expect(links(defaultBackOfficeModel(11), "tasks")).toEqual(expected);
  expect(links(defaultBackOfficeModel(11), "calendarEntries")).toEqual(expected);
  const current = defaultBackOfficeModel();
  const before = { ...current, objects: current.objects.map(item => item.id !== "tasks" ? item : { ...item, fields: item.fields.filter(field => field.id !== "people" && field.id !== "companies") }) };
  const upgraded = upgradeBackOfficeModel(before);
  expect(links(upgraded, "tasks")?.map(([id]) => id).sort()).toEqual(["clients", "companies", "matters", "people"]);
  expect(upgraded.revision).toBe(before.revision + 1);
  expect(upgradeBackOfficeModel(upgraded)).toBe(upgraded);
});

test("the closed choices of tasks and calendar entries keep exactly their shipped options", () => {
  const change = (objectId: string, fieldId: string, options: (before: string[]) => string[]) => BackOfficeModelSchema.parse({ ...model, revision: model.revision + 1,
    objects: model.objects.map(item => item.id !== objectId ? item : { ...item, fields: item.fields.map(field => field.id !== fieldId ? field
      : { ...field, label: `${field.label} (renamed)`, options: options(field.options) }) }) });
  for (const [objectId, fieldId] of [["tasks", "status"], ["tasks", "priority"], ["tasks", "origin"], ["calendarEntries", "kind"], ["calendarEntries", "status"], ["calendarEntries", "provenance"]]) {
    expect(() => assertModelChange(model, change(objectId, fieldId, options => [...options, "Extra"]))).toThrow("shipped options");
    expect(() => assertModelChange(model, change(objectId, fieldId, options => [...options].reverse()))).toThrow("shipped options");
    expect(() => assertModelChange(model, change(objectId, fieldId, options => options))).not.toThrow();
  }
  // Other selections may still gain options.
  expect(() => assertModelChange(model, change("matters", "status", options => [...options, "Archived"]))).not.toThrow();
});

test("firm-only and iCal-backed fields are named for the functions that refuse them", () => {
  expect(backOfficeFirmOnlyFields("tasks", ["name", "noteCount", "intakeEndpointId", "lastLocalRunAt"])).toEqual(["noteCount", "intakeEndpointId"]);
  expect(backOfficeFirmOnlyFields("matters", ["noteCount"])).toEqual([]);
  expect(backOfficeFirmOnlyFields("constructor", ["noteCount"])).toEqual([]);
  expect(backOfficeIcalMissing("calendarEntries", ["start"])).toBe(true);
  expect(backOfficeIcalMissing("calendarEntries", ["start", "icalFile"])).toBe(false);
  expect(backOfficeIcalMissing("calendarEntries", ["verified", "project"])).toBe(false);
  expect(backOfficeIcalMissing("tasks", ["name"])).toBe(false);
});

test("template 12 adds notes and Tabular Reviews, shown, and their runs, internal, as project content; an upgrade from 11 keeps the firm's fields", () => {
  const ids = (version: number) => defaultBackOfficeModel(version).objects.map(item => item.id);
  expect(ids(12).slice(ids(12).indexOf("calendarEntries"), ids(12).indexOf("calendarEntries") + 4)).toEqual(["calendarEntries", "notes", "reviews", "reviewRuns"]);
  expect(ids(11).filter(id => ["notes", "reviews", "reviewRuns"].includes(id))).toEqual([]);
  expect(["notes", "reviews", "reviewRuns"].map(id => isInternalBackOfficeObject(id))).toEqual([false, false, true]);
  // A firm's own field on tasks stays; the new types come.
  const eleven = defaultBackOfficeModel(11);
  const mine = { ...eleven, objects: eleven.objects.map(item => item.id !== "tasks" ? item : { ...item, fields: [...item.fields, BackOfficeFieldSchema.parse({ id: "billable", label: "Billable", type: "boolean" })] }) };
  const twelve = upgradeBackOfficeModel(mine, defaultBackOfficeModel(12));
  expect(twelve.templateVersion).toBe(12);
  expect(object("tasks", twelve).fields.some(field => field.id === "billable")).toBe(true);
  expect(() => assertModelChange(mine, twelve)).not.toThrow();
  // At 12, a firm-added field of a note stays, and an upgrade leaves the model as it is.
  const extended = { ...twelve, objects: twelve.objects.map(item => item.id !== "notes" ? item : { ...item, fields: [...item.fields, BackOfficeFieldSchema.parse({ id: "billable", label: "Billable", type: "boolean" })] }) };
  expect(upgradeBackOfficeModel(extended, defaultBackOfficeModel(12))).toBe(extended);
  expect(BACK_OFFICE_ITEM_SCREEN_FIELDS.notes).toEqual(["name", "body", "bodyFile", "project", "itemKey"]);
  expect(BACK_OFFICE_BODY_FIELDS.notes).toEqual(["body", "bodyFile"]);
  expect(BACK_OFFICE_PLUMBING_FIELDS.reviews).toEqual(["reviewFile", "itemKey"]);
  // Fixed options with readable values; limits.
  const reviews = object("reviews", twelve);
  expect(reviews.fields.find(field => field.id === "status")?.options).toEqual(["Draft", "Running", "Complete", "Needs review", "Cancelled", "Interrupted"]);
  const renamed = BackOfficeModelSchema.parse({ ...twelve, revision: twelve.revision + 1, objects: twelve.objects.map(item => item.id !== "reviews" ? item
    : { ...item, fields: item.fields.map(field => field.id === "status" ? { ...field, options: [...field.options].reverse() } : field) }) });
  expect(() => assertModelChange(twelve, renamed)).toThrow("shipped options");
  expect(() => validateBackOfficeValues(reviews, { name: "Review", status: "complete" })).toThrow("Status");
  validateBackOfficeValues(object("notes", twelve), { name: "Hallo", body: "x".repeat(16_000) });
  expect(() => validateBackOfficeValues(object("notes", twelve), { name: "Hallo", body: "x".repeat(16_001) })).toThrow("16000");
  expect(() => validateBackOfficeValues(reviews, { name: "x".repeat(181) })).toThrow("180");
});

test("a project item's id is a UUID v5 of its project, kind and key, the key's case not counting", () => {
  const project = crypto.randomUUID();
  const id = projectItemRecordId(project, "note", "Brief-1a2b3c4d.md");
  expect(id).toBe(uuidV5(`${project}\nnote\nbrief-1a2b3c4d.md`, PROJECT_ITEM_NAMESPACE));
  expect(projectItemRecordId(project.toUpperCase(), "note", "BRIEF-1a2b3c4d.md")).toBe(id);
  // NFC: a decomposed umlaut is the same key.
  expect(projectItemRecordId(project, "note", "Ga\u0308ste.md")).toBe(projectItemRecordId(project, "note", "G\u00e4ste.md"));
  expect(projectItemRecordId(project, "review", "Brief-1a2b3c4d.md")).not.toBe(id);
  expect(projectItemRecordId(crypto.randomUUID(), "note", "Brief-1a2b3c4d.md")).not.toBe(id);
  // Long names hash as node does (several SHA-1 blocks).
  const long = "Notiz ".repeat(40) + ".md";
  expect(projectItemRecordId(project, "note", long)).toBe(uuidV5(`${project}\nnote\n${long.toLowerCase()}`, PROJECT_ITEM_NAMESPACE));
  expect(PROJECT_ITEM_NAMESPACE).not.toBe("6281741f-e6d1-4d70-8748-2e550f055f0b");
  expect(noteTitleOf("Hallo-ee006b29 (Anna, 2026-12-01).md")).toBe("Hallo (Anna, 2026-12-01)");
  expect(noteTitleOf("Hallo-ee006b29.md")).toBe("Hallo");
});

test("a review's stored status is shown as its option and back; an unknown value stays as it is", () => {
  const statuses = ["draft", "running", "complete", "needs_review", "cancelled", "interrupted"];
  const options = defaultBackOfficeModel().objects.find(object => object.id === "reviews")?.fields.find(field => field.id === "status")?.options;
  expect(statuses.map(backOfficeReviewStatusLabel)).toEqual(options ?? []);
  for (const status of statuses) expect(backOfficeReviewStatusOf(backOfficeReviewStatusLabel(status))).toBe(status);
  expect(backOfficeReviewStatusLabel("paused")).toBe("paused");
  expect(backOfficeReviewStatusOf("Paused")).toBe("Paused");
});

test("a project item's shape: its project, key and id, and exactly one body unless archived", () => {
  const project = crypto.randomUUID(), review = crypto.randomUUID(), run = crypto.randomUUID();
  const file = BackOfficeFilesSchema.parse([{ id: crypto.randomUUID(), recordId: crypto.randomUUID(), fieldId: "bodyFile", name: "a.md", size: 1, contentType: "text/markdown", sha256: "0".repeat(64) }]);
  const item = (objectId: string, key: string, kind: "note" | "review" | "run", values: BackOfficeRecord["values"], archivedAt: string | null = null) =>
    ({ id: projectItemRecordId(project, kind, key), objectId, values: { name: "Item", project, itemKey: key, ...values }, archivedAt });
  expect(backOfficeItemShapeError(item("notes", "Brief.md", "note", { body: "" }))).toBeNull();
  expect(backOfficeItemShapeError(item("notes", "Brief.md", "note", { bodyFile: file }))).toBeNull();
  expect(backOfficeItemShapeError(item("notes", "Brief.md", "note", { body: "Text", bodyFile: file }))).toContain("exactly one");
  expect(backOfficeItemShapeError(item("notes", "Brief.md", "note", {}))).toContain("exactly one");
  expect(backOfficeItemShapeError(item("notes", "Brief.md", "note", {}, new Date(0).toISOString()))).toBeNull();
  expect(backOfficeItemShapeError(item("notes", ".hidden.md", "note", { body: "" }))).toContain("key");
  expect(backOfficeItemShapeError(item("notes", "Brief.txt", "note", { body: "" }))).toContain("key");
  expect(backOfficeItemShapeError({ ...item("notes", "Brief.md", "note", { body: "" }), id: crypto.randomUUID() })).toContain("id");
  expect(backOfficeItemShapeError({ ...item("notes", "Brief.md", "note", { body: "" }), values: { itemKey: "Brief.md", body: "" } })).toContain("project");
  expect(backOfficeItemShapeError(item("reviews", `${review}.json`, "review", { reviewFile: file }))).toBeNull();
  expect(backOfficeItemShapeError(item("reviews", `${review}.json`, "note", { reviewFile: file }))).toContain("id");
  expect(backOfficeItemShapeError(item("reviews", "history/x.json", "review", { reviewFile: file }))).toContain("key");
  const runKey = `history/${review}-${run}.json`;
  expect(backOfficeItemShapeError(item("reviewRuns", runKey, "run", { runFile: file, review: projectItemRecordId(project, "review", `${review}.json`) }))).toBeNull();
  expect(backOfficeItemShapeError(item("reviewRuns", runKey, "run", { runFile: file, review: crypto.randomUUID() }))).toContain("Tabular Review");
  expect(backOfficeItemShapeError(record("tasks", { name: "Task" }))).toBeNull();
});

test("a folder connection (template 13): internal, in its project, its id from its connection ID, its folder by its kind, shared only when it says so", () => {
  const project = "0F8FAD5B-D9CB-469F-A165-70867728950E";
  // Computed with node's SHA-1 (uuidV5 below); the firm's contract must give the same.
  const vectors: [string, string][] = [["3e4c1f62-9d3a-4b8e-8f1a-2c7d5e6b9a01", "6f97dccb-6e2a-5e88-b3e2-48ae824e9eef"], ["7A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D", "56ffb12b-5cc1-5e69-b3cd-0fbb9f9d126e"]];
  for (const [connection, id] of vectors) {
    expect(projectItemRecordId(project, "folder", connection)).toBe(id);
    expect(uuidV5(`${project.toLowerCase()}\nfolder\n${connection.toLowerCase()}`, PROJECT_ITEM_NAMESPACE)).toBe(id);
  }
  expect(defaultBackOfficeModel(12).objects.some(item => item.id === "folderConnections")).toBe(false);
  const connections = object("folderConnections", defaultBackOfficeModel());
  expect(connections.fields.map(field => field.id)).toEqual(["name", "project", "kind", "position", "legalStorageFolder", "remote", "shared", "connectionId"]);
  expect(connections.fields.find(field => field.id === "kind")?.options).toEqual(["Legal storage", "Cloud storage"]);
  expect(isInternalBackOfficeObject("folderConnections")).toBe(true);
  const connectionId = vectors[0][0], folder = crypto.randomUUID();
  const values = { name: "Akte", project, kind: "Legal storage", position: 0, legalStorageFolder: folder, shared: true, connectionId };
  const item = { id: vectors[0][1], objectId: "folderConnections", values, archivedAt: null };
  expect(backOfficeItemShapeError(item)).toBeNull();
  expect(backOfficeItemShapeError({ ...item, values: { ...values, kind: "Cloud storage", legalStorageFolder: null, remote: "{}" } })).toBeNull();
  const shape = (change: BackOfficeRecord["values"], id = item.id) => backOfficeItemShapeError({ ...item, id, values: { ...values, ...change } });
  expect(shape({ project: "Akte" })).toBe("A folder connection belongs to a project.");
  expect(shape({ connectionId: "main" })).toBe("A folder connection has no valid connection ID.");
  expect(shape({}, crypto.randomUUID())).toBe("A folder connection's id does not match its project and connection ID.");
  const wrongs: BackOfficeRecord["values"][] = [{ kind: "Local" }, { kind: null }, { legalStorageFolder: "Akte" }, { remote: "{}" }, { kind: "Cloud storage" }];
  for (const wrong of wrongs)
    expect(shape(wrong)).toBe("A folder connection names one folder, in Legal storage or in a cloud storage.");
  for (const position of [-1, 1.5, null]) expect(shape({ position })).toBe("A folder connection has its place in its project's list.");
  validateBackOfficeValues(connections, values);
  expect(() => validateBackOfficeValues(connections, { ...values, kind: "Local" })).toThrow("Kind");
  // It follows its project only while it is shared; off, its owner's alone.
  const record = (shared: boolean) => BackOfficeRecordSchema.parse({ id: item.id, objectId: "folderConnections", values: { ...values, shared }, revision: 1, schemaRevision: 1,
    ownerId: "anna", access: "members", members: [], archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  expect(backOfficeContentSharing(connections, record(true), true, null)).toEqual({ entries: [], follows: true });
  expect(backOfficeContentSharing(connections, record(false), true, null)).toEqual({ entries: [], follows: false });
  expect(backOfficeContentSharing(connections, record(true), false, null)).toEqual({ entries: [], follows: false });
  expect([backOfficeRecordContainer(record(true)), backOfficeSharingFromProject(record(false))]).toEqual([`project:${project.toLowerCase()}`, true]);
});
