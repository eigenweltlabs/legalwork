import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { syncEventStream } from "./app-sync-events.js";
import { writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import type { IntakeClient, IntakeTask, IntakeTaskPatch, IntakeTaskPullPage } from "./eigenwelt-intake.js";
import { ApiError } from "./errors.js";
import { projectSyncStore, type ProjectLink } from "./project-sync-store.js";
import { taskStore, type TaskStore } from "./task-store.js";
import { resetFirmDatasetCacheForTests } from "./firm-dataset.js";
import { runTaskSync, scheduleTaskSync, signOutOfFirmTasks, startTaskSyncTimer, type TaskSyncPlatform } from "./task-sync.js";
import type { ServerConfig } from "./types.js";

const ORG = "org_kanzlei";
const ACCOUNT = { userId: "user_ada", userName: "Ada", userEmail: "ada@kanzlei.test", orgId: ORG, orgName: "Kanzlei" };
const ADA = { userId: "user_ada", name: "Ada", email: "ada@kanzlei.test" };

const originalRuntimeDb = process.env.LEGALWORK_RUNTIME_DB;
const originalPlatformUrl = process.env.EIGENWELT_PLATFORM_URL;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  process.env.EIGENWELT_PLATFORM_URL = "https://platform.test";
});

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  if (originalRuntimeDb === undefined) delete process.env.LEGALWORK_RUNTIME_DB;
  else process.env.LEGALWORK_RUNTIME_DB = originalRuntimeDb;
  if (originalPlatformUrl === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
  else process.env.EIGENWELT_PLATFORM_URL = originalPlatformUrl;
});

