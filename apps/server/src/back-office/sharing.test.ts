import { afterEach, expect, test } from "bun:test";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { accessRuleState, recordSharing, restrictedLinks } from "./sharing.js";
import { queryDirectoryRecords } from "./dashboard-query.js";
import { BackOfficeStore } from "./store.js";
import { matterProjectId } from "./matter-projects.js";
import { backOfficeMayLink, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeSharing } from "./schema.js";
import { everyRecord } from "./record-query.test-support.js";

const member = (userId: string, admin = false): BackOfficeActor => ({ userId, model: true, edit: true, finance: true, admin });
const owner = member("owner"), ada = member("ada"), tim = member("tim"), admin = member("admin", true);
const at = new Date(0).toISOString();
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

/** A computer's store holding the firm's records as the firm sent them. */
async function firm(records: BackOfficeRecord[], model = defaultBackOfficeModel()) {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive("firm", { protocol: 1, model, records, views: [], cursor: 1, accepted: [], conflicts: [] }, owner);
  return store;
}
const firmWide: BackOfficeSharing = { entries: [{ kind: "firm", role: "edit" }], follows: false };
const record = (objectId: string, values: BackOfficeRecord["values"], sharing: BackOfficeSharing = firmWide): BackOfficeRecord => ({
  id: crypto.randomUUID(), objectId, values, sourceId: null, revision: 1, schemaRevision: 1, ownerId: owner.userId, createdAt: at, updatedAt: at, archivedAt: null,
  sharing, access: sharing.entries.some(entry => entry.kind === "firm") ? "org" : "members",
  members: sharing.entries.flatMap(entry => entry.kind === "user" ? [entry.id] : []) });
const readable = (store: BackOfficeStore, actor: BackOfficeActor) => everyRecord(store, "firm", actor).map(row => row.id).sort();
const withRule = (model: BackOfficeModel, objectId: string, accessRule: BackOfficeModel["objects"][number]["accessRule"]): BackOfficeModel =>
  ({ ...model, objects: model.objects.map(object => object.id === objectId ? { ...object, accessRule } : object) });

test("with no rule set, records are the firm's to edit and a project only its creator's, as before", async () => {
  const store = await firm([]);
  const client = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "Mandantin" } });
  expect(client).toMatchObject({ access: "org", members: [], sharing: firmWide });
  expect(store.role("firm", client, tim)).toBe("edit");
  expect(store.role("firm", client, owner)).toBe("manage");
  // An admin is no one special on a record.
  expect(store.role("firm", client, admin)).toBe("edit");
  const project = store.saveRecord("firm", owner, { objectId: "projects", revision: 0, values: { name: "Projekt" }, access: "members", members: [] });
  expect(project.sharing).toEqual({ entries: [], follows: false });
  expect(store.canRead("firm", project, tim)).toBe(false);
  expect(accessRuleState(store, "firm", tim, "projects")).toMatchObject({ rule: { newRecords: "creator", follow: { fieldId: "matters" } }, explicit: false, canChange: false });
  expect(accessRuleState(store, "local", tim, "clients")).toMatchObject({ rule: { newRecords: "everyone" }, canChange: true });
});

test("a matter restricted to two people goes, with what follows it and what names it, from a third member, and comes back", async () => {
  const two: BackOfficeSharing = { entries: [{ kind: "user", id: ada.userId, role: "edit" }], follows: false };
  const matter = record("matters", { name: "Akte" }, two);
  const project = record("projects", { name: "Projekt", matters: [matter.id] }, { entries: [], follows: true });
  const contact = record("timeEntries", { description: "Telefonat", matter: matter.id });
  const store = await firm([matter, project, contact]);
  expect(readable(store, ada)).toEqual([matter.id, project.id, contact.id].sort());
  expect(readable(store, tim)).toEqual([]);
  expect(() => store.saveRecord("firm", tim, { id: project.id, objectId: "projects", revision: 1, values: { name: "Nein" } })).toThrow(/unavailable/);
  // At the next sync the firm stops sending them, and they go from Tim's computer.
  const tims = await firm([matter, project, contact]);
  tims.receive("firm", { protocol: 1, model: tims.model("firm"), records: [], views: [], cursor: 2, accepted: [], conflicts: [] }, tim);
  expect(tims.raw("firm", matter.id)).toBeNull();
  // Opened again, they come back.
  const reopened = await firm([{ ...matter, revision: 2, sharing: firmWide, access: "org", members: [] }, project, contact]);
  expect(readable(reopened, tim)).toEqual([matter.id, project.id, contact.id].sort());
  // Through following, Ada has the project as she has the matter, at most to edit, and the screens name her.
  expect(recordSharing(store, "firm", ada, project.id)).toMatchObject({ role: "edit", follows: true, follow: { fieldId: "matters" },
    followers: expect.arrayContaining([expect.objectContaining({ kind: "user", id: ada.userId, role: "edit", through: [matter.id] })]),
    followed: [{ id: matter.id, objectId: "matters", name: "Akte" }] });
});

