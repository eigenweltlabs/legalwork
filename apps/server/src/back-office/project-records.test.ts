import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectField } from "@legalwork/types/workspace";
import { openSqlite } from "../runtime-db.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../org-policy.js";
import { readProjectDetails, setProjectSyncId, updateProjectDetails, whileProjectStorageMoves } from "../project-store.js";
import { settleSyncWork } from "../sync-work.js";
import { projectSyncStore, type ProjectLink } from "../project-sync-store.js";
import { taskStore } from "../task-store.js";
import { calendarStore } from "../calendar/store.js";
import { registerLocalProject } from "../routes/workspaces.js";
import type { ServerConfig, WorkspaceInfo } from "../types.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "./access.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { archiveProjectRecord, linkedProjects, saveProjectRecordEdit, syncProjectRecord, syncProjectRecords } from "./project-records.js";
import { BackOfficeModelSchema, BackOfficeRecordSchema, defaultBackOfficeModel, projectDetailsAccessRule, type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSharing, type BackOfficeSnapshot } from "./schema.js";
import { BackOfficeStore, backOfficeStore, closeBackOfficeStoreForTests } from "./store.js";
import { cancelScheduledBackOfficeSync } from "./sync.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });
const LOCAL: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true };

async function computer(name: string) {
  const root = await mkdtemp(join(tmpdir(), `legalwork-project-records-${name}-`));
  const config = backOfficeTestConfig(root, { projectsDirectory: join(root, "Projects") });
  cleanups.push(async () => {
    cancelScheduledBackOfficeSync(config);
    await resetOrgPolicyRuntimeForTests(config);
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await rm(root, { recursive: true, force: true });
  });
  return { config, root, store: await backOfficeStore(config) };
}

/** A project of an older version: its details only in project.json, to move once (project-details.ts). */
async function project(config: ServerConfig, name: string, fields: ProjectField[] = []): Promise<WorkspaceInfo> {
  const folderPath = join(config.projectsDirectory ?? "", name);
  await mkdir(folderPath, { recursive: true });
  const { workspace } = await registerLocalProject(config, { folderPath, name, preset: "starter" });
  if (!fields.length) return workspace;
  // As an older version wrote it: without the mark of the move.
  await updateProjectDetails(workspace.path, { revision: 0, fields });
  const file = join(workspace.path, ".legalwork", "project.json");
  const { detailsMoved: _moved, ...older } = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify(older));
  return workspace;
}

/** A project made now: nothing from before records to move. */
async function newProject(config: ServerConfig, name: string, fields: ProjectField[] = []): Promise<WorkspaceInfo> {
  const folderPath = join(config.projectsDirectory ?? "", name);
  await mkdir(folderPath, { recursive: true });
  return (await registerLocalProject(config, { folderPath, name, preset: "starter", projectFields: fields })).workspace;
}

