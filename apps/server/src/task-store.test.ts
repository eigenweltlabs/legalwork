import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiError } from "./errors.js";
import { TaskStore, type TaskActor } from "./task-store.js";
import { writeOwnTypeDirectory } from "./back-office/own-type-move.test-support.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function makeStore(): Promise<{ store: TaskStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "legalwork-tasks-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await TaskStore.open(join(dir, "runtime.sqlite"), join(dir, "task-attachments"));
  return { store, dir };
}

const ADA: TaskActor = { userId: "user_ada", name: "Ada", email: "ada@kanzlei.test" };
const ANON: TaskActor = { userId: null, name: null, email: null };

/** The task's record in this computer's own directory. */
const recordOf = (store: TaskStore, id: string) => store.records.raw("local", id);

describe("task-store: local tasks", () => {
  test("creates a desktop task as a record of this computer's directory, and lists it", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "  Vollmacht einholen  ", description: "Für Meier." }, ADA, 1_000);

    expect(task.origin).toBe("desktop");
    expect(task.title).toBe("Vollmacht einholen");
    expect(task.status).toBe("open");
    expect(task.priority).toBe(2);
    expect(task.createdByUserId).toBe("user_ada");
    expect(task.createdAt).toBe(new Date(1_000).toISOString());
    // Nothing to send: the task is this computer's own.
    expect(task.sync).toEqual({ orgId: null, syncedAt: null, pending: false, error: null });

    expect(store.listTasks().tasks.map((row) => row.id)).toEqual([task.id]);
    expect(recordOf(store, task.id)).toMatchObject({ objectId: "tasks", revision: 1, values: { name: "Vollmacht einholen", status: "Open", priority: "High", origin: "Desktop" } });
  });

  test("remembers the agent session a task was filed from", async () => {
    const { store } = await makeStore();
    const filed = store.createTask({ title: "Vom Agenten", createdInSession: { sessionId: "ses_1", workspaceId: "ws-1" } }, ADA, 1_000);
    const created = { sessionId: "ses_1", workspaceId: "ws-1", kind: "created" as const, workflowName: null, startedAt: "1970-01-01T00:00:01.000Z" };
    expect(filed.createdSession).toEqual(created);
    expect(filed.sessions).toEqual([created]);
    const byHand = store.createTask({ title: "Von Hand" }, ADA);
    expect(byHand.createdSession).toBeNull();
    expect(byHand.sessions).toEqual([]);
  });

  test("carries the first cut's one-link-per-task table over as filing sessions", async () => {
    const { store, dir } = await makeStore();
    const task = store.createTask({ title: "Vom Agenten" }, ADA, 1_000);
    const raw = new Database(join(dir, "runtime.sqlite"));
    raw.exec("CREATE TABLE task_session_links (task_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL, workspace_id TEXT NOT NULL)");
    raw.run("INSERT INTO task_session_links VALUES (?, ?, ?)", [task.id, "ses_old", "ws-1"]);
    raw.close();
    const reopened = await TaskStore.open(join(dir, "runtime.sqlite"), join(dir, "task-attachments"));
    expect(reopened.getTask(task.id)?.sessions).toEqual([
      { sessionId: "ses_old", workspaceId: "ws-1", kind: "created", workflowName: null, startedAt: "1970-01-01T00:00:01.000Z" },
    ]);
    const check = new Database(join(dir, "runtime.sqlite"));
    expect(check.query("SELECT name FROM sqlite_master WHERE name = 'task_session_links'").all()).toEqual([]);
    check.close();
  });

  test("ties the sessions started from a task to it, newest first, on this machine only", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "Vom Agenten", createdInSession: { sessionId: "ses_1", workspaceId: "ws-1" } }, ADA, 1_000);
    store.recordTaskSession(task.id, { sessionId: "ses_2", workspaceId: "ws-2", kind: "workflow", workflowName: "Akte anlegen" }, 2_000);
    const linked = store.recordTaskSession(task.id, { sessionId: "ses_3", workspaceId: "ws-2", kind: "session" }, 3_000);
    expect(linked.sessions.map((link) => [link.sessionId, link.kind, link.workflowName])).toEqual([
      ["ses_3", "session", null],
      ["ses_2", "workflow", "Akte anlegen"],
      ["ses_1", "created", null],
    ]);
    expect(linked.sessions[0]?.startedAt).toBe("1970-01-01T00:00:03.000Z");
    expect(linked.createdSession?.sessionId).toBe("ses_1");
    // The same session again is the same link, not a second row.
    store.recordTaskSession(task.id, { sessionId: "ses_2", workspaceId: "ws-2", kind: "workflow", workflowName: "Akte anlegen" }, 4_000);
    expect(store.getTask(task.id)?.sessions).toHaveLength(3);
    // Linking is not a change of the task: its record stays as it was.
    expect(recordOf(store, task.id)?.revision).toBe(1);
    expect(() => store.recordTaskSession("missing", { sessionId: "ses_9", workspaceId: "ws-2", kind: "session" })).toThrow(ApiError);
  });

  test("refuses an empty title and never writes a row for it", async () => {
    const { store } = await makeStore();
    expect(() => store.createTask({ title: "   " }, ANON)).toThrow(ApiError);
    expect(store.listTasks().tasks).toHaveLength(0);
    expect(store.records.db.get("SELECT COUNT(1) AS n FROM bo_records WHERE object_id = 'tasks'")?.n).toBe(0);
  });

  test("a retried create with the same id is the same task", async () => {
    const { store } = await makeStore();
    const id = "22222222-2222-4222-8222-222222222222";
    const first = store.createTask({ id, title: "Once" }, ANON, 1_000);
    const second = store.createTask({ id, title: "Twice" }, ANON, 2_000);
    expect(second).toEqual(first);
    expect(recordOf(store, id)?.revision).toBe(1);
  });

  test("patches only the fields sent and writes exactly those", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "Akte anlegen" }, ADA, 1_000);
    const updated = store.patchTask(task.id, { status: "in_progress", priority: 1, dueDate: "2026-09-20T22:00:00.000Z" }, ADA, 2_000);

    expect(updated.status).toBe("in_progress");
    expect(updated.priority).toBe(1);
    expect(updated.dueDate).toBe("2026-09-20T22:00:00.000Z");
    expect(updated.title).toBe("Akte anlegen");
    expect(updated.updatedAt).toBe(new Date(2_000).toISOString());

    expect(recordOf(store, task.id)).toMatchObject({
      revision: 2,
      updatedAt: new Date(2_000).toISOString(),
      values: { name: "Akte anlegen", status: "In progress", priority: "Urgent", dueDate: "2026-09-20T22:00:00.000Z" },
    });
  });

  test("normalizes, lists and filters tags while offline", async () => {
    const { store } = await makeStore();
    const first = store.createTask({ title: "Project Alpha", tags: [" Project Alpha ", "Urgent", "project alpha"] }, ANON, 1_000);
    store.createTask({ title: "Project Beta", tags: ["Project Beta"] }, ANON, 2_000);

    expect(first.tags).toEqual(["Project Alpha", "Urgent"]);
    expect(store.listTags()).toEqual(["Project Alpha", "Project Beta", "Urgent"]);
    expect(store.listTasks({ tag: "Project Alpha" }).tasks.map((task) => task.id)).toEqual([first.id]);
    expect(store.listTasks({ tags: ["Project Alpha", "Project Beta"] }).tasks.map((task) => task.title)).toEqual(["Project Beta", "Project Alpha"]);

    const updated = store.patchTask(first.id, { tags: ["Urgent", "Client"] }, ANON, 3_000);
    expect(updated.tags).toEqual(["Urgent", "Client"]);
    expect(recordOf(store, first.id)?.values.tags).toEqual(["Urgent", "Client"]);
  });

  test("an empty patch is refused", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "Akte anlegen" }, ANON);
    expect(() => store.patchTask(task.id, {}, ANON)).toThrow(ApiError);
  });

  test("a note is appended to the history with its author, and is never edited", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "Akte anlegen" }, ADA, 1_000);
    store.patchTask(task.id, { note: " Mandant angerufen. " }, ADA, 2_000);
    store.patchTask(task.id, { note: "Entwurf liegt vor.", noteSource: "agent" }, ADA, 3_000);

    const notes = store.listNotes(task.id);
    expect(notes.map((note) => [note.body, note.source, note.authorName])).toEqual([
      ["Mandant angerufen.", "member", "Ada"],
      ["Entwurf liegt vor.", "agent", "Ada"],
    ]);
    expect(store.getTask(task.id)?.updatedAt).toBe(new Date(3_000).toISOString());
    // Notes are kept beside the record, not in it; the record holds how many there are.
    expect(recordOf(store, task.id)?.values).not.toHaveProperty("notes");
    expect(recordOf(store, task.id)?.values.noteCount).toBe(2);
  });

  test("refuses an empty or oversized note", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "Akte anlegen" }, ANON);
    expect(() => store.patchTask(task.id, { note: "  " }, ANON)).toThrow(ApiError);
    expect(() => store.patchTask(task.id, { note: "x".repeat(4_001) }, ANON)).toThrow(ApiError);
    expect(store.listNotes(task.id)).toHaveLength(0);
  });

  test("soft-deletes into the trash and restores from it", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "Versehentlich" }, ANON, 1_000);
    const deleted = store.deleteTask(task.id, 2_000);
    expect(deleted.deletedAt).toBe(new Date(2_000).toISOString());

    expect(store.listTasks().tasks).toHaveLength(0);
    expect(store.listTasks({ deleted: "only" }).tasks.map((row) => row.id)).toEqual([task.id]);
    expect(store.listTasks({ deleted: "include" }).tasks).toHaveLength(1);

    const restored = store.restoreTask(task.id, 3_000);
    expect(restored.deletedAt).toBeNull();
    expect(store.listTasks().tasks).toHaveLength(1);
    expect(recordOf(store, task.id)).toMatchObject({ revision: 3, archivedAt: null });
  });

  test("a missing task is a 404, not a crash", async () => {
    const { store } = await makeStore();
    expect(store.getTask("nope")).toBeNull();
    expect(() => store.patchTask("nope", { status: "done" }, ANON)).toThrow(ApiError);
    expect(() => store.deleteTask("nope")).toThrow(ApiError);
  });
});

