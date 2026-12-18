import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { BackOfficeObjectSchema, BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeRecord } from "./back-office/schema.js";
import { ownBackOfficeType, writeOwnTypeDirectory } from "./back-office/own-type-move.test-support.js";
import { backOfficeStore } from "./back-office/store.js";
import { signOutBackOffice } from "./back-office/sync.js";
import { recordDownloadAttachment, requireIntakeClient } from "./eigenwelt-intake.js";
import { readEigenweltConnection, writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { firmTaskIds, forgetFirmTasks, syncTaskRecords, taskSyncStatus, uploadTaskParts } from "./task-records.js";
import { scheduleOrgPolicySync } from "./org-policy.js";
import { fakeFirm, FIRM_ORG, oldTaskTables, type Computer } from "./task-records.test-support.js";
import { taskStore } from "./task-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function firm() {
  const made = await fakeFirm();
  cleanups.push(made.close);
  return made;
}

const ANNA = { userId: "user_anna", name: "Anna", email: null };
const BEN = { userId: "user_ben", name: "Ben", email: null };

/** Anna and Ben, both signed in and synced once, and a task of Anna's both have. */
async function twoComputers() {
  const made = await firm();
  const anna = await made.computer(ANNA.userId, "Anna");
  const ben = await made.computer(BEN.userId, "Ben");
  await made.sync(anna);
  await made.sync(ben);
  const task = (await taskStore(anna.config)).createTask({ title: "Letter to the client about the contract", priority: 4 }, ANNA);
  await made.sync(anna);
  await made.sync(ben);
  return { ...made, anna, ben, task };
}