/** The model with a field the firm added to the projects type (model editor). */
const withTypeField = (model: BackOfficeModel, id = "subject", label = "Subject"): BackOfficeModel => ({ ...model, objects: model.objects.map(object => object.id !== "projects" ? object
  : { ...object, fields: [...object.fields, { id, label, type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] }) });
const addTypeField = (store: BackOfficeStore, scope = "local") => store.saveModel(scope, LOCAL, withTypeField(store.model(scope)), store.model(scope).revision);

const projects = (store: BackOfficeStore, scope = "local") => store.records(scope, LOCAL, "projects");
const matterField = (directoryId: string, recordIds: string[]): ProjectField => ({ id: "matter", label: "Matter", type: "backoffice", objectId: "matters", multiple: true, value: { directoryId, recordIds } });
const subject = (value: string): ProjectField => ({ id: "subject", label: "Subject", type: "text", value });
const status: ProjectField = { id: "status", label: "Status", type: "select", options: ["Offen", "Erledigt"], value: "Offen" };
const notes: ProjectField = { id: "court_notes", label: "Court notes", type: "text", value: "Room 4" };

test("a new project is one record holding its Matters and the details the type has a field for; the rest stays in project.json", async () => {
  const { config, store } = await computer("new");
  addTypeField(store);
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  const matter = store.saveRecord("local", LOCAL, { objectId: "matters", revision: 0, values: { name: "Müller ./. Schmidt" } });
  const elsewhere: ProjectField = { id: "court", label: "Court / authority", type: "backoffice", objectId: "companies", multiple: true, value: { directoryId: "local:another-computer", recordIds: [crypto.randomUUID()] } };
  const akte = await newProject(config, "Akte", [matterField(directoryId, [matter.id]), subject("Kündigung"), status, notes, elsewhere]);
  const model = store.model("local");

  const details = await syncProjectRecord(config, akte);
  expect(details.projectId).toBeString();
  const [record] = projects(store);
  expect(record?.id).toBe(details.projectId ?? "");
  // Subject has a field of the type; Status and Court notes have none, and the type gets none.
  expect(record?.values).toEqual({ name: "Akte", matters: [matter.id], subject: "Kündigung" });
  expect(record?.access).toBe("members");
  expect(store.model("local")).toEqual(model);
  // The details read as they did: the same fields, with the same values.
  expect(details.fields).toEqual([matterField(directoryId, [matter.id]), subject("Kündigung"), status, notes, elsewhere]);

  // Again (another route, the next start): nothing changes, no second record.
  const revision = record?.revision;
  await syncProjectRecord(config, akte);
  await syncProjectRecord(config, akte);
  expect(projects(store).map(record => [record.id, record.revision])).toEqual([[details.projectId ?? "", revision ?? 0]]);
  expect(linkedProjects(store, "local", LOCAL, matter.id).map(record => record.id)).toEqual([details.projectId ?? ""]);
});

test("an existing project gets its id and record once; its legacy projectLinks rows join its matters", async () => {
  const { config, store } = await computer("existing");
  const first = store.saveRecord("local", LOCAL, { objectId: "matters", revision: 0, values: { name: "First" } });
  const second = store.saveRecord("local", LOCAL, { objectId: "matters", revision: 0, values: { name: "Second" } });
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  const old = await project(config, "Old", [matterField(directoryId, [first.id])]);
  // An older version's project: its details without an id, and a timesheet link the legacy way.
  const raw = JSON.parse(await readFile(join(old.path, ".legalwork", "project.json"), "utf8"));
  expect(raw.projectId).toBeUndefined();
  const link = store.saveRecord("local", LOCAL, { objectId: "projectLinks", revision: 0, values: { name: "Old", projectId: old.id, matter: second.id } });

  const details = await syncProjectRecord(config, old);
  const [record] = projects(store);
  expect(record?.id).toBe(details.projectId ?? "");
  expect(record?.values.matters).toEqual([first.id, second.id]);
  // A Legal Matter project of the older version: its template is its type.
  expect(record?.values.projectType).toBe("Legal Matter");
  // The project shows both, and the legacy row stays as it was.
  expect(details.fields[0]?.value).toEqual({ directoryId, recordIds: [first.id, second.id] });
  expect(store.raw("local", link.id)?.values).toEqual({ name: "Old", projectId: old.id, matter: second.id });
  // Nothing else to move, yet marked: a field added later stays the project's.
  expect(details.detailsMoved).toBe(true);
  const added: ProjectField = { id: crypto.randomUUID(), label: "Gegner-Az.", labelSource: "custom", type: "text", value: "GZ 1" };
  const later = await updateProjectDetails(old.path, { revision: details.revision, fields: [...details.fields, added] });
  expect((await syncProjectRecord(config, old)).fields).toEqual(later.fields);
  expect(store.model("local").objects.some(object => object.id.startsWith("projectDetails_"))).toBe(false);
  // A project without saved details stays one: only the id is written.
  const empty = await project(config, "Empty");
  expect((await syncProjectRecord(config, empty)).revision).toBe(0);
  expect(projects(store)).toHaveLength(2);
});

test("edits on either side reach the other; edited on both, the record wins", async () => {
  const { config, store } = await computer("edits");
  addTypeField(store);
  const akte = await newProject(config, "Akte", [subject("Kündigung"), notes]);
  const { projectId } = await syncProjectRecord(config, akte);
  const id = projectId ?? "";
  const record = () => store.raw("local", id);

  // An edit in Back Office reaches project.json.
  store.saveRecord("local", LOCAL, { id, objectId: "projects", revision: record()?.revision ?? 0, values: { subject: "Abmahnung" } });
  expect((await syncProjectRecord(config, akte)).fields).toEqual([subject("Abmahnung"), notes]);

  // An edit that reaches project.json another way (project sync from an older version) reaches the record.
  let details = await readProjectDetails(akte.path);
  await updateProjectDetails(akte.path, { revision: details.revision, fields: [subject("Vergleich"), notes] });
  await syncProjectRecord(config, akte);
  expect(record()?.values.subject).toBe("Vergleich");

  // Both at once: the record's value is the one both keep.
  details = await readProjectDetails(akte.path);
  await updateProjectDetails(akte.path, { revision: details.revision, fields: [subject("Mine"), notes] });
  store.saveRecord("local", LOCAL, { id, objectId: "projects", revision: record()?.revision ?? 0, values: { subject: "Theirs" } });
  expect((await syncProjectRecord(config, akte)).fields[0]?.value).toBe("Theirs");

  // An edit through the details routes goes into the record before project.json takes it.
  details = await readProjectDetails(akte.path);
  await saveProjectRecordEdit(config, akte, details.fields, [subject("Route"), notes]);
  expect(record()?.values.subject).toBe("Route");
  await updateProjectDetails(akte.path, { revision: details.revision, fields: [subject("Route"), notes] });
  expect((await syncProjectRecord(config, akte)).fields).toEqual([subject("Route"), notes]);
});

test("renaming either one renames the other", async () => {
  const { config, store } = await computer("rename");
  const akte = await project(config, "Akte");
  const id = (await syncProjectRecord(config, akte)).projectId ?? "";
  store.saveRecord("local", LOCAL, { id, objectId: "projects", revision: store.raw("local", id)?.revision ?? 0, values: { name: "Akte Müller" } });
  await syncProjectRecord(config, akte);
  expect(config.workspaces.find(workspace => workspace.id === akte.id)?.displayName).toBe("Akte Müller");
  const renamed = config.workspaces.find(workspace => workspace.id === akte.id);
  if (!renamed) throw new Error("The project is gone.");
  await syncProjectRecord(config, { ...renamed, displayName: "Akte Schmidt" });
  expect(store.raw("local", id)?.values.name).toBe("Akte Schmidt");
});

test("a project taken off the list archives its own record; added again, it is restored", async () => {
  const { config, store } = await computer("removed");
  const akte = await project(config, "Akte");
  const id = (await syncProjectRecord(config, akte)).projectId ?? "";
  await archiveProjectRecord(config, akte);
  expect(store.raw("local", id)?.archivedAt).toBeString();
  await syncProjectRecord(config, akte);
  expect(store.raw("local", id)?.archivedAt).toBeNull();
  expect(projects(store)).toHaveLength(1);
});

/** A computer signed in to a firm whose policy has team records on. */
async function firmComputer(name: string, userId: string, admin = true, directoryEditors: string[] = []) {
  const machine = await computer(name);
  const platformURL = "http://127.0.0.1:55498";
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/desktop/policy")) return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Firm", revision: 1, role: admin ? "admin" : "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors, billingMembers: [] } } } });
    if (url.endsWith("/api/desktop/policy/secrets")) return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    return new Response(null, { status: 404 });
  }, { preconnect: globalThis.fetch.preconnect }));
  cleanups.push(async () => { network.mockRestore(); });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platformURL;
  cleanups.push(async () => { if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL; });
  await writeEigenweltConnection(machine.config, { platformURL, platformToken: `token-${userId}`, accessTokenExpiresAt: Date.now() + 3_600_000,
    account: { userId, orgId: "firm", orgName: "Firm", orgRole: admin ? "org:admin" : "org:member", userName: userId, userEmail: null } });
  await scheduleOrgPolicySync(machine.config, { force: true });
  const { scope, actor } = await backOfficeAccess(machine.config);
  expect(scope).toBe("firm");
  return { ...machine, actor };
}

