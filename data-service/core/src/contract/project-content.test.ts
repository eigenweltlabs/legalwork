import { expect, test } from "vitest";
import {
  BACK_OFFICE_PLACED_TYPES, BACK_OFFICE_TEMPLATE, PROJECT_ITEM_NAMESPACE, backOfficeItemShapeError, backOfficeReviewStatusLabel, backOfficeReviewStatusOf, projectItemRecordId, BackOfficeModelSchema, BackOfficeRecordSchema, assertModelChange, backOfficeContentSharing,
  backOfficeFirmOnlyFields, backOfficeIcalMissing, backOfficeRecordContainer, backOfficeRecordLinks, backOfficeRecordRole, backOfficeSharingFromProject,
  defaultBackOfficeModel, isInternalBackOfficeObject, upgradeBackOfficeModel, validateBackOfficeValues, withBackOfficeSharing,
  type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSharing,
} from "./back-office.ts";
import { uuidV5 } from "../back-office/matter-projects.ts";

// The same cases as LegalWork's apps/server/src/back-office/project-content.test.ts.
// Tasks (template 10) and calendar entries (11, shipped by a later version): a project's content.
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

test("tasks come with template 10, calendar entries with 11", () => {
  const ids = (version: number) => defaultBackOfficeModel(version).objects.map(item => item.id).filter(id => id === "tasks" || id === "calendarEntries");
  expect(BACK_OFFICE_TEMPLATE).toBe(13);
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
  expect(() => validateBackOfficeValues(object("calendarEntries"), { name: "Hearing", start: "next Monday" })).toThrow("Start");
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

test("a project item's id is LegalWork's: the same vectors as its contract gives, a UUID v5 by node's SHA-1", () => {
  const project = "0F8FAD5B-D9CB-469F-A165-70867728950E", review = "3e4c1f62-9d3a-4b8e-8f1a-2c7d5e6b9a01";
  // Computed with LegalWork's packages/types/src/back-office.ts (fba4538c7).
  const vectors: [Parameters<typeof projectItemRecordId>[1], string, string][] = [
    ["note", "Brief-1a2b3c4d.md", "a0c0d92d-35c0-5d47-a923-bcbe33b6cb8c"],
    ["note", "G\u00e4ste.md", "b1bb8b55-f3c6-588d-8e26-ffeaf054cf6e"],
    ["review", `${review}.json`, "57e902a4-00b6-5f8f-aa59-7dcbc7f736d6"],
    ["run", `history/${review}-7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.json`, "00d1c392-4f05-5470-b94b-d97678ab6eff"],
    ["note", `${"Notiz ".repeat(40)}.md`, "b152c1f9-2488-548a-9e69-b57acbc169a0"],
  ];
  for (const [kind, key, id] of vectors) {
    expect(projectItemRecordId(project, kind, key)).toBe(id);
    expect(uuidV5(`${project.toLowerCase()}\n${kind}\n${key.toLowerCase()}`, PROJECT_ITEM_NAMESPACE)).toBe(id);
  }
  // Decomposed, upper case: the same item.
  expect(projectItemRecordId(project.toLowerCase(), "note", "GA\u0308STE.md")).toBe("b1bb8b55-f3c6-588d-8e26-ffeaf054cf6e");
  const run = projectItemRecordId(project, "run", vectors[3][1]);
  const item = { id: run, objectId: "reviewRuns", values: { name: "Review", project, itemKey: vectors[3][1], review: vectors[2][2], runFile: [] }, archivedAt: null };
  expect(backOfficeItemShapeError(item)).toContain("exactly one");
  expect(backOfficeItemShapeError({ ...item, values: { ...item.values, review: crypto.randomUUID() } })).toContain("its Tabular Review");
});

test("a Tabular Review's stored status and its readable option, both ways; an unknown one stays as it is", () => {
  expect(["draft", "needs_review", "interrupted"].map(backOfficeReviewStatusLabel)).toEqual(["Draft", "Needs review", "Interrupted"]);
  expect(["Draft", "Needs review", "Interrupted"].map(backOfficeReviewStatusOf)).toEqual(["draft", "needs_review", "interrupted"]);
  expect([backOfficeReviewStatusLabel("paused"), backOfficeReviewStatusOf("Paused"), backOfficeReviewStatusLabel("constructor")]).toEqual(["paused", "Paused", "constructor"]);
});

test("a folder connection (template 13): internal, in its project, its id from its connection ID, its folder by its kind, shared only when it says so", () => {
  const project = "0F8FAD5B-D9CB-469F-A165-70867728950E";
  // Computed with node's SHA-1 (uuidV5 below); LegalWork's contract must give the same.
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
