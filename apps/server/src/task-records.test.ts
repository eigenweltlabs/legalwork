import { afterEach, describe, expect, test } from "bun:test";

import { signOutBackOffice } from "./back-office/sync.js";
import { recordDownloadAttachment, requireIntakeClient } from "./eigenwelt-intake.js";
import { readEigenweltConnection, writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { firmTaskIds, forgetFirmTasks, taskSyncStatus, uploadTaskParts } from "./task-records.js";
import { fakeFirm, FIRM_ORG, oldTaskTables } from "./task-records.test-support.js";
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
    await signIn(anna);
    await sync(anna);
    await sync(anna);
    await sync(anna);
    const tasks = await taskStore(anna.config);
    expect(tasks.scope).toBe(FIRM_ORG);
    expect(tasks.getTask(task.id)).toMatchObject({ title: "Eigene Aufgabe", sync: { orgId: FIRM_ORG, pending: false } });
    expect(platform.records.get(task.id)?.values.name).toBe("Eigene Aufgabe");
    expect(platform.notes.get(task.id)?.map((note) => note.body)).toEqual(["Vorher notiert."]);
    expect(tasks.records.raw("local", task.id)).toBeNull();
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
