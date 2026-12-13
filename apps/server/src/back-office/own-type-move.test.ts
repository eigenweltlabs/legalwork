import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ProjectField } from "@legalwork/types/workspace";
import { readProjectDetails, updateProjectDetails } from "../project-store.js";
import { registerLocalProject } from "../routes/workspaces.js";
import { startServer } from "../server.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../org-policy.js";
import { backOfficeDirectoryIdentity } from "./access.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { followObjectMoves } from "./project-records.js";
import { attachFile, cachedFile } from "./files.js";
import { localBackOfficeHistoryExport, localBackOfficeHistoryPage } from "./history.js";
import { verifyBackOfficeHistoryExport } from "./history-export.js";
import { backOfficeStore, closeBackOfficeStoreForTests, type BackOfficeStore } from "./store.js";
import {
  BACK_OFFICE_TEMPLATE, BackOfficeObjectSchema, BackOfficeRecordSchema, builtInBackOfficeObject, defaultBackOfficeModel,
  type BackOfficeActor, type BackOfficeFile, type BackOfficeModel, type BackOfficeObject,
} from "./schema.js";
import type { ServerConfig } from "../types.js";

// On this computer (`local`), the user's own type under the id of a built-in type a later template brings
// moves to a new id, with everything of theirs (docs/back-office.md, "A firm's own type under a built-in id").
const me: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true, admin: true };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

const ownType = (id: string, plural: string, extra: Partial<BackOfficeObject> = {}, fields: unknown[] = []) => BackOfficeObjectSchema.parse({
  id, label: plural, plural, icon: "tag", ...extra,
  fields: [{ id: "name", label: "Name", type: "text", required: true }, { id: "court", label: "Gericht", type: "text", visibility: "private" }, ...fields],
});
const modelAt = (template: number, ...objects: BackOfficeObject[]): BackOfficeModel => {
  const shipped = defaultBackOfficeModel(template);
  return { ...shipped, revision: 4, objects: [...shipped.objects, ...objects] };
};

async function directory() {
  const root = await mkdtemp(join(tmpdir(), "bo-own-type-move-"));
  const config = backOfficeTestConfig(root, { projectsDirectory: join(root, "Projects") });
  cleanups.push(async () => { await closeBackOfficeStoreForTests(config); await rm(root, { recursive: true, force: true }); });
  return config;
}
/** The model written as an older build left it, with the move held off while the test adds what the user had. */
async function seeded(config: ServerConfig, model: BackOfficeModel, add: (store: BackOfficeStore) => Promise<void> | void = () => undefined) {
  const store = await backOfficeStore(config);
  store.db.exec("CREATE TEMP TRIGGER hold_move BEFORE INSERT ON bo_object_moves BEGIN SELECT RAISE(ABORT,'held for the test'); END");
  store.transaction(() => store.db.run("INSERT INTO bo_models VALUES('local',?)", [JSON.stringify(model)]), { action: "test.seed" });
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try { await add(store); } finally { warn.mockRestore(); }
  const rows = new Map(store.db.all("SELECT id,data FROM bo_records WHERE scope='local'").map(row => [String(row.id), String(row.data)]));
  await closeBackOfficeStoreForTests(config);
  return rows;
}
const reopen = async (config: ServerConfig) => { await closeBackOfficeStoreForTests(config); return backOfficeStore(config); };
const movedTo = (store: BackOfficeStore, from: string) => store.objectMoves("local").find(move => move.fromId === from)?.toId ?? "";
const events = (store: BackOfficeStore) => Number(store.db.get("SELECT count(*) AS n FROM bo_journal_entries")?.n);