function link(workspace: WorkspaceInfo, projectId: string, role: ProjectLink["role"], settings: ProjectLink["settings"]["access"], memberIds: string[] = []): ProjectLink {
  return { workspaceId: workspace.id, projectId, orgId: "firm", origin: "local", role, ownerUserId: "anna",
    settings: { access: settings, memberIds, scope: { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true } },
    confirmed: true, remoteUpdatedAt: null, filesReconciledAt: null, state: "active", allowDeletions: false, lastSyncAt: null, lastError: null, report: null };
}

test("with team records the record is the firm's; its sharing is the firm's to keep with the project's, so a change on it and its follows survive", async () => {
  const { config, store, actor } = await firmComputer("sharing", "anna");
  const akte = await project(config, "Akte");
  const id = (await syncProjectRecord(config, akte)).projectId ?? "";
  const record = () => store.raw("firm", id);
  expect(record()).toMatchObject({ objectId: "projects", ownerId: "anna", access: "members", members: [], sharing: { entries: [], follows: false } });
  expect(store.raw("local", id)).toBeNull();
  expect(store.pending("firm", 100, actor).map(entry => entry.change.kind)).toEqual(["record"]);

  // Shared on the record (Back Office), while the project's settings here still say otherwise: the owner's computer leaves it.
  const shared: BackOfficeSharing = { entries: [{ kind: "user", id: "ben", role: "view" }], follows: true };
  store.saveRecord("firm", actor, { id, objectId: "projects", revision: record()?.revision ?? 0, values: {}, sharing: shared });
  const links = await projectSyncStore(config);
  await setProjectSyncId(akte.path, id);
  links.saveLink(link(akte, id, "owner", "org"));
  await syncProjectRecord(config, akte);
  expect(record()?.sharing).toEqual(shared);
  links.updateLink(akte.id, { settings: { ...link(akte, id, "owner", "members", ["carla"]).settings } });
  await syncProjectRecord(config, akte);
  expect(record()?.sharing).toEqual(shared);

  // Sharing stopped: the record stays the firm's, and the firm makes it its owner's alone.
  links.removeLink(akte.id);
  await setProjectSyncId(akte.path, null);
  await syncProjectRecord(config, akte);
  expect(record()).toMatchObject({ sharing: shared, archivedAt: null });
  expect((await readProjectDetails(akte.path)).projectId).toBe(id);
});

test("a colleague's copy does not make the record: it waits for the owner's", async () => {
  const { config, store } = await firmComputer("member", "ben", false);
  const id = crypto.randomUUID();
  const copy = await project(config, "Copy", [subject("Kündigung")]);
  await setProjectSyncId(copy.path, id);
  (await projectSyncStore(config)).saveLink(link(copy, id, "member", "org"));
  await syncProjectRecord(config, copy);
  expect(store.raw("firm", id)).toBeNull();
  expect(store.raw("local", id)).toBeNull();
  expect((await readProjectDetails(copy.path)).projectId).toBe(id);
});

test("two computers that both made a project's record: the firm keeps the first, the second takes it without a conflict", async () => {
  const owner: BackOfficeActor = { userId: "anna", model: false, edit: false, finance: false };
  const snapshot = (records: BackOfficeRecord[], cursor: number, conflicts: BackOfficeSnapshot["conflicts"] = []): BackOfficeSnapshot =>
    ({ protocol: 1, model: withTypeField(defaultBackOfficeModel()), records, views: [], cursor, accepted: [], conflicts });
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  cleanups.push(async () => store.close());
  store.receive("firm", snapshot([], 1), owner);
  const id = crypto.randomUUID();
  // Without the edit role: whoever has the project edits its record.
  store.saveRecord("firm", owner, { id, create: true, objectId: "projects", revision: 0, values: { name: "Akte", subject: "Second computer" } });
  const [create] = store.pending("firm", 100, owner);
  const first = BackOfficeRecordSchema.parse({ id, objectId: "projects", values: { name: "Akte", subject: "First computer" }, revision: 1, schemaRevision: 1,
    ownerId: "anna", access: "members", members: [], archivedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  store.receive("firm", snapshot([first], 2, [{ id: create?.change.id ?? "", message: "The record changed on another device." }]), owner);
  expect(store.pending("firm", 100, owner)).toEqual([]);
  expect(store.syncState("firm", owner).error).toBeNull();
  expect(store.raw("firm", id)?.values.subject).toBe("First computer");

  // An edit refused because the record moved on is dropped as well: the record wins, project-records.ts follows it.
  store.saveRecord("firm", owner, { id, objectId: "projects", revision: 1, values: { subject: "Late edit" } });
  const [edit] = store.pending("firm", 100, owner);
  const moved = { ...first, revision: 2, values: { ...first.values, subject: "Moved on", name: "Renamed" } };
  store.receive("firm", snapshot([moved], 3, [{ id: edit?.change.id ?? "", message: "The record changed on another device." }]), owner);
  expect(store.pending("firm", 100, owner)).toEqual([]);
  expect(store.raw("firm", id)?.values.subject).toBe("Moved on");
});

test("project records stay on this computer while the firm's record sync is off or unpaid; on again, the local record waits to be published", async () => {
  const { config, store } = await computer("record-sync");
  const platformURL = "http://127.0.0.1:55497";
  let state: "off" | "unsubscribed" | "on" = "off", revision = 1;
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const on = state === "on";
    // As the firm answers: records.sync, the old keys to match it, and the state per area.
    if (url.endsWith("/api/desktop/policy")) return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Firm", revision, role: "admin", updatedAt: null,
      entries: { "records.sync": { mode: "enforced", value: { enabled: state !== "off" } },
        "backOffice.sync": { mode: "enforced", value: { enabled: on, modelEditors: on ? ["anna"] : [], directoryEditors: on ? ["anna"] : [], billingMembers: on ? ["anna"] : [] } },
        ...(on ? {} : { "sharing.projects": { mode: "enforced", value: { allow: false } } }) },
      recordSync: { backOffice: state, projects: state } });
    if (url.endsWith("/api/desktop/policy/secrets")) return Response.json({ schemaVersion: 1, revision, secrets: {} });
    return new Response(null, { status: 404 });
  }, { preconnect: globalThis.fetch.preconnect }));
  cleanups.push(async () => { network.mockRestore(); });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platformURL;
  cleanups.push(async () => { if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL; });
  await writeEigenweltConnection(config, { platformURL, platformToken: "token-anna", accessTokenExpiresAt: Date.now() + 3_600_000,
    account: { userId: "anna", orgId: "firm", orgName: "Firm", orgRole: "org:admin", userName: "anna", userEmail: null } });

  addTypeField(store);
  const akte = await newProject(config, "Akte", [subject("Kündigung")]);
  let id = "";
  for (const next of ["off", "unsubscribed"] as const) {
    state = next;
    revision += 1;
    await scheduleOrgPolicySync(config, { force: true });
    expect((await backOfficeAccess(config)).scope).toBe("local");
    id = (await syncProjectRecord(config, akte)).projectId ?? "";
    expect(store.raw("local", id)?.values).toMatchObject({ name: "Akte", subject: "Kündigung" });
    expect((await readProjectDetails(akte.path)).fields).toContainEqual(expect.objectContaining({ id: "subject", value: "Kündigung" }));
  }

  state = "on";
  revision += 1;
  await scheduleOrgPolicySync(config, { force: true });
  expect((await backOfficeAccess(config)).scope).toBe("firm");
  await syncProjectRecord(config, akte);
  // Not a second record: the local one goes to the firm through "publish local records".
  expect(store.raw("firm", id)).toBeNull();
  expect(store.raw("local", id)).not.toBeNull();
});