describe("task records: the firm's directory", () => {
  test("a task filed here reaches the firm and a colleague's computer", async () => {
    const { firm: platform, computer, sync } = await firm();
    const anna = await computer(ANNA.userId, "Anna");
    const ben = await computer(BEN.userId, "Ben");
    await sync(anna);
    await sync(ben);
    const tasks = await taskStore(anna.config);
    expect(tasks.scope).toBe(FIRM_ORG);
    const task = tasks.createTask({ title: "Frist prüfen", priority: 2, assigneeUserId: BEN.userId }, ANNA);
    expect(task.sync).toMatchObject({ orgId: FIRM_ORG, pending: true });
    await sync(anna);
    expect(platform.records.get(task.id)?.values).toMatchObject({ name: "Frist prüfen", priority: "High" });
    expect((await taskStore(anna.config)).getTask(task.id)?.sync.pending).toBe(false);
    const theirs = (await sync(ben)).getTask(task.id);
    expect(theirs).toMatchObject({ title: "Frist prüfen", priority: 2, assigneeUserId: BEN.userId, createdByUserId: ANNA.userId });
    // Assigned by a colleague: Ben hears of it.
    expect((await taskStore(ben.config)).claimNotifications({ userId: BEN.userId, orgId: FIRM_ORG }).map((note) => [note.taskId, note.kind]))
      .toEqual([[task.id, "assigned"]]);
  });

  test("two computers changing different fields offline both win", async () => {
    const { anna, ben, task, sync, firm: platform } = await twoComputers();
    platform.online = false;
    (await taskStore(anna.config)).patchTask(task.id, { priority: 1 }, ANNA);
    (await taskStore(ben.config)).patchTask(task.id, { status: "in_progress" }, BEN);
    platform.online = true;
    await sync(anna);
    await sync(ben);
    await sync(ben);
    await sync(anna);
    for (const computer of [anna, ben]) {
      expect((await taskStore(computer.config)).getTask(task.id)).toMatchObject({ priority: 1, status: "in_progress", sync: { pending: false } });
    }
    expect(platform.records.get(task.id)?.values).toMatchObject({ priority: "Urgent", status: "In progress" });
  });

  test("an assignee change merges field by field with a colleague's title change", async () => {
    const { anna, ben, task, sync, firm: platform } = await twoComputers();
    (await taskStore(anna.config)).patchTask(task.id, { assigneeUserId: BEN.userId }, ANNA);
    (await taskStore(ben.config)).patchTask(task.id, { title: "Letter to the client about the lease" }, BEN);
    await sync(ben);
    await sync(anna);
    await sync(anna);
    await sync(ben);
    for (const computer of [anna, ben]) {
      expect((await taskStore(computer.config)).getTask(task.id)).toMatchObject({ title: "Letter to the client about the lease", assigneeUserId: BEN.userId });
    }
    expect(platform.records.get(task.id)?.values.name).toBe("Letter to the client about the lease");
  });

  test("a title both changed in the same words keeps the firm's and asks the member", async () => {
    const { anna, ben, task, sync } = await twoComputers();
    (await taskStore(ben.config)).patchTask(task.id, { title: "Call to the client about the contract" }, BEN);
    await sync(ben);
    (await taskStore(anna.config)).patchTask(task.id, { title: "Email to the client about the contract" }, ANNA);
    await sync(anna);
    const tasks = await taskStore(anna.config);
    expect(tasks.getTask(task.id)?.title).toBe("Call to the client about the contract");
    expect(tasks.getDetail(task.id).conflicts).toMatchObject([{ field: "title", mine: "Email to the client about the contract", theirs: "Call to the client about the contract" }]);
  });

  test("notes and attachments go by the record part routes and come down when the counts differ", async () => {
    const { anna, ben, task, sync, firm: platform } = await twoComputers();
    const mine = await taskStore(anna.config);
    mine.patchTask(task.id, { note: "Angerufen." }, ANNA);
    await mine.addAttachment(task.id, { filename: "brief.txt", contentType: "text/plain", bytes: new TextEncoder().encode("Hallo") });
    expect(mine.getTask(task.id)?.sync.pending).toBe(true);
    await sync(anna);
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Angerufen."]);
    expect(platform.attachments.get(task.id)?.map((file) => file.filename)).toEqual(["brief.txt"]);
    expect(mine.getTask(task.id)?.sync.pending).toBe(false);

    const theirs = await sync(ben);
    expect(theirs.listNotes(task.id).map((note) => note.body)).toEqual(["Angerufen."]);
    const [listed] = theirs.getTask(task.id)?.attachments ?? [];
    // Listed, and fetched only when opened.
    expect(listed).toMatchObject({ filename: "brief.txt", cached: false });
    const bytes = await recordDownloadAttachment(requireIntakeClient(await readEigenweltConnection(ben.config)), task.id, listed!.id);
    expect(new TextDecoder().decode(bytes)).toBe("Hallo");

    // Nothing changed: the next round asks nothing.
    const asked = platform.partRequests.length;
    await sync(ben);
    expect(platform.partRequests.length).toBe(asked);

    // A file removed at the firm goes here too.
    theirs.deleteAttachment(task.id, listed!.id);
    await sync(ben);
    expect(platform.attachments.get(task.id)).toEqual([]);
    expect((await sync(anna)).getTask(task.id)?.attachments).toEqual([]);
  });

  test("a note the agent wrote reaches the firm as the agent's", async () => {
    const { anna, task, sync, firm: platform } = await twoComputers();
    const mine = await taskStore(anna.config);
    mine.patchTask(task.id, { note: "Frist notiert.", noteSource: "agent" }, ANNA);
    mine.patchTask(task.id, { note: "Angerufen." }, ANNA);
    await sync(anna);
    expect(platform.notes.get(task.id)?.map((note) => [note.body, note.source])).toEqual([["Frist notiert.", "agent"], ["Angerufen.", "member"]]);
  });

  test("a part the firm refuses with 403 waits while this computer's copy says the member may edit the task, and goes once it says not", async () => {
    const { anna, ben, task, sync, firm: platform } = await twoComputers();
    const mine = await taskStore(anna.config);
    const pending = () => mine.pendingParts(500).length;
    platform.refuseParts = true;
    mine.patchTask(task.id, { note: "Erster Versuch." }, ANNA);
    await sync(anna);
    // Its sharing may not have reached the firm yet: kept, and sent at the next round.
    expect(pending()).toBe(1);
    expect(mine.getTask(task.id)?.sync.pending).toBe(true);
    platform.refuseParts = false;
    await sync(anna);
    expect(pending()).toBe(0);
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Erster Versuch."]);

    mine.patchTask(task.id, { note: "Zweiter Versuch." }, ANNA);
    // At the firm the task is now Ben's, shared with Anna to view.
    platform.refuseParts = true;
    platform.write(task.id, "tasks", {}, { ownerId: BEN.userId, access: "members", members: [], sharing: { entries: [{ kind: "user", id: BEN.userId, role: "edit" }, { kind: "user", id: ANNA.userId, role: "view" }], follows: false } });
    await sync(ben);
    await sync(anna);
    expect(pending()).toBe(0);
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Erster Versuch."]);
  });

  test("while the firm's directory may not be synced, no part goes", async () => {
    const { anna, task, sync, firm: platform } = await twoComputers();
    const mine = await taskStore(anna.config);
    mine.patchTask(task.id, { note: "Wartet." }, ANNA);
    platform.allowSync(false);
    await scheduleOrgPolicySync(anna.config, { force: true });
    const asked = platform.partRequests.length;
    await sync(anna);
    await uploadTaskParts(anna.config);
    expect(platform.partRequests.length).toBe(asked);
    expect(platform.notes.get(task.id) ?? []).toEqual([]);
    // Allowed again: it goes.
    platform.allowSync(true);
    await scheduleOrgPolicySync(anna.config, { force: true });
    for (let round = 0; round < 3; round += 1) await sync(anna);
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Wartet."]);
  });

  test("a task filed by Intake arrives with its submission", async () => {
    const { ben, sync, firm: platform } = await twoComputers();
    const id = crypto.randomUUID();
    platform.write(id, "tasks", { name: "Neue Anfrage", status: "Open", priority: "No priority", origin: "Intake", assignee: platform.contact(BEN.userId, "Ben") });
    platform.submissions.set(id, { from: "mandant@example.test", subject: "Anfrage" });
    const tasks = await sync(ben);
    expect(tasks.getTask(id)).toMatchObject({ origin: "intake", title: "Neue Anfrage", assigneeUserId: BEN.userId, submissionId: id });
    expect(tasks.getSubmission(id)).toEqual({ from: "mandant@example.test", subject: "Anfrage" });
    expect(tasks.claimNotifications({ userId: BEN.userId, orgId: FIRM_ORG }).filter((note) => note.taskId === id).map((note) => note.kind)).toEqual(["assigned"]);
  });

  test("signing out sends what waits, then the firm's tasks leave with their notes and files", async () => {
    const { anna, task, sync, firm: platform } = await twoComputers();
    const tasks = await taskStore(anna.config);
    tasks.patchTask(task.id, { note: "Noch offen." }, ANNA);
    expect(await uploadTaskParts(anna.config)).toBe(0);
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Noch offen."]);
    const ids = await firmTaskIds(anna.config, FIRM_ORG);
    expect(ids).toEqual([task.id]);
    expect(await signOutBackOffice(anna.config, { force: true, apply: true })).toBe(0);
    await forgetFirmTasks(anna.config, FIRM_ORG, ids);
    await writeEigenweltConnection(anna.config, { platformToken: null, refreshToken: null });
    const after = await taskStore(anna.config);
    expect(after.scope).toBe("local");
    expect(after.getTask(task.id)).toBeNull();
    expect(after.listNotes(task.id)).toEqual([]);
    expect(await taskSyncStatus(anna.config)).toMatchObject({ connected: false, signedOut: true });
    void sync;
  });
});