test("own tasks at 9 move to a new id with their records, view and attachment; each record's JSON stays as it was but for objectId, revision and schemaRevision", async () => {
  const config = await directory();
  const own = ownType("tasks", "To-dos", { description: "Meine Liste" }, [{ id: "scan", label: "Scan", type: "file" }]);
  let attached: { file: BackOfficeFile; id: string } | undefined;
  const before = await seeded(config, modelAt(9, own), async store => {
    const first = store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Akte anlegen", court: "LG Köln" } });
    store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Frist notieren" } });
    const old = store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Erledigt" } });
    store.saveRecord("local", me, { id: old.id, objectId: "tasks", revision: old.revision, values: {}, archived: true });
    const file = await attachFile(config, store, "local", me, first.id, "scan", "Vollmacht.pdf", new TextEncoder().encode("%PDF Vollmacht"));
    store.saveRecord("local", me, { id: first.id, objectId: "tasks", revision: first.revision, values: { scan: [file] } });
    store.saveView("local", me, { id: crypto.randomUUID(), objectId: "tasks", name: "Offen", columns: ["name", "court"], expected: null });
    attached = { file, id: first.id };
    expect(store.model("local").templateVersion).toBe(9);
  });
  const store = await backOfficeStore(config);
  const model = store.model("local"), to = movedTo(store, "tasks");
  expect(to).toMatch(/^custom_[0-9a-f]{32}$/);
  expect(model.templateVersion).toBe(BACK_OFFICE_TEMPLATE);
  expect(builtInBackOfficeObject(model, "tasks")?.fields.some(field => field.id === "status")).toBe(true);
  expect(model.objects.find(object => object.id === to)).toEqual({ ...own, id: to });
  expect(store.views("local").map(view => view.objectId)).toEqual([to]);
  // Nothing lost: byte for byte the same record, under the new type.
  const after = new Map(store.db.all("SELECT id,object_id,data FROM bo_records WHERE scope='local'").map(row => [String(row.id), row]));
  expect(before.size).toBe(3);
  for (const [id, data] of before) {
    const old = BackOfficeRecordSchema.parse(JSON.parse(data));
    expect(after.get(id)?.object_id).toBe(to);
    expect(after.get(id)?.data).toBe(JSON.stringify({ ...JSON.parse(data), objectId: to, revision: old.revision + 1, schemaRevision: model.revision - 1 }));
  }
  expect(model.revision).toBe(modelAt(9).revision + 2);
  if (!attached) throw new Error("The attachment was not made.");
  expect(store.raw("local", attached.id)?.values.scan).toEqual([attached.file]);
  expect(new TextDecoder().decode((await cachedFile(config, attached.file, store, "local", me)) ?? undefined)).toBe("%PDF Vollmacht");
  expect(store.objectMoves("local")).toEqual([{ fromId: "tasks", toId: to, plural: "To-dos", movedAt: expect.any(String), seen: false }]);
});

test("a relation to own tasks and a rule that follows them name the new id; relation values and the index follow", async () => {
  const config = await directory();
  const experts = ownType("experts", "Experts", { accessRule: { newRecords: "linked", follow: { fieldId: "expert", objectId: "tasks" } } },
    [{ id: "task", label: "Task", type: "relation", target: "tasks" }]);
  const tasks = ownType("tasks", "To-dos", {}, [{ id: "expert", label: "Expert", type: "relation", target: "experts" }]);
  let ids = { task: "", expert: "" };
  await seeded(config, modelAt(9, tasks, experts), store => {
    const task = store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Gutachten anfordern" } });
    const expert = store.saveRecord("local", me, { objectId: "experts", revision: 0, values: { name: "Dr. Weber", task: task.id } });
    ids = { task: task.id, expert: expert.id };
  });
  const store = await backOfficeStore(config), to = movedTo(store, "tasks"), model = store.model("local");
  const moved = model.objects.find(object => object.id === "experts");
  expect(moved?.fields.find(field => field.id === "task")?.target).toBe(to);
  expect(moved?.accessRule?.follow).toEqual({ fieldId: "expert", objectId: to });
  expect(model.objects.find(object => object.id === to)?.fields.find(field => field.id === "expert")?.target).toBe("experts");
  expect(store.raw("local", ids.expert)?.values.task).toBe(ids.task);
  expect(store.db.get("SELECT object_id FROM bo_record_index WHERE scope='local' AND record_id=?", [ids.task])?.object_id).toBe(to);
  expect(store.db.all("SELECT target_id FROM bo_record_relations WHERE scope='local' AND record_id=? AND field_id='task'", [ids.expert])).toEqual([{ target_id: ids.task }]);
});