/** A fresh runtime DB per test, holding both the connection and the tasks. */
async function makeConfig(): Promise<{ config: ServerConfig; store: TaskStore }> {
  const dir = await mkdtemp(join(tmpdir(), "legalwork-task-sync-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.LEGALWORK_RUNTIME_DB = join(dir, "runtime.sqlite");
  const config = { configPath: join(dir, "legalwork.json") } as ServerConfig;
  return { config, store: await taskStore(config) };
}

async function connect(config: ServerConfig): Promise<void> {
  await writeEigenweltConnection(config, { platformToken: "tok_test", account: ACCOUNT });
}

/** What an app window's sync event stream carried while `run` ran. */
async function heard(config: ServerConfig, run: () => Promise<unknown>): Promise<string> {
  const window = new AbortController();
  const response = syncEventStream(config, window.signal);
  await run();
  await new Promise((resolve) => setTimeout(resolve, 400));
  window.abort();
  return response.text();
}

type Call = { method: string; taskId?: string; body?: unknown };

function remoteTask(overrides: Partial<IntakeTask> & { id: string }): IntakeTask {
  return {
    origin: "desktop",
    projectId: null,
    endpointId: null,
    endpointName: null,
    submissionId: null,
    title: "Remote",
    description: "",
    status: "open",
    priority: 2,
    dueDate: null,
    assigneeUserId: null,
    assigneeName: null,
    createdByUserId: "user_ada",
    assignmentNote: null,
    workflowHubItemId: null,
    workflowVersion: null,
    cloudRunId: null,
    lastLocalRunAt: null,
    attachments: [],
    createdAt: "2026-09-16T08:00:00.000Z",
    updatedAt: "2026-09-16T08:00:00.000Z",
    deletedAt: null,
    ...overrides,
    tags: overrides.tags ?? [],
  };
}

/** A platform that records what it was asked and answers from a script. */
function fakePlatform(script: {
  pages?: IntakeTaskPullPage[];
  fail?: Partial<Record<keyof TaskSyncPlatform, unknown>>;
  members?: { userId: string; name: string | null; email: string | null; role: string }[];
  /** What a colleague changed in the same words meanwhile, answered to a patch that sends `bases`. */
  clash?: { field: "title" | "description"; theirs: string };
} = {}) {
  const calls: Call[] = [];
  const clients: IntakeClient[] = [];
  const pages = [...(script.pages ?? [])];
  const failing = (method: keyof TaskSyncPlatform) => {
    const failure = script.fail?.[method];
    if (failure !== undefined) throw failure;
  };
  const platform: TaskSyncPlatform = {
    createTask: async (client, input) => {
      clients.push(client);
      calls.push({ method: "create", body: input });
      failing("createTask");
      return remoteTask({ id: input.id ?? "server-id", title: input.title, updatedAt: "2026-09-16T09:00:00.000Z" });
    },
    patchTask: async (client, taskId, patch: IntakeTaskPatch) => {
      clients.push(client);
      calls.push({ method: "patch", taskId, body: patch });
      failing("patchTask");
      const clash = script.clash && patch.bases?.[script.clash.field] !== undefined ? script.clash : null;
      const mine = clash ? patch[clash.field] : undefined;
      return {
        task: remoteTask({ id: taskId, updatedAt: "2026-09-16T09:01:00.000Z" }),
        conflicts: clash && mine !== undefined ? [{ field: clash.field, mine, theirs: clash.theirs }] : [],
      };
    },
    deleteTask: async (_client, taskId) => {
      calls.push({ method: "delete", taskId });
      failing("deleteTask");
      return remoteTask({ id: taskId, deletedAt: "2026-09-16T09:02:00.000Z" });
    },
    restoreTask: async (_client, taskId) => {
      calls.push({ method: "restore", taskId });
      return remoteTask({ id: taskId });
    },
    withdrawTask: async (_client, taskId) => {
      calls.push({ method: "withdraw", taskId });
      failing("withdrawTask");
    },
    uploadAttachment: async (_client, taskId, file) => {
      calls.push({ method: "upload", taskId, body: { id: file.id, filename: file.filename, size: file.bytes.byteLength } });
      failing("uploadAttachment");
      return { id: file.id, filename: file.filename, contentType: file.contentType, size: file.bytes.byteLength };
    },
    deleteAttachment: async (_client, taskId, attachmentId) => {
      calls.push({ method: "deleteAttachment", taskId, body: attachmentId });
    },
    pullTasks: async (_client, params) => {
      calls.push({ method: "pull", body: params });
      failing("pullTasks");
      return pages.shift() ?? { tasks: [], nextCursor: null, hidden: [] };
    },
    listMembers: async () => {
      calls.push({ method: "members" });
      return script.members ?? [];
    },
  };
  return { platform, calls, clients };
}

describe("task-sync", () => {
  test("does nothing while no firm is connected, and keeps the outbox", async () => {
    const { config, store } = await makeConfig();
    store.createTask({ title: "Offline" }, ADA);
    const { platform, calls } = fakePlatform();

    const result = await runTaskSync(config, { platform });
    expect(result).toMatchObject({ ran: false, orgId: null, pushed: 0 });
    expect(calls).toEqual([]);
    expect(store.outboxSize()).toBe(1);
  });

  test("a new database of the firm gets every task back: details, status, notes, attachments, inbox", async () => {
    const { config, store } = await makeConfig();
    // The firm keeps its data at its own data service, which names the database it holds.
    await writeEigenweltConnection(config, { platformToken: "tok_test", account: ACCOUNT,
      dataAccess: { url: "https://data.kanzlei.test", token: "tok_test", expiresAt: Date.now() + 3_600_000 } });
    let datasetId = "0b6f4f43-3a52-4d6f-9d38-1f7a2f1a0a01";
    const realFetch = globalThis.fetch;
    const asked = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input)).pathname === "/api/sync/dataset" ? Response.json({ datasetId }) : realFetch(input, init)) as typeof fetch);
    cleanups.push(async () => { asked.mockRestore(); resetFirmDatasetCacheForTests(); });

    const task = store.createTask({ title: "Vollmacht", priority: 1 }, ADA, Date.parse("2026-09-16T07:00:00.000Z"));
    store.patchTask(task.id, { status: "in_progress", note: "Angerufen." }, ADA, Date.parse("2026-09-16T07:30:00.000Z"));
    await store.addAttachment(task.id, { filename: "a.txt", contentType: "text/plain", bytes: new Uint8Array([1, 2]) }, { id: "11111111-1111-4111-8111-111111111111" });
    const inbox = "22222222-2222-4222-8222-222222222222";
    const first = fakePlatform({ pages: [{ tasks: [{ ...remoteTask({ id: "33333333-3333-4333-8333-333333333333", title: "Rückruf", origin: "intake", endpointId: inbox, status: "done" }), notes: [], submission: null }], nextCursor: null, hidden: [] }] });
    expect((await runTaskSync(config, { platform: first.platform })).error).toBeNull();
    expect(store.outboxSize()).toBe(0);

    // An operator connects a new, empty database.
    datasetId = "6d1c1a43-7c1e-4e57-8f0a-2b8e3c4d5e02";
    resetFirmDatasetCacheForTests();
    const fresh = fakePlatform();
    expect((await runTaskSync(config, { platform: fresh.platform })).error).toBeNull();
    const sent = (id: string) => fresh.calls.filter((call) => call.taskId === id || (call.body as { id?: string })?.id === id);
    expect(sent(task.id).map((call) => call.method)).toEqual(["create", "patch", "upload", "patch"]);
    expect(sent(task.id)[0]!.body).toMatchObject({ id: task.id, title: "Vollmacht", priority: 1, createdAt: "2026-09-16T07:00:00.000Z" });
    expect(sent(task.id)[1]!.body).toMatchObject({ note: "Angerufen.", noteId: expect.any(String) });
    expect(sent(task.id)[3]!.body).toMatchObject({ status: "in_progress" });
    // A task from the firm's inbox goes back to its inbox, so the inbox still decides who sees it.
    const intake = sent("33333333-3333-4333-8333-333333333333");
    expect(intake[0]).toMatchObject({ method: "create", body: { endpointId: inbox, title: "Rückruf" } });
    expect(intake.at(-1)!.body).toMatchObject({ status: "done" });
    expect(store.outboxSize()).toBe(0);
  });

  test("pushes the outbox in order with the firm's token, then marks the task synced", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const task = store.createTask({ title: "Vollmacht", priority: 1 }, ADA, Date.parse("2026-09-16T07:00:00.000Z"));
    store.patchTask(task.id, { status: "in_progress", note: "Angerufen." }, ADA, Date.parse("2026-09-16T07:30:00.000Z"));
    await store.addAttachment(task.id, { filename: "a.txt", contentType: "text/plain", bytes: new Uint8Array([1, 2]) }, { id: "11111111-1111-4111-8111-111111111111" });
    const { platform, calls, clients } = fakePlatform();

    const result = await runTaskSync(config, { platform });

    expect(result).toMatchObject({ ran: true, orgId: ORG, pushed: 4, failed: 0, error: null });
    expect(calls.map((call) => call.method)).toEqual(["create", "patch", "patch", "upload", "pull", "members"]);
    expect(calls[0]!.body).toMatchObject({
      id: task.id,
      title: "Vollmacht",
      priority: 1,
      createdAt: "2026-09-16T07:00:00.000Z",
    });
    expect(calls[1]!.body).toEqual({ status: "in_progress", changedAt: "2026-09-16T07:30:00.000Z" });
    expect(calls[2]!.body).toMatchObject({ note: "Angerufen.", noteSource: "member", noteCreatedAt: "2026-09-16T07:30:00.000Z" });
    expect(calls[3]!.body).toEqual({ id: "11111111-1111-4111-8111-111111111111", filename: "a.txt", size: 2 });
    expect(clients.every((client) => client.platformToken === "tok_test")).toBe(true);

    expect(store.outboxSize()).toBe(0);
    expect(store.getTask(task.id)?.sync).toMatchObject({ orgId: ORG, pending: false, error: null });
    expect(store.getSyncState(ORG).lastPushAt).not.toBeNull();
  });

  test("an edit sends the title it started from; one a colleague changed in the same words waits for this member to decide", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const task = store.createTask({ title: "Frist" }, ADA);
    await runTaskSync(config, { platform: fakePlatform().platform });
    store.patchTask(task.id, { title: "Frist Schmidt" }, ADA);
    const { platform, calls } = fakePlatform({ clash: { field: "title", theirs: "Frist Müller" } });

    await runTaskSync(config, { platform });

    expect(calls.find((call) => call.method === "patch")?.body).toMatchObject({ title: "Frist Schmidt", bases: { title: "Frist" } });
    expect(store.getDetail(task.id).conflicts).toMatchObject([{ field: "title", mine: "Frist Schmidt", theirs: "Frist Müller" }]);
    expect(store.claimNotifications({ userId: ADA.userId, orgId: ORG }).map((note) => note.kind)).toContain("conflict");

    // Keep mine: an edit from theirs, which goes up with the next round; kept in the history too.
    const settled = store.resolveTextConflict(task.id, { field: "title", keep: "mine", note: "Meine Fassung: Frist Schmidt" }, ADA);
    expect(settled.conflicts).toEqual([]);
    expect(settled.task.title).toBe("Frist Schmidt");
    expect(settled.notes.map((note) => note.body)).toContain("Meine Fassung: Frist Schmidt");
    expect(() => store.resolveTextConflict(task.id, { field: "title", keep: "theirs" }, ADA)).toThrow();
  });

  test("takes the platform's tasks with history and message, and forgets the hidden ones", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const gone = store.createTask({ title: "Weg" }, ADA);
    store.discardOutbox(gone.id);
    store.markSynced(gone.id, ORG, null);
    const { platform, calls } = fakePlatform({
      pages: [
        {
          tasks: [
            {
              ...remoteTask({ id: "22222222-2222-4222-8222-222222222222", origin: "intake", endpointId: "ep-1", endpointName: "Posteingang", title: "Frist", updatedAt: "2026-09-16T10:00:00.000Z" }),
              notes: [{ id: "n1", body: "Gelesen.", source: "member", authorUserId: "user_bob", authorName: "Bob", authorEmail: null, createdAt: "2026-09-16T09:30:00.000Z" }],
              submission: { rawPayload: { subject: "WG: Frist" } },
            },
          ],
          nextCursor: "page-2",
          hidden: [gone.id],
        },
        {
          tasks: [{ ...remoteTask({ id: "33333333-3333-4333-8333-333333333333", title: "Zweite Seite", updatedAt: "2026-09-16T10:05:00.000Z" }), notes: [], submission: null }],
          nextCursor: null,
          hidden: [],
        },
      ],
      members: [{ userId: "user_bob", name: "Bob", email: "bob@kanzlei.test", role: "org:member" }],
    });

    const result = await runTaskSync(config, { platform });

    expect(result).toMatchObject({ pulled: 2, hidden: 1, error: null });
    expect(store.getTask(gone.id)).toBeNull();
    const frist = store.getTask("22222222-2222-4222-8222-222222222222");
    expect(frist).toMatchObject({ origin: "intake", endpointName: "Posteingang", sync: { orgId: ORG, pending: false } });
    expect(store.listNotes(frist!.id).map((note) => note.body)).toEqual(["Gelesen."]);
    expect(store.getSubmission(frist!.id)).toEqual({ rawPayload: { subject: "WG: Frist" } });
    expect(store.listTasks({}, ORG).tasks).toHaveLength(2);
    expect(store.listMembers(ORG).map((member) => member.name)).toEqual(["Bob"]);

    // The second page was asked for with the platform's cursor, and the next
    // round starts just before the newest change seen.
    const pulls = calls.filter((call) => call.method === "pull");
    expect(pulls).toHaveLength(2);
    expect(pulls[0]!.body).toMatchObject({ deleted: "include", include: ["notes", "submission"], sort: "updated", order: "asc" });
    expect(pulls[1]!.body).toMatchObject({ cursor: "page-2" });
    expect(store.getSyncState(ORG).pullCursor).toBe("2026-09-16T10:04:59.999Z");

    const again = fakePlatform();
    await runTaskSync(config, { platform: again.platform });
    expect(again.calls.find((call) => call.method === "pull")?.body).toMatchObject({ updatedSince: "2026-09-16T10:04:59.999Z" });
  });

  test("keeps an op for retry when the platform is down, and stops the round", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const task = store.createTask({ title: "Später" }, ADA);
    const { platform, calls } = fakePlatform({ fail: { createTask: new ApiError(502, "intake_unreachable", "down") } });

    const result = await runTaskSync(config, { platform });

    expect(result).toMatchObject({ ran: true, pushed: 0, failed: 1, error: "down" });
    expect(calls.map((call) => call.method)).toEqual(["create"]);
    expect(store.outboxSize()).toBe(1);
    expect(store.getTask(task.id)?.sync).toMatchObject({ orgId: null, pending: true, error: "down" });
    expect(store.getSyncState(ORG).lastError).toBe("down");
  });

  test("drops a write the platform refused, but keeps the task's later ones going", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const task = store.createTask({ title: "Ok" }, ADA);
    store.discardOutbox(task.id);
    store.markSynced(task.id, ORG, null);
    store.patchTask(task.id, { assigneeUserId: "user_stranger" }, ADA);
    store.patchTask(task.id, { note: "Trotzdem." }, ADA);
    const { platform } = fakePlatform();
    let first = true;
    const refusing: TaskSyncPlatform = {
      ...platform,
      patchTask: async (client, taskId, patch) => {
        if (first) {
          first = false;
          throw new ApiError(400, "intake_invalid_request", "assignee is not a member of this firm");
        }
        return platform.patchTask(client, taskId, patch);
      },
    };

    const result = await runTaskSync(config, { platform: refusing });

    expect(result).toMatchObject({ pushed: 1, failed: 1, error: null });
    expect(store.outboxSize()).toBe(0);
    expect(store.getTask(task.id)?.sync.error).toBe("assignee is not a member of this firm");
  });

  test("a task the firm's server does not show keeps its pending writes until a pull says it is gone", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const task = store.createTask({ title: "Entzogen" }, ADA);
    store.discardOutbox(task.id);
    store.markSynced(task.id, ORG, null);
    store.patchTask(task.id, { status: "done" }, ADA);
    store.patchTask(task.id, { priority: 1 }, ADA);
    const { platform, calls } = fakePlatform({
      fail: { patchTask: new ApiError(404, "intake_not_found", "no such task") },
      pages: [{ tasks: [], nextCursor: null, hidden: [] }, { tasks: [], nextCursor: null, hidden: [task.id] }],
    });

    // Not there (a new, empty data service would say the same): the changes wait, shown on the task.
    await runTaskSync(config, { platform });
    expect(calls.filter((call) => call.method === "patch")).toHaveLength(1);
    expect(store.outboxSize()).toBe(2);
    expect(store.getTask(task.id)).toMatchObject({ status: "done", priority: 1 });

    // Gone for good: the pull says so, and the task and its changes go.
    await runTaskSync(config, { platform });
    await runTaskSync(config, { platform });
    expect(store.getTask(task.id)).toBeNull();
    expect(store.outboxSize()).toBe(0);
  });

  test("a task synced with another firm is left alone", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const task = store.createTask({ title: "Fremd" }, ADA);
    store.discardOutbox(task.id);
    store.markSynced(task.id, "org_other", null);
    store.patchTask(task.id, { status: "done" }, ADA);
    const { platform, calls } = fakePlatform();

    await runTaskSync(config, { platform });

    expect(calls.map((call) => call.method)).toEqual(["pull", "members"]);
    expect(store.outboxSize()).toBe(1);
  });

  test("the first pull is the backlog; later pulls note new and assigned tasks with their due day", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const pulled = (overrides: Partial<IntakeTask> & { id: string }) => ({ ...remoteTask(overrides), notes: [], submission: null });
    const page = (tasks: ReturnType<typeof pulled>[]) => ({ tasks, nextCursor: null, hidden: [] });
    const backlogId = "55555555-5555-4555-8555-555555555555";
    const claim = () =>
      store
        .claimNotifications({ userId: ACCOUNT.userId, orgId: ORG })
        .map((note) => `${note.title}: ${note.kind}`)
        .sort();

    const backlog = pulled({ id: backlogId, title: "Alt", assigneeUserId: "user_ada", createdByUserId: "user_bob", updatedAt: "2026-09-16T08:00:00.000Z" });
    await runTaskSync(config, { platform: fakePlatform({ pages: [page([backlog])] }).platform });
    expect(claim()).toEqual([]);

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    await runTaskSync(config, {
      platform: fakePlatform({
        pages: [
          page([
            pulled({ id: "66666666-6666-4666-8666-666666666666", title: "Neu", createdByUserId: "user_bob", updatedAt: "2026-09-16T09:00:00.000Z" }),
            pulled({
              id: "77777777-7777-4777-8777-777777777777",
              title: "Für Ada",
              createdByUserId: "user_bob",
              assigneeUserId: "user_ada",
              dueDate: today.toISOString(),
              updatedAt: "2026-09-16T09:01:00.000Z",
            }),
            // Filed by Ada on the web: she knows.
            pulled({ id: "88888888-8888-4888-8888-888888888888", title: "Von Ada", createdByUserId: "user_ada", assigneeUserId: "user_ada", updatedAt: "2026-09-16T09:02:00.000Z" }),
            // Handed from Ada to Bob: nothing for Ada.
            { ...backlog, assigneeUserId: "user_bob", updatedAt: "2026-09-16T09:03:00.000Z" },
          ]),
        ],
      }).platform,
    });
    expect(claim()).toEqual(["Für Ada: assigned", "Für Ada: due_today", "Neu: new"]);

    // Back to Ada: a new assignment, announced again.
    await runTaskSync(config, {
      platform: fakePlatform({ pages: [page([{ ...backlog, assigneeUserId: "user_ada", updatedAt: "2026-09-16T10:00:00.000Z" }])] }).platform,
    });
    expect(claim()).toEqual(["Alt: assigned"]);
  });

  test("a task follows its project: sent with the firm's project id, taken back into a local project, kept when hidden", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const projects = await projectSyncStore(config);
    const link = (workspaceId: string, projectId: string, confirmed = true): ProjectLink => ({
      workspaceId,
      projectId,
      orgId: ORG,
      origin: "local",
      role: "owner",
      ownerUserId: "user_ada",
      settings: { access: "members", memberIds: [], scope: { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: false } },
      confirmed,
      remoteUpdatedAt: null,
      filesReconciledAt: null,
      state: "active",
      allowDeletions: false,
      lastSyncAt: null,
      lastError: null,
      report: null,
    });
    projects.saveLink(link("ws_synced", "44444444-4444-4444-8444-444444444444"));
    const task = store.createTask({ title: "Frist", projectId: "ws_synced" }, ADA);
    const { platform, calls } = fakePlatform({
      pages: [{ tasks: [], nextCursor: null, hidden: [] }, { tasks: [], nextCursor: null, hidden: [task.id] }],
    });

    await runTaskSync(config, { platform });
    expect(calls[0]).toMatchObject({ method: "create", body: { id: task.id, projectId: "44444444-4444-4444-8444-444444444444" } });

    // Into a project that stays on this machine: withdrawn from the firm, and
    // the platform's later "hidden" for it does not take it away here.
    store.patchTask(task.id, { projectId: "ws_local" }, ADA);
    await runTaskSync(config, { platform });
    expect(calls.filter((call) => call.method === "withdraw")).toEqual([{ method: "withdraw", taskId: task.id }]);
    expect(store.getTask(task.id)).toMatchObject({ projectId: "ws_local", sync: { orgId: null, pending: false } });
  });

  test("a task never leaves without its project: it waits for the project's upload, and stays when the project no longer syncs", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const projects = await projectSyncStore(config);
    projects.saveLink({
      workspaceId: "ws_new",
      projectId: "55555555-5555-4555-8555-555555555555",
      orgId: ORG,
      origin: "local",
      role: "owner",
      ownerUserId: "user_ada",
      settings: { access: "members", memberIds: [], scope: { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: false } },
      confirmed: false,
      remoteUpdatedAt: null,
      filesReconciledAt: null,
      state: "active",
      allowDeletions: false,
      lastSyncAt: null,
      lastError: null,
      report: null,
    });
    const task = store.createTask({ title: "Frist", projectId: "ws_new" }, ADA);
    const { platform, calls } = fakePlatform();

    await runTaskSync(config, { platform });
    expect(calls.map((call) => call.method)).not.toContain("create");
    expect(store.getTask(task.id)?.sync.pending).toBe(true);

    // The project stopped syncing before its upload: the task stays here, unsent.
    projects.removeLink("ws_new");
    await runTaskSync(config, { platform });
    expect(calls.map((call) => call.method)).not.toContain("create");
    expect(store.getTask(task.id)?.sync).toMatchObject({ orgId: null, pending: false });
  });

  test("concurrent callers share the round in flight", async () => {
    const { config } = await makeConfig();
    await connect(config);
    const { platform, calls } = fakePlatform();
    const [a, b] = await Promise.all([runTaskSync(config, { platform }), runTaskSync(config, { platform })]);
    expect(a).toBe(b);
    expect(calls.filter((call) => call.method === "pull")).toHaveLength(1);
  });

  test("an open app window hears when a round changed the tasks here, not when it changed nothing", async () => {
    const { config } = await makeConfig();
    await connect(config);
    const quiet = fakePlatform();
    expect(await heard(config, () => runTaskSync(config, { platform: quiet.platform }))).not.toContain("tasks");
    const page = { tasks: [{ ...remoteTask({ id: "44444444-4444-4444-8444-444444444444" }), notes: [], submission: null }], nextCursor: null, hidden: [] };
    const busy = fakePlatform({ pages: [page] });
    expect(await heard(config, () => runTaskSync(config, { platform: busy.platform }))).toContain('"tasks":true');
    // The next round lists the same (newest) task again, unchanged, later: nothing to announce.
    const again = fakePlatform({ pages: [page] });
    expect(await heard(config, () => runTaskSync(config, { platform: again.platform }))).not.toContain("tasks");
    // A hidden id this machine does not hold (or no longer holds) changes nothing either.
    const unknown = fakePlatform({ pages: [{ tasks: [], nextCursor: null, hidden: ["55555555-5555-4555-8555-555555555555"] }] });
    expect(await heard(config, () => runTaskSync(config, { platform: unknown.platform }))).not.toContain("tasks");
  });
});

