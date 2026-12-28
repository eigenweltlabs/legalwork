import { assignLocalRecords, firstSyncStatus, firstSyncBatch, connectFirstSyncProjects, editLocalCopy, createLocalRelated, pendingLocalRows, stageFirstSync } from "./first-sync.js";
import { applyConfirmedProjectLinks, changeLocalProjectLink, localProjectLinks, ownedLocalProjects } from "./local-project-links.js";
import { FolderDirectory } from "./folder-directory.js";
import { provision } from "./folder-provision.js";
import { pendingFolderDirectory, RecordFolders } from "../file-storage/record-folders.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ServerConfig } from "../types.js";
import { openSqlite, runtimeDbPath } from "../runtime-db.js";
import { readEigenweltConnection, writeEigenweltConnection, writeEigenweltConnectionIfCurrent, closeEigenweltConnectionForTests, claimEigenweltRefreshRequest } from "../eigenwelt-connection-store.js";
import { scheduleOrgPolicySync, resetOrgPolicyRuntimeForTests } from "../org-policy.js";
import { BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSnapshot } from "./schema.js";
import { BackOfficeStore, backOfficeStore, closeBackOfficeStoreForTests } from "./store.js";
import { backOfficeAccess } from "./access.js";
import { backOfficePlatform, cancelScheduledBackOfficeSync, signOutBackOffice, syncBackOffice } from "./sync.js";
import { backOfficePrincipalKey } from "./principal.js";
import { platformBackOfficeHistory } from "./history.js";
import { timeMemberContact } from "./time-members.js";
import { timeMemberContactId } from "./time-member-identity.js";
import { readProjectDetails, updateProjectDetails } from "../project-store.js";
import { everyRecord } from "./record-query.test-support.js";

const fixtures: { root: string; config: ServerConfig }[] = [];
const fetchSpies: ReturnType<typeof spyOn<typeof globalThis, "fetch">>[] = [];
const originalURL = process.env.EIGENWELT_PLATFORM_URL;
afterEach(async () => {
  for (const spy of fetchSpies.splice(0)) spy.mockRestore();
  for (const { root, config } of fixtures.splice(0)) {
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
    await closeBackOfficeStoreForTests(config);
    await rm(root, { recursive: true, force: true });
  }
  if (originalURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
  else process.env.EIGENWELT_PLATFORM_URL = originalURL;
});

/** The firm took the create of record `id`: what a sync round's receipt does. */
function reachFirm(store: BackOfficeStore, actor: BackOfficeActor, id: string) {
  store.acknowledgeUploads("firm", actor, store.pending("firm", 100, actor)
    .filter(entry => entry.change.kind === "record" && BackOfficeRecordSchema.parse(entry.change.data).id === id).map(entry => entry.change.id));
}

async function fixture(platformURL = "http://127.0.0.1:55499") {
  const root = await mkdtemp(join(tmpdir(), "legalwork-bo-accounts-"));
  const config = backOfficeTestConfig(root, { hostToken: "fixture-host" });
  fixtures.push({ root, config });
  if (runtimeDbPath(config) !== join(root, "runtime.sqlite"))
    throw new Error("Account fixtures must use their temporary runtime database, never an environment override.");
  process.env.EIGENWELT_PLATFORM_URL = platformURL;
  const snapshot = (records: BackOfficeRecord[] = [], accepted: string[] = []): BackOfficeSnapshot => ({ protocol: 1, model: defaultBackOfficeModel(), records, accepted, conflicts: [], views: [], cursor: 1 });
  const backend: { enabled: boolean; revision: number; finance: string[]; respond: ((init?: RequestInit) => Promise<Response>) | null } = { enabled: true, revision: 1, finance: ["alice"], respond: null };
  const requests: { url: string; authorization: string | null }[] = [];
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    if (url.endsWith("/api/desktop/policy")) return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Fixture firm", revision: backend.revision, role: "member", updatedAt: null, entries: { "backOffice.sync": { mode: "enforced", value: { enabled: backend.enabled, modelEditors: ["alice"], directoryEditors: ["alice", "bob"], billingMembers: backend.finance } } } });
    if (url.endsWith("/api/desktop/policy/secrets")) return Response.json({ schemaVersion: 1, revision: backend.revision, secrets: {} });
    // A firm from before protocol 2 (container-sync.test.ts has one with it).
    if (url.endsWith("/api/back-office") && String(init?.body).includes('"protocol":2')) return Response.json({ code: "invalid_request", message: "Check the directory operation and model revision." }, { status: 400 });
    if (backend.respond && url.includes("/api/back-office")) return backend.respond(init);
    if (url.endsWith("/api/back-office")) return Response.json(snapshot());
    return new Response(null, { status: 404 });
  }, { preconnect: globalThis.fetch.preconnect }));
  fetchSpies.push(network);
  const signIn = (userId: string, url = platformURL) => writeEigenweltConnection(config, { platformURL: url, platformToken: `token-${userId}`, refreshToken: `refresh-${userId}`, refreshRequestId: null, accessTokenExpiresAt: Date.now() + 3_600_000, account: { userId, orgId: "firm", orgName: "Fixture firm", orgRole: userId === "alice" ? "org:admin" : "org:member", userName: userId, userEmail: null } });
  await signIn("alice");
  await scheduleOrgPolicySync(config, { force: true });
  const access = await backOfficeAccess(config, true);
  const store = await backOfficeStore(config);
  store.setSync("firm", true);
  const original = store.saveRecord("firm", access.actor, { objectId: "companies", revision: 0, values: { name: "Copied confidential client", vatId: "Private financial value" } });
  store.receive("firm", snapshot([original], [store.pending("firm", 100, access.actor)[0].change.id]), access.actor);
  const oldHead = store.journal.storage.heads().at(-1)!;
  return { config, root, store, alice: access.actor, original, snapshot, signIn, backend, requests, oldHead, platformURL };
}

