import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import {
  BACK_OFFICE_BUILT_IN_SINCE, BACK_OFFICE_HISTORY, BackOfficeAuditActorSchema, BackOfficeHistoryEntrySchema, BackOfficeObjectSchema, BackOfficeRecordSchema,
  backOfficeErasedRecord, backOfficeHistoryMode, backOfficeItemShapeError, backOfficePrivateRecord, defaultBackOfficeModel,
  projectItemRecordId, readableBackOfficeVersions, type BackOfficeModel,
} from "./back-office.ts";

const model = defaultBackOfficeModel();
const owner = "user_owner";
const at = new Date(0).toISOString();
const project = randomUUID();
const record = (objectId: string, values: Record<string, unknown>, id: string = randomUUID(), sharing?: unknown, ownerId = owner) => BackOfficeRecordSchema.parse({
  id, objectId, values, revision: 1, schemaRevision: 1, ownerId, createdAt: at, updatedAt: at, archivedAt: null,
  ...(sharing === undefined ? {} : { sharing }) });

test("the firm's SQL names the types, modes and templates of BACK_OFFICE_HISTORY (migrations/0014)", () => {
  const sql = readFileSync(new URL("../../migrations/0014_history_modes.sql", import.meta.url), "utf8");
  const list = sql.match(/CREATE FUNCTION public\.back_office_history_mode[\s\S]*?VALUES (.*?) AS h\(id, mode, since\)/s)?.[1] ?? "";
  const rows = [...list.matchAll(/\('(\w+)', '(\w+)', (\d+)\)/g)].map(([, id, mode, since]) => [id, mode, Number(since)]);
  expect(rows.sort()).toEqual(Object.entries(BACK_OFFICE_HISTORY).map(([id, mode]) => [id, mode, BACK_OFFICE_BUILT_IN_SINCE[id]]).sort());
});

test("a type's history mode is its list entry only as the model's built-in type", () => {
  for (const [id, mode] of Object.entries(BACK_OFFICE_HISTORY)) {
    expect(backOfficeHistoryMode(model, id)).toBe(mode);
    // A firm held back below the type's template with a type of its own under that id.
    const own = BackOfficeObjectSchema.parse({ id, label: id, plural: id, fields: [{ id: "name", label: "Name", type: "text", required: true, protected: true }] });
    const held: BackOfficeModel = { ...defaultBackOfficeModel(BACK_OFFICE_BUILT_IN_SINCE[id] - 1), objects: [...defaultBackOfficeModel(BACK_OFFICE_BUILT_IN_SINCE[id] - 1).objects, own] };
    expect(backOfficeHistoryMode(held, id)).toBe("signed");
  }
  // Archived (a stored model only: a model change cannot archive a protected type), it is still the built-in type.
  const archived: BackOfficeModel = { ...model, objects: model.objects.map(object => object.id in BACK_OFFICE_HISTORY ? { ...object, archived: true } : object) };
  for (const [id, mode] of Object.entries(BACK_OFFICE_HISTORY)) expect(backOfficeHistoryMode(archived, id)).toBe(mode);
  for (const id of ["matters", "clients", "people", "companies", "projectLinks", "timeEntries", "invoices", "custom_x"])
    expect(backOfficeHistoryMode(model, id)).toBe("signed");
});