describe("task records: where tasks live", () => {
  test("signed out, tasks are this computer's; signed in, they move into the firm's directory with their notes", async () => {
    const { computer, signIn, sync, firm: platform } = await firm();
    const anna = await computer(ANNA.userId, "Anna", { signedIn: false });
    const local = await taskStore(anna.config);
    expect(local.scope).toBe("local");
    const task = local.createTask({ title: "Eigene Aufgabe" }, ANNA);
    local.patchTask(task.id, { note: "Vorher notiert." }, ANNA);
    local.patchTask(task.id, { note: "Noch eine Notiz." }, ANNA);
    // On this computer the task counts its notes; the firm, which writes the counts, never gets these.
    expect(local.records.raw("local", task.id)?.values.noteCount).toBe(2);
    await signIn(anna);
    await sync(anna);
    await sync(anna);
    await sync(anna);
    const tasks = await taskStore(anna.config);
    expect(tasks.scope).toBe(FIRM_ORG);
    expect(tasks.getTask(task.id)).toMatchObject({ title: "Eigene Aufgabe", sync: { orgId: FIRM_ORG, pending: false } });
    expect(platform.records.get(task.id)?.values.name).toBe("Eigene Aufgabe");
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Vorher notiert.", "Noch eine Notiz."]);
    expect(platform.records.get(task.id)?.values.noteCount).toBe(2);
    expect(tasks.pendingCount()).toBe(0);
    expect(tasks.records.raw("local", task.id)).toBeNull();
  });

  test("the firm refuses counts sent from a computer", async () => {
    const { computer, sync, firm: platform } = await firm();
    const anna = await computer(ANNA.userId, "Anna");
    const tasks = await sync(anna);
    const task = tasks.createTask({ title: "Gezählt" }, ANNA);
    tasks.records.saveRecord(FIRM_ORG, tasks.directoryActor, { id: task.id, objectId: "tasks", revision: tasks.findRecord(task.id)?.revision, values: { noteCount: 3 } });
    await sync(anna);
    expect(platform.records.get(task.id)?.values.noteCount ?? null).toBeNull();
    expect(tasks.records.pending(FIRM_ORG)[0]?.error).toBe("Only the firm writes a task's noteCount. Send the change without them.");
  });

  test("a firm whose model has no tasks yet keeps them here and says its server needs an update", async () => {
    const { computer, sync, firm: platform } = await firm();
    platform.model = { ...platform.model, objects: platform.model.objects.filter((object) => object.id !== "tasks") };
    const anna = await computer(ANNA.userId, "Anna");
    const tasks = await sync(anna);
    expect(tasks.scope).toBe("local");
    expect(tasks.createTask({ title: "Hier" }, ANNA).sync.orgId).toBeNull();
    expect((await taskSyncStatus(anna.config)).error).toContain("needs an update");
  });

  test("a firm whose model at template 9 has a to-do type of its own under the id tasks keeps tasks here and names that type", async () => {
    const { computer, sync, firm: platform } = await firm();
    const nine = defaultBackOfficeModel(9);
    platform.model = { ...nine, objects: [...nine.objects, BackOfficeObjectSchema.parse({ id: "tasks", label: "To-do", plural: "To-dos",
      fields: [{ id: "name", label: "Name", type: "text", required: true, protected: true }, { id: "project", label: "Project", type: "text" }] })] };
    const todo = platform.write("44444444-4444-4444-8444-444444444440", "tasks", { name: "Akte prüfen", project: "Meier" });
    const anna = await computer(ANNA.userId, "Anna");
    const tasks = await sync(anna);
    expect(tasks.scope).toBe("local");
    expect(tasks.firmModel(FIRM_ORG)).toBe("without-tasks");
    expect(tasks.records.model(FIRM_ORG)).toEqual(platform.model);
    expect(tasks.records.raw(FIRM_ORG, todo.id)?.values).toEqual(todo.values);
    expect(tasks.createTask({ title: "Hier" }, ANNA).sync.orgId).toBeNull();
    expect(await taskSyncStatus(anna.config)).toMatchObject({ paused: "blocked", blockedBy: "To-dos" });
    expect((await taskSyncStatus(anna.config)).error).toContain("“To-dos”");
  });

  test("this computer's own type under the id tasks is not moved into the firm with its tasks: it gets a new ID and stays here", async () => {
    const { computer, sync, firm: platform } = await firm();
    const own: BackOfficeRecord[] = [];
    const anna = await computer(ANNA.userId, "Anna", { before: (db) => { own.push(writeOwnTypeDirectory(db, 9, "tasks")); } });
    const [mine] = own;
    await sync(anna);
    const tasks = await sync(anna);
    expect(tasks.scope).toBe(FIRM_ORG);
    expect(platform.records.get(mine.id)).toBeUndefined();
    expect(platform.records.size).toBeGreaterThan(0);
    const [move] = tasks.records.objectMoves("local");
    expect(tasks.records.raw("local", mine.id)).toMatchObject({ objectId: move?.toId, values: mine.values });
  });

  test("when that new ID could not be given, nothing of this computer's own type under the id tasks moves into the firm", async () => {
    const { computer, signIn, sync, firm: platform } = await firm();
    const anna = await computer(ANNA.userId, "Anna", { signedIn: false });
    const records = await backOfficeStore(anna.config), nine = defaultBackOfficeModel(9), at = new Date(0).toISOString();
    const mine = BackOfficeRecordSchema.parse({ id: crypto.randomUUID(), objectId: "tasks", values: { name: "Meine Liste" }, revision: 1,
      schemaRevision: nine.revision, ownerId: "local", createdAt: at, updatedAt: at, archivedAt: null });
    records.transaction(() => {
      records.db.run("INSERT OR REPLACE INTO bo_models VALUES('local',?)", [JSON.stringify({ ...nine, objects: [...nine.objects, ownBackOfficeType("tasks", "Mine")] })]);
      records.db.run("INSERT INTO bo_records VALUES('local',?,?,?)", [mine.id, mine.objectId, JSON.stringify(mine)]);
    }, { action: "test.seed" });
    // The move to a new ID fails: the model stays blocked.
    records.db.exec("CREATE TEMP TRIGGER fail_move BEFORE INSERT ON bo_records WHEN NEW.object_id LIKE 'custom_%' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(records.model("local").objects.find((object) => object.id === "tasks")?.plural).toBe("Mine");
      await signIn(anna);
      await sync(anna);
      const tasks = await sync(anna);
      expect(tasks.scope).toBe(FIRM_ORG);
      expect(tasks.adoptLocalTasks()).toBe(0);
      expect(platform.records.get(mine.id)).toBeUndefined();
      expect(tasks.records.raw("local", mine.id)).toMatchObject({ objectId: "tasks", values: mine.values });
    } finally { warn.mockRestore(); }
  });

  test("a computer without a model of its own gets none from moving its tasks into the firm", async () => {
    const { computer, sync } = await firm();
    const anna = await computer(ANNA.userId, "Anna");
    const tasks = await sync(anna);
    expect(tasks.scope).toBe(FIRM_ORG);
    expect(tasks.adoptLocalTasks()).toBe(0);
    expect(tasks.records.db.get("SELECT 1 FROM bo_models WHERE scope = 'local'")).toBeUndefined();
  });
});