test("a shared-to-regional route upgrade preserves the replica, queued drafts and their author", async () => {
  const { store, config, alice, original, requests } = await fixture("https://platform.eigenweltlabs.com");
  store.saveRecord("firm", alice, { id: original.id, objectId: original.objectId, revision: original.revision, values: { email: "pending@example.test" } });
  const pending = store.pending("firm", 100, alice);
  const requestId = await claimEigenweltRefreshRequest(config, "refresh-alice");
  if (!requestId) throw new Error("Missing fixture refresh request");
  expect(await writeEigenweltConnectionIfCurrent(config, {
    regionalPlatformURL: "https://eu.platform.eigenweltlabs.com", platformToken: "regional-token", refreshToken: "regional-refresh",
  }, { refreshToken: "refresh-alice", refreshRequestId: requestId })).toBe(true);
  const returning = (await backOfficeAccess(config, true)).actor;
  expect(returning.principalKey).toBe(alice.principalKey);
  expect(returning.replicaId).toBe(alice.replicaId);
  expect(store.pending("firm", 100, returning)).toEqual(pending);
  expect(store.raw("firm", original.id)?.values.email).toBe("pending@example.test");
  await backOfficePlatform(config, [], returning.principalKey);
  expect(requests.at(-1)?.url).toBe("https://eu.platform.eigenweltlabs.com/api/back-office");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("receiving a snapshot while an authored field is queued does not retire the picker's replica", async () => {
  const { store, alice, original, snapshot } = await fixture();
  store.saveRecord("firm", alice, { id: original.id, objectId: original.objectId, revision: original.revision, values: { email: "office@example.test" } });
  if (!alice.replicaId) throw new Error("Missing test replica");
  expect(store.receive("firm", snapshot([original]), alice)).toBe(alice.replicaId);
  expect(store.raw("firm", original.id)?.values.email).toBe("office@example.test");
  expect(store.receive("firm", snapshot([]), alice)).not.toBe(alice.replicaId);
  expect(store.raw("firm", original.id)).toBeNull();
});

test("account switch erases the old readable cache and keeps remaining proposals scoped to their author", async () => {
  const { store, config, alice, original, signIn, oldHead } = await fixture();
  store.saveRecord("firm", alice, { id: original.id, objectId: original.objectId, revision: original.revision, values: { email: "alice-authored@example.test" } });
  const operation = store.pending("firm", 100, alice)[0].change.id;
  await signIn("bob");
  expect(store.raw("firm", original.id)).toBeNull();
  expect(store.journal.storage.key(oldHead.streamId)).toBeNull();
  const bob = (await backOfficeAccess(config, true)).actor;
  expect(store.pending("firm", 100, bob)).toEqual([]);
  expect(store.syncState("firm", bob).pending).toBe(0);
  expect(() => store.queuedRecordIntent("firm", operation, bob)).toThrow("unavailable");
  expect(() => store.discardQueued("firm", operation, bob)).toThrow("unavailable");
  expect(() => store.saveRecord("firm", alice, { objectId: "people", revision: 0, values: { name: "Wrong account" } })).toThrow("connected account changed");
  const retained = store.pending("firm")[0];
  expect(BackOfficeRecordSchema.parse(retained.change.data).values).toEqual({ email: "alice-authored@example.test" });
  expect(JSON.stringify(retained)).not.toContain("Copied confidential client");
  expect(JSON.stringify(retained)).not.toContain("Private financial value");
  await signIn("alice");
  const returning = (await backOfficeAccess(config, true)).actor;
  expect(store.pending("firm", 100, returning)).toHaveLength(1);
  expect(store.queuedRecordIntent("firm", operation, returning).record.values.email).toBe("alice-authored@example.test");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a queued team change names the app or agent it was made through, so the firm's history can", async () => {
  const { store, alice } = await fixture();
  const viaApp = store.saveRecord("firm", { ...alice, agentId: "app:deadline-tracker" }, { objectId: "people", revision: 0, values: { name: "Through an app" } });
  const own = store.saveRecord("firm", alice, { objectId: "people", revision: 0, values: { name: "Typed by the member" } });
  const queued = (id: string) => store.pending("firm", 100, alice).find(entry => BackOfficeRecordSchema.safeParse(entry.change.data).data?.id === id)?.change;
  expect(queued(viaApp.id)).toMatchObject({ agentId: "app:deadline-tracker", authorKey: alice.principalKey });
  expect(queued(own.id)).not.toHaveProperty("agentId");
});

test("sign-out prunes managed data without requiring another sync or touching local records", async () => {
  const { store, config, oldHead, original } = await fixture();
  store.saveRecord("local", { userId: "local", model: true, edit: true, finance: true }, { objectId: "people", revision: 0, values: { name: "Local work" } });
  await writeEigenweltConnection(config, { account: null, platformToken: null, refreshToken: null, platformURL: null });
  expect(store.raw("firm", original.id)).toBeNull();
  expect(store.journal.storage.key(oldHead.streamId)).toBeNull();
  expect((await backOfficeAccess(config)).scope).toBe("local");
  expect(everyRecord(store, "local", { userId: "local", model: true, edit: true, finance: true })[0].values.name).toBe("Local work");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("sign-out uploads directory edits without paging or applying incoming records", async () => {
  const { store, config, alice, original, backend, snapshot } = await fixture();
  store.saveRecord("firm", alice, { objectId: "people", revision: 0, values: { name: "Local draft" } });
  const operation = store.pending("firm", 100, alice)[0].change.id;
  let calls = 0;
  backend.respond = async init => {
    calls++;
    const body = JSON.parse(String(init?.body));
    expect(body.changes.map((change: { id: string }) => change.id)).toEqual([operation]);
    return Response.json({ ...snapshot([], [operation]), page: { access: "a".repeat(64), reset: false, next: crypto.randomUUID(), latest: 10 } });
  };
  expect(await signOutBackOffice(config, { force: false, apply: false })).toBe(0);
  expect(calls).toBe(1);
  expect(store.raw("firm", original.id)).not.toBeNull();
  expect(store.accountPendingCount("firm", alice)).toBe(0);
  expect(await signOutBackOffice(config, { force: true, apply: true, skipSync: true })).toBe(0);
  expect(calls).toBe(1);
  expect(store.raw("firm", original.id)).toBeNull();
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("ordinary token refresh and a stale conditional refresh cannot erase another account's current cache", async () => {
  const { store, config, signIn, original, oldHead } = await fixture();
  await writeEigenweltConnection(config, { platformToken: "renewed-alice", accessTokenExpiresAt: Date.now() + 3_600_000 });
  expect(store.raw("firm", original.id)).not.toBeNull();
  expect(store.journal.storage.key(oldHead.streamId)).not.toBeNull();
  const staleRequestId = await claimEigenweltRefreshRequest(config, "refresh-alice");
  expect(staleRequestId).not.toBeNull();
  await signIn("bob");
  const bob = (await backOfficeAccess(config, true)).actor;
  const current = store.saveRecord("firm", bob, { objectId: "people", revision: 0, values: { name: "Bob current" } });
  const heads = store.journal.storage.heads();
  if (!staleRequestId) throw new Error("Fixture failed to claim its refresh request");
  const changed = await writeEigenweltConnectionIfCurrent(config, { account: null, platformToken: null }, { refreshToken: "refresh-alice", refreshRequestId: staleRequestId });
  expect(changed).toBe(false);
  expect(store.raw("firm", current.id)?.values.name).toBe("Bob current");
  expect(store.journal.storage.heads()).toEqual(heads);
});

test("a known policy denial cleans the cache on access while local use remains available", async () => {
  const { store, config, backend, oldHead, original } = await fixture();
  backend.enabled = false; backend.revision++;
  await scheduleOrgPolicySync(config, { force: true });
  expect(store.raw("firm", original.id)).toBeNull();
  expect(store.journal.storage.key(oldHead.streamId)).toBeNull();
  await expect(backOfficeAccess(config, true)).rejects.toMatchObject({ code: "back_office_sync_disabled" });
  expect(store.raw("firm", original.id)).toBeNull();
  expect(store.journal.storage.key(oldHead.streamId)).toBeNull();
  expect((await backOfficeAccess(config)).scope).toBe("local");
});

test("an actor captured before a policy change cannot commit with its old cached finance rights", async () => {
  const { store, config, alice, original, backend } = await fixture();
  backend.finance = []; backend.revision++;
  await scheduleOrgPolicySync(config, { force: true });
  expect(() => store.saveRecord("firm", alice, { id: original.id, objectId: original.objectId, revision: original.revision, values: { vatId: "Rejected stale edit" } })).toThrow(expect.objectContaining({ code: expect.stringMatching(/^back_office_(replica|permissions)_changed$/) }));
  expect(store.raw("firm", original.id)?.values.vatId).toBeUndefined();
  expect(store.accountPendingCount("firm", (await backOfficeAccess(config, true)).actor)).toBe(0);
  expect(await signOutBackOffice(config, { force: true, apply: true })).toBe(0);
  expect(store.raw("firm", original.id)).toBeNull();
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("startup applies a committed policy denial after an interrupted cleanup without waiting for a UI request", async () => {
  const { store, config, original, oldHead } = await fixture();
  const external = await openSqlite(runtimeDbPath(config));
  try {
    external.run("UPDATE org_policy SET snapshot_json=json_set(snapshot_json,'$.entries.\"backOffice.sync\".value.enabled',json('false')) WHERE id='current'");
  } finally { external.close(); }
  const restarted = new BackOfficeStore(await openSqlite(runtimeDbPath(config)), store.journal.storage);
  try {
    expect(restarted.raw("firm", original.id)).toBeNull();
    expect(restarted.journal.storage.key(oldHead.streamId)).toBeNull();
    expect(restarted.checkIntegrity().locallyVerified).toBe(true);
  } finally { restarted.close(); }
});

test("broken Back Office history blocks Back Office without preventing the app's account and policy updates", async () => {
  const { store, config, backend, signIn } = await fixture();
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    store.db.exec("CREATE TABLE unrelated_app_data(id TEXT PRIMARY KEY,value TEXT); INSERT INTO unrelated_app_data VALUES('ordinary','before')");
    const heads = store.journal.storage.heads();
    store.db.run("UPDATE unrelated_app_data SET value='after'");
    expect(store.checkIntegrity().locallyVerified).toBe(true);
    expect(store.journal.storage.heads()).toEqual(heads);
    store.db.exec("DROP TRIGGER bo_records_journal_guard_UPDATE");
    expect(await signOutBackOffice(config, { force: true, apply: true })).toBe(0);
    await signIn("bob");
    expect((await readEigenweltConnection(config)).account?.userId).toBe("bob");
    backend.enabled = false; backend.revision++;
    await scheduleOrgPolicySync(config, { force: true });
    store.db.run("UPDATE unrelated_app_data SET value='still works'");
    expect(store.db.get("SELECT value FROM unrelated_app_data")?.value).toBe("still works");
    expect(() => store.checkIntegrity()).toThrow("security triggers");
    expect(warning).toHaveBeenCalled();
  } finally { warning.mockRestore(); }
});

test("a late sync response from the previous principal cannot restore records or consume the new user's drafts", async () => {
  const { store, config, alice, original, backend, signIn, snapshot } = await fixture();
  store.saveRecord("firm", alice, { objectId: "people", revision: 0, values: { name: "Alice private draft" } });
  const operation = store.pending("firm", 100, alice)[0].change.id;
  let bobRecord: BackOfficeRecord | null = null;
  let bob: BackOfficeActor | null = null;
  backend.respond = async () => {
    backend.respond = null;
    await signIn("bob");
    bob = (await backOfficeAccess(config, true)).actor;
    bobRecord = store.saveRecord("firm", bob, { objectId: "people", revision: 0, values: { name: "Bob draft" } });
    return Response.json(snapshot([original], [operation]));
  };
  await syncBackOffice(config);
  expect(bobRecord).not.toBeNull();
  expect(store.raw("firm", original.id)).toBeNull();
  const pending = store.pending("firm");
  expect(pending).toHaveLength(2);
  expect(pending.some(entry => entry.change.id === operation)).toBe(true);
  const current = await backOfficeAccess(config, true);
  expect(store.pending("firm", 100, current.actor)).toHaveLength(1);
  expect(everyRecord(store, "firm", current.actor)[0].values.name).toBe("Bob draft");
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a captured principal cannot post changes after a platform or account switch", async () => {
  const { config, alice, signIn, requests, platformURL } = await fixture();
  expect(alice.principalKey).toBe(backOfficePrincipalKey(platformURL + "/", "firm", "alice"));
  await signIn("bob");
  const before = requests.filter(request => request.url.endsWith("/api/back-office")).length;
  await expect(backOfficePlatform(config, [], alice.principalKey)).rejects.toMatchObject({ code: "back_office_account_changed" });
  expect(requests.filter(request => request.url.endsWith("/api/back-office"))).toHaveLength(before);
  expect(backOfficePrincipalKey("http://127.0.0.1:55498", "firm", "alice")).not.toBe(alice.principalKey);
});

test("a late response cannot restore a cache after the same principal reconnects", async () => {
  const { store, config, alice, original, backend, snapshot } = await fixture();
  backend.respond = async () => {
    backend.respond = null;
    store.suspendAccount("firm", alice.principalKey!, "Fixture reconnect", alice.principalKey!);
    const current = (await backOfficeAccess(config, true)).actor;
    expect(current.replicaId).not.toBe(alice.replicaId);
    store.setSync("firm", true);
    store.syncError("firm", "New connection state");
    store.saveRecord("firm", current, { objectId: "people", revision: 0, values: { name: "New connection draft" } });
    return Response.json(snapshot([original]));
  };
  await syncBackOffice(config);
  const current = (await backOfficeAccess(config, true)).actor;
  expect(store.raw("firm", original.id)).toBeNull();
  expect(everyRecord(store, "firm", current).map(record => record.values.name)).toEqual(["New connection draft"]);
  const pending = store.pending("firm", 100, current);
  expect(pending).toHaveLength(1);
  expect(pending[0].error).toBeNull();
  expect(BackOfficeRecordSchema.parse(pending[0].change.data).values).toEqual({
    name: "New connection draft", active: true, personType: "External contact",
  });
  expect(store.syncState("firm", current).error).toBe("New connection state");
});

test("permission shrink at an unchanged cursor fences earlier responses and older cursors cannot roll back state", async () => {
  const { store, config, alice, original, snapshot } = await fixture();
  const { vatId: _hidden, ...values } = original.values;
  store.receive("firm", snapshot([{ ...original, values }]), alice);
  expect(() => store.receive("firm", snapshot([original]), alice)).toThrow(expect.objectContaining({ code: "back_office_replica_changed" }));
  const current = (await backOfficeAccess(config, true)).actor;
  store.receive("firm", { ...snapshot([{ ...original, values: { name: "Newest" } }]), cursor: 20 }, current);
  expect(() => store.receive("firm", { ...snapshot([original]), cursor: 19 }, current)).toThrow("newer team snapshot");
  expect(store.raw("firm", original.id)?.values).toEqual({ name: "Newest" });
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("identical user and firm IDs on a different platform cannot adopt the previous origin's cache or drafts", async () => {
  const { store, config, alice, original, oldHead, signIn, snapshot } = await fixture();
  store.saveRecord("firm", alice, { id: original.id, objectId: original.objectId, revision: original.revision, values: { email: "old-origin@example.test" } });
  const nextURL = "http://127.0.0.1:55498";
  process.env.EIGENWELT_PLATFORM_URL = nextURL;
  await signIn("alice", nextURL);
  expect(store.raw("firm", original.id)).toBeNull();
  expect(store.journal.storage.key(oldHead.streamId)).toBeNull();
  const current = (await backOfficeAccess(config, true)).actor;
  expect(current.principalKey).not.toBe(alice.principalKey);
  expect(store.pending("firm", 100, current)).toEqual([]);
  expect(store.pending("firm")).toHaveLength(1);
  store.receive("firm", { ...snapshot(), cursor: 0 }, current);
  expect(store.syncState("firm", current).cursor).toBe(0);
  await expect(backOfficePlatform(config, [], alice.principalKey)).rejects.toMatchObject({ code: "back_office_account_changed" });
});

test("another principal's draft cannot be acknowledged or discarded through the current user's queue", async () => {
  const { store, config, alice, original, snapshot, signIn } = await fixture();
  store.saveRecord("firm", alice, { id: original.id, objectId: original.objectId, revision: original.revision, values: { email: "alice-remains@example.test" } });
  const originalOperation = store.pending("firm", 100, alice)[0].change.id;
  await signIn("bob");
  const bob = (await backOfficeAccess(config, true)).actor;
  const own = store.saveRecord("firm", bob, { objectId: "people", revision: 0, values: { name: "Bob own" } });
  const replicaId = store.receive("firm", snapshot([], [originalOperation]), bob);
  if (replicaId) bob.replicaId = replicaId;
  expect(store.pending("firm").some(entry => entry.change.id === originalOperation)).toBe(true);
  expect(store.pending("firm", 100, bob)).toHaveLength(1);
  store.clearTeam("firm", bob);
  expect(store.pending("firm").some(entry => entry.change.authorKey === bob.principalKey)).toBe(false);
  expect(store.raw("firm", own.id)).toBeNull();
  expect(store.pending("firm").map(entry => entry.change.id)).toEqual([originalOperation]);
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a refused token keeps the team's unsent changes: Back Office tries again instead of suspending the team", async () => {
  const { config, store, alice, original, backend } = await fixture();
  // A role change, or a data token that ran out while Eigenwelt was unreachable: the firm's server refuses it.
  store.saveRecord("firm", alice, { id: original.id, objectId: original.objectId, revision: original.revision, values: { vatId: "Edited offline" } });
  const pending = store.pending("firm", 100, alice);
  backend.respond = async () => Response.json({ error: { code: "unauthorized", message: "Data token refused" } }, { status: 401 });
  await syncBackOffice(config);
  cancelScheduledBackOfficeSync(config);
  expect(store.pending("firm", 100, alice)).toEqual(pending);
  expect(store.raw("firm", original.id)?.values.vatId).toBe("Edited offline");
  expect(store.syncState("firm", alice)).toMatchObject({ enabled: true, error: expect.any(String) });
});

test("a late unauthorized history response does not erase a newly connected account", async () => {
  const { config, store, alice, backend, signIn } = await fixture();
  backend.respond = async () => {
    backend.respond = null;
    await signIn("bob");
    const bob = (await backOfficeAccess(config, true)).actor;
    store.saveRecord("firm", bob, { objectId: "people", revision: 0, values: { name: "Bob retained" } });
    return Response.json({ error: { code: "unauthorized", message: "Old request" } }, { status: 401 });
  };
  await expect(platformBackOfficeHistory(config, store, "firm", { type: "model", id: "model" }, { limit: 10, cursor: null, export: false }, alice.principalKey)).rejects.toBeDefined();
  const bob = (await backOfficeAccess(config, true)).actor;
  expect(everyRecord(store, "firm", bob)[0].values.name).toBe("Bob retained");
  expect(store.pending("firm", 100, bob)).toHaveLength(1);
});

test("the Back Office sign-out step cannot clear a new principal after waiting for its old final sync", async () => {
  const { config, store, alice, backend, signIn, snapshot } = await fixture();
  store.saveRecord("firm", alice, { objectId: "people", revision: 0, values: { name: "Alice draft" } });
  backend.respond = async () => {
    backend.respond = null;
    await signIn("bob");
    const bob = (await backOfficeAccess(config, true)).actor;
    store.saveRecord("firm", bob, { objectId: "people", revision: 0, values: { name: "Bob retained" } });
    return Response.json(snapshot());
  };
  expect(await signOutBackOffice(config, { force: true, apply: true })).toBe(0);
  const bob = (await backOfficeAccess(config, true)).actor;
  expect(everyRecord(store, "firm", bob)[0].values.name).toBe("Bob retained");
  expect(store.pending("firm", 100, bob)).toHaveLength(1);
});

test("first sync keeps account ownership across sign-ins and queues independent records beside a held edit", async () => {
  const { config, store, alice, signIn } = await fixture();
  const local = { userId: "local", edit: true, model: true, finance: true };
  const save = (name: string) => store.saveRecord("local", local, { objectId: "people", revision: 0, values: { name } });
  const original = save("Alice's private source");
  await writeEigenweltConnection(config, { account: null, platformToken: null });
  const unassigned = save("Before sign-in");
  await signIn("bob");
  await scheduleOrgPolicySync(config, { force: true });
  const bob = (await backOfficeAccess(config, true)).actor;
  const status = firstSyncStatus(store, bob);
  expect(status.unassigned).toBe(1);
  expect(status.waiting).toBe(0);
  expect(pendingLocalRows(store, "firm", bob, "people").map(record => record.id)).toEqual([unassigned.id]);
  save("Bob's own contact");
  expect(() => assignLocalRecords(store, "firm", bob, "stale")).toThrow("changed");
  assignLocalRecords(store, "firm", bob, status.selection!);
  expect(firstSyncStatus(store, bob).unassigned).toBe(0);
  const billing = store.saveRecord("local", local, { objectId: "invoices", revision: 0, values: { name: "Local invoice" } });
  stageFirstSync(store, "firm", bob, new Set());
  expect(store.raw("firm", original.id)).toBeNull();
  expect(pendingLocalRows(store, "firm", bob, "people")).toEqual([]);
  expect(pendingLocalRows(store, "firm", bob, "invoices")).toEqual([]);
  expect(store.raw("firm", billing.id)).toBeNull();
  expect(store.raw("firm", unassigned.id)?.values.name).toBe("Before sign-in");
  const held = store.pending("firm", 0, bob).find(entry => BackOfficeRecordSchema.parse(entry.change.data).id === unassigned.id)!;
  store.db.run("UPDATE bo_outbox SET error='Record changed' WHERE id=?", [held.change.id]);
  const later = save("Unaffected contact");
  stageFirstSync(store, "firm", bob, new Set());
  expect(firstSyncBatch(store, "firm", bob).map(change => BackOfficeRecordSchema.parse(change.data).id)).toContain(later.id);
  expect(firstSyncStatus(store, bob).waiting).toBe(1);
  expect(alice.principalKey).not.toBe(bob.principalKey);
});

test("the contacts this computer made for the firm's members stay here, and what names one names the firm's own", async () => {
  const { config, root, store, alice } = await fixture();
  const local = { userId: "local", edit: true, model: true, finance: true };
  // As tasks assigned to them make them while the task directory is this computer's.
  const contact = (userId: string) => timeMemberContact(store, "local", local, { userId, name: `Member ${userId}`, email: `${userId}@firm.test` });
  const bob = contact("bob"), carol = contact("carol");
  const known = timeMemberContact(store, "firm", alice, { userId: "bob", name: "Member bob", email: "bob@firm.test" });
  reachFirm(store, alice, known);
  expect(firstSyncStatus(store, alice)).toMatchObject({ unassigned: 0, waiting: 0 });
  expect(pendingLocalRows(store, "firm", alice, "people")).toEqual([]);
  expect(stageFirstSync(store, "firm", alice, new Set())).toBe(false);
  expect(store.pending("firm", 100, alice)).toEqual([]);

  const led = [bob, carol].map(leadLawyer => store.saveRecord("local", local, { objectId: "matters", revision: 0, values: { name: "Led", leadLawyer } }));
  expect(stageFirstSync(store, "firm", alice, new Set())).toBe(true);
  expect(led.map(matter => store.raw("firm", matter.id)?.values.leadLawyer)).toEqual([known, timeMemberContactId("firm", "carol")]);
  expect(everyRecord(store, "firm", alice).filter(record => record.objectId === "people").map(record => record.id).sort())
    .toEqual([known, timeMemberContactId("firm", "carol")].sort());
  // The contact the firm lacked goes before the matter that names it.
  const sent = firstSyncBatch(store, "firm", alice).map(change => BackOfficeRecordSchema.parse(change.data).id);
  expect(sent.indexOf(timeMemberContactId("firm", "carol"))).toBeLessThan(sent.indexOf(led[1].id));
  expect(stageFirstSync(store, "firm", alice, new Set())).toBe(false);

  // A project's detail that names one, too.
  for (const matter of led) reachFirm(store, alice, matter.id);
  const directoryId = "local:" + store.journal.storage.identity.deviceId;
  config.workspaces.push({ id: "ws_owner", name: "Owner", path: root, preset: "starter", workspaceType: "local" });
  const { revision } = await readProjectDetails(root);
  await updateProjectDetails(root, { revision, fields: [{ id: "project_owner", label: "Project owner", type: "backoffice", objectId: "people", multiple: true, value: { directoryId, recordIds: [bob] } }] });
  await connectFirstSyncProjects(config, store, "firm", alice, "team");
  expect((await readProjectDetails(root)).fields[0].value).toEqual({ directoryId: "team", recordIds: [known] });
});

test("a member's contact an earlier version sent from here and that is held back lets go; the firm's stays", async () => {
  const { store, alice, original, snapshot } = await fixture();
  const local = { userId: "local", edit: true, model: true, finance: true };
  const contact = (userId: string) => store.raw("local", timeMemberContact(store, "local", local, { userId, name: `Member ${userId}`, email: null }))!;
  // Bob's: a colleague's computer sent it under the same id. Carol's: both sent it at once, this one's was refused.
  const bob = contact("bob"), carol = contact("carol"), theirs = { ...bob, ownerId: "colleague", createdAt: "2026-12-01T00:00:00.000Z" };
  store.receive("firm", snapshot([original, theirs]), alice);
  store.transaction(() => {
    store.holdFirstSyncConflict("firm", alice, bob, theirs.revision, [], ["sharing"]);
    store.stagePublish("firm", alice, [carol]);
    store.db.run("UPDATE bo_outbox SET error='The record exists.' WHERE error IS NULL");
    for (const record of [bob, carol]) store.db.run("UPDATE bo_first_sync SET staged=1,baseline='{}',operation=(SELECT id FROM bo_outbox WHERE json_extract(data,'$.data.id')=?) WHERE id=?", [record.id, record.id]);
  }, { actor: alice, action: "directory.first_sync" });
  const other = store.saveRecord("firm", alice, { objectId: "companies", revision: 0, values: { name: "Waits on its own" } });
  expect(store.syncState("firm", alice)).toMatchObject({ pending: 3, error: "The local and firm copies changed. Review your changes." });

  stageFirstSync(store, "firm", alice, new Set());
  expect(store.pending("firm", 100, alice).map(entry => BackOfficeRecordSchema.parse(entry.change.data).id)).toEqual([other.id]);
  expect(store.syncState("firm", alice).error).toBeNull();
  expect(store.raw("firm", bob.id)?.ownerId).toBe("colleague");
  expect(store.raw("firm", carol.id)).not.toBeNull();
  expect(store.checkIntegrity().locallyVerified).toBe(true);
});

test("a local matter keeps its links, ownership, order and device bindings across consent and first sync", async () => {
  const { config, root, store, signIn } = await fixture();
  await writeEigenweltConnection(config, { account: null, platformToken: null });
  const local = new FolderDirectory(store, "local", { userId: "local", model: true, edit: true, finance: true });
  const matter = store.saveRecord("local", local.actor, { objectId: "matters", revision: 0, values: { name: "Local case" } });
  const first = local.attach(matter, local.field(matter), { kind: "legal-storage", folderId: crypto.randomUUID() }, "private");
  const second = local.attach(matter, local.field(matter), local.bind(root), "private");
  const gone = local.attach(matter, local.field(matter), { kind: "legal-storage", folderId: crypto.randomUUID() }, "inherited");
  local.change(matter.id, gone.id, "remove", gone.revision);
  await signIn("bob");
  await scheduleOrgPolicySync(config, { force: true });
  const bob = (await backOfficeAccess(config, true)).actor;
  const team = new FolderDirectory(store, "firm", bob);
  const draft = pendingFolderDirectory(team);
  const parent = draft.parent(matter.id);
  const shared = draft.attach(parent, draft.field(parent), { kind: "legal-storage", folderId: crypto.randomUUID() }, "inherited");
  const service = new RecordFolders(config, draft, async () => { throw new Error("offline"); }, async () => { throw new Error("offline"); });
  const input = { action: "list" as const, localCopy: true, directoryId: "firm", recordId: matter.id, expectedUserId: bob.userId };
  expect((await service.execute(input)).entries).toHaveLength(3);
  await expect(service.execute({ ...input, expectedUserId: "local" })).rejects.toThrow("changed");
  await expect(service.execute({ ...input, localCopy: false })).rejects.toThrow("changed");
  expect(firstSyncStatus(store, bob)).toMatchObject({ unassigned: 1, waiting: 0 });
  stageFirstSync(store, "firm", bob, new Set());
  expect(store.raw("firm", shared.id)).toBeNull();
  expect(store.raw("firm", String(shared.values.folder))).toBeNull();
  assignLocalRecords(store, "firm", bob, firstSyncStatus(store, bob).selection!);
  expect(stageFirstSync(store, "firm", bob, new Set())).toBe(true);
  await expect(service.execute(input)).rejects.toThrow("unavailable");
  const rows = team.list(matter.id);
  expect(rows).toHaveLength(3);
  for (const original of [first, second, shared]) {
    const row = rows.find(item => item.link.id === original.id)!;
    expect(row.link.ownerId).toBe(bob.userId);
    expect(row.link.values).toEqual(original.values);
    if (row.locator.kind === "device") expect(team.path(row.locator)).toBe(root);
  }
  expect(store.raw("firm", gone.id)).toBeNull();
  expect(store.raw("firm", String(gone.values.folder))).toBeNull();
  const changes = firstSyncBatch(store, "firm", bob);
  expect(JSON.stringify(changes)).not.toContain(root);
  const records = changes.filter(change => change.kind === "record").map(change => BackOfficeRecordSchema.parse(change.data));
  expect(records.filter(row => row.objectId === "folderLinks")).toHaveLength(3);
  for (const [index, row] of records.entries()) if (row.objectId === "folderLinks") {
    expect(records.slice(0, index).some(r => r.id === row.values.record)).toBe(true);
    expect(records.slice(0, index).some(r => r.id === row.values.folder)).toBe(true);
  }
  const other = { userId: "colleague", model: true, edit: true, finance: true };
  expect(new FolderDirectory(store, "firm", other).list(matter.id).map(item => item.link.id)).toEqual([shared.id]);
  expect(stageFirstSync(store, "firm", bob, new Set())).toBe(false);
  expect(firstSyncBatch(store, "firm", bob)).toEqual(changes);

  // The source can still change while its first batch is in flight. Its next edit must follow the receipt.
  local.change(matter.id, shared.id, "private", shared.revision);
  for (const row of records) reachFirm(store, bob, row.id);
  expect(stageFirstSync(store, "firm", bob, new Set())).toBe(true);
  expect(team.list(matter.id).find(item => item.link.id === shared.id)?.link.values.visibility).toBe("private");
  expect(new FolderDirectory(store, "firm", other).list(matter.id)).toHaveLength(0);
});

test("a folder linked before consent cannot travel to another account that assigns the local matter", async () => {
  const { config, root, store, signIn } = await fixture();
  await writeEigenweltConnection(config, { account: null, platformToken: null });
  const matter = store.saveRecord("local", { userId: "local", model: true, edit: true, finance: true }, {
    objectId: "matters", revision: 0, values: { name: "Unassigned matter" },
  });
  const open = async (id: string) => {
    await signIn(id);
    await scheduleOrgPolicySync(config, { force: true });
    const { actor } = await backOfficeAccess(config, true);
    return new FolderDirectory(store, "firm", actor);
  };
  const alice = await open("alice");
  const pending = pendingFolderDirectory(alice);
  const service = new RecordFolders(config, pending, async () => { throw new Error("offline"); }, async () => { throw new Error("offline"); });
  const target = { localCopy: true, expectedUserId: "alice", directoryId: "firm", recordId: matter.id };
  const { entries } = await service.execute({ ...target, action: "attach", selection: { localPath: root } });
  expect(entries[0]).toMatchObject({ visibility: "private", deviceOnly: true, owned: true });
  const bob = await open("bob");
  await expect(service.execute({ ...target, action: "list" })).rejects.toThrow("account changed");
  expect(pendingFolderDirectory(bob).list(matter.id)).toHaveLength(0);
  assignLocalRecords(store, "firm", bob.actor, firstSyncStatus(store, bob.actor).selection!);
  stageFirstSync(store, "firm", bob.actor, new Set());
  expect(bob.list(matter.id)).toHaveLength(0);
  expect(store.raw("firm", entries[0].linkId)).toBeNull();
});

test("unassigned rows can be edited and linked on their source device without publishing them", async () => {
  const { config, store, signIn } = await fixture();
  await writeEigenweltConnection(config, { account: null, platformToken: null });
  const matter = store.saveRecord("local", { userId: "local", edit: true, model: true, finance: true }, {
    objectId: "matters", revision: 0, values: { name: "Device matter" },
  });
  await signIn("bob");
  await scheduleOrgPolicySync(config, { force: true });
  const bob = (await backOfficeAccess(config, true)).actor;
  const client = createLocalRelated(store, "firm", bob, { id: matter.id, objectId: "matters", fields: ["clients"] }, {
    id: crypto.randomUUID(), objectId: "clients", values: { name: "Device client" },
  }).record;
  const change = editLocalCopy(store, "firm", bob, { id: matter.id, objectId: "matters", revision: matter.revision,
    values: { fileNumber: "DEV-1", clients: [client.id] }, expectedValues: { fileNumber: null, clients: null } });
  expect(change.record.values.clients).toEqual([client.id]);
  expect(store.raw("local", matter.id)?.values.fileNumber).toBe("DEV-1");
  const pending = pendingFolderDirectory(new FolderDirectory(store, "firm", bob));
  const parent = pending.parent(matter.id);
  const created: string[] = [];
  await provision(pending, {
    locate: async () => undefined,
    async create(base, name) {
      const path = [base.path, name].filter(Boolean).join("/");
      created.push(path);
      return { ...base, path, locator: { kind: "legal-storage", folderId: crypto.randomUUID() } };
    },
  }, parent, pending.field(parent), {});
  expect(created).toEqual(["Device client", "Device client/DEV-1 - Device matter"]);
  expect(pending.list(client.id)).toHaveLength(1);
  expect(pending.list(matter.id)).toHaveLength(1);
  expect(stageFirstSync(store, "firm", bob, new Set())).toBe(false);
  expect(store.raw("firm", matter.id)).toBeNull();
  expect(store.raw("firm", client.id)).toBeNull();
  expect(firstSyncStatus(store, bob).unassigned).toBe(2);
  expect(() => editLocalCopy(store, "firm", bob, { id: matter.id, objectId: "matters", revision: change.record.revision, values: { clients: [crypto.randomUUID()] } })).toThrow("available record");
});

async function pendingProjectFixture() {
  const data = await fixture();
  const { config, store, signIn } = data;
  await writeEigenweltConnection(config, { account: null, platformToken: null });
  const local = { userId: "local", edit: true, model: true, finance: true };
  const matter = store.saveRecord("local", local, { objectId: "matters", revision: 0, values: { name: "On this computer" } });
  const client = store.saveRecord("local", local, { objectId: "clients", revision: 0, values: { name: "Local client" } });
  const project = store.saveRecord("local", local, {
    id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Earlier project" },
    sharing: { entries: [], follows: false },
  });
  await signIn("alice");
  await scheduleOrgPolicySync(config, { force: true });
  const { actor: alice } = await backOfficeAccess(config, true);
  return { ...data, alice, matter, client, project };
}

test("a verified owner can link and unlink a pre-login project from local matters and clients without assigning them", async () => {
  const { store, alice, matter, client, project } = await pendingProjectFixture();
  const owner: Parameters<typeof ownedLocalProjects>[0][number] = {
    projectId: project.id, orgId: "firm", ownerUserId: alice.userId, role: "owner", confirmed: true, state: "active",
  };
  const unverified = ownedLocalProjects([{ ...owner, confirmed: false }, { ...owner, orgId: "other" },
    { ...owner, state: "revoked" }, { ...owner, ownerUserId: "bob" }, { ...owner, role: "member" }], "firm", alice);
  const owned = ownedLocalProjects([owner], "firm", alice);
  const input = { recordId: matter.id, projectId: project.id, add: true, localProject: true, confirmedFollow: false };
  expect(localProjectLinks(store, "firm", alice, matter.id, unverified).localProjects).toEqual([]);
  expect(() => changeLocalProjectLink(store, "firm", alice, unverified, input)).toThrow("changed");
  const option = { id: project.id, name: "Earlier project" };
  expect(localProjectLinks(store, "firm", alice, matter.id, owned).localProjects).toEqual([option]);
  for (const record of [matter, client]) {
    changeLocalProjectLink(store, "firm", alice, owned, { ...input, recordId: record.id });
    expect(localProjectLinks(store, "firm", alice, record.id, owned).projects).toEqual([option]);
    expect(store.raw("firm", record.id)).toBeNull();
  }
  changeLocalProjectLink(store, "firm", alice, owned, { ...input, add: false });
  expect(localProjectLinks(store, "firm", alice, matter.id, owned).projects).toEqual([]);
  expect(store.raw("local", project.id)?.values.clients).toEqual([client.id]);
  expect(stageFirstSync(store, "firm", alice, new Set())).toBe(false);
  expect(store.raw("firm", project.id)).toBeNull();
  expect(store.pending("firm", 100, alice)).toHaveLength(0);
});

test("firm project selections on a local matter are cancellable and only merged into the latest project after acknowledgement", async () => {
  const { store, alice, matter, client } = await pendingProjectFixture();
  const owned = new Set<string>();
  const other = store.saveRecord("firm", alice, { objectId: "matters", revision: 0, values: { name: "Other" } });
  const project = store.saveRecord("firm", alice, {
    id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Firm project" },
    sharing: { entries: [], follows: true },
  });
  reachFirm(store, alice, other.id);
  reachFirm(store, alice, project.id);
  const input = { recordId: matter.id, projectId: project.id, add: true, localProject: false, confirmedFollow: false };
  const links = () => localProjectLinks(store, "firm", alice, matter.id, owned).projects;
  expect(changeLocalProjectLink(store, "firm", alice, owned, input)).toEqual({ confirmFollow: true });
  expect(links()).toEqual([]);
  const select = () => changeLocalProjectLink(store, "firm", alice, owned, { ...input, confirmedFollow: true });
  select();
  expect(links()).toEqual([{ id: project.id, name: "Firm project" }]);
  changeLocalProjectLink(store, "firm", alice, owned, { ...input, add: false });
  expect(links()).toEqual([]);
  select();
  changeLocalProjectLink(store, "firm", alice, owned, { ...input, recordId: client.id });
  changeLocalProjectLink(store, "firm", alice, owned, { ...input, recordId: client.id, add: false });
  expect(stageFirstSync(store, "firm", alice, new Set())).toBe(false);
  expect(store.raw("firm", matter.id)).toBeNull();
  expect(store.pending("firm", 100, alice)).toHaveLength(0);
  store.saveRecord("firm", alice, { id: project.id, objectId: "projects", revision: project.revision, values: { matters: [other.id] } });
  assignLocalRecords(store, "firm", alice, firstSyncStatus(store, alice).selection!);
  stageFirstSync(store, "firm", alice, new Set());
  expect(applyConfirmedProjectLinks(store, "firm", alice)).toBe(false);
  expect(store.raw("firm", project.id)?.values.matters).toEqual([other.id]);
  reachFirm(store, alice, matter.id);
  reachFirm(store, alice, client.id);
  expect(applyConfirmedProjectLinks(store, "firm", alice)).toBe(true);
  expect(applyConfirmedProjectLinks(store, "firm", alice)).toBe(false);
  expect(store.raw("firm", project.id)?.values.matters).toEqual([other.id, matter.id]);
  expect(store.raw("firm", project.id)?.values.clients ?? []).toEqual([]);
});

test("another signed-in user cannot see, change or release someone's pending firm project selection", async () => {
  const { store, alice, matter, config, signIn } = await pendingProjectFixture();
  const project = store.saveRecord("firm", alice, {
    id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Private project" },
  });
  const owned = new Set<string>();
  const input = { recordId: matter.id, projectId: project.id, add: true, localProject: false, confirmedFollow: true };
  changeLocalProjectLink(store, "firm", alice, owned, input);
  await signIn("bob");
  await scheduleOrgPolicySync(config, { force: true });
  const { actor: bob } = await backOfficeAccess(config, true);
  expect(() => changeLocalProjectLink(store, "firm", alice, owned, input)).toThrow();
  expect(localProjectLinks(store, "firm", bob, matter.id, owned).projects).toEqual([]);
  expect(() => changeLocalProjectLink(store, "firm", bob, owned, input)).toThrow();
  assignLocalRecords(store, "firm", bob, firstSyncStatus(store, bob).selection!);
  stageFirstSync(store, "firm", bob, new Set());
  reachFirm(store, bob, matter.id);
  expect(applyConfirmedProjectLinks(store, "firm", bob)).toBe(false);
  expect(store.raw("firm", project.id)?.values.matters ?? []).toEqual([]);
});

test("a new sharing rule or a discarded upload cancels the link instead of granting unconfirmed access", async () => {
  const { store, alice, matter, client } = await pendingProjectFixture();
  const project = store.saveRecord("firm", alice, {
    id: crypto.randomUUID(), create: true, objectId: "projects", revision: 0, values: { name: "Firm project" },
    sharing: { entries: [], follows: false },
  });
  for (const record of [matter, client]) {
    const input = { recordId: record.id, projectId: project.id, add: true, localProject: false, confirmedFollow: false };
    expect(changeLocalProjectLink(store, "firm", alice, new Set(), input)).toEqual({ confirmFollow: false });
  }
  const changed = store.saveRecord("firm", alice, { id: project.id, objectId: "projects", revision: project.revision,
    values: {}, sharing: { entries: [], follows: true } });
  assignLocalRecords(store, "firm", alice, firstSyncStatus(store, alice).selection!);
  stageFirstSync(store, "firm", alice, new Set());
  const draft = store.pending("firm", 100, alice).find(entry => entry.change.kind === "record" &&
    BackOfficeRecordSchema.parse(entry.change.data).id === client.id);
  expect(draft).toBeDefined();
  store.discardQueued("firm", draft!.change.id, alice);
  expect(store.db.get("SELECT 1 FROM bo_first_sync_project_links WHERE record_id=?", [client.id])).toBeFalsy();
  reachFirm(store, alice, matter.id);
  expect(applyConfirmedProjectLinks(store, "firm", alice)).toBe(false);
  store.saveRecord("firm", alice, { id: project.id, objectId: "projects", revision: changed.revision,
    values: {}, sharing: { entries: [], follows: false } });
  expect(applyConfirmedProjectLinks(store, "firm", alice)).toBe(false);
  expect(store.raw("firm", project.id)?.values.matters ?? []).toEqual([]);
});