describe("task-store: listing", () => {
  test("filters by status and assignee, and sorts priority and due dates", async () => {
    const { store } = await makeStore();
    const none = store.createTask({ title: "none", priority: 0 }, ANON, 1_000);
    const low = store.createTask({ title: "low", priority: 4, dueDate: "2026-09-18", assigneeUserId: "user_bob" }, ANON, 2_000);
    const urgent = store.createTask({ title: "urgent", priority: 1, dueDate: "2026-09-20", assigneeUserId: "user_ada" }, ANON, 3_000);
    store.patchTask(low.id, { status: "done" }, ANON, 4_000);

    expect(store.listTasks({ sort: "priority" }).tasks.map((row) => row.title)).toEqual(["urgent", "low", "none"]);
    expect(store.listTasks({ sort: "due" }).tasks.map((row) => row.title)).toEqual(["low", "urgent", "none"]);
    expect(store.listTasks({ status: "done" }).tasks.map((row) => row.id)).toEqual([low.id]);
    expect(store.listTasks({ assignee: "user_ada" }).tasks.map((row) => row.id)).toEqual([urgent.id]);
    expect(store.listTasks({ statuses: ["open", "done"] }).tasks.map((row) => row.id)).toEqual([urgent.id, low.id, none.id]);
    expect(store.listTasks({ assignees: ["user_ada", "user_bob"] }).tasks.map((row) => row.id)).toEqual([urgent.id, low.id]);
    // Newest first by default.
    expect(store.listTasks().tasks.map((row) => row.id)).toEqual([urgent.id, low.id, none.id]);
  });

  test("pages with the cursor without repeating or skipping", async () => {
    const { store } = await makeStore();
    for (let index = 0; index < 5; index += 1) store.createTask({ title: `t${index}` }, ANON, 1_000 + index);

    const first = store.listTasks({ limit: 2 });
    expect(first.tasks.map((row) => row.title)).toEqual(["t4", "t3"]);
    expect(first.nextCursor).toBe(first.tasks[1]!.id);

    const second = store.listTasks({ limit: 2, cursor: first.nextCursor! });
    expect(second.tasks.map((row) => row.title)).toEqual(["t2", "t1"]);

    const third = store.listTasks({ limit: 2, cursor: second.nextCursor! });
    expect(third.tasks.map((row) => row.title)).toEqual(["t0"]);
    expect(third.nextCursor).toBeNull();

    // An unknown cursor is an empty page, not an error.
    expect(store.listTasks({ limit: 2, cursor: "gone" }).tasks).toEqual([]);
  });
});

