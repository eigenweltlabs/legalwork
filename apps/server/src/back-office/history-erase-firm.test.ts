import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { scheduleOrgPolicySync } from "../org-policy.js";
import { ensureProjectId } from "../project-store.js";
import { runtimeDbPath } from "../runtime-db.js";
import { PROJECT_SYNC_SCHEMA } from "../project-sync-store.js";
import { syncCalendarRecords } from "../calendar/records.js";
import { calendarStore } from "../calendar/store.js";
import { taskStore } from "../task-store.js";
import { fakeFirm, FIRM_ORG, type Computer } from "../task-records.test-support.js";
import { backOfficeAccess } from "./access.js";
import { eraseRecord } from "./erase.js";
import { localBackOfficeHistoryExport } from "./history.js";
import { BACK_OFFICE_ERASED, backOfficeErasedRecord, BackOfficeFilesSchema, BackOfficeRecordSchema } from "./schema.js";
import { backOfficeStore } from "./store.js";

// Erase in a firm's directory, made and changed on this computer (docs/back-office.md, "Erase"): the firm's answer stubbed.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});
const ANNA = { userId: "user_anna", name: "Anna", email: null };
const WS = "akte";

async function firmWithProject() {
  const made = await fakeFirm();
  cleanups.push(made.close);
  const project = randomUUID();
  made.firm.write(project, "projects", { name: "Akte Beispiel" });
  const link = (db: Database) => {
    for (const statement of PROJECT_SYNC_SCHEMA) db.exec(statement);
    db.run("INSERT OR REPLACE INTO project_links (workspace_id, project_id, org_id, origin, role, settings_json, confirmed, state, created_at, updated_at) VALUES (?, ?, ?, 'remote', 'member', ?, 1, 'active', 0, 0)",
      [WS, project, FIRM_ORG, JSON.stringify({ scope: { calendar: true } })]);
  };
  /** A member's computer with the project as workspace `akte`; `signedIn: false`: not signed in to the firm yet. */
  const computer = async (userId: string, signedIn = true) => {
    const made_ = await made.computer(userId, userId, { before: link, signedIn });
    const path = join(made_.root, "Akte");
    await mkdir(path);
    await ensureProjectId(path, project);
    made_.config.workspaces.push({ id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" });
    return made_;
  };
  const anna = await computer(ANNA.userId);
  // The firm's erase route: the record's tombstone.
  const answer = made.firm.answer.bind(made.firm);
  made.firm.answer = async (url, init, userId) => {
    const erase = url.pathname.match(/^\/api\/back-office\/records\/([^/]+)\/erase$/);
    if (!erase || init?.method !== "POST") return answer(url, init, userId);
    const current = made.firm.records.get(erase[1]);
    if (!current) return Response.json({ code: "not_found", message: "The record is unavailable." }, { status: 404 });
    const at = new Date().toISOString();
    const tombstone = BackOfficeRecordSchema.parse({ ...backOfficeErasedRecord(current, at), revision: current.revision + 1, updatedAt: at, erased: true });
    made.firm.records.set(current.id, tombstone);
    made.firm.cursor += 1;
    return Response.json(tombstone);
  };
  const sync = async (computer: Computer) => {
    await made.sync(computer);
    await syncCalendarRecords(computer.config, { complete: true });
  };
  return { ...made, anna, computer, sync };
}

/** Every row of every table of this computer's runtime database, as one text. */
const everything = (db: { all(sql: string): Record<string, unknown>[] }) => JSON.stringify(db.all("SELECT name FROM sqlite_master WHERE type='table'")
  .map(row => [row.name, db.all(`SELECT * FROM "${String(row.name)}"`)]));

test("a task with a note and an attachment and a large calendar entry, changed here with changes sent and waiting, are erased and leave nothing", async () => {
  const { anna, sync } = await firmWithProject();
  await sync(anna);
  const tasks = await taskStore(anna.config), calendar = await calendarStore(anna.config), store = await backOfficeStore(anna.config);
  expect(tasks.scope).toBe(FIRM_ORG);
  const task = tasks.createTask({ title: "Quokka title one", description: "Quokka text one" }, ANNA);
  tasks.patchTask(task.id, { note: "Quokka note one" }, ANNA);
  await tasks.addAttachment(task.id, { filename: "quokka-file.pdf", contentType: "application/pdf", bytes: new Uint8Array([1, 2, 3]) });
  // The iCal is too long for a text field: it goes as a file, ahead of the entry's record.
  const entry = calendar.create(WS, { title: "Quokka deadline one", start: "2026-10-01", description: "Quokka entry text ".repeat(880) });
  expect(BackOfficeFilesSchema.parse(store.raw(FIRM_ORG, entry.id)?.values.icalFile)).toHaveLength(1);
  await sync(anna);
  tasks.patchTask(task.id, { title: "Quokka title two" }, ANNA);
  calendar.patch(WS, entry.id, { revision: calendar.get(WS, entry.id).revision, title: "Quokka deadline two" });
  await sync(anna);
  // Changed again, not sent yet.
  tasks.patchTask(task.id, { title: "Quokka title three", note: "Quokka note two" }, ANNA);
  calendar.patch(WS, entry.id, { revision: calendar.get(WS, entry.id).revision, title: "Quokka deadline three" });
  expect(store.pending(FIRM_ORG, 100).length).toBeGreaterThan(0);
  expect(JSON.stringify(store.journal.evidence(FIRM_ORG).entries.map(item => item.payload))).not.toContain("Quokka");

  const { actor } = await backOfficeAccess(anna.config, true);
  for (const id of [task.id, entry.id]) {
    expect(await eraseRecord(anna.config, store, FIRM_ORG, actor, id)).toMatchObject({ values: { name: "Erased" } });
    expect(JSON.stringify(localBackOfficeHistoryExport(store, FIRM_ORG, actor, { type: "record", id }))).not.toMatch(/Quokka|quokka|calendar\.ics/);
  }
  expect(JSON.stringify(store.journal.evidence(FIRM_ORG).entries.map(item => item.payload))).not.toMatch(/Quokka|quokka|calendar\.ics/);
  expect(everything(store.db)).not.toMatch(/Quokka|quokka/);
  expect(store.pending(FIRM_ORG, 100)).toEqual([]);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
  // The next round keeps them erased.
  await sync(anna);
  expect(everything(store.db)).not.toMatch(/Quokka|quokka/);
  expect(store.isErased(FIRM_ORG, task.id) && store.isErased(FIRM_ORG, entry.id)).toBe(true);
});

test("nothing of an erased item moves between directories when sync pauses and resumes", async () => {
  const { firm, anna, computer, signIn, sync } = await firmWithProject();
  await sync(anna);
  const tasks = await taskStore(anna.config), calendar = await calendarStore(anna.config), store = await backOfficeStore(anna.config);
  const task = tasks.createTask({ title: "Mango task" }, ANNA);
  tasks.patchTask(task.id, { note: "Mango note" }, ANNA);
  const entry = calendar.create(WS, { title: "Mango deadline", start: "2026-10-01" });
  // Kept here while paused, untouched, then erased on another computer.
  const kept = tasks.createTask({ title: "Mango kept" }, ANNA);
  const keptEntry = calendar.create(WS, { title: "Mango kept deadline", start: "2026-10-02" });
  await sync(anna);
  const { actor } = await backOfficeAccess(anna.config, true);
  for (const id of [task.id, entry.id]) await eraseRecord(anna.config, store, FIRM_ORG, actor, id);

  // The firm pauses sync: this computer keeps the firm's items, but not the erased ones.
  firm.allowSync(false);
  await scheduleOrgPolicySync(anna.config, { force: true });
  await sync(anna);
  for (const id of [task.id, entry.id]) expect(store.raw("local", id)).toBeNull();
  expect(store.raw("local", kept.id)?.values.name).toBe("Mango kept");
  expect(store.raw("local", keptEntry.id)?.values.name).toBe("Mango kept deadline");
  for (const id of [kept.id, keptEntry.id]) {
    const current = firm.records.get(id);
    if (current) firm.records.set(id, BackOfficeRecordSchema.parse({ ...backOfficeErasedRecord(current, new Date().toISOString()), erased: true }));
  }
  firm.cursor += 1;

  // Sync resumes: the erased items stay erased, the untouched kept copies of items erased meanwhile go, and sync works.
  firm.allowSync(true);
  await scheduleOrgPolicySync(anna.config, { force: true });
  await sync(anna);
  await sync(anna);
  for (const id of [task.id, entry.id, kept.id, keptEntry.id]) {
    expect(store.raw("local", id)).toBeNull();
    expect(store.raw(FIRM_ORG, id)?.values.name).toBe("Erased");
  }
  expect(store.syncState(FIRM_ORG, (await backOfficeAccess(anna.config, true)).actor).error).toBeNull();
  expect(everything(store.db)).not.toMatch(/Mango/);

  // The other way: an item erased on this computer before it joined the firm never goes there.
  const ben = await computer("user_ben", false);
  const benTasks = await taskStore(ben.config), benCalendar = await calendarStore(ben.config), benStore = await backOfficeStore(ben.config);
  const mine = benTasks.createTask({ title: "Papaya task" }, { userId: null, name: null, email: null });
  const mineEntry = benCalendar.create(WS, { title: "Papaya deadline", start: "2026-10-03" });
  for (const id of [mine.id, mineEntry.id]) benStore.erase("local", { userId: "local", model: true, edit: true, finance: true }, id);
  await signIn(ben);
  await sync(ben);
  await sync(ben);
  for (const id of [mine.id, mineEntry.id]) {
    expect(firm.records.has(id)).toBe(false);
    expect(benStore.raw(FIRM_ORG, id)).toBeNull();
  }
  // Nor does it come back when an app sends it again under its id, now into the firm's directory.
  expect(benTasks.scope).toBe(FIRM_ORG);
  expect(() => benTasks.createTask({ id: mine.id, title: "Papaya task" }, { userId: "user_ben", name: null, email: null })).toThrow(BACK_OFFICE_ERASED);
  expect(() => benCalendar.create(WS, { title: "Papaya deadline", start: "2026-10-03" }, undefined, undefined, mineEntry.id)).toThrow("This calendar entry already exists.");
});

test("a firm's erase takes nothing of another directory's record under the same id", async () => {
  const { firm, anna, sync } = await firmWithProject();
  await sync(anna);
  const tasks = await taskStore(anna.config), calendar = await calendarStore(anna.config), store = await backOfficeStore(anna.config);
  const task = tasks.createTask({ title: "Guava firm task" }, ANNA);
  tasks.patchTask(task.id, { note: "Guava note" }, ANNA);
  await tasks.addAttachment(task.id, { filename: "guava.pdf", contentType: "application/pdf", bytes: new Uint8Array([1, 2, 3]) });
  tasks.recordTaskSession(task.id, { sessionId: "ses_guava", workspaceId: WS, kind: "session" });
  const entry = calendar.create(WS, { title: "Guava deadline", start: "2026-10-04" });
  await sync(anna);
  // This computer's own records under the same ids: not the firm's items, nor copies of them.
  const local = { userId: "local", model: true, edit: true, finance: true };
  store.saveRecord("local", local, { id: task.id, create: true, revision: 0, objectId: "tasks", values: { name: "Guava local task" } });
  store.saveRecord("local", local, { id: entry.id, create: true, revision: 0, objectId: "calendarEntries", values: { name: "Guava local deadline", start: "2026-10-05" } });
  const parts = () => store.db.get(`SELECT (SELECT COUNT(1) FROM task_notes WHERE task_id = ?1) + (SELECT COUNT(1) FROM task_attachments WHERE task_id = ?1)
    + (SELECT COUNT(1) FROM task_sessions WHERE task_id = ?1) + (SELECT COUNT(1) FROM calendar_projects WHERE item_id = ?2) AS n`, [task.id, entry.id])?.n;
  const before = parts();
  expect(before).toBe(4);
  for (const id of [task.id, entry.id]) {
    const current = firm.records.get(id);
    if (current) firm.records.set(id, BackOfficeRecordSchema.parse({ ...backOfficeErasedRecord(current, new Date().toISOString()), revision: current.revision + 1, erased: true }));
  }
  firm.cursor += 1;
  await sync(anna);
  for (const id of [task.id, entry.id]) expect(store.isErased(FIRM_ORG, id)).toBe(true);
  await tasks.sweepErased();
  expect(store.raw("local", task.id)?.values.name).toBe("Guava local task");
  expect(store.raw("local", entry.id)).not.toBeNull();
  // The rows and files beside a task or entry know only its id: they stay, as the local record's.
  expect(parts()).toBe(before);
  expect(existsSync(join(dirname(runtimeDbPath(anna.config)), "task-attachments", task.id))).toBe(true);
});
