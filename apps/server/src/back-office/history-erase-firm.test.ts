import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ensureProjectId } from "../project-store.js";
import { PROJECT_SYNC_SCHEMA } from "../project-sync-store.js";
import { syncCalendarRecords } from "../calendar/records.js";
import { calendarStore } from "../calendar/store.js";
import { taskStore } from "../task-store.js";
import { fakeFirm, FIRM_ORG, type Computer } from "../task-records.test-support.js";
import { backOfficeAccess } from "./access.js";
import { eraseRecord } from "./erase.js";
import { localBackOfficeHistoryExport } from "./history.js";
import { backOfficeErasedRecord, BackOfficeFilesSchema } from "./schema.js";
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
  const anna = await made.computer(ANNA.userId, "Anna", { before: link });
  const path = join(anna.root, "Akte");
  await mkdir(path);
  await ensureProjectId(path, project);
  anna.config.workspaces.push({ id: WS, name: "Akte", path, preset: "starter", workspaceType: "local" });
  // The firm's erase route: the record's tombstone.
  const answer = made.firm.answer.bind(made.firm);
  made.firm.answer = async (url, init, userId) => {
    const erase = url.pathname.match(/^\/api\/back-office\/records\/([^/]+)\/erase$/);
    if (!erase || init?.method !== "POST") return answer(url, init, userId);
    const current = made.firm.records.get(erase[1]);
    if (!current) return Response.json({ code: "not_found", message: "The record is unavailable." }, { status: 404 });
    const at = new Date().toISOString();
    const tombstone = { ...backOfficeErasedRecord(current, at), revision: current.revision + 1, updatedAt: at, erased: true };
    made.firm.records.set(current.id, tombstone);
    made.firm.cursor += 1;
    return Response.json(tombstone);
  };
  const sync = async (computer: Computer) => {
    await made.sync(computer);
    await syncCalendarRecords(computer.config, { complete: true });
  };
  return { ...made, anna, sync };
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