describe("task-store: attachments", () => {
  test("stores the bytes as a file and lists the attachment", async () => {
    const { store, dir } = await makeStore();
    const task = store.createTask({ title: "Mit Anhang" }, ANON, 1_000);
    const bytes = new TextEncoder().encode("%PDF-1.4 fake");
    const updated = await store.addAttachment(task.id, { filename: "Entwurf.pdf", contentType: "application/pdf", bytes }, { id: "att-local", now: 2_000 });

    expect(updated.attachments).toEqual([
      { id: "att-local", filename: "Entwurf.pdf", contentType: "application/pdf", size: bytes.byteLength, cached: true },
    ]);
    const onDisk = await readFile(join(dir, "task-attachments", task.id, "att-local"));
    expect(new TextDecoder().decode(onDisk)).toBe("%PDF-1.4 fake");
    expect(new TextDecoder().decode((await store.readAttachment(task.id, "att-local"))!)).toBe("%PDF-1.4 fake");
  });

  test("deleting an attachment removes it and its file", async () => {
    const { store, dir } = await makeStore();
    const task = store.createTask({ title: "Mit Anhang" }, ANON);
    await store.addAttachment(task.id, { filename: "a.txt", contentType: "text/plain", bytes: new Uint8Array([1]) }, { id: "att-1" });
    const after = await store.deleteAttachment(task.id, "att-1");

    expect(after.attachments).toEqual([]);
    await expect(stat(join(dir, "task-attachments", task.id, "att-1"))).rejects.toThrow();
  });

  test("in this computer's own directory the task's counts follow its notes and attachments", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "Zählen" }, ADA);
    const counts = () => ({ notes: recordOf(store, task.id)?.values.noteCount ?? 0, attachments: recordOf(store, task.id)?.values.attachmentCount ?? 0 });
    store.patchTask(task.id, { note: "Erste Notiz" }, ADA);
    store.patchTask(task.id, { note: "Zweite Notiz" }, ADA);
    await store.addAttachment(task.id, { filename: "a.txt", contentType: "text/plain", bytes: new Uint8Array([1]) }, { id: "att-1" });
    expect(counts()).toEqual({ notes: 2, attachments: 1 });
    await store.deleteAttachment(task.id, "att-1");
    expect(counts()).toEqual({ notes: 2, attachments: 0 });
  });
});