test("view reads, edit changes values and archives, manage and the owner change sharing", async () => {
  const shared = record("clients", { name: "Geteilt" }, { entries: [
    { kind: "user", id: ada.userId, role: "view" }, { kind: "user", id: tim.userId, role: "edit" }], follows: false });
  const store = await firm([shared]);
  expect(() => store.saveRecord("firm", ada, { id: shared.id, objectId: "clients", revision: 1, values: { name: "Von Ada" } })).toThrow(/view|edit/i);
  const edited = store.saveRecord("firm", tim, { id: shared.id, objectId: "clients", revision: 1, values: { name: "Von Tim" } });
  expect(() => store.saveRecord("firm", tim, { id: shared.id, objectId: "clients", revision: edited.revision, values: {}, sharing: firmWide })).toThrow(/manage/);
  expect(() => store.saveRecord("firm", tim, { ...edited, access: "org", members: [] })).toThrow(/manage/);
  // Archiving and restoring take `edit`, as today.
  expect(() => store.saveRecord("firm", ada, { ...edited, archived: true })).toThrow(/view only/);
  const archived = store.saveRecord("firm", tim, { ...edited, archived: true });
  const restored = store.saveRecord("firm", tim, { id: shared.id, objectId: "clients", revision: archived.revision, values: {}, archived: false });
  const opened = store.saveRecord("firm", owner, { id: shared.id, objectId: "clients", revision: restored.revision, values: {}, sharing: firmWide });
  expect(opened).toMatchObject({ access: "org", members: [], sharing: firmWide });
  expect(store.pending("firm").at(-1)?.change.changedMetadata).toEqual(["sharing"]);
  // An edit that sends the record's sharing back unchanged (as older versions do) keeps it.
  const kept = store.saveRecord("firm", tim, { ...opened, values: { ...opened.values, name: "Wieder Tim" } });
  expect(kept.sharing).toEqual(firmWide);
});

test("a firm admin changes the sharing of any record they can read, and gains no access by it", async () => {
  const matter = record("matters", { name: "Offen" });
  const closed = record("matters", { name: "Geschlossen" }, { entries: [{ kind: "user", id: tim.userId, role: "edit" }], follows: false });
  const store = await firm([matter, closed]);
  const team: BackOfficeSharing = { entries: [{ kind: "user", id: ada.userId, role: "edit" }], follows: false };
  expect(recordSharing(store, "firm", admin, matter.id)).toMatchObject({ role: "edit", canShare: true });
  expect(recordSharing(store, "firm", tim, matter.id)).toMatchObject({ role: "edit", canShare: false });
  expect(() => store.saveRecord("firm", tim, { id: matter.id, objectId: "matters", revision: 1, values: {}, sharing: team })).toThrow(/manage/);
  expect(store.saveRecord("firm", admin, { id: matter.id, objectId: "matters", revision: 1, values: {}, sharing: team })).toMatchObject({ access: "members", members: [ada.userId], sharing: team });
  // Restricted without the admin, it is gone for them too.
  expect(store.canRead("firm", store.raw("firm", matter.id) ?? matter, admin)).toBe(false);
  expect(() => store.saveRecord("firm", admin, { id: closed.id, objectId: "matters", revision: 1, values: {}, sharing: firmWide })).toThrow(/unavailable/);
  expect(() => recordSharing(store, "firm", admin, closed.id)).toThrow(/unavailable/);
});

