import { afterEach, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqlite } from "../runtime-db.js";
import { TaskStore } from "../task-store.js";
import { CalendarStore } from "../calendar/store.js";
import { BackOfficeStore } from "./store.js";
import { memoryBackOfficeAuditStorage, openBackOfficeAuditStorage } from "./audit-storage.js";
import { localBackOfficeHistoryExport } from "./history.js";
import { BACK_OFFICE_ERASE_KEEPS } from "./journal.js";
import {
  BACK_OFFICE_ERASED, BACK_OFFICE_HISTORY, BackOfficeFileSchema, BackOfficeRecordSchema, backOfficeErasedRecord, defaultBackOfficeModel,
  type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSnapshot,
} from "./schema.js";

// The review's findings on erase (docs/back-office.md, "Erase"): each test failed before its fix.
const owner: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true };
const agent: BackOfficeActor = { ...owner, agentId: "agent-1" };
const firmActor: BackOfficeActor = { userId: "lawyer", model: false, edit: true, finance: false };
const fixture = new URL("./fixtures/before-history-modes/", import.meta.url);
const TASK = "22222222-2222-4222-8222-222222222222";
const stores: { close(): void }[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-history-erase-"));
  directories.push(root);
  return root;
}
async function memory() {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  return store;
}
const snapshot = (model: BackOfficeModel, records: BackOfficeRecord[], cursor: number, conflicts: BackOfficeSnapshot["conflicts"] = []): BackOfficeSnapshot =>
  ({ protocol: 1, model, records, views: [], cursor, accepted: [], conflicts });