describe("task-store: members", () => {
  test("the member list names assignees, even ones chosen before it arrived", async () => {
    const { store } = await makeStore();
    const task = store.createTask({ title: "a", assigneeUserId: "user_bob" }, ANON);
    expect(store.getTask(task.id)?.assigneeName).toBeNull();

    store.replaceMembers("org_a", [{ userId: "user_bob", name: "Bob", email: "bob@kanzlei.test", role: "org:member" }]);
    expect(store.getTask(task.id)?.assigneeName).toBe("Bob");
    expect(store.listMembers("org_a")).toHaveLength(1);
    expect(store.listMembers(null)).toEqual([]);

    const reassigned = store.patchTask(task.id, { assigneeUserId: "user_bob" }, ANON);
    expect(reassigned.assigneeName).toBe("Bob");
  });
});

describe("task-store: project links", () => {
  test("creates, reassigns and unlinks tasks; links survive reopening and pagination filters correctly", async () => {
    const { store, dir } = await makeStore();
    const first = store.createTask({ title: "First", projectId: "project-a" }, ANON, 1000);
    const second = store.createTask({ title: "Second", projectId: "project-a" }, ANON, 2000);
    const other = store.createTask({ title: "Other", projectId: "project-b" }, ANON, 3000);
    const page = store.listTasks({ projectId: "project-a", limit: 1 });
    expect(page.tasks.map((task) => task.id)).toEqual([second.id]);
    expect(store.listTasks({ projectId: "project-a", cursor: page.nextCursor!, limit: 1 }).tasks.map((task) => task.id)).toEqual([first.id]);
    store.patchTask(first.id, { projectId: "project-b" }, ANON, 4000);
    expect(store.listTasks({ projectId: "project-a" }).tasks.map((task) => task.id)).toEqual([second.id]);
    expect(store.listTasks({ projectId: "project-b" }).tasks.map((task) => task.id)).toEqual([other.id, first.id]);
    const reopened = await TaskStore.open(join(dir, "runtime.sqlite"), join(dir, "task-attachments"));
    expect(reopened.getTask(first.id)?.projectId).toBe("project-b");
    reopened.patchTask(first.id, { projectId: null }, ANON, 5000);
    expect(reopened.getTask(first.id)?.projectId).toBeNull();
    expect(reopened.listTasks().tasks).toHaveLength(3);
  });
});