test("what a project shares goes with its people: who manages it changes both, and a sharing that names none keeps it", async () => {
  const scope = { documents: false, notes: true, reviews: true, tasks: true, calendar: true, recordings: false, metadata: true };
  const team: BackOfficeSharing = { entries: [{ kind: "user", id: ada.userId, role: "manage" }, { kind: "user", id: tim.userId, role: "edit" }], follows: false, scope };
  const project = record("projects", { name: "Projekt" }, team);
  const store = await firm([project]);
  expect(recordSharing(store, "firm", ada, project.id)).toMatchObject({ canShare: true, scope });
  const fewer = { ...scope, tasks: false };
  expect(() => store.saveRecord("firm", tim, { id: project.id, objectId: "projects", revision: 1, values: {}, sharing: { ...team, scope: fewer } })).toThrow(/manage/);
  const saved = store.saveRecord("firm", ada, { id: project.id, objectId: "projects", revision: 1, values: {}, sharing: { ...team, scope: fewer } });
  expect(saved.sharing?.scope).toEqual(fewer);
  // Its people alone (as LegalWork before sent them): what is shared stays.
  const { scope: _scope, ...people } = team;
  expect(store.saveRecord("firm", ada, { id: project.id, objectId: "projects", revision: saved.revision, values: {}, sharing: people }).sharing?.scope).toEqual(fewer);
  expect(recordSharing(store, "firm", tim, project.id)).toMatchObject({ canShare: false, scope: fewer });
});

test("naming a record that follows the records naming it takes edit on it; links already there may stay or go", async () => {
  const model = withRule(defaultBackOfficeModel(), "clients", { newRecords: "linked", follow: { objectId: "matters", fieldId: "clients" } });
  const client = record("clients", { name: "Folgt" }, { entries: [{ kind: "user", id: ada.userId, role: "view" }, { kind: "user", id: tim.userId, role: "edit" }], follows: true });
  const plain = record("clients", { name: "Folgt nicht" }, { entries: [{ kind: "user", id: ada.userId, role: "view" }], follows: false });
  const store = await firm([client, plain], model);
  expect(() => store.saveRecord("firm", ada, { objectId: "matters", revision: 0, values: { name: "Adas Akte", clients: [client.id] } })).toThrow(/edit access to the linked record/);
  const matter = store.saveRecord("firm", tim, { objectId: "matters", revision: 0, values: { name: "Tims Akte", clients: [client.id] }, sharing: { entries: [{ kind: "user", id: owner.userId, role: "view" }], follows: false } });
  // The matter's people get the client (with their role there).
  expect(store.role("firm", client, owner)).toBe("manage");
  const shared = store.saveRecord("firm", tim, { id: matter.id, objectId: "matters", revision: matter.revision, values: {}, sharing: { entries: [{ kind: "user", id: ada.userId, role: "edit" }], follows: false } });
  expect(store.role("firm", client, ada)).toBe("edit");
  // Editing the matter gives edit on the client while it names it, so the case of a matter editor without
  // edit on the client is the check's own: a link already there may stay or go, whatever the role.
  expect(backOfficeMayLink(model, "matters", "clients", client, [client.id], () => "view")).toBe(true);
  expect(backOfficeMayLink(model, "matters", "clients", client, [], () => "view")).toBe(false);
  expect(backOfficeMayLink(model, "matters", "leadLawyer", client, [], () => "view")).toBe(true);
  const renamed = store.saveRecord("firm", ada, { id: matter.id, objectId: "matters", revision: shared.revision, values: { name: "Umbenannt", clients: [client.id] } });
  const unlinked = store.saveRecord("firm", ada, { id: matter.id, objectId: "matters", revision: renamed.revision, values: { clients: [] } });
  expect(unlinked.values.clients).toEqual([]);
  expect(store.role("firm", client, ada)).toBe("view");
  // A client that does not follow is named by whoever can read it, as today.
  expect(store.saveRecord("firm", ada, { objectId: "matters", revision: 0, values: { name: "Mit Mandant", clients: [plain.id] } }).values.clients).toEqual([plain.id]);
});

