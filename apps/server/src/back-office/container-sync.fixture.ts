// Run by data-service's integration test ("LegalWork's desktops by container", data-service.test.ts):
// three desktops (this server's store, sync and pokes, unchanged) against the firm's own data service on a
// disposable Postgres, over HTTP. After every step each desktop holds what the firm serves its user in a
// fresh read. `older` makes the firm one from before protocol 2 for a user: their protocol 2 requests go
// as protocol 3, which the firm refuses as an older one refuses 2 (`400 invalid_request`).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  BackOfficeContainerPageSchema,
  BackOfficeModelSchema,
  BackOfficeRecordSchema,
  BackOfficeSnapshotSchema,
  type BackOfficeModel,
  type BackOfficeRecord,
} from "./schema.js";
import { backOfficeStore, type BackOfficeStore } from "./store.js";
import { cancelScheduledBackOfficeSync, pokeBackOffice, syncBackOffice } from "./sync.js";
import { backOfficeAccess } from "./access.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { matterProjectId } from "./matter-projects.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../org-policy.js";
import type { ServerConfig } from "../types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
// `projects`: how many matters (each with its automatic project) the last step imports; 3,000 in a large run.
const settings = z.object({ url: z.string().url(), orgId: z.string(), admin: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()),
  projects: z.number().int().positive().default(300) })
  .parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const scope = settings.orgId;
const root = await mkdtemp(join(tmpdir(), "legalwork-bo-containers-"));

// What the desktops send to /api/back-office, and what they get.
type Sent = { user: string; protocol: number; behind: boolean; bytes: number; held: number; changes: number; status: number; full: boolean; records: number; removed: string[]; resets: string[] };
const sent: Sent[] = [];
const older = new Set<string>();
const userOf = (authorization: string | null) => Object.entries(settings.tokens).find(([, token]) => authorization === `Bearer ${token}`)?.[0] ?? "";
const network = globalThis.fetch;
const RequestBody = z.object({ protocol: z.number(), held: z.array(z.object({ containers: z.array(z.string()) })).optional(), changes: z.array(z.unknown()), page: z.object({ access: z.string().nullable() }).optional() });
globalThis.fetch = Object.assign(async (target: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url;
  if (!url.endsWith("/api/back-office") || init?.method !== "POST" || typeof init.body !== "string") return network(target, init);
  const user = userOf(new Headers(init.headers).get("authorization"));
  const body = RequestBody.parse(JSON.parse(init.body));
  const response = await network(target, body.protocol === 2 && older.has(user) ? { ...init, body: init.body.replace(/^\{"protocol":2,/, '{"protocol":3,') } : init);
  const answer: unknown = response.ok ? await response.clone().json() : null;
  const page = BackOfficeContainerPageSchema.safeParse(answer), listing = BackOfficeSnapshotSchema.safeParse(answer);
  sent.push({
    user, protocol: body.protocol, behind: page.success && page.data.behind, bytes: Buffer.byteLength(init.body), held: body.held?.flatMap(group => group.containers).length ?? 0, changes: body.changes.length, status: response.status,
    // A read of the whole directory: protocol 1 from nothing, or protocol 2 reading the core from the start.
    full: body.protocol === 1 ? body.page?.access === null || !body.page : page.success && page.data.updates.some(update => update.container === "core" && update.reset),
    records: page.success ? page.data.updates.reduce((sum, update) => sum + update.records.length, 0) : listing.success ? listing.data.records.length : 0,
    removed: page.success ? page.data.updates.flatMap(update => update.removed) : [],
    resets: page.success ? page.data.updates.filter(update => update.reset).map(update => update.container) : [],
  });
  return response;
}, { preconnect: network.preconnect });

/** The firm's routes as a user calls them; the firm's request limits are reset first (a test of many steps). */
async function firm(user: string, method: string, path: string, body?: unknown): Promise<unknown> {
  await network(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await network(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
/** A fresh read: everything the firm serves the user now, as protocol 1 lists it whole. */
async function served(user: string) {
  return BackOfficeSnapshotSchema.parse(await firm(user, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, readOnlyFieldPreviews: true, cursor: 0, changes: [] }));
}
const now = () => new Date().toISOString();
/** Changes sent straight to the firm, as a desktop sends them. */
const create = (owner: string, model: BackOfficeModel, objectId: string, values: BackOfficeRecord["values"], extra: Partial<BackOfficeRecord> = {}) => {
  const id = randomUUID();
  return { id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision,
    data: { id, objectId, values, revision: 0, schemaRevision: model.revision, access: "org", members: [], ownerId: owner, createdAt: now(), updatedAt: now(), archivedAt: null, ...extra } };
};
const edit = (model: BackOfficeModel, record: BackOfficeRecord, change: { values?: BackOfficeRecord["values"]; sharing?: BackOfficeRecord["sharing"] }, metadata: string[] = []) => ({
  id: randomUUID(), kind: "record", baseRevision: record.revision, schemaRevision: model.revision, changedFields: Object.keys(change.values ?? {}), changedMetadata: metadata,
  data: { ...record, values: change.values ?? {}, access: "org", members: [], sourceId: undefined, sharing: change.sharing ?? record.sharing } });
async function send(user: string, changes: unknown[]) {
  const answer = BackOfficeSnapshotSchema.parse(await firm(user, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, readOnlyFieldPreviews: true, cursor: 0, changes }));
  assert.deepEqual(answer.conflicts, []);
  return answer;
}

type Device = { user: string; config: ServerConfig; store: BackOfficeStore };
const configs: ServerConfig[] = [], stores: BackOfficeStore[] = [];
async function device(user: string): Promise<Device> {
  const directory = join(root, user);
  await mkdir(directory);
  const config = backOfficeTestConfig(directory, { token: "integration-only", hostToken: "integration-only-host" });
  configs.push(config);
  await writeEigenweltConnection(config, {
    account: { userId: user, orgId: scope, orgName: "Integration firm", userName: null, userEmail: null, orgRole: user === settings.admin ? "org:admin" : "org:member" },
    platformURL: settings.url, platformToken: settings.tokens[user], accessTokenExpiresAt: Date.now() + 30 * 86_400_000,
  });
  await scheduleOrgPolicySync(config, { force: true });
  await backOfficeAccess(config, true);
  const store = await backOfficeStore(config);
  stores.push(store);
  return { user, config, store };
}
const actorOf = async (device: Device) => (await backOfficeAccess(device.config, true)).actor;
const holds = (device: Device) => device.store.db.all("SELECT data FROM bo_records WHERE scope=? ORDER BY id", [scope])
  .map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))));