test("own tasks, notes and projects at 8 move each to its own new id, and the model reaches 12", async () => {
  const config = await directory();
  await seeded(config, modelAt(8, ownType("tasks", "To-dos"), ownType("notes", "Notizen"), ownType("projects", "Vorhaben")));
  const store = await backOfficeStore(config), model = store.model("local");
  const moves = store.objectMoves("local");
  expect(moves.map(move => move.fromId).sort()).toEqual(["notes", "projects", "tasks"]);
  expect(new Set(moves.map(move => move.toId)).size).toBe(3);
  expect(model.templateVersion).toBe(12);
  for (const move of moves) {
    expect(model.objects.find(object => object.id === move.toId)?.plural).toBe(move.plural);
    expect(builtInBackOfficeObject(model, move.fromId)).toBeDefined();
  }
});

test("archived own tasks without records move too, stay archived, and the model upgrades", async () => {
  const config = await directory();
  await seeded(config, modelAt(9, ownType("tasks", "To-dos", { archived: true })));
  const store = await backOfficeStore(config), model = store.model("local");
  expect(model.templateVersion).toBe(12);
  expect(model.objects.find(object => object.id === movedTo(store, "tasks"))?.archived).toBe(true);
  expect(builtInBackOfficeObject(model, "tasks")?.archived).toBe(false);
});

