import { describe, expect, test } from "bun:test";
import { AppBridgeParams, AppBridgeResults, AppContextSchema, appSecretNames } from "@legalwork/types/apps";
import { BackOfficeObjectSchema, BackOfficeRecordSchema } from "@legalwork/types/back-office";
import { money } from "./money";
import { taskFilter } from "./store";
import { given } from "./tasks";
import { secret } from "./web";
import type { CalendarEntryValues, DeadlineInput, ProjectDetails, TaskValues } from "../types";
import {
  archiveParams, changedAreas, changedValues, conflictDetails, createParams, isAppContext, isWireRecord, readResult, sameValue, toAppRecord, toObjectDef, updateParams,
  type WireRecord,
} from "./wire";

// What the kit sends must pass the host's schemas, and what the host answers must read as the kit expects.
const ID = "3f6d1c2a-8b4e-4f7a-9c1d-2e5b8a7f6c30";
const CLIENT = "8a1c3f52-2b6d-4c55-9b1e-1f0a6e2d3c41";

const stored: WireRecord = BackOfficeRecordSchema.parse({
  id: ID, objectId: "matters", revision: 4, schemaRevision: 2, ownerId: "u1",
  values: { name: "Alpha lease", fee: money(1250.5), client: CLIENT, areas: ["Tax"], links: [{ label: "Register", url: "https://register.example" }], billable: false },
  createdAt: "2026-01-01T09:00:00.000Z", updatedAt: "2026-02-01T09:00:00.000Z", archivedAt: null,
});

describe("what the kit sends", () => {
  const save = AppBridgeParams["db.save"];

  test("a new record: the app's ID, create, revision 0, no empty values", () => {
    const params = createParams("matters", ID, { name: "New matter", client: null, hours: undefined });
    expect(params).toEqual({ objectId: "matters", id: ID, create: true, revision: 0, values: { name: "New matter" } });
    expect(save.parse(params)).toMatchObject(params);
  });

  test("a change: the revision read, and what was read of exactly the changed fields", () => {
    const changes = changedValues(stored.values, { name: "Alpha lease (renewal)", fee: money(1250.5), billable: true, client: null });
    expect(changes).toEqual({ name: "Alpha lease (renewal)", billable: true, client: null });
    const params = updateParams(stored, changes);
    expect(params).toEqual({
      objectId: "matters", id: ID, revision: 4,
      values: { name: "Alpha lease (renewal)", billable: true, client: null },
      expectedValues: { name: "Alpha lease", billable: false, client: CLIENT },
    });
    expect(save.safeParse(params).success).toBe(true);
  });

  test("a field the record never had is expected empty", () => {
    expect(updateParams(stored, { hours: 2 }).expectedValues).toEqual({ hours: null });
  });

  test("archive and restore carry no values", () => {
    expect(archiveParams(stored, true)).toEqual({ objectId: "matters", id: ID, revision: 4, values: {}, archived: true });
    expect(save.safeParse(archiveParams(stored, false)).success).toBe(true);
  });

  test("reads and UI calls", () => {
    expect(AppBridgeParams["db.list"].safeParse({ objectId: "matters", archived: true }).success).toBe(true);
    expect(AppBridgeParams["db.get"].safeParse({ objectId: "matters", id: ID }).success).toBe(true);
    expect(AppBridgeParams["db.schema"].safeParse({}).success).toBe(true);
    expect(AppBridgeParams["ui.openRecord"].safeParse({ objectId: "matters", id: ID }).success).toBe(true);
    expect(AppBridgeParams["ui.askAssistant"].safeParse({ prompt: "Draft the engagement letter" }).success).toBe(true);
    expect(AppBridgeParams["ui.askAssistant"].safeParse({ prompt: " " }).success).toBe(false);
    for (const tone of ["neutral", "success", "warning", "danger"]) expect(AppBridgeParams["ui.toast"].safeParse({ message: "Saved", tone }).success).toBe(true);
  });

  test("values compare by content, not key order; a missing value is none", () => {
    expect(sameValue({ amountMinor: 1, currency: "EUR" }, { currency: "EUR", amountMinor: 1 })).toBe(true);
    expect(sameValue(undefined, null)).toBe(true);
    expect(sameValue(["a", "b"], ["b", "a"])).toBe(false);
  });
});