/** One sync of a desktop, and what it sent. */
async function sync(device: Device) {
  cancelScheduledBackOfficeSync(device.config);
  const from = sent.length;
  await syncBackOffice(device.config);
  return sent.slice(from).filter(request => request.user === device.user);
}
let model: BackOfficeModel;
const steps: string[] = [];
/**
 * Every desktop syncs (sending what waits), then once more, and then holds what a fresh read gives
 * its user, field for field; no change waits. The requests of both rounds, per user.
 */
async function check(step: string, devices: Device[]) {
  steps.push(step);
  const requests = new Map<string, Sent[]>();
  for (const each of devices) requests.set(each.user, await sync(each));
  for (const each of devices) {
    requests.get(each.user)?.push(...await sync(each));
    const fresh = await served(each.user);
    model = BackOfficeModelSchema.parse(fresh.model);
    const sort = (records: BackOfficeRecord[]) => [...records].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(sort(holds(each)), sort(fresh.records.map(record => BackOfficeRecordSchema.parse(record))),
      `${step}: ${each.user}'s computer (${JSON.stringify({ state: each.store.syncState(scope), rebase: each.store.rebaseState(scope), sent: requests.get(each.user)?.slice(-2) }).slice(0, 4000)})`);
    assert.equal(each.store.pending(scope, 0).length, 0, `${step}: ${each.user} has nothing waiting (${JSON.stringify(each.store.pending(scope, 0)).slice(0, 1500)})`);
    assert.equal(each.store.syncState(scope).error, null, `${step}: ${each.user} synced without an error`);
  }
  return requests;
}
const empty = (request: Sent) => !request.records && !request.removed.length && !request.resets.length;
const only = (requests: Sent[] | undefined) => {
  assert.ok(requests?.length, "a request was sent");
  return requests;
};