test("search returns recent tasks without a query and limits linked tasks to the selected project", async () => {
  const { store } = await makeStore();
  const first = store.createTask({ title: "Prepare escrow agreement", projectId: "a" }, ANON, 1000);
  const second = store.createTask({ title: "Review escrow terms", projectId: "b" }, ANON, 2000);
  const unlinked = store.createTask({ title: "Other task" }, ANON, 3000);
  expect(store.searchTasks("", null, "a").map(task => task.id)).toEqual([unlinked.id, second.id, first.id]);
  expect(store.searchTasks("escrow", null, "a", true).map(task => task.id)).toEqual([first.id]);
  expect(store.searchTasks("", null, "b", true).map(task => task.id)).toEqual([second.id]);
  expect(store.searchTasks("", null, "a").find(task => task.id === unlinked.id)?.workspaceId).toBe("");
});

test("completed tasks remain searchable and follow active tasks even when more recently updated", async () => {
  const { store } = await makeStore();
  const active = store.createTask({ title: "Review escrow" }, ANON, 1000);
  const done = store.createTask({ title: "Review escrow" }, ANON, 2000);
  store.patchTask(done.id, { status: "done" }, ANON, 3000);
  const results = store.searchTasks("escrow", null, "a");
  expect(results.map(task => task.id)).toEqual([active.id, done.id]);
  expect(results.map(task => task.completed)).toEqual([false, true]);
});