const firmRecord = (objectId: string, values: BackOfficeRecord["values"], model: BackOfficeModel) => BackOfficeRecordSchema.parse({
  id: randomUUID(), objectId, values, revision: 1, schemaRevision: model.revision, ownerId: "lawyer", access: "members", members: [],
  archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
/** All that this computer's signed history and its export of the record say, as one text. */
const said = (store: BackOfficeStore, scope: string, id: string) =>
  JSON.stringify([store.journal.evidence(scope).entries.map(entry => entry.payload), localBackOfficeHistoryExport(store, scope, owner, { type: "record", id })]);

test("A: an item with content in the signed history is not erased; a freshly made task and calendar entry, with their files, are, and leave nothing", async () => {
  // Before migration 6 (the fixture): its signed entries hold the task's content.
  const root = await directory();
  await cp(new URL("audit", fixture), join(root, "audit"), { recursive: true });
  const raw = await openSqlite(join(root, "runtime.sqlite"));
  raw.exec(await readFile(new URL("runtime.sql", fixture), "utf8"));
  raw.close();
  const old = new BackOfficeStore(await openSqlite(join(root, "runtime.sqlite")), await openBackOfficeAuditStorage(join(root, "audit"), true));
  stores.push(old);
  const task = old.raw("local", TASK)!;
  expect(old.eraseRefusal("local", owner, task, false)?.message).toBe("Only a private record without signed history can be erased.");
  expect(() => old.erase("local", owner, TASK)).toThrow("Only a private record without signed history can be erased.");
  // After its release too: the release entry holds the state it left.
  old.saveRecord("local", owner, { id: TASK, objectId: "tasks", revision: task.revision, values: { name: "Synthetic task, released" } });
  expect(() => old.erase("local", owner, TASK)).toThrow("Only a private record without signed history can be erased.");
  expect(old.raw("local", TASK)?.values.name).toBe("Synthetic task, released");
  expect(old.checkIntegrity().locallyVerified).toBe(true);

  // Made now: a task with a note and an attachment, a calendar entry whose iCal is a file.
  const path = join(root, "fresh.sqlite"), files = join(root, "task-attachments");
  const tasks = await TaskStore.open(path, files);
  const calendar = await CalendarStore.open(path, tasks);
  stores.push(tasks.records);
  const made = tasks.createTask({ title: "Synthetic fresh task", description: "Synthetic fresh text" }, { userId: null, name: null, email: null });
  tasks.patchTask(made.id, { note: "Synthetic fresh note" }, { userId: null, name: null, email: null });
  await tasks.addAttachment(made.id, { filename: "Synthetic-fresh.pdf", contentType: "application/pdf", bytes: new Uint8Array([1, 2, 3]) });
  const entry = calendar.create("p", { title: "Synthetic fresh deadline", start: "2026-10-01", description: "Synthetic fresh entry ".repeat(700) });
  const store = tasks.records;
  const icalFile = BackOfficeFileSchema.array().parse(store.raw("local", entry.id)?.values.icalFile);
  expect(icalFile).toHaveLength(1);
  for (const id of [made.id, entry.id]) {
    expect(store.eraseRefusal("local", owner, store.raw("local", id)!, false)).toBeNull();
    store.erase("local", owner, id);
    expect(said(store, "local", id)).not.toMatch(/Synthetic fresh|calendar\.ics/);
    expect(JSON.stringify(store.versions("local", id))).not.toContain("Synthetic fresh");
  }
  await tasks.sweepErased();
  expect(tasks.listNotes(made.id)).toEqual([]);
  expect(existsSync(join(files, made.id))).toBe(false);
  expect(store.db.get("SELECT 1 FROM bo_files WHERE json_extract(data,'$.recordId')=?", [entry.id])).toBeFalsy();
  expect(store.db.get("SELECT 1 FROM calendar_items WHERE id=?", [entry.id])).toBeFalsy();
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("B: erased stays erased, for the owner, an agent, a create under its id and the database itself", async () => {
  const store = await memory();
  const task = store.saveRecord("local", owner, { objectId: "tasks", revision: 0, values: { name: "Synthetic secret" } });
  store.erase("local", owner, task.id);
  for (const who of [owner, agent]) {
    const current = store.raw("local", task.id)!;
    expect(() => store.saveRecord("local", who, { id: task.id, objectId: "tasks", revision: current.revision, values: { name: "Revived", description: "content" } }))
      .toThrow(BACK_OFFICE_ERASED);
    expect(() => store.saveRecord("local", who, { id: task.id, objectId: "tasks", revision: current.revision, values: {}, archived: false })).toThrow(BACK_OFFICE_ERASED);
  }
  expect(store.raw("local", task.id)).toMatchObject({ values: { name: "Erased" } });
  // Gone and created again under its id, by any write: refused by the database.
  expect(() => store.transaction(() => {
    store.db.run("DELETE FROM bo_records WHERE scope='local' AND id=?", [task.id]);
    store.db.run("INSERT INTO bo_records VALUES('local',?,'tasks',?)", [task.id, JSON.stringify({ ...task, values: { name: "Recreated" } })]);
  }, { actor: owner, action: "record.write" })).toThrow(BACK_OFFICE_ERASED);
  expect(() => store.transaction(() => store.db.run("DELETE FROM bo_erasures"), { actor: owner, action: "x" })).toThrow("append-only");
  expect(store.raw("local", task.id)).toMatchObject({ values: { name: "Erased" } });
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("B: the database's tombstone is the contract's", () => {
  // Every type with history keeps what backOfficeErasedRecord keeps.
  const all = Object.fromEntries(["project", "review", "kind", "connectionId", "position", "description", "status"].map(id => [id, id]));
  for (const objectId of Object.keys(BACK_OFFICE_HISTORY)) {
    if (objectId === "projects") continue;
    const kept = Object.keys(backOfficeErasedRecord({ objectId, values: { name: "x", ...all }, revision: 1, updatedAt: "", archivedAt: null }, "now").values);
    expect(kept.filter(id => id !== "name").sort()).toEqual([...BACK_OFFICE_ERASE_KEEPS[objectId]].sort());
  }
});

test("C: an attachment cannot move to another record, and a signed one changed outside LegalWork is found as before", async () => {
  const root = await directory();
  let first = true;
  const open = async () => {
    const store = new BackOfficeStore(await openSqlite(join(root, "runtime.sqlite")), await openBackOfficeAuditStorage(join(root, "audit"), !first));
    first = false;
    stores.push(store);
    return store;
  };
  const store = await open();
  const person = store.saveRecord("local", owner, { objectId: "people", revision: 0, values: { name: "P" } });
  const task = store.saveRecord("local", owner, { objectId: "tasks", revision: 0, values: { name: "T" } });
  const file = BackOfficeFileSchema.parse({ id: randomUUID(), recordId: person.id, fieldId: "attachments", name: "Signed.pdf", contentType: "application/pdf", size: 3, sha256: "a".repeat(64) });
  store.prepareFileManifest("local", owner, file);
  store.db.run("INSERT INTO bo_journal_context VALUES(1,'{}','x')");
  try {
    expect(() => store.db.run("UPDATE bo_files SET data=json_set(data,'$.recordId',?,'$.name','Tampered.pdf') WHERE id=?", [task.id, file.id])).toThrow("An attachment stays with its record.");
    store.db.run("DELETE FROM bo_files WHERE id=?", [file.id]);
  } finally { store.db.run("DELETE FROM bo_journal_context"); }
  expect(Number(store.db.get("SELECT count(*) AS n FROM bo_journal_pending")?.n)).toBe(1);
  // As before migration 6: the deletion is captured without its entry, and nothing is written past it.
  expect(() => store.checkIntegrity()).toThrow();
  expect(() => store.saveRecord("local", owner, { objectId: "people", revision: 0, values: { name: "Q" } })).toThrow();
  expect(store.db.get("SELECT 1 FROM bo_records WHERE json_extract(data,'$.values.name')='Q'")).toBeFalsy();
});

test("D: in a firm's directory a signed record is not erased, whatever the firm answers; nothing is shredded", async () => {
  const storage = memoryBackOfficeAuditStorage();
  const store = new BackOfficeStore(await openSqlite(":memory:"), storage);
  stores.push(store);
  const model = defaultBackOfficeModel();
  const person = firmRecord("people", { name: "Signed person" }, model);
  store.receive("firm", snapshot(model, [person], 1), firmActor);
  const entries = store.journal.evidence("firm").entries.length;
  const stream = String(store.db.get("SELECT stream_id FROM bo_journal_active WHERE scope='firm'")?.stream_id);
  expect(store.eraseRefusal("firm", firmActor, store.raw("firm", person.id)!, false)?.code).toBe("back_office_erase_signed");
  const at = new Date().toISOString();
  expect(() => store.erase("firm", firmActor, person.id, { ...person, values: { name: "Erased" }, revision: 2, updatedAt: at, archivedAt: at }))
    .toThrow("Only a private record without signed history can be erased.");
  expect(store.raw("firm", person.id)?.values.name).toBe("Signed person");
  expect(store.journal.evidence("firm").entries.length).toBe(entries);
  expect(storage.key(stream)).not.toBeNull();
});

test("E1: a directory read again, or a firm's model that comes back older, does not block a released record", async () => {
  const store = await memory();
  const model = defaultBackOfficeModel(10);
  const task = firmRecord("tasks", { name: "Synthetic task" }, model);
  store.receive("firm", snapshot(model, [task], 1), firmActor);
  // The directory is read again from the start (a restored firm, a new sign-in): the record goes and comes back.
  store.transaction(() => store.db.run("DELETE FROM bo_records WHERE scope='firm' AND id=?", [task.id]), { action: "directory.reset" });
  const older = { ...model, templateVersion: 9 };
  store.receive("firm", snapshot(older, [{ ...task, revision: 2 }], 2), firmActor);
  expect(store.raw("firm", task.id)?.revision).toBe(2);
  // Its type signed again: the released record stays plain and keeps taking changes.
  store.receive("firm", snapshot(older, [{ ...task, revision: 3, values: { name: "Synthetic task, later" } }], 3), firmActor);
  expect(store.raw("firm", task.id)?.values.name).toBe("Synthetic task, later");
  expect(store.versions("firm", task.id).at(-1)?.data).toMatchObject({ values: { name: "Synthetic task, later" } });
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("E2: what an interrupted erase left of a task's notes and attachments is removed at the next start", async () => {
  const root = await directory();
  const path = join(root, "runtime.sqlite"), files = join(root, "task-attachments");
  const nobody = { userId: null, name: null, email: null };
  const tasks = await TaskStore.open(path, files);
  const made = tasks.createTask({ title: "Synthetic task" }, nobody);
  await tasks.addAttachment(made.id, { filename: "Synthetic.pdf", contentType: "application/pdf", bytes: new Uint8Array([1]) });
  tasks.patchTask(made.id, { note: "Synthetic note" }, nobody);
  // The erase's transaction takes the rows with it; its files go after it.
  const leftRow = tasks.records.db.get("SELECT * FROM task_notes WHERE task_id=?", [made.id]);
  tasks.records.erase("local", owner, made.id);
  expect(tasks.listNotes(made.id)).toEqual([]);
  expect(existsSync(join(files, made.id))).toBe(true);
  // As if the app stopped there, with a row an older copy kept.
  if (leftRow) tasks.records.db.run(`INSERT INTO task_notes (${Object.keys(leftRow).join(",")}) VALUES (${Object.keys(leftRow).map(() => "?").join(",")})`, Object.values(leftRow).map(value => value === null ? null : String(value)));
  // What a start runs (TaskStore.open).
  const again = tasks;
  stores.push(again.records);
  await again.sweepErased();
  expect(again.listNotes(made.id)).toEqual([]);
  expect(existsSync(join(files, made.id))).toBe(false);
  // Nothing of it in the first-sync and rebase states or the old audit table either.
  expect(JSON.stringify([again.records.db.all("SELECT * FROM bo_first_sync"), again.records.db.all("SELECT * FROM bo_rebase"), again.records.db.all("SELECT * FROM bo_audit")])).not.toContain(made.id);
});

test("F: an erased task or entry takes nothing more, and nothing of it stays, also in memory", async () => {
  const root = await directory();
  const path = join(root, "runtime.sqlite"), files = join(root, "task-attachments");
  const nobody = { userId: null, name: null, email: null };
  const tasks = await TaskStore.open(path, files);
  const calendar = await CalendarStore.open(path, tasks);
  stores.push(tasks.records);
  const store = tasks.records;
  const made = tasks.createTask({ title: "Synthetic kiwi task" }, nobody);
  tasks.recordTaskSession(made.id, { sessionId: "ses_synthetic", workspaceId: "p", kind: "workflow", workflowName: "Synthetic kiwi workflow" });
  store.erase("local", owner, made.id);
  await tasks.sweepErased();
  await expect(tasks.addAttachment(made.id, { filename: "Synthetic-kiwi.pdf", contentType: "application/pdf", bytes: new Uint8Array([1]) })).rejects.toThrow(BACK_OFFICE_ERASED);
  expect(existsSync(join(files, made.id))).toBe(false);
  expect(() => tasks.patchTask(made.id, { note: "Synthetic kiwi note" }, nobody)).toThrow(BACK_OFFICE_ERASED);
  expect(() => tasks.recordTaskSession(made.id, { sessionId: "ses_other", workspaceId: "p", kind: "session" })).toThrow(BACK_OFFICE_ERASED);
  // A calendar entry whose iCal is a file: its text leaves memory too.
  const entry = calendar.create("p", { title: "Synthetic kiwi deadline", start: "2026-10-01", description: "Synthetic kiwi entry ".repeat(700) });
  store.erase("local", owner, entry.id);
  expect(() => calendar.patch("p", entry.id, { revision: 1, title: "Synthetic kiwi again" })).toThrow();
  expect(JSON.stringify(store.db.all("SELECT name FROM sqlite_master WHERE type='table'").map(row => store.db.all(`SELECT * FROM "${String(row.name)}"`)))).not.toMatch(/kiwi/);
  const icals: unknown = Reflect.get(calendar, "icals");
  expect(icals instanceof Map && JSON.stringify([...icals.values()])).not.toMatch(/kiwi/);
});

test("G: an erase stopped inside its transaction changes nothing; a finished one leaves no text in the database file", async () => {
  const root = await directory();
  const path = join(root, "runtime.sqlite");
  const nobody = { userId: null, name: null, email: null };
  const tasks = await TaskStore.open(path, join(root, "task-attachments"));
  stores.push(tasks.records);
  const store = tasks.records;
  const made = tasks.createTask({ title: "Synthetic zebra title", description: "Synthetic zebra text" }, nobody);
  for (const step of [1, 2, 3]) tasks.patchTask(made.id, { title: `Synthetic zebra title ${step}` }, nobody);
  let stop = true;
  store.onErase(() => { if (stop) throw new Error("Stopped"); });
  expect(() => store.erase("local", owner, made.id)).toThrow("Stopped");
  expect([store.isErased("local", made.id), store.raw("local", made.id)?.values.name]).toEqual([false, "Synthetic zebra title 3"]);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  stop = false;
  store.erase("local", owner, made.id);
  expect((await readFile(path)).includes("Synthetic zebra")).toBe(false);
});