test("the linked rule works in both relation directions, and a cycle does not hang", async () => {
  let model = withRule(defaultBackOfficeModel(), "clients", { newRecords: "linked", follow: { objectId: "matters", fieldId: "clients" } });
  model = withRule(model, "matters", { newRecords: "linked", follow: { fieldId: "clients" } });
  const client = record("clients", { name: "Folgt" }, { entries: [], follows: true });
  const matter = record("matters", { name: "Folgt auch", clients: [client.id] }, { entries: [{ kind: "user", id: tim.userId, role: "view" }], follows: true });
  const store = await firm([client, matter], model);
  // The client follows the matter that names it (inverse); the matter follows its clients (own field): a cycle.
  expect(store.role("firm", client, tim)).toBe("view");
  expect(store.role("firm", matter, tim)).toBe("view");
  expect(store.role("firm", client, ada)).toBeNull();
  // A new client gets its rule: following, no entries.
  expect(store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "Neu" } }).sharing).toEqual({ entries: [], follows: true });
});

test("a rule changes new records only, a member may not change it at a firm, and apply counts and changes the rest", async () => {
  const store = await firm([]);
  const model = store.model("firm");
  expect(() => store.saveModel("firm", tim, withRule(model, "clients", { newRecords: "creator" }), model.revision)).toThrow(/administrators/);
  // A member's model edit without the rules (an older version) keeps them.
  const local = await firm([]);
  const before = local.saveRecord("local", owner, { objectId: "clients", revision: 0, values: { name: "Alt" } });
  const other = local.saveRecord("local", ada, { objectId: "clients", revision: 0, values: { name: "Adas" } });
  const ruled = local.saveModel("local", owner, withRule(local.model("local"), "clients", { newRecords: "creator" }), local.model("local").revision);
  expect(local.raw("local", before.id)?.sharing).toEqual(firmWide);
  local.saveModel("local", owner, { ...ruled, objects: ruled.objects.map(({ accessRule: _rule, ...object }) => object) }, ruled.revision);
  expect(local.model("local").objects.find(object => object.id === "clients")?.accessRule).toEqual({ newRecords: "creator" });
  expect(local.applyAccessRule("local", owner, "clients", false)).toEqual({ changed: 2, privateToOthers: 0, applied: false });
  expect(local.raw("local", before.id)?.sharing).toEqual(firmWide);
  expect(local.applyAccessRule("local", owner, "clients", true)).toEqual({ changed: 2, privateToOthers: 0, applied: true });
  expect(local.raw("local", other.id)).toMatchObject({ ownerId: ada.userId, access: "members", members: [], sharing: { entries: [], follows: false } });
  expect(local.applyAccessRule("local", owner, "clients", false)).toEqual({ changed: 0, privateToOthers: 0, applied: false });
  expect(() => store.applyAccessRule("firm", admin, "clients", false)).toThrow(/firm/);
});

test("a record without sharing (from before) reads as today, and a private project's record stays its owner's", async () => {
  const { sharing: _none, ...legacy } = record("clients", { name: "Alt" }, { entries: [{ kind: "user", id: ada.userId, role: "edit" }], follows: false });
  const project = record("projects", { name: "Privat" }, { entries: [], follows: false });
  const store = await firm([legacy, project]);
  expect(store.role("firm", legacy, ada)).toBe("edit");
  expect(store.role("firm", legacy, tim)).toBeNull();
  expect(recordSharing(store, "firm", owner, legacy.id).entries).toEqual([{ kind: "user", id: ada.userId, role: "edit", name: null }]);
  // An edit of its values leaves its sharing absent, as an older version keeps it.
  expect(store.saveRecord("firm", ada, { id: legacy.id, objectId: "clients", revision: 1, values: { name: "Neu" } }).sharing).toBeUndefined();
  for (const actor of [owner, { ...owner, replicaId: "second-computer" }]) expect(store.canRead("firm", project, actor)).toBe(true);
  for (const actor of [ada, admin]) expect(store.canRead("firm", project, actor)).toBe(false);
});