describe("task-store: tasks of the old tables become records", () => {
  /** A runtime DB as the task sync left it: tasks, a link, a note, a queued change. */
  async function oldDatabase() {
    const dir = await mkdtemp(join(tmpdir(), "legalwork-tasks-old-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const raw = new Database(join(dir, "runtime.sqlite"));
    raw.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, origin TEXT NOT NULL DEFAULT 'desktop', title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', priority INTEGER NOT NULL DEFAULT 2,
      tags_json TEXT NOT NULL DEFAULT '[]', due_date TEXT, assignee_user_id TEXT, assignee_name TEXT, created_by_user_id TEXT,
      endpoint_id TEXT, endpoint_name TEXT, submission_id TEXT, submission_json TEXT, assignment_note TEXT, workflow_hub_item_id TEXT,
      workflow_version INTEGER, cloud_run_id TEXT, last_local_run_at TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      deleted_at INTEGER, remote_org_id TEXT, remote_updated_at TEXT, synced_at INTEGER, sync_error TEXT, remote_project_id TEXT)`);
    raw.exec("CREATE TABLE task_projects (task_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL)");
    raw.exec(`CREATE TABLE task_notes (id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'member',
      author_user_id TEXT, author_name TEXT, author_email TEXT, created_at INTEGER NOT NULL, synced_at INTEGER)`);
    raw.exec(`CREATE TABLE task_sync_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, op_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`);
    const insert = raw.prepare(`INSERT INTO tasks (id, title, description, status, priority, tags_json, due_date, created_by_user_id,
      created_at, updated_at, deleted_at, remote_org_id, remote_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(OPEN, "Vollmacht einholen", "Für Meier.", "in_progress", 1, '["Frist"]', "2026-09-20", "user_ada", 1_000, 2_000, null, null, null);
    insert.run(LONG, "Lang", "x".repeat(20_000), "open", 0, "[]", null, null, 3_000, 3_000, null, null, null);
    insert.run(TRASHED, "Versehentlich", "", "open", 2, "[]", null, null, 4_000, 5_000, 5_000, null, null);
    insert.run(FIRMS, "Der Kanzlei", "", "open", 2, "[]", null, null, 6_000, 6_000, null, "org_a", "2026-09-01T00:00:00.000Z");
    raw.run("INSERT INTO task_projects VALUES (?, ?)", [OPEN, "ws_meier"]);
    raw.run("INSERT INTO task_notes (id, task_id, body, author_user_id, author_name, created_at) VALUES (?, ?, ?, ?, ?, ?)", ["note-1", OPEN, "Angerufen.", "user_ada", "Ada", 1_500]);
    raw.run("INSERT INTO task_sync_outbox (task_id, op_json, created_at) VALUES (?, ?, ?)", [OPEN, '{"kind":"create","changedAt":"1970-01-01T00:00:01.000Z"}', 1_000]);
    raw.close();
    return dir;
  }
  const OPEN = "33333333-3333-4333-8333-333333333331";
  const LONG = "33333333-3333-4333-8333-333333333332";
  const TRASHED = "33333333-3333-4333-8333-333333333333";
  const FIRMS = "33333333-3333-4333-8333-333333333334";
  const open = (dir: string) => TaskStore.open(join(dir, "runtime.sqlite"), join(dir, "task-attachments"));

  test("this computer's own tasks keep their ids, values, times, links and notes; a firm's waits for its firm", async () => {
    const dir = await oldDatabase();
    const store = await open(dir);
    const task = store.getTask(OPEN)!;
    expect(task).toMatchObject({
      title: "Vollmacht einholen", description: "Für Meier.", status: "in_progress", priority: 1, tags: ["Frist"], dueDate: "2026-09-20",
      projectId: "ws_meier", createdByUserId: "user_ada", createdAt: new Date(1_000).toISOString(), updatedAt: new Date(2_000).toISOString(),
      deletedAt: null, sync: { orgId: null, pending: false, error: null },
    });
    expect(store.listNotes(OPEN).map((note) => note.body)).toEqual(["Angerufen."]);
    expect(store.getTask(TRASHED)?.deletedAt).toBe(new Date(5_000).toISOString());
    expect(store.listTasks({ deleted: "only" }).tasks.map((row) => row.id)).toEqual([TRASHED]);
    expect(store.getTask(FIRMS)).toBeNull();
    // The old rows are read, never changed.
    const check = new Database(join(dir, "runtime.sqlite"));
    expect(check.query("SELECT COUNT(1) AS n FROM tasks").get()).toEqual({ n: 4 });
    expect(check.query("SELECT COUNT(1) AS n FROM task_sync_outbox").get()).toEqual({ n: 1 });
    check.close();
  });

  test("a description over the limit is cut in the record and kept whole as an attachment", async () => {
    const dir = await oldDatabase();
    const store = await open(dir);
    const task = store.getTask(LONG)!;
    expect(task.description).toHaveLength(16_000);
    expect(task.attachments.map((attachment) => [attachment.filename, attachment.size])).toEqual([["Description (full).md", 20_000]]);
    expect(new TextDecoder().decode((await store.readAttachment(LONG, task.attachments[0]!.id))!)).toBe("x".repeat(20_000));
  });

  test("the user's own tasks type gets a new ID first: the old rows become LegalWork's tasks, the user's record stays theirs", async () => {
    const dir = await oldDatabase();
    const db = new Database(join(dir, "runtime.sqlite"));
    const mine = writeOwnTypeDirectory(db, 9, "tasks");
    db.close();
    const store = await open(dir);
    const [move] = store.records.objectMoves("local");
    expect(move?.fromId).toBe("tasks");
    expect(store.records.raw("local", mine.id)).toMatchObject({ objectId: move?.toId, values: mine.values });
    expect(store.records.raw("local", OPEN)?.objectId).toBe("tasks");
    expect(store.listTasks({ deleted: "include" }).tasks.map((row) => row.id).sort()).toEqual([OPEN, LONG, TRASHED].sort());
  });

  test("a second run, or one after an interruption, adds nothing", async () => {
    const dir = await oldDatabase();
    const first = await open(dir);
    const before = first.listTasks({ deleted: "include" }).tasks;
    // Interrupted after a record was written but before its guard row.
    first.records.db.run("DELETE FROM task_record_migration WHERE item_id = ?", [LONG]);
    const again = await open(dir);
    expect(again.listTasks({ deleted: "include" }).tasks).toEqual(before);
    expect(again.getTask(LONG)?.attachments).toHaveLength(1);
    expect(again.records.db.get("SELECT COUNT(1) AS n FROM task_record_migration")?.n).toBe(3);
  });
});