async function run() {
  const { admin, member, third } = settings;
  const [ada, max, tim] = [await device(admin), await device(member), await device(third)];
  const all = [ada, max, tim];
  older.add(third);
  model = BackOfficeModelSchema.parse((await served(member)).model);

  // A firm type naming a matter, and a project with every new matter.
  const memos = { id: "memos", label: "Memo", plural: "Memos", description: "", icon: "database", protected: false, archived: false,
    fields: [{ id: "name", label: "Name", type: "text", protected: false, required: true, multiple: false, options: [], visibility: "normal" },
      { id: "matter", label: "Matter", type: "relation", target: "matters", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] };
  await send(admin, [{ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision,
    data: { ...model, objects: [...model.objects.map(object => object.id === "matters" ? { ...object, createProjects: true } : object), memos] } }]);
  // Clients the whole firm reads: more than one page.
  for (let index = 0; index < 600; index += 100)
    await send(member, Array.from({ length: 100 }, (_, offset) => create(member, model, "clients", { name: `Mandant ${index + offset}` })));
  let requests = await check("first sync", all);
  // On protocol 1: the third's firm refused protocol 2, and it got the same by protocol 1.
  assert.deepEqual(only(requests.get(third)).map(request => [request.protocol, request.status]).slice(0, 2), [[2, 400], [1, 200]]);
  for (const user of [admin, member]) assert.ok(only(requests.get(user)).every(request => request.protocol === 2 && request.status === 200));
  // It remembers: no protocol 2 request now.
  assert.ok((await sync(tim)).every(request => request.protocol === 1));

  // A client everyone reads; a matter of the member and the third (with its project, made by the firm) and a memo on it.
  type Sharing = NonNullable<BackOfficeRecord["sharing"]>;
  const share = (...entries: Sharing["entries"]): Sharing => ({ entries, follows: false });
  const team = (role: "view" | "edit") => share({ kind: "user", id: third, role });
  const [client] = (await send(member, [create(member, model, "clients", { name: "Mandantin" })])).records.filter(record => record.values.name === "Mandantin");
  const matterChange = create(member, model, "matters", { name: "Akte", clients: [client.id] }, { access: "members", sharing: team("edit") });
  const memoChange = create(member, model, "memos", { name: "Vermerk", matter: matterChange.data.id });
  await send(member, [matterChange, memoChange]);
  const matterId = matterChange.data.id, memoId = memoChange.data.id, project = matterProjectId(matterId);
  await check("a matter with its project and a memo", all);
  for (const id of [matterId, memoId, project]) assert.ok(tim.store.raw(scope, id), `the third holds ${id}`);
  assert.equal(ada.store.raw(scope, matterId), null);

  // The third (protocol 1) edits the memo: it reaches the firm once.
  const memo = tim.store.raw(scope, memoId);
  assert.ok(memo);
  tim.store.saveRecord(scope, await actorOf(tim), { id: memoId, objectId: "memos", revision: memo.revision, values: { name: "Vermerk (Tim)" } });
  await check("an edit by protocol 1", all);
  assert.equal(max.store.raw(scope, memoId)?.revision, memo.revision + 1);

  // Restricted to its owner and opened again, on protocol 1.
  const current = (id: string) => {
    const found = max.store.raw(scope, id);
    assert.ok(found, `the member holds ${id}`);
    return found;
  };
  await send(member, [edit(model, current(matterId), { sharing: { entries: [], follows: false } }, ["sharing"])]);
  await check("restricted (protocol 1)", all);
  assert.equal(tim.store.raw(scope, memoId), null);
  await send(member, [edit(model, current(matterId), { sharing: team("view") }, ["sharing"])]);
  await check("opened again (protocol 1)", all);

  // The firm offers protocol 2 again; a day later the third asks for it, with an edit waiting: from 1 to 2.
  older.delete(third);
  const clock = Date.now;
  Date.now = () => clock() + 25 * 60 * 60_000;
  const held = tim.store.raw(scope, client.id);
  assert.ok(held);
  tim.store.saveRecord(scope, await actorOf(tim), { id: client.id, objectId: "clients", revision: held.revision, values: { name: "Mandantin (Tim)" } });
  const before = holds(tim).length;
  requests = await check("from protocol 1 to 2", all);
  const moved = only(requests.get(third));
  assert.deepEqual([moved[0].protocol, moved[0].held, moved[0].changes, moved[0].status], [2, 0, 1, 200]);
  assert.ok(moved.every(request => request.protocol === 2));
  assert.equal(holds(tim).length, before);
  assert.equal(max.store.raw(scope, client.id)?.revision, held.revision + 1);

  // One matter's sharing changes between the member and the third: the admin asks and gets nothing;
  // nobody reads the directory again.
  await send(member, [edit(model, current(matterId), { sharing: team("edit") }, ["sharing"])]);
  requests = await check("a role on one matter", all);
  for (const [user, list] of requests) assert.ok(only(list).every(request => request.protocol === 2 && request.held > 0 && !request.full), `${user} read nothing whole`);
  assert.ok(only(requests.get(admin)).every(empty));
  assert.ok(only(requests.get(third)).reduce((sum, request) => sum + request.records, 0) <= 2);
  // Taken off it: the third loses the matter, its memo and its project's container, and gets nothing else.
  await send(member, [edit(model, current(matterId), { sharing: { entries: [], follows: false } }, ["sharing"])]);
  requests = await check("taken off one matter", all);
  for (const [user, list] of requests) assert.ok(only(list).every(request => request.protocol === 2 && request.held > 0 && !request.full), `${user} read nothing whole`);
  assert.ok(only(requests.get(admin)).every(empty));
  assert.deepEqual(only(requests.get(third)).flatMap(request => request.removed).sort(), [matterId, memoId].sort());
  assert.equal(only(requests.get(third)).reduce((sum, request) => sum + request.records, 0), 0);
  assert.equal(tim.store.raw(scope, project), null);
  // Given back to view: its project's container is read from the start.
  await send(member, [edit(model, current(matterId), { sharing: team("view") }, ["sharing"])]);
  requests = await check("given back", all);
  assert.deepEqual(only(requests.get(third)).flatMap(request => request.resets), [`project:${project}`]);
  // People with roles: the admin may view it too.
  await send(member, [edit(model, current(matterId), { sharing: share({ kind: "user", id: third, role: "edit" }, { kind: "user", id: admin, role: "view" }) }, ["sharing"])]);
  await check("the admin may view", all);
  assert.ok(ada.store.raw(scope, project));

  // A project record of the member's own, following nothing; following its matter, and linked to another.
  const ownChange = create(member, model, "projects", { name: "Eigen", matters: [matterId] }, { access: "members", sharing: { entries: [], follows: false } });
  await send(member, [ownChange]);
  const own = ownChange.data.id;
  await check("a private project", all);
  assert.equal(tim.store.raw(scope, own), null);
  await send(member, [edit(model, current(own), { sharing: { entries: [], follows: true } }, ["sharing"])]);
  await check("it follows its matter", all);
  assert.ok(tim.store.raw(scope, own));
  const openChange = create(member, model, "matters", { name: "Offen" });
  await send(member, [openChange]);
  await send(member, [edit(model, current(own), { values: { matters: [openChange.data.id] } })]);
  await check("linked to another matter instead", all);
  await send(member, [edit(model, current(own), { values: { matters: [] } })]);
  await check("linked to none", all);
  assert.equal(ada.store.raw(scope, own), null);
  await send(member, [edit(model, current(own), { sharing: { entries: [], follows: false } }, ["sharing"])]);
  await check("following off", all);

  // The project at the firm, opened by the third; its members changed through the project routes.
  await firm(third, "POST", "/api/projects", { id: project, name: "Akte", scope: { documents: false, notes: true, tasks: true, recordings: false, metadata: true }, access: "members", memberIds: [], layout: 2 });
  await check("the project opened", all);
  await send(member, [edit(model, current(matterId), { sharing: team("edit") }, ["sharing"])]);
  await check("the admin may not view the matter", all);
  assert.equal(ada.store.raw(scope, project), null);
  await firm(member, "PATCH", `/api/projects/${project}`, { members: [{ userId: admin, role: "viewer" }] });
  await check("the admin a project member", all);
  assert.ok(ada.store.raw(scope, project));
  await firm(member, "PATCH", `/api/projects/${project}`, { members: [] });
  await check("no longer", all);
  assert.equal(ada.store.raw(scope, project), null);

  // Clients follow the matters naming them, applied to the existing ones: the admin loses all but none.
  const rule = { newRecords: "linked", follow: { objectId: "matters", fieldId: "clients" } };
  await send(admin, [{ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision,
    data: { ...model, objects: model.objects.map(object => object.id === "clients" ? { ...object, accessRule: rule } : object) } }]);
  await check("a rule for clients", all);
  await firm(admin, "POST", "/api/back-office/access-rule", { objectId: "clients", rule, apply: true });
  requests = await check("applied to existing", all);
  assert.ok(only(requests.get(admin)).flatMap(request => request.removed).length >= 600);
  assert.ok(only(requests.get(admin)).every(request => !request.full));
  assert.ok(tim.store.raw(scope, client.id));

  // Archived on the member's computer; a new field reads the core again; a new matter brings its project.
  const kept = current(memoId);
  max.store.saveRecord(scope, await actorOf(max), { id: memoId, objectId: "memos", revision: kept.revision, values: {}, archived: true });
  await check("archived", all);
  assert.ok(max.store.raw(scope, memoId)?.archivedAt);
  const court = { id: "court", label: "Court", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" };
  await send(admin, [{ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision,
    data: { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, fields: [...object.fields, court] } : object) } }]);
  requests = await check("a model change", all);
  for (const [user, list] of requests) assert.ok(only(list).some(request => request.resets.includes("core")), `${user} reads the core again`);
  const nextChange = create(member, model, "matters", { name: "Neu", court: "LG Berlin" }, { access: "members", sharing: team("edit") });
  await send(member, [nextChange]);
  await check("an automatic project", all);
  assert.ok(tim.store.raw(scope, matterProjectId(nextChange.data.id)));

  // A desktop on protocol 1 beside those on 2: the third again on an older firm, a member writes.
  older.add(third);
  Date.now = () => clock() + 50 * 60 * 60_000;
  const named = tim.store.raw(scope, nextChange.data.id);
  assert.ok(named);
  max.store.saveRecord(scope, await actorOf(max), { id: named.id, objectId: "matters", revision: named.revision, values: { name: "Neu (Max)" } });
  // The third's edit goes with the request the firm refuses, then by protocol 1: once.
  const mine = tim.store.raw(scope, client.id);
  assert.ok(mine);
  tim.store.saveRecord(scope, await actorOf(tim), { id: client.id, objectId: "clients", revision: mine.revision, values: { name: "Mandantin (wieder Tim)" } });
  requests = await check("protocol 1 beside 2", all);
  assert.deepEqual(only(requests.get(third)).slice(0, 2).map(request => [request.protocol, request.changes, request.status]), [[2, 1, 400], [1, 1, 200]]);
  assert.equal(tim.store.raw(scope, named.id)?.values.name, "Neu (Max)");
  // Its project, unopened, took the matter's new name at the firm.
  assert.equal(tim.store.raw(scope, matterProjectId(named.id))?.values.name, "Neu (Max)");
  assert.equal(max.store.raw(scope, client.id)?.revision, mine.revision + 1);
  older.delete(third);
  Date.now = () => clock() + 75 * 60 * 60_000;
  await check("and back to 2", all);
  // The matter archived and restored on the member's computer: its project goes and comes back with it, at the firm.
  const automatic = matterProjectId(named.id);
  const matterNow = () => current(named.id);
  max.store.saveRecord(scope, await actorOf(max), { id: named.id, objectId: "matters", revision: matterNow().revision, values: {}, archived: true });
  await check("archived with its matter", all);
  assert.ok(tim.store.raw(scope, automatic)?.archivedAt);
  max.store.saveRecord(scope, await actorOf(max), { id: named.id, objectId: "matters", revision: matterNow().revision, values: {}, archived: false });
  await check("restored with its matter", all);
  assert.equal(tim.store.raw(scope, automatic)?.archivedAt, null);
  // Renamed by hand on the third's computer: the matter's next name stays the matter's.
  const renamed = tim.store.raw(scope, automatic);
  assert.ok(renamed);
  tim.store.saveRecord(scope, await actorOf(tim), { id: automatic, objectId: "projects", revision: renamed.revision, values: { name: "Neu (Tim)" } });
  await check("its project renamed by hand", all);
  max.store.saveRecord(scope, await actorOf(max), { id: named.id, objectId: "matters", revision: matterNow().revision, values: { name: "Neu (wieder Max)" } });
  await check("the matter renamed again", all);
  assert.equal(max.store.raw(scope, automatic)?.values.name, "Neu (Tim)");

  // The firm set back to an earlier state, and then a new, empty copy of its data: the desktops keep
  // everything (records made since, a newer model, a waiting change) and put it back, each once.
  const valuesOf = (records: BackOfficeRecord[]) => new Map(records.map(record => [record.id, JSON.stringify([record.objectId, record.values, record.archivedAt])]));
  const settle = async () => {
    // Each desktop until nothing waits (100 changes a request), owners first: the firm makes whoever
    // puts a record back its owner, so a colleague's computer going first would take it over.
    for (let round = 0; round < 3; round++)
      for (const each of all)
        for (let tries = 0; tries < 20 && (tries < 1 || each.store.pending(scope, 0).length || each.store.rebaseState(scope)); tries++) await sync(each);
  };
  const putBack = async (step: string, waiting: { id: string; name: string }, since: string[] = []) => {
    const kept = current(waiting.id);
    const before = new Map(all.map(each => [each.user, valuesOf(holds(each))]));
    max.store.saveRecord(scope, await actorOf(max), { id: kept.id, objectId: kept.objectId, revision: kept.revision, values: { name: waiting.name } });
    await settle();
    requests = await check(step, all);
    for (const each of all) {
      const now = valuesOf(holds(each)), had = before.get(each.user);
      assert.ok(had);
      for (const [id, values] of had) if (id !== waiting.id) assert.equal(now.get(id), values, `${step}: ${each.user} keeps ${id}`);
      assert.deepEqual([...now.keys()].sort(), [...had.keys(), ...since].sort(), `${step}: ${each.user} holds the same records and those written since, none twice`);
      assert.equal(each.store.rebaseState(scope), null, `${step}: ${each.user} has put everything back`);
    }
    assert.equal(max.store.raw(scope, waiting.id)?.values.name, waiting.name);
    assert.ok(model.objects.find(object => object.id === "matters")?.fields.some(field => field.id === "since"), `${step}: the newer model is back`);
  };
  await network(`${settings.url}/__fixture/snapshot`, { method: "POST" });
  const sinceField = { id: "since", label: "Since", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" };
  await send(admin, [{ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision,
    data: { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, fields: [...object.fields, sinceField] } : object) } }]);
  model = BackOfficeModelSchema.parse((await served(admin)).model);
  const lateClient = create(member, model, "clients", { name: "Nach der Sicherung" }), lateMatter = create(admin, model, "matters", { name: "Spät", since: "2026" }, { access: "members", sharing: team("edit") });
  await send(member, [lateClient]);
  await send(admin, [lateMatter]);
  await send(member, [edit(model, current(client.id), { values: { name: "Mandantin (nach der Sicherung)" } })]);
  await check("written after the backup", all);
  assert.ok(tim.store.raw(scope, lateMatter.data.id));
  // Restored to the backup; the third meets it by protocol 1, the others by 2.
  older.add(third);
  Date.now = () => clock() + 100 * 60 * 60_000;
  await network(`${settings.url}/__fixture/restore`, { method: "POST" });
  assert.equal((await served(admin)).records.some(record => record.id === lateMatter.data.id), false);
  // Written to since, past the cursor the desktops had: only the signed history tells it is another copy.
  const since: string[] = [], restored = BackOfficeModelSchema.parse((await served(member)).model);
  for (let round = 0; round < 2; round++) {
    const batch = Array.from({ length: 100 }, (_, index) => create(member, restored, "memos", { name: `Seit der Sicherung ${round * 100 + index}` }));
    await send(member, batch);
    since.push(...batch.map(change => change.data.id));
  }
  for (const each of all) assert.ok((await served(admin)).cursor > each.store.syncState(scope).cursor, "the firm's cursor is past each desktop's");
  await putBack("the firm restored to a backup", { id: matterId, name: "Akte (gewartet)" }, since);
  for (const [user, id] of [[member, lateClient.data.id], [admin, lateMatter.data.id]]) assert.ok((await served(user)).records.some(record => record.id === id), `the firm has ${id} again`);
  const behind = (user: string) => sent.some(request => request.user === user && request.behind);
  assert.ok(behind(admin) && behind(member), "both protocol 2 desktops were told the firm is behind");
  // A new, empty copy of the firm's data; the third, last on protocol 1, meets it by protocol 2 first.
  older.delete(third);
  Date.now = () => clock() + 125 * 60 * 60_000;
  sent.length = 0;
  await network(`${settings.url}/__fixture/empty`, { method: "POST" });
  assert.equal((await served(member)).records.length, 0);
  await putBack("a new, empty copy of the firm's data", { id: client.id, name: "Mandantin (leere Kopie)" });
  assert.ok(behind(admin) && behind(member) && behind(third));
  // A model change reads the core again, and is no rebase.
  sent.length = 0;
  await send(admin, [{ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision,
    data: { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, fields: [...object.fields, { ...sinceField, id: "until", label: "Until" }] } : object) } }]);
  requests = await check("a model change after the copy", all);
  for (const each of all) assert.ok(only(requests.get(each.user)).some(request => request.resets.includes("core")) && !behind(each.user) && !each.store.rebaseState(scope));

  // Many project containers (a matter import with automatic projects): every request stays
  // within the firm's 2 MiB, a sync with nothing new is one request.
  for (let index = 0; index < settings.projects; index += 100)
    await send(member, Array.from({ length: Math.min(100, settings.projects - index) }, (_, offset) => create(member, model, "matters", { name: `Import ${index + offset}` })));
  requests = await check("many projects", all);
  for (const each of all) {
    assert.ok((each.store.heldContainers(scope, await actorOf(each))?.flatMap(group => group.containers).length ?? 0) > settings.projects);
    assert.ok(only(requests.get(each.user)).every(request => request.bytes < 2 * 1024 * 1024));
    assert.equal((await sync(each)).length, 1);
  }
  const largest = Math.max(...sent.map(request => request.bytes));
  // About 45 bytes a container held.
  assert.ok(largest > settings.projects * 30, "the containers held go with every request");

  // Pokes: containers this computer does not hold ask nothing; the core it holds does.
  // Where a request is expected, wait for it up to 30 s; where none is, 1.6 s shows none is sent.
  const quiet = async (device: Device, containers: string[], asks = false) => {
    const from = sent.length, count = () => sent.slice(from).filter(request => request.user === device.user).length;
    await pokeBackOffice(device.config, containers);
    await new Promise(resolve => setTimeout(resolve, 1600));
    for (let tries = 0; asks && tries < 300 && count() === 0; tries++) await new Promise(resolve => setTimeout(resolve, 100));
    return count();
  };
  const digest = (container: string) => createHash("sha256").update(container).digest("hex").slice(0, 16);
  assert.equal(await quiet(ada, [digest(`project:${randomUUID()}`), digest(`project:${project}`)]), 0);
  assert.ok(await quiet(tim, [digest(`project:${project}`)], true) > 0, "a container the third holds asks");
  assert.ok(await quiet(ada, ["core"], true) > 0, "the core asks");
  console.log("BACK_OFFICE_CONTAINERS_OK", JSON.stringify({ steps: steps.length, requests: sent.length, largest }));
}

try {
  await run();
} finally {
  for (const config of configs) {
    cancelScheduledBackOfficeSync(config);
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
  }
  for (const store of stores) store.close();
  await rm(root, { recursive: true, force: true });
}