test("the agent never changes who sees a record or a type's rule; it still edits what it may", async () => {
  const store = await firm([]);
  const agent = { ...owner, agentId: "back-office" };
  const client = store.saveRecord("firm", owner, { objectId: "clients", revision: 0, values: { name: "Mandantin" } });
  expect(() => store.saveRecord("firm", agent, { id: client.id, objectId: "clients", revision: client.revision, values: {}, sharing: { entries: [], follows: false } })).toThrow(/Only a person/);
  expect(() => store.saveRecord("firm", agent, { ...client, access: "members", members: [] })).toThrow(/Only a person/);
  expect(store.saveRecord("firm", agent, { id: client.id, objectId: "clients", revision: client.revision, values: { name: "Neu" } }).values.name).toBe("Neu");
  const local = await firm([]);
  const model = local.model("local");
  expect(() => local.saveModel("local", agent, withRule(model, "clients", { newRecords: "creator" }), model.revision)).toThrow(/Only a person/);
});

test("a new matter's project: made here in the local directory only, never twice; at a firm the firm makes it, and only admins change the switch", async () => {
  const on = (model: BackOfficeModel): BackOfficeModel => ({ ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, createProjects: true } : object) });
  const store = await firm([], on(defaultBackOfficeModel()));
  store.saveRecord("firm", owner, { objectId: "matters", revision: 0, values: { name: "Akte" } });
  expect(store.records("firm", owner, "projects")).toEqual([]);
  // An older version's model (no switch) keeps it; turning it off is for firm admins.
  const current = store.model("firm");
  const { createProjects: _on, ...matters } = current.objects.find(object => object.id === "matters") ?? current.objects[0];
  expect(() => store.saveModel("firm", owner, { ...current, objects: current.objects.map(object => object.id === "matters" ? { ...matters, createProjects: false } : object) }, current.revision))
    .toThrow("Only firm administrators");
  expect(accessRuleState(store, "firm", owner, "matters")).toMatchObject({ createProjects: true, canChange: false });

  store.saveModel("local", owner, on(store.model("local")), store.model("local").revision);
  const matter = store.saveRecord("local", owner, { objectId: "matters", revision: 0, values: { name: "Lokale Akte" } });
  const [project] = store.records("local", owner, "projects");
  expect(project).toMatchObject({ id: matterProjectId(matter.id), ownerId: owner.userId, values: { name: "Lokale Akte", matters: [matter.id], projectType: "Legal Matter" }, sharing: { entries: [], follows: true } });
  store.saveRecord("local", owner, { id: matter.id, objectId: "matters", revision: matter.revision, values: { name: "Umbenannt" } });
  expect(store.records("local", owner, "projects").map(row => row.id)).toEqual([project.id]);
});