describe("task-sync: signing out", () => {
  test("pushes what it can, then removes the firm's tasks and keeps the never-synced one", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const pulled = store.applyRemoteTask(
      { ...remoteTask({ id: "44444444-4444-4444-8444-444444444444", origin: "intake" }), notes: [], submission: null },
      ORG,
    );
    store.patchTask(pulled.id, { status: "done" }, ADA);
    const filed = store.createTask({ title: "Filed here" }, ADA);
    const { platform, calls } = fakePlatform();

    const result = await signOutOfFirmTasks(config, { platform });

    expect(result).toEqual({ ok: true, removed: 2 });
    // The last round went out first: the status change and the filing.
    expect(calls.map((call) => call.method)).toEqual(["patch", "create"]);
    expect(store.getTask(pulled.id)).toBeNull();
    // Filed here and pushed in that round — synced with the firm, so it went too.
    expect(store.getTask(filed.id)).toBeNull();
    expect(store.outboxSize()).toBe(0);
  });

  test("stops while changes could not be pushed, and signs out on force", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    const pulled = store.applyRemoteTask(
      { ...remoteTask({ id: "44444444-4444-4444-8444-444444444444" }), notes: [], submission: null },
      ORG,
    );
    store.patchTask(pulled.id, { status: "done" }, ADA);
    const { platform } = fakePlatform({ fail: { patchTask: new ApiError(502, "intake_unreachable", "down") } });

    expect(await signOutOfFirmTasks(config, { platform })).toEqual({ ok: false, pending: 1 });
    expect(store.getTask(pulled.id)).not.toBeNull();

    expect(await signOutOfFirmTasks(config, { platform, force: true })).toEqual({ ok: true, removed: 1 });
    expect(store.getTask(pulled.id)).toBeNull();
    expect(store.outboxSize()).toBe(0);
    // The pane can say a sign-out happened…
    expect(store.signedOutBefore()).toBe(true);
    // …until the next round with a firm, which clears the flag.
    await connect(config);
    await runTaskSync(config, { platform: fakePlatform().platform });
    expect(store.signedOutBefore()).toBe(false);
  });

  test("with nothing to send, it asks the firm for nothing but lets the running round end before the tasks go", async () => {
    const { config, store } = await makeConfig();
    await connect(config);
    store.applyRemoteTask({ ...remoteTask({ id: "44444444-4444-4444-8444-444444444444" }), notes: [], submission: null }, ORG);
    const late = { ...remoteTask({ id: "66666666-6666-4666-8666-666666666666" }), notes: [], submission: null };
    let pulling = () => {};
    const started = new Promise<void>((resolve) => { pulling = resolve; });
    const background: TaskSyncPlatform = { ...fakePlatform().platform, pullTasks: async (client) => {
      pulling();
      // Stopped by the sign-out, it still hands over the page that was on its way.
      await new Promise((resolve) => client.signal?.addEventListener("abort", resolve, { once: true }));
      await Bun.sleep(20);
      return { tasks: [late], nextCursor: null, hidden: [] };
    } };
    const round = runTaskSync(config, { platform: background });
    await started;
    const { platform, calls } = fakePlatform();

    expect(await signOutOfFirmTasks(config, { platform })).toEqual({ ok: true, removed: 2 });
    expect(calls).toEqual([]);
    expect(store.listTasks().tasks).toEqual([]);
    await round;
  });

  test("with no firm connected there is nothing to remove", async () => {
    const { config, store } = await makeConfig();
    store.createTask({ title: "Local" }, ADA);
    const { platform, calls } = fakePlatform();
    expect(await signOutOfFirmTasks(config, { platform })).toEqual({ ok: true, removed: 0 });
    expect(calls).toEqual([]);
    expect(store.listTasks().tasks).toHaveLength(1);
  });
});