test("a project.json written by an older version without the id field is still read", async () => {
  const { config } = await computer("legacy-json");
  const akte = await newProject(config, "Akte", [subject("x")]);
  const file = join(akte.path, ".legalwork", "project.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...raw, projectId: undefined }));
  const details = await syncProjectRecord(config, akte);
  expect(details.fields).toEqual([subject("x")]);
  expect(JSON.parse(await readFile(file, "utf8")).projectId).toBe(details.projectId);
});

test("while a project's storage moves, the background pass leaves it alone, and passes it by itself once the move lets go", async () => {
  const { config, store } = await computer("moving");
  const akte = await project(config, "Akte");
  await whileProjectStorageMoves([akte.path], async () => {
    await syncProjectRecords(config);
    expect(projects(store)).toEqual([]);
  });
  await settleSyncWork(config);
  expect(projects(store)).toHaveLength(1);
  expect((await readProjectDetails(akte.path)).projectId).toBe(projects(store)[0]?.id);
});

test("a task and a calendar entry made in a new project before its record name it once the record is there", async () => {
  const { config, store } = await computer("early"), actor = { userId: null, name: null, email: null };
  const akte = await newProject(config, "Akte");
  // Asked for in between (a timer, the window), before the project has its id.
  await taskStore(config);
  const task = (await taskStore(config)).createTask({ title: "Mandat prüfen", projectId: akte.id }, actor);
  const entry = (await calendarStore(config)).create(akte.id, { title: "Berufungsfrist", start: "2027-05-15", kind: "deadline", timeZone: "Europe/Berlin" });
  // One in the trash too: it may come back.
  const trashed = (await taskStore(config)).createTask({ title: "Versehen", projectId: akte.id }, actor);
  (await taskStore(config)).deleteTask(trashed.id);
  const projectOf = (id: string) => store.raw("local", id)?.values.project ?? null;
  expect([trashed.id, task.id, entry.id].map(projectOf)).toEqual([null, null, null]);

  const { projectId = null } = await syncProjectRecord(config, akte);
  expect(projectId).toBeString();
  expect([trashed.id, task.id, entry.id].map(projectOf)).toEqual([projectId, projectId, projectId]);
  expect((await taskStore(config)).getTask(trashed.id)?.deletedAt).not.toBeNull();
  const later = (await taskStore(config)).createTask({ title: "Akte anlegen", projectId: akte.id }, actor);
  expect(projectOf(later.id)).toBe(projectId);
  const revisions = () => [task.id, entry.id].map(id => store.raw("local", id)?.revision);
  const once = revisions();
  await syncProjectRecord(config, akte);
  expect(revisions()).toEqual(once);
  expect((await taskStore(config)).getTask(task.id)?.projectId).toBe(akte.id);
  expect((await calendarStore(config)).get(akte.id, entry.id).title).toBe("Berufungsfrist");
});

test("a project's record asked for by the user while its storage moves is answered once the move lets go", async () => {
  const { config, store } = await computer("moving-user");
  const akte = await project(config, "Akte");
  let asked: Promise<{ projectId?: string }> | undefined;
  await whileProjectStorageMoves([akte.path], async () => {
    asked = syncProjectRecord(config, akte);
    await new Promise((done) => setTimeout(done, 20));
    expect(projects(store)).toEqual([]);
  });
  expect((await asked)?.projectId).toBe(projects(store)[0]?.id);
});

// Details from before records (project-details.ts, docs/back-office.md "Earlier project details").
const known = (id: string, label: string, type: "text" | "date" | "number", value: string | number | null): ProjectField => ({ id, label, labelSource: "suggested", type, value });
const refs = (id: string, label: string, objectId: string, directoryId: string, recordIds: string[]): ProjectField =>
  ({ id, label, labelSource: "suggested", type: "backoffice", objectId, multiple: true, value: recordIds.length ? { directoryId, recordIds } : null });
const record = (store: BackOfficeStore, objectId: string, values: Record<string, string>) => store.saveRecord("local", LOCAL, { objectId, revision: 0, values });
const recordsOf = (store: BackOfficeStore, objectId: string) => store.records("local", LOCAL, objectId);

test("an older Legal Matter project's details become a matter, its parties and a table for the rest; project.json keeps Matters and Clients", async () => {
  const { config, store } = await computer("legal-matter");
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  // With a project for every new matter: the matter made from a project's details gets none.
  const model = store.model("local");
  store.saveModel("local", LOCAL, { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, createProjects: true } : object) }, model.revision);
  const client = record(store, "clients", { name: "Müller GmbH" }), lawyer = record(store, "people", { name: "Dr. Weber" }), colleague = record(store, "people", { name: "Kim" });
  const opponent = record(store, "companies", { name: "Schmidt AG" }), court = record(store, "companies", { name: "LG Berlin" });
  const hearing = crypto.randomUUID();
  const akte = await project(config, "Müller ./. Schmidt", [
    refs("matter", "Akten", "matters", directoryId, []),
    known("matter_number", "Aktenzeichen", "text", "2024/017"),
    refs("client", "Mandant", "clients", directoryId, [client.id]),
    refs("opposing_party", "Gegenpartei", "companies", directoryId, [opponent.id]),
    known("subject", "Gegenstand", "text", "Kündigung"),
    known("practice_area", "Rechtsgebiet", "text", "Arbeitsrecht"),
    refs("responsible", "Verantwortlich", "people", directoryId, [lawyer.id, colleague.id]),
    { id: "status", label: "Sachstand", labelSource: "suggested", type: "select", options: ["Offen", "In Bearbeitung", "Wartend", "Abgeschlossen"], value: "Wartend" },
    known("opened_on", "Mandatsbeginn", "date", "2024-03-01"),
    refs("court", "Gericht / Behörde", "companies", directoryId, [court.id]),
    known("external_reference", "Fremdaktenzeichen", "text", null),
    { id: hearing, label: "Nächster Termin", labelSource: "custom", type: "date", value: "2027-01-15" },
  ]);

  const details = await syncProjectRecord(config, akte);
  const id = details.projectId ?? "";
  // The matter: its values from the details (the first responsible person leads it; Arbeitsrecht is how Employment shows in German), marked as made from the project.
  const [matter] = recordsOf(store, "matters");
  expect(matter?.values).toEqual({ name: "Müller ./. Schmidt", clients: [client.id], fileNumber: "2024/017", subject: "Kündigung", practiceArea: "Employment", leadLawyer: lawyer.id, status: "On hold", openedOn: "2024-03-01" });
  expect(matter?.sourceId).toBe(`legalwork-project:${id}`);
  expect(recordsOf(store, "parties").map(party => party.values)).toEqual([
    { name: "Schmidt AG", matter: matter?.id, role: "Counterparty", company: opponent.id },
    { name: "LG Berlin", matter: matter?.id, role: "Court", company: court.id },
  ]);
  // No second project for the matter.
  expect(projects(store).map(row => row.id)).toEqual([id]);
  // What the matter has no field for, and all responsible people: a table for the template, in the project's language, its records following their project.
  const table = store.model("local").objects.find(object => object.id === "projectDetails_legal_matter");
  expect(table).toMatchObject({ label: "Aktendetails", plural: "Aktendetails", protected: false, accessRule: { newRecords: "linked", follow: { fieldId: "projectDetails_legal_matter", objectId: "projects" } } });
  const custom = `custom_${hearing.replaceAll("-", "")}`;
  expect(table?.fields.map(({ id, label, type, multiple }) => [id, label, type, multiple])).toEqual([["name", "Projekt", "text", false], ["responsible", "Verantwortlich", "relation", true], [custom, "Nächster Termin", "date", false]]);
  const [row] = recordsOf(store, "projectDetails_legal_matter");
  expect(row?.values).toEqual({ name: "Müller ./. Schmidt", responsible: [lawyer.id, colleague.id], [custom]: "2027-01-15" });
  expect(row?.sharing).toEqual({ entries: [], follows: true });
  expect(store.raw("local", id)?.values).toEqual({ name: "Müller ./. Schmidt", matters: [matter?.id], clients: [client.id], projectType: "Legal Matter", projectDetails_legal_matter: row?.id });
  // project.json: Matters (now the matter) and Clients, once.
  expect(details.fields).toEqual([refs("matter", "Akten", "matters", directoryId, [matter?.id ?? ""]), refs("client", "Mandant", "clients", directoryId, [client.id])]);
  expect(details.detailsMoved).toBe(true);

  // The next start changes nothing.
  const revisions = () => [...projects(store), ...recordsOf(store, "matters"), ...recordsOf(store, "parties"), row].map(item => [item?.id, store.raw("local", item?.id ?? "")?.revision]);
  const before = revisions(), modelRevision = store.model("local").revision;
  await syncProjectRecords(config);
  await settleSyncWork(config);
  expect(revisions()).toEqual(before);
  expect(store.model("local").revision).toBe(modelRevision);
});