describe("task records: tasks of the old task sync", () => {
  const KNOWN = "44444444-4444-4444-8444-444444444441";
  const NEVER = "44444444-4444-4444-8444-444444444442";
  const PARKED = "44444444-4444-4444-8444-444444444443";
  const TRASHED = "44444444-4444-4444-8444-444444444444";
  const GONE = "44444444-4444-4444-8444-444444444445";
  const KEPT = "44444444-4444-4444-8444-444444444446";
  const CLASH = "44444444-4444-4444-8444-444444444447";

  async function migrated() {
    const made = await firm();
    const { firm: platform } = made;
    platform.write(KNOWN, "tasks", { name: "Akte anlegen", description: "Mandant: Meier.", status: "Open", priority: "Medium" }, { ownerId: ANNA.userId });
    platform.write(CLASH, "tasks", { name: "Rückruf Meyer", status: "Open", priority: "Medium" }, { ownerId: ANNA.userId });
    const synced = "2026-09-01T00:00:00.000Z";
    const anna = await made.computer(ANNA.userId, "Anna", {
      before: (db) => {
        const old = oldTaskTables(db);
        old.task(KNOWN, "Akte anlegen", { description: "Mandant: Meier.", status: "done", orgId: FIRM_ORG, remoteUpdatedAt: synced });
        old.queued(KNOWN, { kind: "patch", fields: { status: "done", description: "Mandant: Meier. Vollmacht liegt vor." }, changedAt: synced, bases: { description: "Mandant: Meier." } });
        old.note(KNOWN, "55555555-5555-4555-8555-555555555551", "Vollmacht angefordert.");
        old.queued(KNOWN, { kind: "note", noteId: "55555555-5555-4555-8555-555555555551", body: "Vollmacht angefordert.", source: "member", createdAt: synced });
        old.task(NEVER, "Nie gesendet", { orgId: FIRM_ORG });
        old.queued(NEVER, { kind: "create", changedAt: synced });
        old.task(PARKED, "Wartet auf die Akte", { orgId: FIRM_ORG });
        old.project(PARKED, "ws_unbekannt");
        old.task(TRASHED, "Im Papierkorb", { orgId: FIRM_ORG, deletedAt: 3_000 });
        old.task(GONE, "Nicht mehr da", { orgId: FIRM_ORG, remoteUpdatedAt: synced });
        old.task(KEPT, "Geändert, nicht mehr da", { orgId: FIRM_ORG, remoteUpdatedAt: synced });
        old.queued(KEPT, { kind: "patch", fields: { priority: 1 }, changedAt: synced });
        old.task(CLASH, "Rückruf Schulz", { orgId: FIRM_ORG, remoteUpdatedAt: synced });
        old.queued(CLASH, { kind: "patch", fields: { title: "Rückruf Schulz" }, changedAt: synced, bases: { title: "Rückruf Müller" } });
      },
    });
    // The first round brings the firm's copies, the next ones send what goes on top.
    for (let round = 0; round < 3; round += 1) await made.sync(anna);
    return { ...made, anna };
  }

  test("the firm's copy takes the changes queued here; never-sent and trashed ones are created", async () => {
    const { anna, firm: platform } = await migrated();
    const tasks = await taskStore(anna.config);
    expect(tasks.getTask(KNOWN)).toMatchObject({ status: "done", description: "Mandant: Meier. Vollmacht liegt vor.", sync: { orgId: FIRM_ORG } });
    expect(platform.records.get(KNOWN)?.values).toMatchObject({ status: "Done", description: "Mandant: Meier. Vollmacht liegt vor." });
    expect(platform.notes.get(KNOWN)?.map((note) => note.id)).toEqual(["55555555-5555-4555-8555-555555555551"]);
    expect(platform.records.get(NEVER)?.values.name).toBe("Nie gesendet");
    expect(platform.records.get(TRASHED)?.archivedAt).not.toBeNull();
    expect(tasks.getTask(TRASHED)?.deletedAt).not.toBeNull();
    // A title the firm changed in the same words: the firm's stays, and the member decides.
    expect(tasks.getTask(CLASH)?.title).toBe("Rückruf Meyer");
    expect(tasks.getDetail(CLASH).conflicts).toMatchObject([{ field: "title", mine: "Rückruf Schulz", theirs: "Rückruf Meyer" }]);
  });

  test("a task of a project without its record waits; one the firm lost is forgotten, or kept here when it was changed", async () => {
    const { anna, firm: platform } = await migrated();
    const tasks = await taskStore(anna.config);
    expect(tasks.getTask(PARKED)).toBeNull();
    expect(platform.records.has(PARKED)).toBe(false);
    expect(tasks.records.db.get("SELECT 1 AS n FROM task_record_migration WHERE item_id = ?", [PARKED])).toBeUndefined();
    expect(tasks.getTask(GONE)).toBeNull();
    expect(tasks.records.raw("local", GONE)).toBeNull();
    expect(tasks.records.raw("local", KEPT)?.values).toMatchObject({ name: "Geändert, nicht mehr da", priority: "Urgent" });
  });

  test("another run adds nothing and sends nothing twice", async () => {
    const { anna, sync, firm: platform } = await migrated();
    const tasks = await taskStore(anna.config);
    const guards = tasks.records.db.get("SELECT COUNT(1) AS n FROM task_record_migration")?.n;
    tasks.records.db.run("DELETE FROM task_record_migration WHERE item_id = ?", [NEVER]);
    await sync(anna);
    await sync(anna);
    expect(tasks.records.db.get("SELECT COUNT(1) AS n FROM task_record_migration")?.n).toBe(guards);
    expect(platform.notes.get(KNOWN)).toHaveLength(1);
    expect(tasks.listTasks({ deleted: "include" }).tasks.map((task) => task.id).sort()).toEqual([CLASH, KNOWN, NEVER, TRASHED].sort());
  });
});