test("in the local directory, a matter's project takes its names and goes and comes back with it until it is opened or changed", async () => {
  const on = (model: BackOfficeModel, createProjects = true): BackOfficeModel => ({ ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, createProjects } : object) });
  const store = await firm([]);
  store.saveModel("local", owner, on(store.model("local")), store.model("local").revision);
  const matter = (name = "Untitled") => store.saveRecord("local", owner, { objectId: "matters", revision: 0, values: { name } });
  const change = (id: string, values: BackOfficeRecord["values"], archived?: boolean) => {
    const current = store.raw("local", id);
    if (!current) throw new Error("missing");
    return store.saveRecord("local", owner, { id, objectId: current.objectId, revision: current.revision, values, ...(archived === undefined ? {} : { archived }) });
  };
  const project = (id: string) => store.raw("local", matterProjectId(id));

  // Made as "Untitled" (the app's Create), then named: the project takes each name.
  const first = matter();
  expect(project(first.id)?.values.name).toBe("Untitled");
  change(first.id, { name: "Meyer ./. Schulz" });
  expect(project(first.id)?.values.name).toBe("Meyer ./. Schulz");
  change(first.id, { name: "Meyer ./. Schulz u. a." });
  expect(project(first.id)?.values.name).toBe("Meyer ./. Schulz u. a.");
  // Archived with its matter, restored with it; the name follows meanwhile.
  change(first.id, {}, true);
  expect(project(first.id)?.archivedAt).not.toBeNull();
  change(first.id, { name: "Meyer" });
  change(first.id, {}, false);
  expect(project(first.id)).toMatchObject({ archivedAt: null, values: { name: "Meyer" } });

  // Renamed by hand: it keeps its name, and stays when the matter is archived.
  const named = matter();
  change(matterProjectId(named.id), { name: "Eigener Name" });
  change(named.id, { name: "Akte" });
  expect(project(named.id)?.values.name).toBe("Eigener Name");
  change(named.id, {}, true);
  expect(project(named.id)?.archivedAt).toBeNull();

  // Another change by hand (another matter linked): the name still follows, the archive does not.
  const linked = matter(), other = matter("Andere");
  change(matterProjectId(linked.id), { matters: [linked.id, other.id] });
  change(linked.id, { name: "Verbunden" });
  expect(project(linked.id)?.values.name).toBe("Verbunden");
  change(linked.id, {}, true);
  expect(project(linked.id)?.archivedAt).toBeNull();

  // On this computer (opened; its record kept with the project's details): it keeps its name and stays.
  const opened = matter();
  store.db.run("INSERT INTO bo_project_records VALUES(?,?,?)", ["local", matterProjectId(opened.id), JSON.stringify({ fields: {}, base: {} })]);
  change(opened.id, { name: "Geöffnet" });
  expect(project(opened.id)?.values.name).toBe("Untitled");
  change(opened.id, {}, true);
  expect(project(opened.id)?.archivedAt).toBeNull();

  // Archived by hand before its matter: it stays archived when the matter is restored.
  const before = matter();
  change(matterProjectId(before.id), {}, true);
  await new Promise(resolve => setTimeout(resolve, 2));
  change(before.id, {}, true);
  change(before.id, {}, false);
  expect(project(before.id)?.archivedAt).not.toBeNull();

  // Switched off: nothing follows.
  const off = matter();
  store.saveModel("local", owner, on(store.model("local"), false), store.model("local").revision);
  change(off.id, { name: "Aus" });
  change(off.id, {}, true);
  expect(project(off.id)).toMatchObject({ archivedAt: null, values: { name: "Untitled" } });
});

test("a link to a record the reader cannot see stays: named Restricted, kept on save, removable, never linkable anew", async () => {
  const closed = record("clients", { name: "Geheim" }, { entries: [], follows: false });
  const open = record("clients", { name: "Offen" });
  const other = record("clients", { name: "Andere" }, { entries: [], follows: false });
  const matter = record("matters", { name: "Akte", clients: [closed.id] });
  const store = await firm([closed, open, other, matter]);
  const tims = everyRecord(store, "firm", tim);
  expect(restrictedLinks(store, "firm", tim, tims)).toEqual([closed.id]);
  expect(restrictedLinks(store, "firm", owner, everyRecord(store, "firm", owner))).toEqual([]);
  // The agent's query counts it, without its name.
  const query = queryDirectoryRecords(store.model("firm"), tim, objectId => store.records("firm", tim, objectId),
    { source: "backOffice", directoryId: "firm", objectId: "matters", fields: ["name", "clients"], limit: 10 }, false, id => !store.canRead("firm", store.raw("firm", id)!, tim));
  expect(JSON.stringify(query)).toContain("Restricted");
  expect(JSON.stringify(query)).not.toContain("Geheim");
  // Tim adds a client he can see: the closed one stays.
  const saved = store.saveRecord("firm", tim, { id: matter.id, objectId: "matters", revision: 1, values: { clients: [closed.id, open.id] } });
  expect(saved.values.clients).toEqual([closed.id, open.id]);
  // He can't link another closed one, and he can remove the one he can't see.
  expect(() => store.saveRecord("firm", tim, { id: matter.id, objectId: "matters", revision: saved.revision, values: { clients: [closed.id, open.id, other.id] } })).toThrow(/accessible/);
  expect(store.saveRecord("firm", tim, { id: matter.id, objectId: "matters", revision: saved.revision, values: { clients: [open.id] } }).values.clients).toEqual([open.id]);
});
