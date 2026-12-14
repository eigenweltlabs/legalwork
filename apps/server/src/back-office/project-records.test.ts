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

test("a new project is one record holding its details; what has no place there stays in project.json", async () => {
  const { config, store } = await computer("new");
  const directoryId = await backOfficeDirectoryIdentity(config, "local", store);
  const matter = store.saveRecord("local", LOCAL, { objectId: "matters", revision: 0, values: { name: "Müller ./. Schmidt" } });
  const akte = await project(config, "Akte", [matterField(directoryId, [matter.id]), subject("Kündigung"), status, notes]);

  const details = await syncProjectRecord(config, akte, { templateId: "legal_matter" });
  expect(details.projectId).toBeString();
  const [record] = projects(store);
  expect(record?.id).toBe(details.projectId ?? "");
  expect(record?.values).toEqual({ name: "Akte", matters: [matter.id], projectType: "Legal Matter", subject: "Kündigung" });
  expect(record?.access).toBe("members");
  // The details read as they did: the same fields, with the same values.
  expect(details.fields).toEqual([matterField(directoryId, [matter.id]), subject("Kündigung"), status, notes]);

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