describe("task records: while sync is unavailable", () => {
  const OLD = "66666666-6666-4666-8666-666666666661";
  const OLD_EDITED = "66666666-6666-4666-8666-666666666662";

  test("a firm without tasks in its model shows the old synced tasks at once, then takes them over without duplicates", async () => {
    const made = await firm();
    const { firm: platform } = made;
    const model = platform.model;
    platform.model = { ...model, objects: model.objects.filter((object) => object.id !== "tasks") };
    const synced = "2026-09-01T00:00:00.000Z";
    const anna = await made.computer(ANNA.userId, "Anna", {
      before: (db) => {
        const old = oldTaskTables(db);
        old.task(OLD, "Akte anlegen", { orgId: FIRM_ORG, remoteUpdatedAt: synced });
        old.task(OLD_EDITED, "Frist notieren", { orgId: FIRM_ORG, remoteUpdatedAt: synced });
      },
    });
    const held = await taskStore(anna.config);
    expect(held.scope).toBe("local");
    expect(held.listTasks().tasks.map((task) => task.title).sort()).toEqual(["Akte anlegen", "Frist notieren"]);
    await made.sync(anna);
    expect(await taskSyncStatus(anna.config)).toMatchObject({ paused: "server_update", pending: 0 });
    // The firm's server is updated; its records were there all along.
    platform.model = model;
    platform.write(OLD, "tasks", { name: "Akte anlegen", status: "Open", priority: "Medium" }, { ownerId: ANNA.userId });
    platform.write(OLD_EDITED, "tasks", { name: "Frist notieren", status: "Open", priority: "Medium" }, { ownerId: ANNA.userId });
    (await taskStore(anna.config)).patchTask(OLD_EDITED, { status: "done" }, ANNA, Date.now() + 1_000);
    for (let round = 0; round < 3; round += 1) await made.sync(anna);
    const tasks = await taskStore(anna.config);
    expect(tasks.scope).toBe(FIRM_ORG);
    expect(tasks.listTasks().tasks.map((task) => task.id).sort()).toEqual([OLD, OLD_EDITED]);
    expect(tasks.records.raw("local", OLD)).toBeNull();
    expect(tasks.records.raw("local", OLD_EDITED)).toBeNull();
    expect(platform.records.get(OLD)?.revision).toBe(1);
    expect(platform.records.get(OLD_EDITED)?.values.status).toBe("Done");
    expect([...platform.records.values()].filter((record) => record.objectId === "tasks")).toHaveLength(2);
    expect((await taskSyncStatus(anna.config)).paused).toBeNull();
  });

  /** Anna and Ben share two tasks; then the firm switches sync off and Anna's computer learns it. */
  async function switchedOff() {
    const made = await twoComputers();
    const second = (await taskStore(made.ben.config)).createTask({ title: "Schriftsatz entwerfen" }, BEN);
    await made.sync(made.ben);
    await made.sync(made.anna);
    expect((await taskStore(made.anna.config)).getTask(second.id)?.sync.orgId).toBe(FIRM_ORG);
    made.firm.allowSync(false);
    await scheduleOrgPolicySync(made.anna.config, { force: true });
    return { ...made, second };
  }

  async function switchedOn(made: Awaited<ReturnType<typeof switchedOff>>, computer: Computer) {
    made.firm.allowSync(true);
    await scheduleOrgPolicySync(computer.config, { force: true });
    for (let round = 0; round < 3; round += 1) await made.sync(computer);
    return taskStore(computer.config);
  }

  test("sync off: the tasks stay listed and editable; an edit made meanwhile reaches the firm, a colleague's later edit stands", async () => {
    const made = await switchedOff();
    const { anna, task, second, firm: platform } = made;
    const held = await taskStore(anna.config);
    expect(held.scope).toBe("local");
    expect(held.records.raw(FIRM_ORG, task.id)).toBeNull();
    expect(held.listTasks().tasks.map((item) => item.id).sort()).toEqual([task.id, second.id].sort());
    held.patchTask(task.id, { title: "Letter to the client, sent" }, ANNA, Date.now() + 1_000);
    held.patchTask(task.id, { note: "Per Post." }, ANNA);
    // Held here, the task counts what this computer holds of it.
    expect(held.records.raw("local", task.id)?.values.noteCount).toBe(1);
    expect(await taskSyncStatus(anna.config)).toMatchObject({ connected: true, paused: "unavailable", pending: 2 });
    // Ben changes the other task at the firm meanwhile.
    platform.write(second.id, "tasks", { priority: "Urgent" });
    const tasks = await switchedOn(made, anna);
    expect(tasks.scope).toBe(FIRM_ORG);
    expect(platform.records.get(task.id)?.values.name).toBe("Letter to the client, sent");
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Per Post."]);
    expect(platform.records.get(second.id)?.values.priority).toBe("Urgent");
    expect(tasks.getTask(second.id)?.priority).toBe(1);
    expect(tasks.listTasks().tasks).toHaveLength(2);
    expect(tasks.records.raw("local", task.id)).toBeNull();
    expect(await taskSyncStatus(anna.config)).toMatchObject({ paused: null, pending: 0 });
  });

  test("a kept task the firm no longer has is forgotten, or stays here when it was changed here", async () => {
    const made = await switchedOff();
    const { anna, task, second, firm: platform } = made;
    (await taskStore(anna.config)).patchTask(task.id, { status: "done" }, ANNA);
    platform.records.delete(task.id);
    platform.records.delete(second.id);
    platform.cursor += 1;
    const tasks = await switchedOn(made, anna);
    expect(tasks.scope).toBe(FIRM_ORG);
    expect(tasks.records.raw("local", second.id)).toBeNull();
    expect(tasks.records.raw("local", task.id)?.values.status).toBe("Done");
    expect(String(tasks.records.db.get("SELECT error FROM task_record_details WHERE task_id = ?", [task.id])?.error)).toContain("no longer at your firm");
  });

  test("offline with the cached policy, the firm's copy stays and nothing is kept aside", async () => {
    const { anna, task, firm: platform } = await twoComputers();
    platform.online = false;
    const tasks = await taskStore(anna.config);
    // What opening the store does at a start.
    tasks.records.applyCachedPolicy();
    expect((await taskStore(anna.config)).scope).toBe(FIRM_ORG);
    expect(tasks.records.raw(FIRM_ORG, task.id)?.values.name).toBe("Letter to the client about the contract");
    expect(tasks.records.db.get("SELECT COUNT(1) AS n FROM task_firm_copies")?.n).toBe(0);
  });

  test("signing out while sync is unavailable keeps the tasks on this computer", async () => {
    const { anna, task, second } = await switchedOff();
    const ids = await firmTaskIds(anna.config, FIRM_ORG);
    expect(await signOutBackOffice(anna.config, { force: true, apply: true })).toBe(0);
    await forgetFirmTasks(anna.config, FIRM_ORG, ids);
    await writeEigenweltConnection(anna.config, { platformToken: null, refreshToken: null });
    const after = await taskStore(anna.config);
    expect(after.scope).toBe("local");
    expect(after.listTasks().tasks.map((item) => item.id).sort()).toEqual([task.id, second.id].sort());
  });
});