describe("task-sync: the background timer", () => {
  /** Points the app at a platform that fails every call, and counts them. */
  async function countingPlatform(): Promise<{ calls: () => number }> {
    let calls = 0;
    const server: Server = createServer((req, res) => {
      calls += 1;
      req.resume();
      res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "unavailable" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("platform failed to bind");
    process.env.EIGENWELT_PLATFORM_URL = `http://127.0.0.1:${address.port}`;
    return { calls: () => calls };
  }

  test("its first round reaches the platform, but not once the server has stopped", async () => {
    const { config } = await makeConfig();
    await connect(config);
    const platform = await countingPlatform();

    const stopRunning = startTaskSyncTimer(config, 60_000, 20);
    await Bun.sleep(300);
    stopRunning();
    // Let a round still in flight finish before counting.
    await runTaskSync(config);
    const before = platform.calls();
    expect(before).toBeGreaterThan(0);

    // A server that stops before its first round leaves the platform alone.
    const stopEarly = startTaskSyncTimer(config, 60_000, 20);
    stopEarly();
    await Bun.sleep(300);
    expect(platform.calls()).toBe(before);
  });

  test("a change or poke while a round runs brings one more round after it", async () => {
    const { config } = await makeConfig();
    await connect(config);
    const counting = await countingPlatform();
    const { platform } = fakePlatform();
    let entered = () => {}, release = () => {};
    const pulling = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow: TaskSyncPlatform = { ...platform, pullTasks: async (...args) => { entered(); await gate; return platform.pullTasks(...args); } };

    const round = runTaskSync(config, { platform: slow });
    await pulling;
    scheduleTaskSync(config, 0);
    await Bun.sleep(50);
    expect(counting.calls()).toBe(0);
    release();
    await round;
    for (let waited = 0; counting.calls() === 0 && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(counting.calls()).toBeGreaterThan(0);
    await runTaskSync(config);
  });
});