describe("what the kit reads", () => {
  test("a Back Office record as the host returns it", () => {
    const result = AppBridgeResults["db.list"].parse({ records: [stored] });
    expect(readResult["db.list"](result).records[0]?.id).toBe(ID);
    expect(readResult["db.get"]({ record: null })).toEqual({ record: null });
    expect(readResult["db.save"](AppBridgeResults["db.save"].parse({ record: stored })).record.revision).toBe(4);
  });

  test("an answer of another shape is refused", () => {
    expect(() => readResult["db.list"]({ records: [{ id: ID }] })).toThrow(/db.list/);
    expect(() => readResult["db.get"](null)).toThrow();
    expect(isWireRecord({ ...stored, archivedAt: 5 })).toBe(false);
  });

  test("the model as db.schema answers it", () => {
    const object = BackOfficeObjectSchema.parse({
      id: "matters", label: "Matter", plural: "Matters",
      fields: [{ id: "name", label: "Name", type: "text", required: true }, { id: "client", label: "Client", type: "relation", target: "clients" }, { id: "status", label: "Status", type: "select", options: ["Open", "Closed"] }],
    });
    const schema = readResult["db.schema"](AppBridgeResults["db.schema"].parse({ directoryId: "d1", objects: [object], canEdit: true }));
    const definition = toObjectDef(schema.objects[0] ?? object);
    expect(definition).toEqual({
      id: "matters", label: "Matter", plural: "Matters", description: "",
      fields: [
        { id: "name", label: "Name", type: "text", required: true, options: [], multiple: false },
        { id: "client", label: "Client", type: "relation", required: false, options: [], target: "clients", multiple: false },
        { id: "status", label: "Status", type: "select", required: false, options: ["Open", "Closed"], multiple: false },
      ],
    });
    expect(toObjectDef(schema.objects[0] ?? object)).toBe(definition);
  });

  test("the context", () => {
    const context = AppContextSchema.parse({ app: { id: "deadlines", name: "Deadlines", version: "1.0.0" }, surface: "project", project: { id: "p1", name: "Alpha" }, theme: "dark", locale: "de", mode: "check" });
    expect(isAppContext(context)).toBe(true);
    expect(readResult["context.get"](context)).toEqual(context);
    expect(isAppContext({ ...context, theme: "sepia" })).toBe(false);
  });

  test("a conflict's details: the record as it is now and the fields that collided", () => {
    expect(conflictDetails({ record: stored, fields: ["name", 3] })).toEqual({ record: stored, fields: ["name"] });
    expect(conflictDetails({ record: { id: ID } })).toBeNull();
    expect(conflictDetails(undefined)).toBeNull();
  });

  test("the app's record: archived as a flag, values a copy, the same object for the same read", () => {
    const record = toAppRecord(stored);
    expect(record).toEqual({ id: ID, objectId: "matters", values: stored.values, createdAt: stored.createdAt, updatedAt: stored.updatedAt, archived: false, ownerId: "u1" });
    expect(record.values).not.toBe(stored.values);
    expect(toAppRecord(stored)).toBe(record);
    expect(toAppRecord({ ...stored, archivedAt: "2026-03-01T00:00:00.000Z" }).archived).toBe(true);
  });
});