test("a matter with the file number is linked instead; its own values win, and the project's other value goes to the table", async () => {
  const { config, store } = await computer("file-number");
  const existing = record(store, "matters", { name: "Akte 17", fileNumber: "2024/017", subject: "Abmahnung" });
  const akte = await project(config, "Akte", [known("matter_number", "Matter reference", "text", "2024/017"), known("subject", "Matter subject", "text", "Kündigung"),
    known("opened_on", "Opened on", "date", "2024-03-01")]);
  const details = await syncProjectRecord(config, akte);
  expect(recordsOf(store, "matters").map(matter => [matter.id, matter.values])).toEqual([[existing.id, { name: "Akte 17", fileNumber: "2024/017", subject: "Abmahnung", openedOn: "2024-03-01" }]]);
  const table = store.model("local").objects.find(object => object.id === "projectDetails_legal_matter");
  expect(table?.label).toBe("Legal matter details");
  expect(recordsOf(store, "projectDetails_legal_matter").map(row => row.values)).toEqual([{ name: "Akte", subject: "Kündigung" }]);
  expect(store.raw("local", details.projectId ?? "")?.values.matters).toEqual([existing.id]);
  // Without a Matters detail, project.json keeps nothing: the record links the matter.
  expect(details.fields).toEqual([]);
});

