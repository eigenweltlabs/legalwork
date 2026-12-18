import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { closeBackOfficeStoreForTests } from "./back-office/store.js";
import { fakeFirm, FIRM_ORG } from "./task-records.test-support.js";
import { taskStore, type TaskStore } from "./task-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const ANNA = { userId: "user_anna", name: "Anna", email: null };
const BEN = { userId: "user_ben", name: "Ben", email: null };
const notes = (tasks: TaskStore, id: string) =>
  tasks.records.db.all("SELECT kind, delivered_at IS NOT NULL AS delivered FROM task_notifications WHERE task_id = ? ORDER BY kind", [id]);

test("a task made and changed in Back Office is the task Tasks would make: sharing, origin, creator, due reminder, sync", async () => {
  const made = await fakeFirm();
  cleanups.push(made.close);
  const anna = await made.computer(ANNA.userId, "Anna");
  await made.computer(BEN.userId, "Ben");
  await made.sync(anna);
  const tasks = await taskStore(anna.config);
  expect(tasks.scope).toBe(FIRM_ORG);
  const due = new Date().toISOString();
  const screen = tasks.createTask({ title: "Frist prüfen", dueDate: due, assigneeUserId: BEN.userId }, ANNA);
  const assignee = tasks.findRecord(screen.id)?.values.assignee;
  const saved = tasks.saveRecord({ id: crypto.randomUUID(), create: true, revision: 0, values: { name: "Frist prüfen", dueDate: due, assignee: assignee ?? null } }, ANNA);
  const [a, b] = [tasks.findRecord(screen.id), tasks.findRecord(saved.id)];
  expect(b?.sharing).toEqual(a?.sharing);
  expect(b?.ownerId).toBe(a?.ownerId ?? "");
  expect(b?.values).toEqual(a?.values ?? {});
  expect(tasks.getTask(saved.id)).toMatchObject({ origin: "desktop", createdByUserId: ANNA.userId, assigneeUserId: BEN.userId, status: "open", priority: 2 });
  expect(notes(tasks, saved.id)).toEqual(notes(tasks, screen.id));

  // Changed: as a change in Tasks.
  tasks.patchTask(screen.id, { status: "done" }, ANNA);
  const done = tasks.saveRecord({ id: saved.id, revision: saved.revision, values: { status: "Done" } }, ANNA);
  expect(tasks.findRecord(saved.id)?.values).toEqual(tasks.findRecord(screen.id)?.values ?? {});
  expect(tasks.findRecord(saved.id)?.sharing).toEqual(tasks.findRecord(screen.id)?.sharing);
  // What only Tasks and the firm write, a person who is no member, and an unknown task are refused.
  for (const [field, value] of [["attachmentCount", 3], ["intakeEndpointName", "Inbox"], ["origin", "Intake"]] as const)
    expect(() => tasks.saveRecord({ id: saved.id, revision: done.revision, values: { [field]: value } }, ANNA)).toThrow(expect.objectContaining({ code: "back_office_task_record" }));
  const stranger = tasks.records.saveRecord(FIRM_ORG, tasks.directoryActor, { objectId: "people", revision: 0, values: { name: "Erika" } });
  expect(() => tasks.saveRecord({ id: saved.id, revision: done.revision, values: { assignee: stranger.id } }, ANNA)).toThrow(expect.objectContaining({ code: "task_assignee" }));
  expect(() => tasks.saveRecord({ id: crypto.randomUUID(), revision: 1, values: { name: "Gone" } }, ANNA)).toThrow(expect.objectContaining({ code: "back_office_record" }));

  // It goes to the firm with the next round, as a task from Tasks does.
  await made.sync(anna);
  expect(made.firm.records.get(saved.id)?.values).toMatchObject({ name: "Frist prüfen", status: "Done", origin: "Desktop" });
  expect((await taskStore(anna.config)).getTask(saved.id)?.sync.pending).toBe(false);
});

test("the old link table's task links go into the link fields once; a link to a type without a field stays behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-task-link-migration-"));
  const config = backOfficeTestConfig(root);
  cleanups.push(async () => { await closeBackOfficeStoreForTests(config); await rm(root, { recursive: true, force: true }); });
  const tasks = await taskStore(config);
  const actor = tasks.directoryActor;
  const record = (objectId: string, name: string) => tasks.records.saveRecord("local", actor, { objectId, revision: 0, values: { name } }).id;
  const matter = record("matters", "Acme ./. Beta"), company = record("companies", "Beta GmbH"), fee = record("feeAgreements", "Pauschale");
  const task = tasks.createTask({ title: "Klage prüfen" }, ANNA);
  const link = (recordId: string, present = 1) => tasks.records.db.run(
    "INSERT INTO native_directory_links(account,kind,sourceId,projectKey,recordId,present,stamp) VALUES('local','task',?,'',?,?,NULL)", [task.id, recordId, present]);
  link(matter);
  link(company);
  link(fee);
  expect(tasks.migrateLinks()).toBe(1);
  expect(tasks.findRecord(task.id)?.values).toMatchObject({ matters: [matter], companies: [company] });
  expect(Object.values(tasks.findRecord(task.id)?.values ?? {}).flat()).not.toContain(fee);
  // Unlinked since: a second run changes nothing, and the old rows stay.
  tasks.linkRecords(task.id, [], [matter]);
  const revision = tasks.findRecord(task.id)?.revision;
  expect(tasks.migrateLinks()).toBe(0);
  expect(tasks.findRecord(task.id)).toMatchObject({ revision, values: { matters: [], companies: [company] } });
  expect(Number(tasks.records.db.get("SELECT count(*) AS n FROM native_directory_links WHERE kind = 'task'")?.n)).toBe(3);
});