test("a moved directory opened again moves nothing and records nothing", async () => {
  const config = await directory();
  await seeded(config, modelAt(9, ownType("tasks", "To-dos")), store => { store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Eins" } }); });
  const first = await backOfficeStore(config), model = first.model("local"), recorded = events(first);
  const again = await reopen(config);
  expect(again.model("local")).toEqual(model);
  expect(events(again)).toBe(recorded);
  expect(again.objectMoves("local").length).toBe(1);
});

test("a move that fails midway leaves everything as it was, keeps the store open and blocked, and is not tried on every read", async () => {
  const config = await directory();
  const store = await backOfficeStore(config), model = modelAt(9, ownType("tasks", "To-dos"));
  const record = (name: string) => BackOfficeRecordSchema.parse({ id: crypto.randomUUID(), objectId: "tasks", values: { name }, revision: 1, schemaRevision: model.revision,
    ownerId: "local", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), archivedAt: null });
  const records = [record("Eins"), record("Zwei"), record("Drei")];
  store.transaction(() => {
    store.db.run("INSERT INTO bo_models VALUES('local',?)", [JSON.stringify(model)]);
    for (const item of records) store.db.run("INSERT INTO bo_records VALUES('local',?,?,?)", [item.id, item.objectId, JSON.stringify(item)]);
    const view = crypto.randomUUID();
    store.db.run("INSERT INTO bo_views VALUES('local',?,?)", [view, JSON.stringify({ id: view, objectId: "tasks", name: "Alle", columns: ["name"] })]);
  }, { action: "test.seed" });
  const state = () => ({ model: store.db.all("SELECT * FROM bo_models"), records: store.db.all("SELECT * FROM bo_records ORDER BY id"), views: store.db.all("SELECT * FROM bo_views ORDER BY id") });
  const before = state(), recorded = events(store);
  // The second record's insert under the new id fails.
  store.db.exec("CREATE TEMP TRIGGER fail_move BEFORE INSERT ON bo_records WHEN NEW.object_id LIKE 'custom_%' AND (SELECT count(*) FROM bo_records WHERE object_id LIKE 'custom_%') >= 1 BEGIN SELECT RAISE(ABORT,'disk full'); END");
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    expect(store.model("local")).toEqual(model);
    expect(store.model("local")).toEqual(model);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally { warn.mockRestore(); }
  expect(state()).toEqual(before);
  expect(events(store)).toBe(recorded);
  expect(store.objectMoves("local")).toEqual([]);
  expect(() => store.checkIntegrity()).not.toThrow();
  // Opened again without the fault, it moves.
  const again = await reopen(config);
  expect(again.model("local").templateVersion).toBe(12);
  expect(again.objectMoves("local").length).toBe(1);
  expect(again.db.get("SELECT count(*) AS n FROM bo_records WHERE object_id=?", [movedTo(again, "tasks")])?.n).toBe(3);
});

test("after a move the history verifies, its export verifies, and a record's history keeps its old events beside the move", async () => {
  const config = await directory();
  let id = "";
  await seeded(config, modelAt(9, ownType("tasks", "To-dos")), store => {
    const made = store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Eins" } });
    store.saveRecord("local", me, { id: made.id, objectId: "tasks", revision: made.revision, values: { court: "AG Bonn" } });
    id = made.id;
  });
  const store = await backOfficeStore(config);
  store.model("local");
  expect(() => store.checkIntegrity()).not.toThrow();
  expect(() => store.journal.verify()).not.toThrow();
  const exported = localBackOfficeHistoryExport(store, "local", me, { type: "record", id });
  expect(() => verifyBackOfficeHistoryExport(exported)).not.toThrow();
  const items = localBackOfficeHistoryPage(store, "local", me, { type: "record", id }).items;
  const moves = items.filter(item => item.action === "model.move-own-type");
  expect(moves.length).toBe(2);
  expect(moves.map(item => item.after === null).sort()).toEqual([false, true]);
  expect(items.length).toBe(4);
});

test("a moved record's old states read with the user's own fields, not those of LegalWork's type now under the old id", async () => {
  const config = await directory();
  let id = "";
  await seeded(config, modelAt(9, ownType("tasks", "To-dos")), store => {
    id = store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Eins", court: "LG Köln" } }).id;
  });
  const store = await backOfficeStore(config);
  store.model("local");
  const reader: BackOfficeActor = { userId: "local", model: false, edit: true, finance: true };
  const created = localBackOfficeHistoryPage(store, "local", reader, { type: "record", id }).items.find(item => item.action !== "model.move-own-type");
  expect(created?.afterFields.find(field => field.id === "court")?.label).toBe("Gericht");
});

test("a stale write under the old id finds no record, and a stale model change is refused", async () => {
  const config = await directory();
  let record = BackOfficeRecordSchema.parse({ id: crypto.randomUUID(), objectId: "tasks", values: {}, revision: 0, schemaRevision: 0, ownerId: "local",
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), archivedAt: null });
  const model = modelAt(9, ownType("tasks", "To-dos"));
  await seeded(config, model, store => { record = store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Eins" } }); });
  const store = await backOfficeStore(config), now = store.raw("local", record.id);
  expect(() => store.saveRecord("local", me, { id: record.id, objectId: "tasks", revision: record.revision, values: { name: "Überschrieben" } }))
    .toThrow(expect.objectContaining({ status: 404 }));
  expect(store.raw("local", record.id)).toEqual(now);
  expect(() => store.saveModel("local", me, model, model.revision)).toThrow(expect.objectContaining({ status: 409 }));
});

test("a firm's directory with its own tasks is never moved", async () => {
  const config = await directory();
  const store = await backOfficeStore(config), model = modelAt(9, ownType("tasks", "To-dos"));
  const task = BackOfficeRecordSchema.parse({ id: crypto.randomUUID(), objectId: "tasks", values: { name: "Der Kanzlei" }, revision: 1, schemaRevision: model.revision,
    ownerId: "colleague", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), archivedAt: null });
  store.receive("firm", { protocol: 1, model, records: [task], views: [], cursor: 1, accepted: [], conflicts: [] }, { ...me, userId: "lawyer", admin: false });
  const again = await reopen(config);
  expect(again.model("firm")).toEqual(model);
  expect(again.raw("firm", task.id)?.objectId).toBe("tasks");
  expect(again.objectMoves("firm")).toEqual([]);
  expect(again.db.get("SELECT count(*) AS n FROM bo_object_moves")?.n).toBe(0);
});

test("a project field naming own tasks in this computer's directory follows the move once; one added later names LegalWork's tasks", async () => {
  const config = await directory();
  let id = "";
  await seeded(config, modelAt(9, ownType("tasks", "To-dos")), store => { id = store.saveRecord("local", me, { objectId: "tasks", revision: 0, values: { name: "Eins" } }).id; });
  const store = await backOfficeStore(config), directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  const field = (fieldId: string, value: { directoryId: string; recordIds: string[] }): ProjectField => ({ id: fieldId, label: "To-dos", type: "backoffice", objectId: "tasks", multiple: true, value });
  const folderPath = join(config.projectsDirectory ?? "", "Akte");
  await mkdir(folderPath, { recursive: true });
  const { workspace } = await registerLocalProject(config, { folderPath, name: "Akte", preset: "starter" });
  const elsewhere = { directoryId: "firm-directory", recordIds: [id] };
  await updateProjectDetails(workspace.path, { revision: (await readProjectDetails(workspace.path)).revision,
    fields: [field("mine", { directoryId, recordIds: [id] }), field("firms", elsewhere)] });
  await followObjectMoves(config);
  const to = movedTo(store, "tasks"), followed = await readProjectDetails(workspace.path);
  expect(followed.fields.map(item => item.type === "backoffice" ? item.objectId : null)).toEqual([to, "tasks"]);
  expect(store.objectMoves("local", true)).toEqual([]);
  await updateProjectDetails(workspace.path, { revision: followed.revision, fields: [...followed.fields, field("later", { directoryId, recordIds: [id] })] });
  await followObjectMoves(config);
  expect((await readProjectDetails(workspace.path)).fields.map(item => item.type === "backoffice" ? item.objectId : null)).toEqual([to, "tasks", "tasks"]);
});

test("the directory answer lists the moves in this computer's directory and in the firm's, until and after the user saw them", async () => {
  const config = await directory();
  await seeded(config, modelAt(9, ownType("tasks", "To-dos")));
  const platform = Bun.serve({ port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "admin", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: ["reviewer"], directoryEditors: ["reviewer"], billingMembers: ["reviewer"] } } } });
    if (url.pathname === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    return new Response(null, { status: 404 });
  } });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "reviewer", orgId: "firm", orgName: "Test firm", orgRole: "org:admin", userName: "Reviewer", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  const server = await startServer(config);
  const call = (path: string, method = "GET") => fetch(`http://127.0.0.1:${server.port}/back-office${path}`, { method, headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host" } });
  const moved = async (scope: string) => {
    const response = await call(`?manifest=1&schema=1&scope=${scope}`);
    expect(response.status, await response.clone().text()).toBe(200);
    const answer = z.object({ scope: z.string(), movedObjects: z.array(z.object({ fromId: z.string(), toId: z.string(), plural: z.string(), movedAt: z.string(), seen: z.boolean() })) }).parse(await response.json());
    expect(answer.scope).toBe(scope === "team" ? "firm" : "local");
    return answer.movedObjects;
  };
  try {
    const to = movedTo(await backOfficeStore(config), "tasks");
    for (const scope of ["local", "team"]) expect(await moved(scope)).toEqual([{ fromId: "tasks", toId: to, plural: "To-dos", movedAt: expect.any(String), seen: false }]);
    expect((await call("/moved-objects/seen?scope=local", "POST")).status).toBe(200);
    for (const scope of ["local", "team"]) expect((await moved(scope)).map(move => move.seen)).toEqual([true]);
  } finally {
    await server.stop();
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
  }
}, 30000);