test("a Contracts project gets no matter: its filled details go to one Contract details table, which grows with the next project's", async () => {
  const { config, store } = await computer("contracts");
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  const acme = record(store, "companies", { name: "Acme GmbH" }), owner = record(store, "people", { name: "Lena" });
  const status = (value: string, options = ["Open", "In progress", "Waiting", "Closed"]): ProjectField => ({ id: "status", label: "Status", labelSource: "suggested", type: "select", options, value });
  const supply = await project(config, "Acme supply", [
    refs("counterparty", "Counterparty", "companies", directoryId, [acme.id]), known("contract_type", "Contract type", "text", "Supply"),
    known("reference", "Reference", "text", null), refs("project_owner", "Project owner", "people", directoryId, [owner.id]), status("In progress"),
    known("effective_date", "Effective date", "date", null), known("renewal_date", "Renewal date", "date", "2027-03-01"),
    known("contract_value", "Contract value", "number", 50000), known("currency", "Currency", "text", "EUR"),
  ]);
  const first = await syncProjectRecord(config, supply);
  expect(recordsOf(store, "matters")).toEqual([]);
  const fields = () => store.model("local").objects.find(object => object.id === "projectDetails_contracts")?.fields.map(({ id, type, target, multiple, options }) => ({ id, type, target, multiple, options }));
  expect(fields()).toEqual([
    { id: "name", type: "text", target: undefined, multiple: false, options: [] },
    { id: "counterparty", type: "relation", target: "companies", multiple: true, options: [] },
    { id: "contract_type", type: "text", target: undefined, multiple: false, options: [] },
    { id: "project_owner", type: "relation", target: "people", multiple: true, options: [] },
    { id: "status", type: "select", target: undefined, multiple: false, options: ["Open", "In progress", "Waiting", "Closed"] },
    { id: "renewal_date", type: "date", target: undefined, multiple: false, options: [] },
    { id: "contract_value", type: "number", target: undefined, multiple: false, options: [] },
    { id: "currency", type: "text", target: undefined, multiple: false, options: [] },
  ]);
  const [row] = recordsOf(store, "projectDetails_contracts");
  expect(row?.values).toEqual({ name: "Acme supply", counterparty: [acme.id], contract_type: "Supply", project_owner: [owner.id], status: "In progress",
    renewal_date: "2027-03-01", contract_value: 50000, currency: "EUR" });
  expect(store.raw("local", first.projectId ?? "")?.values).toEqual({ name: "Acme supply", projectType: "Contract & Deal", projectDetails_contracts: row?.id });
  expect(store.model("local").objects.find(object => object.id === "projects")?.fields.at(-1))
    .toMatchObject({ id: "projectDetails_contracts", label: "Contract details", type: "relation", target: "projectDetails_contracts", multiple: false });

  // Another contract with a reference and a status of its own: the table gets the field and the choice, nothing else changes.
  const lease = await project(config, "Office lease", [
    refs("counterparty", "Counterparty", "companies", directoryId, []), known("contract_type", "Contract type", "text", null),
    known("reference", "Reference", "text", "L-9"), refs("project_owner", "Project owner", "people", directoryId, []), status("Renegotiating", ["Open", "Renegotiating"]),
    known("effective_date", "Effective date", "date", null), known("renewal_date", "Renewal date", "date", null),
    known("contract_value", "Contract value", "number", null), known("currency", "Currency", "text", null),
  ]);
  await syncProjectRecord(config, lease);
  expect(fields()?.map(field => field.id)).toEqual(["name", "counterparty", "contract_type", "project_owner", "status", "renewal_date", "contract_value", "currency", "reference"]);
  expect(fields()?.find(field => field.id === "status")?.options).toEqual(["Open", "In progress", "Waiting", "Closed", "Renegotiating"]);
  expect(recordsOf(store, "projectDetails_contracts").map(item => item.values.name)).toEqual(["Acme supply", "Office lease"]);
});

test("a template the user made gets a table of its name; a project made now never moves", async () => {
  const { config, store } = await computer("own-template");
  await writeFile(join(config.configPath ? join(config.configPath, "..") : "", "project-templates.json"), JSON.stringify({ revision: 3, defaultTemplateId: "t-employment", templates: [
    { id: "t-employment", name: "Arbeitsrecht", nameSource: "custom", fields: [{ id: "dismissal", label: "Kündigung zugegangen", type: "date", value: null }, { id: "works_council", label: "Betriebsrat", type: "text", value: null }] },
  ] }));
  const old = await project(config, "Kündigung Meyer", [
    { id: "dismissal", label: "Kündigung zugegangen", labelSource: "custom", type: "date", value: "2026-11-30" },
    { id: "works_council", label: "Betriebsrat", labelSource: "custom", type: "text", value: "angehört" },
  ]);
  await syncProjectRecord(config, old);
  const table = store.model("local").objects.find(object => object.id === "projectDetails_template_t-employment");
  expect(table?.label).toBe("Arbeitsrecht details");
  expect(recordsOf(store, "projectDetails_template_t-employment").map(row => row.values)).toEqual([{ name: "Kündigung Meyer", dismissal: "2026-11-30", works_council: "angehört" }]);

  const fresh = await newProject(config, "Neu", [known("matter_number", "Matter reference", "text", "2026/001")]);
  const details = await syncProjectRecord(config, fresh);
  expect(details.fields).toEqual([known("matter_number", "Matter reference", "text", "2026/001")]);
  expect(recordsOf(store, "matters")).toEqual([]);
});

