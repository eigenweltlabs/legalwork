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
import { registerLocalProject } from "../routes/workspaces.js";
import type { ServerConfig, WorkspaceInfo } from "../types.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "./access.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { archiveProjectRecord, linkedProjects, saveProjectRecordEdit, syncProjectRecord, syncProjectRecords } from "./project-records.js";
import { BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSharing, type BackOfficeSnapshot } from "./schema.js";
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

async function project(config: ServerConfig, name: string, fields: ProjectField[] = []): Promise<WorkspaceInfo> {
  const folderPath = join(config.projectsDirectory ?? "", name);
  await mkdir(folderPath, { recursive: true });
  const { workspace } = await registerLocalProject(config, { folderPath, name, preset: "starter" });
  if (fields.length) await updateProjectDetails(workspace.path, { revision: 0, fields });
  return workspace;
}

const projects = (store: BackOfficeStore, scope = "local") => store.records(scope, LOCAL, "projects");
const matterField = (directoryId: string, recordIds: string[]): ProjectField => ({ id: "matter", label: "Matter", type: "backoffice", objectId: "matters", multiple: true, value: { directoryId, recordIds } });
const subject = (value: string): ProjectField => ({ id: "subject", label: "Subject", type: "text", value });
const status: ProjectField = { id: "status", label: "Status", type: "select", options: ["Offen", "Erledigt"], value: "Offen" };
const notes: ProjectField = { id: "court_notes", label: "Court notes", type: "text", value: "Room 4" };

test("a new project is one record holding its details, each in a field of the type; what cannot go there stays in project.json", async () => {
  const { config, store } = await computer("new");
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  const matter = store.saveRecord("local", LOCAL, { objectId: "matters", revision: 0, values: { name: "Müller ./. Schmidt" } });
  const elsewhere: ProjectField = { id: "court", label: "Court / authority", type: "backoffice", objectId: "companies", multiple: true, value: { directoryId: "local:another-computer", recordIds: [crypto.randomUUID()] } };
  const akte = await project(config, "Akte", [matterField(directoryId, [matter.id]), subject("Kündigung"), status, notes, elsewhere]);

  const details = await syncProjectRecord(config, akte);
  expect(details.projectId).toBeString();
  const [record] = projects(store);
  expect(record?.id).toBe(details.projectId ?? "");
  // Status and Court notes had no field: the type got one for each. A reference into another directory stays in project.json.
  expect(record?.values).toEqual({ name: "Akte", matters: [matter.id], subject: "Kündigung", status: "Offen", court_notes: "Room 4" });
  expect(record?.access).toBe("members");
  const type = store.model("local").objects.find(object => object.id === "projects");
  expect(type?.fields.filter(field => ["status", "court_notes"].includes(field.id)).map(({ id, label, type, options }) => ({ id, label, type, options })))
    .toEqual([{ id: "status", label: "Status", type: "select", options: ["Offen", "Erledigt"] }, { id: "court_notes", label: "Court notes", type: "text", options: [] }]);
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
  // The project shows both, and the legacy row stays as it was.
  expect(details.fields[0]?.value).toEqual({ directoryId, recordIds: [first.id, second.id] });
  expect(store.raw("local", link.id)?.values).toEqual({ name: "Old", projectId: old.id, matter: second.id });
  // A project without saved details stays one: only the id is written.
  const empty = await project(config, "Empty");
  expect((await syncProjectRecord(config, empty)).revision).toBe(0);
  expect(projects(store)).toHaveLength(2);
});