test("a private record: plain, and read by its owner alone now", () => {
  const task = (sharing: unknown, values: Record<string, unknown> = {}) => record("tasks", { name: "T", ...values }, randomUUID(), sharing);
  expect(backOfficePrivateRecord(task({ entries: [], follows: false }), model, false)).toBe(true);
  expect(backOfficePrivateRecord(task({ entries: [{ kind: "user", id: owner, role: "manage" }], follows: false }), model, false)).toBe(true);
  expect(backOfficePrivateRecord(task({ entries: [{ kind: "user", id: "user_other", role: "view" }], follows: false }), model, false)).toBe(false);
  expect(backOfficePrivateRecord(task({ entries: [{ kind: "firm", role: "edit" }], follows: false }), model, false)).toBe(false);
  // In a project: the project's switch decides, not what is stored.
  expect(backOfficePrivateRecord(task({ entries: [], follows: true }, { project }), model, false)).toBe(true);
  expect(backOfficePrivateRecord(task({ entries: [], follows: false }, { project }), model, true)).toBe(false);
  const folder = (shared: boolean) => record("folderConnections", { project, shared }, randomUUID(), { entries: [], follows: false });
  expect(backOfficePrivateRecord(folder(false), model, true)).toBe(true);
  expect(backOfficePrivateRecord(folder(true), model, true)).toBe(false);
  // Signed types never are.
  expect(backOfficePrivateRecord(record("matters", { name: "M" }, randomUUID(), { entries: [], follows: false }), model, false)).toBe(false);
});

test("an erased record keeps only where it is and what names it, and still fits its type", () => {
  const key = "Secret title.md", id = projectItemRecordId(project, "note", key);
  const note = record("notes", { name: "Secret title", body: "Secret", project, itemKey: key }, id);
  const erased = backOfficeErasedRecord(note, at);
  expect(erased).toMatchObject({ values: { name: "Erased", project, itemKey: key }, revision: 2, updatedAt: at, archivedAt: at });
  expect(Object.keys(erased.values).sort()).toEqual(["itemKey", "name", "project"]);
  expect(backOfficeItemShapeError(erased)).toBeNull();
  expect(backOfficeErasedRecord(record("tasks", { name: "T", description: "D", project }), at).values).toEqual({ name: "Erased", project });
  // A connection to a cloud folder loses where the folder is; it still fits its type.
  const connectionId = randomUUID();
  const cloud = record("folderConnections", { name: "Akten", project, connectionId, kind: "Cloud storage", position: 0, shared: false,
    remote: "{\"service\":\"nextcloud\",\"path\":\"Mandanten/Müller\"}" }, projectItemRecordId(project, "folder", connectionId));
  const gone = backOfficeErasedRecord(cloud, at);
  expect(gone.values).toEqual({ name: "Erased", project, connectionId, kind: "Cloud storage", position: 0, remote: "" });
  expect(backOfficeItemShapeError(gone)).toBeNull();
});

test("plain versions read as history items, newest first, without proof, filtered by what the reader sees", () => {
  const actor = { userId: owner, model: false, edit: true, finance: false };
  const hidden = record("matters", { name: "Hidden" }, randomUUID(), { entries: [], follows: false }, "user_other");
  const task = record("tasks", { name: "T", matters: [hidden.id] }, randomUUID(), { entries: [], follows: false });
  const version = (n: number, values: Record<string, unknown>) => ({ recordId: task.id, version: n, recordedAt: at,
    actor: BackOfficeAuditActorSchema.parse({ id: owner, name: null, kind: "user", identitySource: "platform", deviceId: null, agentId: null }), action: "directory.sync",
    data: JSON.parse(JSON.stringify({ ...task, values })) });
  const items = readableBackOfficeVersions({ versions: [version(1, { name: "A" }), version(2, { name: "B", matters: [hidden.id] })],
    model, records: [task, hidden], actor });
  expect(items.map(item => [item.before && JSON.parse(JSON.stringify(item.before)).values, JSON.parse(JSON.stringify(item.after)).values]))
    .toEqual([[{ name: "A" }, { name: "B", matters: [] }], [null, { name: "A" }]]);
  expect(items.map(item => [item.source, item.proof, item.payload, item.redacted])).toEqual([["versions", null, null, true], ["versions", null, null, false]]);
  expect(new Set(items.map(item => item.eventId)).size).toBe(2);
  for (const item of items) expect(BackOfficeHistoryEntrySchema.parse(item)).toEqual(item);
});