/** The firm's side of a sync: it takes what waits (the first `count`), or answers with what it had before. */
function firmSide(store: BackOfficeStore, actor: BackOfficeActor) {
  const firm = { model: store.model("firm"), records: new Map<string, BackOfficeRecord>(), cursor: 0 };
  const answer = (accepted: string[] = [], conflicts: BackOfficeSnapshot["conflicts"] = []) => {
    firm.cursor += 1;
    // As a sync goes on after its answer: in the copy that answer left.
    actor.replicaId = store.receive("firm", { protocol: 1, model: firm.model, records: [...firm.records.values()], views: [], cursor: firm.cursor, accepted, conflicts }, actor) ?? undefined;
  };
  const take = (count?: number) => {
    const taken = store.pending("firm", 0, actor).slice(0, count);
    for (const { change } of taken) {
      if (change.kind === "model") {
        expect(change.baseRevision).toBe(firm.model.revision);
        firm.model = BackOfficeModelSchema.parse(change.data);
      } else {
        const record = BackOfficeRecordSchema.parse(change.data), before = firm.records.get(record.id);
        expect(change.schemaRevision).toBeLessThanOrEqual(firm.model.revision);
        firm.records.set(record.id, before ? { ...before, values: { ...before.values, ...record.values }, revision: record.revision } : record);
      }
    }
    answer(taken.map(entry => entry.change.id));
  };
  const waiting = () => store.pending("firm", 0, actor).map(({ change, error }) => {
    expect(error).toBeNull();
    return change.kind === "record" ? BackOfficeRecordSchema.parse(change.data).objectId : change.kind;
  });
  const of = (objectId: string) => [...firm.records.values()].filter(record => record.objectId === objectId);
  return { firm, answer, take, waiting, of };
}

test("at a firm a member without model rights moves the details in steps: the table, once the firm has it the records, and only then they leave project.json", async () => {
  const member = await firmComputer("member-move", "ben", false, ["ben"]);
  expect(member.actor).toMatchObject({ model: false, edit: true });
  const { answer, take, waiting, of } = firmSide(member.store, member.actor);
  const fields = [known("research_question", "Research question", "text", "Is §5 void?"), known("jurisdiction", "Jurisdiction", "text", "DE")];
  const akte = await project(member.config, "Research", fields);
  const before = member.store.model("firm").revision;
  const pass = async () => { const details = await syncProjectRecord(member.config, akte); return [details.fields, details.detailsMoved]; };
  expect(await pass()).toEqual([fields, undefined]);
  expect(member.store.model("firm").revision).toBe(before + 1);
  expect(waiting()).toEqual(["projects", "model"]);
  // An answer from before the table takes nothing away, and nothing is made twice meanwhile.
  answer();
  expect(member.store.model("firm").revision).toBe(before + 1);
  expect(await pass()).toEqual([fields, undefined]);
  expect(waiting()).toEqual(["projects", "model"]);

  take();
  expect(await pass()).toEqual([fields, undefined]);
  expect(waiting()).toEqual(["projectDetails_research", "projects"]);
  answer();
  expect(await pass()).toEqual([fields, undefined]);
  expect(waiting()).toEqual(["projectDetails_research", "projects"]);

  take();
  expect(await pass()).toEqual([[], true]);
  expect(waiting()).toEqual([]);
  const [row] = of("projectDetails_research");
  expect(row?.values).toEqual({ name: "Research", research_question: "Is §5 void?", jurisdiction: "DE" });
  expect(of("projects")[0]?.values).toEqual({ name: "Research", projectType: "Research & Analysis", projectDetails_research: row?.id });
  // Any other model change stays an administrator's.
  const model = member.store.model("firm");
  expect(() => member.store.saveModel("firm", member.actor, withTypeField(model, "projectDetails_note"), model.revision)).toThrow(/model administrators/);
});

test("at a firm two projects add a table each at once: the answer to the first leaves the second and every value as they are", async () => {
  for (const admin of [true, false]) {
    const member = await firmComputer(`two-tables-${admin}`, "ben", admin, ["ben"]);
    const { take, waiting, of } = firmSide(member.store, member.actor);
    const research = await project(member.config, "Research", [known("research_question", "Research question", "text", "Is §5 void?")]);
    const internal = await project(member.config, "Internal", [known("objective", "Objective", "text", "Onboarding")]);
    await syncProjectRecords(member.config);
    expect(waiting().filter(kind => kind === "model")).toHaveLength(2);
    // The firm answers the first table while the second still waits.
    take(waiting().indexOf("model") + 1);
    expect(waiting().filter(kind => kind === "model")).toHaveLength(1);
    expect(member.store.model("firm").objects.filter(object => object.id.startsWith("projectDetails_"))).toHaveLength(2);
    await syncProjectRecords(member.config);
    for (let round = 0; round < 2; round++) {
      take();
      await syncProjectRecords(member.config);
    }
    expect(waiting()).toEqual([]);
    expect(of("projectDetails_research").map(row => row.values)).toEqual([{ name: "Research", research_question: "Is §5 void?" }]);
    expect(of("projectDetails_internal").map(row => row.values)).toEqual([{ name: "Internal", objective: "Onboarding" }]);
    for (const workspace of [research, internal]) expect(await readProjectDetails(workspace.path)).toMatchObject({ fields: [], detailsMoved: true });
  }
});

test("at a firm whose model changed meanwhile, the refused table goes without a conflict and is added to the new model", async () => {
  for (const sent of [true, false]) {
    const member = await firmComputer(`refused-table-${sent}`, "ben", false, ["ben"]);
    const { firm, answer, take, waiting, of } = firmSide(member.store, member.actor);
    const akte = await project(member.config, "Research", [known("research_question", "Research question", "text", "Is §5 void?")]);
    await syncProjectRecord(member.config, akte);
    const change = member.store.pending("firm", 0, member.actor).find(entry => entry.change.kind === "model")?.change.id ?? "";
    // A colleague added a field first.
    firm.model = { ...withTypeField(firm.model), revision: firm.model.revision + 1 };
    answer([], sent ? [{ id: change, message: "The shared model changed. Refresh and review the change." }] : []);
    expect(member.store.syncState("firm", member.actor).error).toBeNull();
    expect(waiting()).toEqual(["projects"]);
    for (let round = 0; round < 3; round++) {
      await syncProjectRecord(member.config, akte);
      take();
    }
    expect(await syncProjectRecord(member.config, akte)).toMatchObject({ fields: [], detailsMoved: true });
    expect(of("projectDetails_research").map(row => row.values.research_question)).toEqual(["Is §5 void?"]);
    expect(firm.model.objects.find(object => object.id === "projects")?.fields.slice(-2).map(field => field.id)).toEqual(["subject", "projectDetails_research"]);
  }
});

