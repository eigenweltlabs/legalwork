import { describe, expect, test } from "bun:test";
import { AppBridgeParams, AppBridgeResults, AppContextSchema } from "@legalwork/types/apps";
import { BackOfficeObjectSchema, BackOfficeRecordSchema } from "@legalwork/types/back-office";
import { money } from "./money";
import {
  archiveParams, changedValues, conflictDetails, createParams, isAppContext, isWireRecord, readResult, sameValue, toAppRecord, toObjectDef, updateParams,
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