describe("tasks, the calendar and deadlines", () => {
  const task = {
    id: "t1", title: "File the appeal", description: "", status: "open", priority: 2, tags: ["appeal"], dueDate: "2026-03-02", assigneeUserId: null, assigneeName: null,
    projectId: "ws_1", createdAt: "2026-02-13T09:00:00.000Z", updatedAt: "2026-02-13T09:00:00.000Z",
  };
  const calculation = {
    rule: "de-zpo-517", deadlineDay: "2026-03-13", cutoff: "2026-03-13T23:00:00.000Z", timeZone: "Europe/Berlin", trace: ["Start on 2026-02-14."],
    sources: ["https://www.gesetze-im-internet.de/zpo/__517.html"], skill: "de-civil-deadlines", version: "2026.10.04.1", input: { rule: "de-zpo-517", triggerDate: "2026-02-13" },
  };
  const entry = {
    id: "c1", itemId: "c1", kind: "deadline", title: "Appeal", start: "2026-03-13", end: null, allDay: true, timeZone: "Europe/Berlin", status: "active",
    projectId: "ws_1", projectName: "Alpha lease", general: false, verified: false, recurring: false, origin: "calculated", revision: 1, calculation,
  };
  const target = { itemId: ID, projectId: "ws_1", revision: 1 };
  const facts = { rule: "de-zpo-517" as const, triggerDate: "2026-02-13", source: "Acknowledgement of receipt" };

  test("what the host answers reads as the kit expects", () => {
    expect(readResult["tasks.list"](AppBridgeResults["tasks.list"].parse({ tasks: [task] })).tasks[0]?.title).toBe("File the appeal");
    expect(readResult["tasks.get"](AppBridgeResults["tasks.get"].parse({ task: null }))).toEqual({ task: null });
    expect(readResult["tasks.save"](AppBridgeResults["tasks.save"].parse({ task })).task.status).toBe("open");
    expect(readResult["deadlines.calculate"](AppBridgeResults["deadlines.calculate"].parse({ calculation })).calculation.deadlineDay).toBe("2026-03-13");
    expect(readResult["deadlines.rules"](AppBridgeResults["deadlines.rules"].parse({ rules: [{ rule: "us-frcp-6-days", jurisdiction: "US-FED", timeZone: null, sources: [] }] })).rules[0]?.timeZone).toBeNull();
    expect(readResult["calendar.list"](AppBridgeResults["calendar.list"].parse({ entries: [entry, { ...entry, id: "c2", origin: "manual", calculation: null }] })).entries.map((each) => each.origin)).toEqual(["calculated", "manual"]);
    expect(readResult["calendar.addDeadline"](AppBridgeResults["calendar.addDeadline"].parse({ entry })).entry.calculation?.rule).toBe("de-zpo-517");
    // An entry of no project is kept with the assistant's; a due task has no revision to change it by.
    expect(readResult["calendar.add"](AppBridgeResults["calendar.add"].parse({ entry: { ...entry, general: true, projectName: "Assistant" } })).entry.general).toBe(true);
    expect(readResult["calendar.list"](AppBridgeResults["calendar.list"].parse({ entries: [{ ...entry, kind: "task", revision: null, calculation: null, origin: "manual" }] })).entries[0]?.revision).toBeNull();
    expect(readResult["calendar.update"](AppBridgeResults["calendar.update"].parse({ entry: { ...entry, revision: 2 } })).entry.revision).toBe(2);
    expect(readResult["calendar.confirm"](AppBridgeResults["calendar.confirm"].parse({ entry: { ...entry, verified: true, revision: 2 } })).entry.verified).toBe(true);
    expect(readResult["calendar.remove"](AppBridgeResults["calendar.remove"].parse(null))).toBeNull();
    expect(readResult["projects.list"](AppBridgeResults["projects.list"].parse({ projects: [{ id: "ws_1", name: "Alpha lease" }] })).projects).toEqual([{ id: "ws_1", name: "Alpha lease" }]);
    expect(readResult["project.records"](AppBridgeResults["project.records"].parse({ records: [stored] })).records[0]?.id).toBe(ID);
    const details: ProjectDetails = { id: "ws_1", name: "Müller ./. Schmidt", fields: [
      { id: "court", label: "Gericht", type: "text", value: "LG Berlin II", records: [], unavailable: 0 },
      { id: "client", label: "Mandant", type: "record", value: "Müller GmbH", records: [{ objectId: "clients", id: ID, name: "Müller GmbH" }], unavailable: 1 },
    ] };
    expect(readResult["project.details"](AppBridgeResults["project.details"].parse({ project: details })).project).toEqual(details);
    expect(readResult["project.details"](AppBridgeResults["project.details"].parse({ project: null })).project).toBeNull();
    const answer = { status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: "{\"hits\":0}" };
    expect(readResult["web.fetch"](AppBridgeResults["web.fetch"].parse(answer))).toEqual(answer);
  });

  test("an answer of another shape is refused, never passed on half-read", () => {
    const { dueDate: _dueDate, ...withoutDue } = task;
    expect(() => readResult["tasks.list"]({ tasks: [withoutDue] })).toThrow(/tasks.list/);
    expect(() => readResult["tasks.save"]({ task: { ...task, tags: "appeal" } })).toThrow(/tasks.save/);
    expect(() => readResult["deadlines.calculate"]({ calculation: { ...calculation, trace: "one step" } })).toThrow(/deadlines.calculate/);
    expect(() => readResult["calendar.list"]({ entries: [{ ...entry, verified: "no" }] })).toThrow(/calendar.list/);
    expect(() => readResult["calendar.add"]({ entry: { ...entry, calculation: { deadlineDay: "2026-03-13" } } })).toThrow(/calendar.add/);
    const { revision: _revision, ...withoutRevision } = entry;
    expect(() => readResult["calendar.update"]({ entry: withoutRevision })).toThrow(/calendar.update/);
    expect(() => readResult["calendar.confirm"]({ entry: { ...entry, general: "no" } })).toThrow(/calendar.confirm/);
    expect(() => readResult["projects.list"]({ projects: [{ id: "ws_1" }] })).toThrow(/projects.list/);
    expect(() => readResult["project.details"]({ project: { id: "ws_1", name: "Alpha", fields: [{ id: "court", label: "Court", type: "backoffice", value: null, records: [], unavailable: 0 }] } })).toThrow(/project.details/);
    expect(() => readResult["web.fetch"]({ status: 200, statusText: "OK", headers: { "x-count": 3 }, body: "" })).toThrow(/web.fetch/);
  });

  test("what the kit sends passes the host's schemas; a key given as undefined is a key not given", () => {
    const values: TaskValues = given({ title: "File the appeal", dueDate: "2026-03-02", projectId: undefined, description: undefined });
    expect(values).toEqual({ title: "File the appeal", dueDate: "2026-03-02" });
    expect(AppBridgeParams["tasks.save"].parse({ id: ID, create: true, values })).toEqual({ id: ID, create: true, values });
    // null clears; it is kept.
    expect<TaskValues>(given({ dueDate: null, assigneeUserId: undefined })).toEqual({ dueDate: null });
    // The facts of a deadline: the ones left open are left out, so the calculator asks for them.
    const input: DeadlineInput = given({ ...facts, region: undefined, judgmentComplete: true });
    expect(input).toEqual({ ...facts, judgmentComplete: true });
    expect<unknown>(AppBridgeParams["deadlines.calculate"].parse({ input })).toEqual({ input });
    expect(AppBridgeParams["calendar.addDeadline"].parse({ id: ID, title: "Appeal", input })).toMatchObject({ id: ID, title: "Appeal", input, description: "" });
    // A day of the app's own beside the facts is no call the host knows.
    expect(AppBridgeParams["calendar.addDeadline"].safeParse({ id: ID, title: "Appeal", input, start: "2026-04-01" }).success).toBe(false);
    expect(AppBridgeParams["calendar.add"].parse({ id: ID, title: "Hearing", start: "2026-05-04" })).toMatchObject({ kind: "deadline", description: "" });
    // Where an entry belongs: a project the app names, no project (null), or left to where the app is open.
    expect(AppBridgeParams["calendar.add"].parse({ id: ID, title: "Hearing", start: "2026-05-04", projectId: null }).projectId).toBeNull();
    expect(AppBridgeParams["calendar.addDeadline"].parse({ id: ID, title: "Appeal", input, projectId: "ws_2" }).projectId).toBe("ws_2");
    expect("projectId" in AppBridgeParams["calendar.addDeadline"].parse({ id: ID, title: "Appeal", input })).toBe(false);
    expect(AppBridgeParams["calendar.list"].parse({ from: "2026-01-01", to: "2027-01-01", projectId: "ws_2" })).toMatchObject({ projectId: "ws_2" });
    // A change names the entry as it was read; only the fields passed are sent.
    const change: CalendarEntryValues = given({ title: "Appeal (second instance)", status: undefined, end: null });
    expect(change).toEqual({ title: "Appeal (second instance)", end: null });
    expect<unknown>(AppBridgeParams["calendar.update"].parse({ ...target, values: change })).toEqual({ ...target, values: change });
    expect<unknown>(AppBridgeParams["calendar.update"].parse({ ...target, values: { input } })).toEqual({ ...target, values: { input } });
    expect(AppBridgeParams["calendar.update"].safeParse({ ...target, values: { verified: true } }).success).toBe(false);
    expect(AppBridgeParams["calendar.update"].safeParse({ itemId: ID, projectId: "ws_1", values: change }).success).toBe(false);
    expect(AppBridgeParams["calendar.confirm"].parse(target)).toEqual(target);
    expect(AppBridgeParams["calendar.remove"].parse(target)).toEqual(target);
    expect(AppBridgeParams["calendar.remove"].safeParse({ ...target, restore: true }).success).toBe(false);
    expect(AppBridgeParams["projects.list"].parse({})).toEqual({});
    // A request names a secret by its placeholder, never by a value.
    const request = { url: `https://api.pep-check.example/v1/search?key=${secret("PEP_API_KEY")}`, method: "POST" as const, headers: { authorization: `Bearer ${secret("PEP_API_KEY")}` }, body: "{}" };
    expect(AppBridgeParams["web.fetch"].parse(request)).toEqual(request);
    expect(appSecretNames(JSON.stringify(request))).toEqual(["PEP_API_KEY"]);
    expect(AppBridgeParams["web.fetch"].parse({ url: "https://api.pep-check.example/v1" })).toEqual({ url: "https://api.pep-check.example/v1", method: "GET", headers: {}, body: null });
    expect(AppBridgeParams["web.fetch"].safeParse({ ...request, method: "CONNECT" }).success).toBe(false);
  });

  test("a list of tasks is asked for the same way however its options are written", () => {
    expect(taskFilter({})).toEqual({});
    expect(taskFilter({ status: "open" })).toEqual({ statuses: ["open"] });
    expect(taskFilter({ projectId: "ws_1", status: ["open", "done", "open"] })).toEqual({ projectId: "ws_1", statuses: ["done", "open"] });
    expect(AppBridgeParams["tasks.list"].parse(taskFilter({ projectId: "ws_1", status: ["in_progress"] }))).toEqual({ projectId: "ws_1", statuses: ["in_progress"] });
  });

  test("a change names what changed; one that names nothing is everything", () => {
    expect(changedAreas(["tasks", "calendar"])).toEqual(["tasks", "calendar"]);
    expect(changedAreas(["calendar", "something new"])).toEqual(["calendar"]);
    expect(changedAreas(undefined)).toEqual(["records", "tasks", "calendar", "project"]);
  });
});