test("at a firm a detail whose row was edited before the firm had it stays in project.json; the edit stays too", async () => {
  const member = await firmComputer("edited-row", "ben", true, ["ben"]);
  const { take, waiting, of } = firmSide(member.store, member.actor);
  const question = known("research_question", "Research question", "text", "Is §5 void?");
  const akte = await project(member.config, "Research", [question, known("jurisdiction", "Jurisdiction", "text", "DE")]);
  await syncProjectRecord(member.config, akte);
  take();
  await syncProjectRecord(member.config, akte);
  const [row] = member.store.records("firm", member.actor, "projectDetails_research");
  member.store.saveRecord("firm", member.actor, { id: row?.id, objectId: "projectDetails_research", revision: row?.revision ?? 0, values: { research_question: "Is §6 void?" } });
  take();
  expect(await syncProjectRecord(member.config, akte)).toMatchObject({ fields: [question], detailsMoved: true });
  expect(waiting()).toEqual([]);
  expect(of("projectDetails_research").map(row => row.values)).toEqual([{ name: "Research", research_question: "Is §6 void?", jurisdiction: "DE" }]);
});

test("a computer whose queue an earlier version cut down sends again by itself: what is left goes, empty changes do not", async () => {
  const { store, actor } = await firmComputer("stuck", "ben", true, ["ben"]);
  const { answer, take, waiting, of } = firmSide(store, actor);
  const first = crypto.randomUUID(), second = crypto.randomUUID(), row = crypto.randomUUID();
  for (const id of [first, second]) store.saveRecord("firm", actor, { id, create: true, objectId: "projects", revision: 0, values: { name: "Akte" } });
  take();
  // As 0.3.38 left it: the table's change waits, its row and the project's link lost their values, and the rest waits behind them.
  const model = store.model("firm"), table = "projectDetails_research";
  store.saveModel("firm", actor, { ...model, objects: [...model.objects.map(object => object.id !== "projects" ? object : { ...object, fields: [...object.fields,
    { id: table, label: "Research details", type: "relation" as const, target: table, protected: false, required: false, multiple: false, options: [], visibility: "normal" as const }] }),
    { id: table, label: "Research details", plural: "Research details", description: "", icon: "database", protected: false, archived: false, accessRule: projectDetailsAccessRule(table),
      fields: [{ id: "name", label: "Project", type: "text", protected: false, required: true, multiple: false, options: [], visibility: "normal" }] }] }, model.revision);
  store.saveRecord("firm", actor, { id: row, create: true, objectId: table, revision: 0, values: { name: "Akte" } });
  store.saveRecord("firm", actor, { id: first, objectId: "projects", revision: 1, values: { [table]: row } });
  store.saveRecord("firm", actor, { id: second, objectId: "projects", revision: 1, values: { [table]: row, projectType: "Research & Analysis" } });
  const cut = "Access changed. Review the remaining authored fields before sending.";
  store.transaction(() => {
    for (const [id, values] of [[row, {}], [first, {}], [second, { projectType: "Research & Analysis" }]] as const)
      store.db.run("UPDATE bo_outbox SET data=json_set(data,'$.data.values',json(?),'$.changedFields',json(?)),error=? WHERE json_extract(data,'$.data.id')=?",
        [JSON.stringify(values), JSON.stringify(Object.keys(values)), cut, id]);
    store.db.run("UPDATE bo_models SET data=? WHERE scope='firm'", [JSON.stringify(model)]);
    store.db.run("DELETE FROM bo_records WHERE id=?", [row]);
  }, { action: "test" });
  store.saveRecord("firm", actor, { objectId: "companies", revision: 0, values: { name: "Acme GmbH" } });
  expect(store.syncState("firm", actor).error).toBe(cut);

  answer();
  expect(store.syncState("firm", actor).error).toBeNull();
  expect(waiting()).toEqual(["model", "projects", "companies"]);
  take();
  expect(waiting()).toEqual([]);
  expect(of("projects").map(record => record.values)).toEqual([{ name: "Akte" }, { name: "Akte", projectType: "Research & Analysis" }]);
});

test("at a firm a member adds a practice area the matters lack as their choice; the new matter takes it", async () => {
  const member = await firmComputer("member-area", "ben", false, ["ben"]);
  const { take, waiting } = firmSide(member.store, member.actor);
  const akte = await project(member.config, "Steuer", [known("matter_number", "Aktenzeichen", "text", "2026/9"), known("practice_area", "Rechtsgebiet", "text", " Steuerrecht ")]);
  await syncProjectRecord(member.config, akte);
  const area = member.store.model("firm").objects.find(object => object.id === "matters")?.fields.find(field => field.id === "practiceArea");
  expect(area?.options.slice(-2)).toEqual(["Other", "Steuerrecht"]);
  take();
  await syncProjectRecord(member.config, akte);
  expect(member.store.records("firm", member.actor, "matters").map(matter => matter.values)).toEqual([{ name: "Steuer", fileNumber: "2026/9", practiceArea: "Steuerrecht" }]);
  expect(member.store.model("firm").objects.some(object => object.id.startsWith("projectDetails_"))).toBe(false);
  expect(waiting()).toEqual(["matters", "projects"]);
  take();
  expect(await syncProjectRecord(member.config, akte)).toMatchObject({ fields: [], detailsMoved: true });
});

test("at a firm a member without edit rights keeps the details until someone may move them", async () => {
  const member = await firmComputer("member-view", "ben", false);
  expect(member.actor).toMatchObject({ model: false, edit: false });
  const fields = [known("objective", "Objective", "text", "Onboarding")];
  const akte = await project(member.config, "Internal", fields);
  const details = await syncProjectRecord(member.config, akte);
  expect(details.fields).toEqual(fields);
  expect(details.detailsMoved).toBeUndefined();
});