describe("task records: when the server's run ends", () => {
  test("a pass asked for after the end does not start; one cut off at a part keeps the parts as they were, and the next pass sends them", async () => {
    const { anna, task, firm: platform } = await twoComputers();
    const mine = await taskStore(anna.config);
    mine.patchTask(task.id, { note: "Angerufen." }, ANNA);
    mine.patchTask(task.id, { note: "Zurückgerufen." }, ANNA);
    const before = await taskSyncStatus(anna.config);
    const asked = platform.partRequests.length;
    const ended = new AbortController();
    ended.abort();
    await syncTaskRecords(anna.config, { signal: ended.signal });
    expect(platform.partRequests.length).toBe(asked);
    expect((await taskSyncStatus(anna.config)).lastSyncAt).toBe(before.lastSyncAt);
    // The run ends while the first note is on its way: it is not a failed attempt, and the second does not go.
    const run = new AbortController();
    const answer = platform.answer.bind(platform);
    platform.answer = async (url, init, userId) => {
      if (url.pathname.endsWith("/notes") && init?.method === "POST") {
        platform.partRequests.push(`POST ${url.pathname}`);
        run.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      return answer(url, init, userId);
    };
    await syncTaskRecords(anna.config, { signal: run.signal });
    expect(platform.partRequests.length).toBe(asked + 1);
    expect(mine.pendingParts().map((part) => [part.attempts, part.lastError])).toEqual([[0, null], [0, null]]);
    expect((await taskSyncStatus(anna.config)).lastSyncAt).toBe(before.lastSyncAt);
    platform.answer = answer;
    await syncTaskRecords(anna.config);
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Angerufen.", "Zurückgerufen."]);
  });
});