test("edits on either side reach the other; edited on both, the record wins", async () => {
  const { config, store } = await computer("edits");
  const akte = await project(config, "Akte", [subject("Kündigung"), notes]);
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
async function firmComputer(name: string, userId: string, admin = true) {
  const machine = await computer(name);
  const platformURL = "http://127.0.0.1:55498";
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/desktop/policy")) return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Firm", revision: 1, role: admin ? "admin" : "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: [], billingMembers: [] } } } });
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
    ({ protocol: 1, model: defaultBackOfficeModel(), records, views: [], cursor, accepted: [], conflicts });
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

  const akte = await project(config, "Akte", [subject("Kündigung")]);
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
  const akte = await project(config, "Akte", [subject("x")]);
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

test("existing projects' own details move into fields of the type: one change of the type for all, one field per detail and name", async () => {
  const { config, store } = await computer("own-details");
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  const counsel = store.saveRecord("local", LOCAL, { objectId: "people", revision: 0, values: { name: "Dr. Weber" } });
  const assessment = crypto.randomUUID(), hearing = crypto.randomUUID(), otherAssessment = crypto.randomUUID();
  // Projects of an older version: no id yet, their details only in project.json.
  const first = await project(config, "Weber ./. Stadt", [
    { id: assessment, label: "Internal assessment", labelSource: "custom", type: "text", value: "Strong case" },
    { id: "status", label: "Sachstand", labelSource: "suggested", type: "select", options: ["Offen", "In Bearbeitung", "Wartend", "Abgeschlossen"], value: "Wartend" },
    { id: "court", label: "Court / authority", labelSource: "suggested", type: "text", value: "LG Berlin" },
    { id: hearing, label: "Hearing", labelSource: "custom", type: "date", value: "2027-01-15" },
    { id: "budget", label: "Budget", labelSource: "suggested", type: "number", value: 5000 },
    { id: "opposing_counsel", label: "Opposing counsel", labelSource: "custom", type: "backoffice", objectId: "people", multiple: false, value: { directoryId, recordIds: [counsel.id] } },
  ]);
  const second = await project(config, "Lease review", [
    { id: otherAssessment, label: "internal  Assessment", labelSource: "custom", type: "text", value: "Weak" },
    { id: "status", label: "Status", labelSource: "suggested", type: "select", options: ["Open", "In progress", "Waiting", "Closed"], value: "Closed" },
  ]);
  const before = store.model("local").revision;

  // The startup pass (projects in the list's order: the newer first).
  await syncProjectRecords(config);
  await settleSyncWork(config);

  // One change of the type, with a field for each detail it lacked.
  const model = store.model("local");
  expect(model.revision).toBe(before + 1);
  const custom = `custom_${otherAssessment.replaceAll("-", "")}`, date = `custom_${hearing.replaceAll("-", "")}`;
  const added = model.objects.find(object => object.id === "projects")?.fields.slice(-6).map(({ id, label, type, target, multiple, options }) => ({ id, label, type, target, multiple, options }));
  expect(added).toEqual([
    { id: custom, label: "internal Assessment", type: "text", target: undefined, multiple: false, options: [] },
    { id: "status", label: "Status", type: "select", target: undefined, multiple: false, options: ["Open", "In progress", "Waiting", "Closed", "Offen", "In Bearbeitung", "Wartend", "Abgeschlossen"] },
    // Court is a reference to companies in the type: the text detail of that name gets a field of its own.
    { id: "court_2", label: "Court / authority", type: "text", target: undefined, multiple: false, options: [] },
    { id: date, label: "Hearing", type: "date", target: undefined, multiple: false, options: [] },
    { id: "budget", label: "Budget", type: "number", target: undefined, multiple: false, options: [] },
    { id: "opposing_counsel", label: "Opposing counsel", type: "relation", target: "people", multiple: false, options: [] },
  ]);

  // Each record holds its project's details.
  const firstDetails = await readProjectDetails(first.path), secondDetails = await readProjectDetails(second.path);
  const record = (id: string | undefined) => store.raw("local", id ?? "");
  expect(record(firstDetails.projectId)?.values).toEqual({ name: "Weber ./. Stadt", [custom]: "Strong case", status: "Wartend", court_2: "LG Berlin", [date]: "2027-01-15", budget: 5000, opposing_counsel: counsel.id });
  // The same detail in another project, by its name, is the same field.
  expect(record(secondDetails.projectId)?.values).toEqual({ name: "Lease review", [custom]: "Weak", status: "Closed" });

  // project.json names each detail by its field's id, and keeps its name, type, choices and value.
  expect(firstDetails.fields.map(field => [field.id, field.label, field.type, field.value])).toEqual([
    [custom, "Internal assessment", "text", "Strong case"], ["status", "Sachstand", "select", "Wartend"], ["court_2", "Court / authority", "text", "LG Berlin"],
    [date, "Hearing", "date", "2027-01-15"], ["budget", "Budget", "number", 5000], ["opposing_counsel", "Opposing counsel", "backoffice", { directoryId, recordIds: [counsel.id] }],
  ]);
  expect(secondDetails.fields.map(field => [field.id, field.label, field.value])).toEqual([[custom, "internal  Assessment", "Weak"], ["status", "Status", "Closed"]]);

  // The next start changes nothing.
  const revisions = projects(store).map(row => [row.id, row.revision]);
  await syncProjectRecords(config);
  await settleSyncWork(config);
  expect(store.model("local").revision).toBe(before + 1);
  expect(projects(store).map(row => [row.id, row.revision])).toEqual(revisions);

  // From then on the detail is the record's, both ways.
  const id = firstDetails.projectId ?? "";
  store.saveRecord("local", LOCAL, { id, objectId: "projects", revision: record(id)?.revision ?? 0, values: { [custom]: "Settled" } });
  expect((await syncProjectRecord(config, first)).fields[0]?.value).toBe("Settled");
});

test("a detail added to one project later gets its field too, and the project takes its id", async () => {
  const { config, store } = await computer("added-detail");
  const akte = await project(config, "Akte", [subject("Kündigung")]);
  await syncProjectRecord(config, akte);
  const details = await readProjectDetails(akte.path), fieldId = crypto.randomUUID();
  await updateProjectDetails(akte.path, { revision: details.revision, fields: [...details.fields, { id: fieldId, label: "Deadline note", labelSource: "custom", type: "text", value: "Call court" }] });
  const synced = await syncProjectRecord(config, akte);
  const custom = `custom_${fieldId.replaceAll("-", "")}`;
  expect(synced.fields.map(field => field.id)).toEqual(["subject", custom]);
  expect(store.raw("local", synced.projectId ?? "")?.values[custom]).toBe("Call court");
});

test("at a firm only who may change the data model adds fields; for anyone else the details stay in project.json", async () => {
  const member = await firmComputer("member-details", "ben", false);
  const own: ProjectField = { id: "custom_reference", label: "Our reference", labelSource: "custom", type: "text", value: "B-17" };
  const akte = await project(member.config, "Akte", [subject("Kündigung"), own]);
  const before = member.store.model("firm").revision;
  const details = await syncProjectRecord(member.config, akte);
  expect(member.store.model("firm").revision).toBe(before);
  expect(member.store.raw("firm", details.projectId ?? "")?.values).toEqual({ name: "Akte", subject: "Kündigung" });
  expect(details.fields).toEqual([subject("Kündigung"), own]);
  expect(member.store.pending("firm", 100, member.actor).map(entry => entry.change.kind)).toEqual(["record"]);
});

test("at a firm a model administrator's computer sends the new fields before the record that uses them", async () => {
  const admin = await firmComputer("admin-details", "anna");
  const akte = await project(admin.config, "Akte", [{ id: "custom_reference", label: "Our reference", labelSource: "custom", type: "text", value: "A-1" }]);
  const details = await syncProjectRecord(admin.config, akte);
  expect(admin.store.raw("firm", details.projectId ?? "")?.values).toEqual({ name: "Akte", custom_reference: "A-1" });
  expect(admin.store.pending("firm", 100, admin.actor).map(entry => entry.change.kind)).toEqual(["model", "record"]);
});
