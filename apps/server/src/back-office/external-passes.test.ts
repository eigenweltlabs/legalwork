import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "../errors.js";
import { intakeRequest } from "../eigenwelt-intake.js";
import { startServer } from "../server.js";
import { matterProjectId } from "./matter-projects.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { fakeFirm, fakeSource } from "./external.test-support.js";
import { confirmExternalRemovals, EXTERNAL_CHECK_MS, EXTERNAL_LIMITS, ExternalCallError, externalDetails, externalKeys, externalState, httpJsonConnector, runExternalPasses, saveExternalKey, saveExternalSource, updateExternalNow, type FirmCall } from "./external.js";
import { externalRecordId } from "./external-ids.js";
import { nativePluginTools } from "../opencode-plugins/native-plugin-test-support.js";
import ProjectPlugin from "../opencode-plugins/legalwork-project-tools.js";
import { BACK_OFFICE_GUIDANCE } from "../opencode-plugins/back-office-tools.js";
import { backOfficeStore, closeBackOfficeStoreForTests, type BackOfficeStore } from "./store.js";
import { defaultBackOfficeModel, externalSource, type BackOfficeActor, type BackOfficeExternal, type BackOfficeModel } from "./schema.js";
import type { ServerConfig } from "../types.js";

// Made-up keys and data only; the fake source listens on a loopback port the system chooses.
const ACCESS = "made-up-access-key-7f3a9c", WRONG = "made-up-wrong-key-1b2c";
const me: BackOfficeActor = { userId: "local", model: true, edit: true, finance: true, admin: true };
const local = { scope: "local", actor: me };
const env = ["LEGALWORK_DATA_DIR", "LEGALWORK_TOKEN_STORE", "LEGALWORK_STORAGE_STORE", "LEGALWORK_RUNTIME_DB"] as const;
let root = "", config: ServerConfig, store: BackOfficeStore, time = 0, saved: Record<string, string | undefined> = {};
const said: string[] = [], answers: string[] = [];
const at = () => new Date(time).toISOString();
const later = (minutes: number) => { time += minutes * 60_000; };
const sources: { stop: () => void }[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "legalwork-external-"));
  saved = Object.fromEntries(env.map(name => [name, process.env[name]]));
  process.env.LEGALWORK_DATA_DIR = join(root, "data");
  process.env.LEGALWORK_TOKEN_STORE = join(root, "tokens.json");
  process.env.LEGALWORK_STORAGE_STORE = join(root, "file-storage.json");
  delete process.env.LEGALWORK_RUNTIME_DB;
  config = backOfficeTestConfig(root, { token: "owner", corsOrigins: ["*"], authorizedRoots: [root], projectsDirectory: join(root, "projects") });
  store = await backOfficeStore(config);
  time = Date.parse("2026-01-05T09:00:00.000Z");
  for (const level of ["log", "warn", "error", "info", "debug"] as const)
    spyOn(console, level).mockImplementation((...parts: unknown[]) => { said.push(parts.map(part => part instanceof Error ? `${part.message} ${part.stack}` : JSON.stringify(part) ?? String(part)).join(" ")); });
}, 60_000);
afterEach(async () => {
  mock.restore();
  for (const source of sources.splice(0)) source.stop();
  await closeBackOfficeStoreForTests(config);
  for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(root, { recursive: true, force: true });
}, 60_000);

/** The key appears nowhere: not in a file here (database, history, vault in the clear), a log line, an answer or an error. */
async function keyNowhere(...keys: string[]) {
  const files: string[] = [];
  const walk = async (dir: string) => { for (const entry of await readdir(dir, { withFileTypes: true })) entry.isDirectory() ? await walk(join(dir, entry.name)) : files.push(join(dir, entry.name)); };
  await walk(root);
  const rows = store.db.all("SELECT name FROM sqlite_master WHERE type='table'").flatMap(table => store.db.all(`SELECT * FROM "${String(table.name)}"`)).map(row => JSON.stringify(row));
  for (const key of keys) {
    for (const file of files) expect((await readFile(file)).includes(key), file).toBe(false);
    for (const text of [...rows, ...said, ...answers]) expect(text).not.toContain(key);
  }
}
async function failing(run: () => Promise<unknown>) {
  try { await run(); } catch (error) { answers.push(error instanceof Error ? `${error.message} ${JSON.stringify(error instanceof ApiError ? error.details : null)} ${error.stack}` : String(error)); return error; }
  throw new Error("expected a failure");
}
function source() {
  const fake = fakeSource(ACCESS);
  sources.push(fake);
  return fake;
}
const connect = async (address: string, model: Partial<{ createProjects: boolean }> = {}, accessKey = ACCESS) => {
  if (model.createProjects) store.saveModel("local", me, { ...store.model("local"), objects: store.model("local").objects.map(object => object.id === "matters" ? { ...object, createProjects: true } : object) }, store.model("local").revision);
  const state = await saveExternalSource(config, store, "local", me, "matters", { revision: store.model("local").revision,
    external: { system: "Kanzleisystem", kind: "http-json", runner: "computer", address }, accessKey, alsoClients: true });
  answers.push(JSON.stringify(state));
  return state;
};
const matter = (id: string) => store.raw("local", externalRecordId(String(store.model("local").objects.find(object => object.id === "matters")?.external?.key), "matters", id));
const pass = (options: Parameters<typeof runExternalPasses>[1] = {}) => runExternalPasses(config, { access: local, at, ...options });

test("this computer's own directory: the index is built, kept by changedSince, archives what vanished and restores what returns", async () => {
  const fake = source(), t0 = at();
  fake.put("clients", { id: "K-1", name: "Musterfirma GmbH", clientNumber: "100" }, t0);
  fake.put("matters", { id: "A-1", name: "Muster ./. Beispiel", fileNumber: "1/26", clientIds: ["K-1"] }, t0);
  fake.put("matters", { id: "A-2", name: "Alpha ./. Beta", fileNumber: "2/26" }, t0);
  fake.put("matters", { id: "A-3", name: "Gamma ./. Delta", fileNumber: "3/26" }, t0);
  const state = await connect(fake.address, { createProjects: true });
  expect(state).toMatchObject({ here: "connected", canChange: true, external: { system: "Kanzleisystem", runner: "computer" } });
  expect(store.model("local").objects.find(object => object.id === "clients")?.external?.key).toBe(state.external?.key);
  await pass();
  const key = String(state.external?.key), client = externalRecordId(key, "clients", "K-1");
  expect(matter("A-1")).toMatchObject({ values: { name: "Muster ./. Beispiel", fileNumber: "1/26", clients: [client] }, sourceId: externalSource(key, "A-1") });
  expect(store.raw("local", client)?.values).toMatchObject({ name: "Musterfirma GmbH", clientNumber: "100" });
  // A new matter gets its automatic project in the same write; pages of two came, clients first.
  expect(store.raw("local", matterProjectId(String(matter("A-1")?.id)))?.values).toMatchObject({ name: "Muster ./. Beispiel" });
  expect(fake.state.calls.filter(call => call.path === "/v1/matters" && call.query.limit === "500").map(call => call.query.cursor ?? "")).toEqual(["", "2"]);
  expect(fake.state.calls.find(call => call.query.limit === "500")?.path).toBe("/v1/clients");
  expect((await externalState(config, store, "local", me, "matters")).status).toMatchObject({ count: 3, lastUpdatedAt: t0, lastFullAt: t0, problem: null, keySaved: true });

  // Not due yet; then an incremental pass asks for what changed since the last start, less 5 minutes.
  const calls = fake.state.calls.length;
  later(5);
  await pass();
  expect(fake.state.calls.length).toBe(calls);
  later(11);
  fake.put("matters", { id: "A-2", name: "Alpha ./. Gamma", fileNumber: "2/26" }, at());
  await pass();
  expect(fake.state.calls.at(-1)?.query.changedSince).toBe(new Date(Date.parse(t0) - 5 * 60_000).toISOString());
  expect(matter("A-2")?.values.name).toBe("Alpha ./. Gamma");
  // The firm's own fields stay editable; the source's are not.
  expect(() => store.saveRecord("local", me, { id: matter("A-2")?.id, objectId: "matters", revision: matter("A-2")?.revision, values: { fileNumber: "9/26" } })).toThrow("File number comes from Kanzleisystem.");
  expect(store.saveRecord("local", me, { id: matter("A-2")?.id, objectId: "matters", revision: matter("A-2")?.revision, values: { status: "Closed" } }).values.status).toBe("Closed");

  // Vanished: only a full pass archives it, with its untouched automatic project; back, it is restored.
  fake.records.matters = fake.records.matters.filter(item => item.id !== "A-3");
  later(16);
  await pass();
  expect(matter("A-3")?.archivedAt).toBeNull();
  later(24 * 60);
  await pass();
  expect(matter("A-3")?.archivedAt).not.toBeNull();
  expect(store.raw("local", matterProjectId(String(matter("A-3")?.id)))?.archivedAt).not.toBeNull();
  expect(matter("A-2")?.values.status).toBe("Closed");
  later(16);
  fake.put("matters", { id: "A-3", name: "Gamma ./. Delta", fileNumber: "3/26" }, at());
  await pass();
  expect(matter("A-3")?.archivedAt).toBeNull();
  await keyNowhere(ACCESS);
}, 60_000);

test("an imported record with their id is adopted; an emptied list removes nothing until confirmed", async () => {
  const fake = source(), t0 = at();
  const imported = store.saveRecord("local", me, { objectId: "matters", revision: 0, values: { name: "Importiert" }, sourceId: "A-0" });
  for (let n = 0; n < 25; n++) fake.put("matters", { id: `A-${n}`, name: `Akte ${n}` }, t0);
  const state = await connect(fake.address);
  await pass();
  expect(store.raw("local", imported.id)).toMatchObject({ values: { name: "Akte 0" }, sourceId: externalSource(String(state.external?.key), "A-0") });
  fake.records.matters = [];
  later(25 * 60);
  await pass();
  const shown = (await externalState(config, store, "local", me, "matters")).status;
  const heldPass = Number(shown?.heldPass);
  expect([Number.isInteger(heldPass), shown]).toMatchObject([true, { count: 25, heldRemovals: 25, problem: { reason: "removals_held" } }]);
  // "Remove 25 matters", as shown.
  const removed = await confirmExternalRemovals(config, store, "local", me, "matters", { heldPass, heldRemovals: 25 });
  answers.push(JSON.stringify(removed));
  expect(removed.status).toMatchObject({ count: 0, heldRemovals: null, problem: null });
  expect(store.raw("local", imported.id)?.archivedAt).not.toBeNull();
}, 60_000);

test("failures keep the index, say only why, write nothing, and never show the key", async () => {
  const fake = source();
  fake.put("matters", { id: "A-1", name: "Muster ./. Beispiel" }, at());
  // Test connection: a wrong key saves nothing.
  const before = store.model("local");
  expect(await failing(() => connect(fake.address, {}, WRONG))).toMatchObject({ status: 422, code: "external_unreachable", details: { reason: "refused" } });
  expect(store.model("local")).toEqual(before);
  await connect(fake.address);
  await pass();
  const indexed = matter("A-1");
  const problem = async () => (await externalState(config, store, "local", me, "matters")).status?.problem?.reason;
  for (const [mode, reason] of [["invalid", "invalid_answer"], ["large", "too_large"], ["redirect", "unreachable"], ["error", "unreachable"]] as const) {
    fake.state.mode = mode;
    later(16);
    await pass({ now: true });
    expect(await problem()).toBe(reason);
    expect(matter("A-1")).toEqual(indexed);
  }
  fake.state.mode = "slow";
  const limit = EXTERNAL_LIMITS.ms;
  EXTERNAL_LIMITS.ms = 50;
  try {
    later(1);
  await pass({ now: true });
    expect(await problem()).toBe("timeout");
  } finally {
    EXTERNAL_LIMITS.ms = limit;
  }
  fake.state.mode = "normal";
  const marked = store.model("local").objects.find(object => object.id === "matters")?.external;
  if (marked) await externalKeys(config).set("local", marked, WRONG);
  later(1);
  await pass({ now: true });
  expect(await problem()).toBe("refused");
  fake.stop();
  later(1);
  await pass({ now: true });
  expect(await problem()).toBe("unreachable");
  expect(matter("A-1")).toEqual(indexed);
  // http:// to an address outside the office network is never called.
  expect(await failing(() => httpJsonConnector({ address: "http://198.51.100.7/v1" }, ACCESS).search({ type: "matters", limit: 1 }))).toMatchObject({ reason: "address" });
  expect(await failing(() => connect("http://198.51.100.7/v1"))).toMatchObject({ details: { reason: "address" } });
  await keyNowhere(ACCESS, WRONG);
}, 60_000);

test("details: asked when opened, cached for offline, gone without archiving, and none without this computer's key", async () => {
  const fake = source();
  fake.put("matters", { id: "A-1", name: "Muster ./. Beispiel" }, at());
  fake.details.set("A-1", { details: [{ label: "Gegenstand", value: "Mietrecht" }], url: "https://records.example.test/akte/A-1" });
  await connect(fake.address);
  await pass();
  const id = String(matter("A-1")?.id), fetchedAt = at();
  expect(await externalDetails(config, store, "local", me, id, undefined, fetchedAt)).toEqual({ system: "Kanzleisystem", fetchedAt, cached: false,
    details: [{ label: "Gegenstand", value: "Mietrecht" }], url: "https://records.example.test/akte/A-1", problem: null });
  fake.state.mode = "error";
  expect(await externalDetails(config, store, "local", me, id)).toMatchObject({ fetchedAt, cached: true, details: [{ label: "Gegenstand" }], problem: "unreachable" });
  fake.state.mode = "normal";
  fake.records.matters = [];
  expect(await externalDetails(config, store, "local", me, id)).toMatchObject({ cached: false, details: [], problem: "gone" });
  expect(matter("A-1")?.archivedAt).toBeNull();
  expect(store.externalDetailsCache("local", id)).toBeNull();
  await saveExternalKey(config, store, "local", me, "matters", null);
  expect(await externalDetails(config, store, "local", me, id)).toMatchObject({ problem: "not_connected" });
  const own = store.saveRecord("local", me, { objectId: "people", revision: 0, values: { name: "Erika Beispiel" } });
  expect(await failing(() => externalDetails(config, store, "local", me, own.id))).toMatchObject({ status: 404 });
}, 60_000);

test("the store's tables come again safely on a database of any earlier state", async () => {
  store.db.exec("DROP TABLE bo_external_details; DROP TABLE bo_external_passes; DROP TABLE bo_external_records; DELETE FROM bo_migrations WHERE version=8");
  await closeBackOfficeStoreForTests(config);
  store = await backOfficeStore(config);
  await closeBackOfficeStoreForTests(config);
  store = await backOfficeStore(config);
  expect(store.db.all("SELECT name FROM sqlite_master WHERE name LIKE 'bo_external%' ORDER BY name").map(row => row.name))
    .toEqual(["bo_external_details", "bo_external_passes", "bo_external_records"]);
  expect(store.db.get("SELECT 1 AS n FROM bo_migrations WHERE version=8")?.n).toBe(1);
}, 60_000);

const firmActor: BackOfficeActor = { userId: "owner", model: true, edit: true, finance: true, admin: true };
function firmDirectory(runner: BackOfficeExternal["runner"], address: string) {
  const model = defaultBackOfficeModel(), key = "8a4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5b";
  const marked: BackOfficeModel = { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, external: { key, system: "Kanzleisystem", kind: "http-json", runner, address } } : object) };
  const matterId = externalRecordId(key, "matters", "A-1");
  store.receive("firm", { protocol: 1, model: marked, views: [], cursor: 1, accepted: [], conflicts: [], records: [{ id: matterId, objectId: "matters", values: { name: "Muster" },
    sourceId: externalSource(key, "A-1"), revision: 1, schemaRevision: 1, ownerId: "firm:external", createdAt: at(), updatedAt: at(), archivedAt: null,
    sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false }, access: "org", members: [] }] }, firmActor);
  return { key, matterId };
}

test("against the firm: computer-run pages go up in parts of 200, a failure says why, the firm runner goes on while it says more", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  for (let n = 0; n < 450; n++) fake.put("matters", { id: `A-${n}`, name: `Akte ${n}` }, at());
  const { key, matterId } = firmDirectory("computer", fake.address), firm = fakeFirm(), access = { scope: "firm", actor: firmActor };
  await externalKeys(config).set("firm", { key, address: fake.address }, ACCESS);
  await runExternalPasses(config, { access, firm: firm.call, at });
  expect(firm.sent[0]).toEqual({ method: "POST", path: "/api/back-office/external/pass", body: { key, objectId: "matters", start: true, now: false } });
  expect(firm.uploads.map(upload => [upload.items.length, upload.done])).toEqual([[200, false], [200, false], [50, false], [0, true]]);
  // Another computer's lease: nothing is called.
  firm.state.lease = "held";
  const calls = fake.state.calls.length;
  later(16);
  await runExternalPasses(config, { access, firm: firm.call, at });
  expect(fake.state.calls.length).toBe(calls);
  firm.state.lease = null;
  await externalKeys(config).set("firm", { key, address: fake.address }, WRONG);
  later(16);
  await runExternalPasses(config, { access, firm: firm.call, at });
  expect(firm.problems).toEqual([{ pass: expect.any(String), problem: "refused" }]);
  // "Update now" asks for no full pass: it follows what the firm answers (here: changes since a time).
  await externalKeys(config).set("firm", { key, address: fake.address }, ACCESS);
  firm.state.start = { full: false, changedSince: "2026-03-02T09:00:00.000Z" };
  const before = fake.state.calls.length;
  await updateExternalNow(config, store, "firm", { ...firmActor, admin: false }, "matters", firm.call);
  expect(firm.sent.filter(entry => entry.body && typeof entry.body === "object" && "start" in entry.body).at(-1)?.body).toEqual({ key, objectId: "matters", start: true, now: true });
  expect(fake.state.calls.slice(before).map(call => call.query.changedSince)).toEqual(["2026-03-02T09:00:00.000Z"]);
  // "Remove N matters" is its own request, bound to what the status showed; a change is said and nothing is removed.
  // The firm archives only what this admin may read: the answer says how many.
  firm.state.archived = 20;
  expect(await confirmExternalRemovals(config, store, "firm", firmActor, "matters", { heldPass: 3, heldRemovals: 25 }, firm.call)).toMatchObject({ external: { key }, archived: 20 });
  expect(firm.removals).toEqual([{ key, objectId: "matters", heldPass: 3, heldRemovals: 25 }]);
  firm.state.removalsChanged = true;
  expect(await failing(() => confirmExternalRemovals(config, store, "firm", firmActor, "matters", { heldPass: 3, heldRemovals: 25 }, firm.call)))
    .toMatchObject({ status: 409, message: "The records to remove changed. Look again." });
  expect(await failing(() => confirmExternalRemovals(config, store, "firm", { ...firmActor, admin: false }, "matters", { heldPass: 3, heldRemovals: 25 }, firm.call))).toMatchObject({ status: 403 });
  expect(firm.removals).toHaveLength(2);
  // Details through this computer, which calls the system itself.
  fake.details.set("A-1", { details: [{ label: "Gegenstand", value: "Erbrecht" }] });
  expect(await externalDetails(config, store, "firm", firmActor, matterId, firm.call)).toMatchObject({ cached: false, details: [{ value: "Erbrecht" }] });
  // Connecting a system the computers call: tested here, and the key never goes to the firm.
  const put = await saveExternalSource(config, store, "firm", firmActor, "matters", { revision: 1, external: { system: "Kanzleisystem", kind: "http-json", runner: "computer", address: fake.address }, accessKey: ACCESS }, firm.call);
  answers.push(JSON.stringify(put));
  expect(firm.sent.at(-2)).toMatchObject({ method: "PUT", body: { objectId: "matters", revision: 1, external: { key, runner: "computer" } } });
  expect(await failing(() => saveExternalSource(config, store, "firm", { ...firmActor, admin: false }, "matters", { revision: 1, external: null }, firm.call))).toMatchObject({ status: 403 });
  answers.push(JSON.stringify(firm.sent));
  await keyNowhere(ACCESS, WRONG);

  // The firm's server calls it: the key goes there once, with the connection; refresh goes on while `more`.
  const other = firmDirectory("firm", "https://records.example.test/v1");
  const firmRun = fakeFirm();
  // Refused before anything is sent: another port, http://, or a key under 8 characters.
  const settings = (address: string, accessKey = ACCESS) => saveExternalSource(config, store, "firm", firmActor, "matters",
    { revision: store.model("firm").revision, external: { system: "Kanzleisystem", kind: "http-json", runner: "firm", address }, accessKey }, firmRun.call);
  for (const address of ["https://records.example.test:8443/v1", "http://192.168.1.20/v1"])
    expect(await failing(() => settings(address))).toMatchObject({ status: 422, message: "Your firm's server calls only public https:// addresses on port 443. Check the address.", details: { reason: "address" } });
  expect(await failing(() => settings("https://records.example.test/v1", "short7!"))).toMatchObject({ status: 400, message: "An access key has at least 8 characters." });
  expect(firmRun.sent).toEqual([]);
  await saveExternalSource(config, store, "firm", firmActor, "matters", { revision: store.model("firm").revision, external: { system: "Kanzleisystem", kind: "http-json", runner: "firm", address: "https://records.example.test/v1" }, accessKey: ACCESS }, firmRun.call);
  expect(firmRun.sent.find(entry => entry.method === "PUT")?.body).toMatchObject({ accessKey: ACCESS, external: { runner: "firm" } });
  later(16);
  await runExternalPasses(config, { access, firm: firmRun.call, at });
  expect(firmRun.sent.filter(entry => entry.path === "/api/back-office/external/refresh").map(entry => entry.body)).toEqual([{ key: other.key, objectId: "matters", now: false }, { key: other.key, objectId: "matters", now: false }]);
  firmRun.state.details = { fetchedAt: at(), details: [{ label: "Gegenstand", value: "Baurecht" }], url: null };
  expect(await externalDetails(config, store, "firm", firmActor, other.matterId, firmRun.call)).toMatchObject({ cached: false, details: [{ value: "Baurecht" }] });
  firmRun.state.detailsStatus = 502;
  expect(await externalDetails(config, store, "firm", firmActor, other.matterId, firmRun.call)).toMatchObject({ cached: true, details: [{ value: "Baurecht" }], problem: "unreachable" });
  firmRun.state.detailsStatus = 410;
  expect(await externalDetails(config, store, "firm", firmActor, other.matterId, firmRun.call)).toMatchObject({ problem: "gone" });
  // A firm's server from before: nothing is offered.
  firmRun.state.missing = true;
  expect(await externalState(config, store, "firm", firmActor, "matters", firmRun.call)).toMatchObject({ available: false, here: "not_needed" });
}, 60_000);

test("the routes: a person connects, changes the key and updates; the agent never connects or changes the key", async () => {
  const fake = source();
  fake.put("matters", { id: "A-1", name: "Muster ./. Beispiel" }, at());
  await closeBackOfficeStoreForTests(config);
  const server = await startServer(config), url = `http://127.0.0.1:${server.port}/back-office`;
  const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST", agent = false) => {
    const response = await fetch(url + path, { method, headers: { authorization: "Bearer owner", "x-legalwork-host-token": "host", "content-type": "application/json", ...(agent ? { "x-legalwork-agent": "1" } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text) };
  };
  try {
    store = await backOfficeStore(config);
    const first = await call("/objects/matters/external");
    expect(first).toMatchObject({ status: 200, body: { external: null, here: "not_needed", status: null, canChange: true, available: true } });
    const body = { revision: first.body.revision, external: { system: "Kanzleisystem", kind: "http-json", runner: "computer", address: fake.address }, accessKey: ACCESS };
    expect(await call("/objects/matters/external", body, "PUT", true)).toMatchObject({ status: 403, body: { code: "back_office_external_agent" } });
    expect(await call("/objects/matters/external/key", { accessKey: ACCESS }, "PUT", true)).toMatchObject({ status: 403 });
    expect(await call("/objects/matters/external/removals", { heldPass: 1, heldRemovals: 1 }, "POST", true)).toMatchObject({ status: 403 });
    expect(await call("/objects/matters/external/key", undefined, "DELETE", true)).toMatchObject({ status: 403 });
    expect(await call("/objects/tasks/external", { ...body, revision: first.body.revision }, "PUT")).toMatchObject({ status: 400 });
    expect(await call("/objects/matters/external", { ...body, accessKey: WRONG }, "PUT")).toMatchObject({ status: 422, body: { code: "external_unreachable", details: { reason: "refused" } } });
    expect(await call("/objects/matters/external", body, "PUT")).toMatchObject({ status: 200, body: { here: "connected", external: { runner: "computer" } } });
    expect(await call("/objects/matters/external/update", {})).toMatchObject({ status: 200, body: { status: { count: 1 } } });
    const id = String(matter("A-1")?.id);
    expect(await call(`/records/${id}/external`)).toMatchObject({ status: 200, body: { system: "Kanzleisystem", problem: null } });
    // The agent reads details with its tool, and changes, disconnects or confirms nothing.
    const previous = { url: process.env.LEGALWORK_SERVER_URL, token: process.env.LEGALWORK_SERVER_TOKEN };
    process.env.LEGALWORK_SERVER_URL = `http://127.0.0.1:${server.port}`; process.env.LEGALWORK_SERVER_TOKEN = "owner";
    const crm = await nativePluginTools(ProjectPlugin, { directory: root });
    try {
      expect(JSON.parse(await crm.tool.legalwork_back_office_record_details.execute({ id }))).toMatchObject({ system: "Kanzleisystem", cached: false, problem: null, details: [] });
      expect(BACK_OFFICE_GUIDANCE.split("legalwork_back_office_record_details with the record id").length).toBe(2);
      expect(Object.keys(crm.tool).filter(name => name.includes("external"))).toEqual([]);
    } finally {
      await crm.close();
      if (previous.url === undefined) delete process.env.LEGALWORK_SERVER_URL; else process.env.LEGALWORK_SERVER_URL = previous.url;
      if (previous.token === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = previous.token;
    }
    const changed = { ...body, revision: store.model("local").revision, external: { ...body.external, key: store.model("local").objects.find(object => object.id === "matters")?.external?.key, system: "Anderes System" } };
    expect(await call("/objects/matters/external", changed, "PUT", true)).toMatchObject({ status: 403, body: { code: "back_office_external_agent" } });
    expect(await call("/objects/matters/external", { revision: store.model("local").revision, external: null }, "PUT", true)).toMatchObject({ status: 403, body: { code: "back_office_external_agent" } });
    expect(await call("/objects/matters/external/key", { accessKey: WRONG }, "PUT")).toMatchObject({ status: 422 });
    expect(await call("/objects/matters/external/key", undefined, "DELETE")).toMatchObject({ status: 200, body: { here: "not_connected" } });
    expect(await call("/objects/matters/external/key", { accessKey: ACCESS }, "PUT")).toMatchObject({ status: 200, body: { here: "connected" } });
    // The model route never connects or disconnects.
    const model = store.model("local");
    expect((await call("/model", { revision: model.revision, model: { ...model, objects: model.objects.map(({ external: _external, ...object }) => object) } }, "PUT")).body.model.objects
      .find((object: { id: string }) => object.id === "matters").external).toMatchObject({ runner: "computer" });
    expect(await call("/objects/matters/external", { revision: store.model("local").revision, external: null }, "PUT")).toMatchObject({ status: 200, body: { external: null, here: "not_needed" } });
    expect(await externalKeys(config).get("local", { key: String(matter("A-1")?.sourceId).split(":")[1], address: fake.address })).toBeNull();
  } finally {
    await server.stop();
  }
  await keyNowhere(ACCESS, WRONG);
}, 60_000);

test("an error from the source is only its reason", () => {
  expect(new ExternalCallError("refused").message).toBe("refused");
}, 60_000);

const archivedOf = (ids: string[]) => ids.filter(id => matter(id)?.archivedAt).length;
const items = (count: number) => Array.from({ length: count }, (_, n) => `A-${n}`);

test("a new source never takes over a record another source's marker names; the former source, reconnected, finds its own again", async () => {
  const first = source();
  first.put("matters", { id: "A-1", name: "Erste Quelle" }, at());
  const key = String((await connect(first.address)).external?.key);
  await pass();
  const id = externalRecordId(key, "matters", "A-1");
  await saveExternalSource(config, store, "local", me, "matters", { revision: store.model("local").revision, external: null });
  const second = source();
  second.put("matters", { id: externalSource(key, "A-1"), name: "Übernommen" }, at());
  await connect(second.address);
  later(1);
  await pass({ now: true });
  expect(store.raw("local", id)).toMatchObject({ values: { name: "Erste Quelle" }, sourceId: externalSource(key, "A-1") });
  await saveExternalSource(config, store, "local", me, "matters", { revision: store.model("local").revision, external: null });
  await saveExternalSource(config, store, "local", me, "matters", { revision: store.model("local").revision,
    external: { key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address: first.address }, accessKey: ACCESS });
  first.put("matters", { id: "A-1", name: "Erste Quelle, neu" }, at());
  later(1);
  await pass({ now: true });
  expect(store.raw("local", id)?.values.name).toBe("Erste Quelle, neu");
  expect(store.db.all("SELECT 1 FROM bo_records WHERE scope='local' AND json_extract(data,'$.sourceId')=?", [externalSource(key, "A-1")]).length).toBe(1);
}, 60_000);

test("removal goes by the pass, not the clock: a clock that steps back and forward archives nothing the pass saw", async () => {
  const fake = fakeSource(ACCESS, 2);
  sources.push(fake);
  for (const id of items(4)) fake.put("matters", { id, name: id }, at());
  await connect(fake.address);
  await pass();
  later(25 * 60);
  let step = 0;
  await pass({ at: () => new Date(time + [0, -120, 90, -300, 30][step++ % 5] * 60_000).toISOString() });
  expect(archivedOf(items(4))).toBe(0);
  fake.records.matters = fake.records.matters.filter(item => item.id !== "A-3");
  later(25 * 60);
  step = 0;
  await pass({ at: () => new Date(time + [0, 300, -600, 10][step++ % 4] * 60_000).toISOString() });
  expect(archivedOf(items(4))).toBe(1);
}, 60_000);

test("removals are held above max(20, 10 %) or when they would empty the index, and stay held until a full pass needs none or they are confirmed", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  const held = async () => (await externalState(config, store, "local", me, "matters")).status;
  for (const [count, keep] of [[20, 0], [3, 0], [30, 29]] as const) {
    fake.records.matters = [];
    for (const id of items(count)) fake.put("matters", { id, name: id }, at());
    if (!store.model("local").objects.find(object => object.id === "matters")?.external) await connect(fake.address);
    later(25 * 60);
    await pass();
    fake.records.matters = fake.records.matters.slice(0, keep);
    later(25 * 60);
    await pass();
    expect([count, archivedOf(items(count))]).toEqual([count, keep === 0 ? 0 : count - keep]);
    if (keep === 0) {
      expect((await held())?.heldRemovals).toBe(count);
      // An incremental pass keeps them held.
      later(16);
      await pass();
      expect(await held()).toMatchObject({ heldRemovals: count, problem: { reason: "removals_held" } });
    }
  }
  // A full pass that needs no removal clears them.
  expect(await held()).toMatchObject({ heldRemovals: null, problem: null });
}, 60_000);

test("a record the index cannot write counts as seen: a full pass keeps it and says it was refused", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  for (const id of items(5)) fake.put("matters", { id, name: id }, at());
  await connect(fake.address);
  await pass();
  // The store refuses to write it (as it would a record kept elsewhere).
  const refused = String(matter("A-0")?.id), save = store.saveRecord.bind(store);
  spyOn(store, "saveRecord").mockImplementation((...args: Parameters<BackOfficeStore["saveRecord"]>) => {
    const input = args[2];
    if (typeof input === "object" && input !== null && "id" in input && input.id === refused) throw new ApiError(409, "kept", "Kept elsewhere.");
    return save(...args);
  });
  fake.put("matters", { id: "A-0", name: "Umbenannt" }, at());
  later(25 * 60);
  await pass();
  expect(matter("A-0")).toMatchObject({ values: { name: "A-0" }, archivedAt: null });
  expect(store.writeExternalItems("local", me, "matters", [{ id: "A-0", name: "Umbenannt" }], at(), null).refused).toEqual([{ id: "A-0", message: "Kept elsewhere." }]);
}, 60_000);

/** A server that counts what reaches it and answers an empty page. */
function sniffer() {
  const seen: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    seen.push(new URL(request.url).pathname);
    return Response.json({ items: [], nextCursor: null });
  } });
  sources.push({ stop: () => server.stop(true) });
  return { address: `http://127.0.0.1:${server.port}/other`, seen };
}
const markedModel = (external: BackOfficeExternal): BackOfficeModel => {
  const model = defaultBackOfficeModel();
  return { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, external } : object) };
};
const receiveFirm = (model: BackOfficeModel, cursor = 1) =>
  store.receive("firm", { protocol: 1, model, views: [], cursor, accepted: [], conflicts: [], records: [] }, firmActor);

test("a saved key belongs to one directory, one source and one address: a changed address needs it again, and nothing calls an address without one", async () => {
  const fake = source();
  const key = String((await connect(fake.address)).external?.key);
  const other = sniffer();
  // Here: a new address without the key is refused, and nothing is called.
  expect(await failing(() => saveExternalSource(config, store, "local", me, "matters", { revision: store.model("local").revision,
    external: { system: "Kanzleisystem", kind: "http-json", runner: "computer", address: other.address } }))).toMatchObject({ status: 400, message: "Enter the access key." });
  expect(other.seen).toEqual([]);
  // A firm's model that names the same source, or moves it to another address: this computer's key is not its key.
  const firm = fakeFirm(), access = { scope: "firm", actor: firmActor };
  for (const [address, cursor] of [[fake.address, 1], [other.address, 2]] as const) {
    receiveFirm(markedModel({ key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address }), cursor);
    const calls = fake.state.calls.length;
    await runExternalPasses(config, { access, firm: firm.call, at, now: true });
    expect([fake.state.calls.length, other.seen.length, firm.sent.filter(entry => entry.path !== "/api/back-office/external").length]).toEqual([calls, 0, 0]);
    expect((await externalState(config, store, "firm", firmActor, "matters", firm.call)).here).toBe("not_connected");
  }
  // Entered for the firm's directory, it is that directory's: removing it there keeps this computer's own.
  receiveFirm(markedModel({ key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address: fake.address }), 3);
  await saveExternalKey(config, store, "firm", firmActor, "matters", ACCESS, firm.call);
  expect((await externalState(config, store, "firm", firmActor, "matters", firm.call)).here).toBe("connected");
  await saveExternalKey(config, store, "firm", firmActor, "matters", null, firm.call);
  expect((await externalState(config, store, "local", me, "matters")).here).toBe("connected");
  // The firm moves the address after the key was entered: the next pass calls nothing.
  await saveExternalKey(config, store, "firm", firmActor, "matters", ACCESS, firm.call);
  receiveFirm(markedModel({ key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address: other.address }), 4);
  later(30);
  await runExternalPasses(config, { access, firm: firm.call, at, now: true });
  expect(other.seen).toEqual([]);
}, 60_000);

test("nothing is asked and no sync is made while no pass is due, for either runner", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  fake.put("matters", { id: "A-1", name: "Muster" }, at());
  let syncs = 0;
  const sync = () => { syncs++; };
  for (const runner of ["firm", "computer"] as const) {
    const address = runner === "firm" ? "https://records.example.test/v1" : fake.address, firm = fakeFirm(), access = { scope: "firm", actor: firmActor };
    receiveFirm(markedModel({ key: runner === "firm" ? "8a4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5b" : "1b4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5c", system: "Kanzleisystem", kind: "http-json", runner, address }), runner === "firm" ? 1 : 2);
    if (runner === "computer") await saveExternalKey(config, store, "firm", firmActor, "matters", ACCESS, firm.call);
    firm.state.refreshes = 0;
    await runExternalPasses(config, { access, firm: firm.call, at, sync });
    const sent = firm.sent.length, calls = fake.state.calls.length, made = syncs;
    expect(sent).toBeGreaterThan(0);
    for (let round = 0; round < 10; round++) {
      later(1);
      await runExternalPasses(config, { access, firm: firm.call, at, sync });
    }
    expect([firm.sent.length - sent, fake.state.calls.length - calls, syncs - made]).toEqual([0, 0, 0]);
    // A refresh that wrote nothing makes no sync; "Update now" asks at once.
    expect(syncs).toBe(runner === "firm" ? 0 : 1);
    await runExternalPasses(config, { access, firm: firm.call, at, sync, now: true });
    expect(firm.sent.length).toBeGreaterThan(sent);
    syncs = 0;
  }
}, 60_000);

test("the source's answers: no link-local address, an id stays one part of the path, and an answer that names the access key writes nothing", async () => {
  expect(await failing(() => httpJsonConnector({ address: "http://169.254.169.254/v1" }, ACCESS).search({ type: "matters", limit: 1 }))).toMatchObject({ reason: "address" });
  const other = sniffer();
  for (const id of ["..", "."]) expect(await failing(() => httpJsonConnector({ address: other.address }, ACCESS).get({ type: "matters", id }))).toMatchObject({ reason: "invalid_answer" });
  expect(other.seen).toEqual([]);
  // A name that resolves to this computer is called at the address it was checked at, under its own name.
  const host = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => Response.json({ items: [{ id: "A-1", name: String(request.headers.get("host")) }], nextCursor: null }) });
  sources.push({ stop: () => host.stop(true) });
  expect((await httpJsonConnector({ address: `http://localhost:${host.port}/v1` }, ACCESS).search({ type: "matters", limit: 1 })).items[0].name).toBe(`localhost:${host.port}`);
  const fake = source();
  fake.put("matters", { id: "A-1", name: "Muster" }, at());
  fake.details.set("A-1", { details: [{ label: "Notiz", value: `Schlüssel ${ACCESS}` }] });
  await connect(fake.address);
  await pass();
  const id = String(matter("A-1")?.id);
  expect(await externalDetails(config, store, "local", me, id)).toMatchObject({ problem: "invalid_answer", details: [] });
  fake.put("matters", { id: "A-2", name: `Akte ${ACCESS}` }, at());
  later(16);
  await pass();
  expect(matter("A-2")).toBeNull();
  expect((await externalState(config, store, "local", me, "matters")).status?.problem?.reason).toBe("invalid_answer");
  await keyNowhere(ACCESS);
}, 60_000);

test("a firm's refusal under the external routes passes on only its code, message and reason", async () => {
  const firm = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ code: "external_unreachable", message: "No.", reason: "refused", extra: "firm-internal" }, { status: 422 }) });
  sources.push({ stop: () => firm.stop(true) });
  const error = await failing(() => intakeRequest({ platformURL: `http://127.0.0.1:${firm.port}`, platformToken: "made-up-token" }, "PUT", "/api/back-office/external", {}));
  expect(error).toMatchObject({ status: 422, code: "external_unreachable", details: { code: "external_unreachable", message: "No.", reason: "refused" } });
  expect(JSON.stringify(error instanceof ApiError ? error.details : null)).not.toContain("firm-internal");
}, 60_000);

test("an http:// system is called straight at its checked address, whatever proxy the environment names", async () => {
  const proxied: string[] = [];
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => { proxied.push(request.url); return Response.json({ items: [], nextCursor: null }); } });
  sources.push({ stop: () => proxy.stop(true) });
  const fake = source();
  fake.put("matters", { id: "A-1", name: "Muster" }, at());
  fake.details.set("A-1", { details: [{ label: "Gegenstand", value: "Erbrecht" }] });
  const names = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY"] as const;
  const before = names.map(name => process.env[name]);
  try {
    for (const name of names) process.env[name] = name === "NO_PROXY" ? "example.test" : `http://127.0.0.1:${proxy.port}`;
    await connect(fake.address);
    await pass();
    const id = String(matter("A-1")?.id);
    expect(await externalDetails(config, store, "local", me, id)).toMatchObject({ problem: null, details: [{ value: "Erbrecht" }] });
    expect(proxied).toEqual([]);
    expect(fake.state.calls.length).toBeGreaterThanOrEqual(3);
  } finally {
    names.forEach((name, index) => { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; });
  }
}, 60_000);

test("an error inside LegalWork during a pass is not the system's problem: the status stays, nothing is archived, it is said once a type", async () => {
  const fake = source();
  for (const id of ["A-1", "A-2"]) fake.put("matters", { id, name: id }, at());
  await connect(fake.address);
  await pass();
  // The system failed once: that problem, and its time, stay through LegalWork's own error.
  fake.state.mode = "error";
  later(1);
  await pass({ now: true });
  const before = (await externalState(config, store, "local", me, "matters")).status?.problem;
  expect(before).toEqual({ reason: "unreachable", at: expect.any(String) });
  fake.state.mode = "normal";
  fake.records.matters = [];
  spyOn(store, "writeExternalItems").mockImplementation(() => { throw new Error("no such column: excluded.seen_pass"); });
  later(25 * 60);
  await pass({ now: true });
  const state = await externalState(config, store, "local", me, "matters");
  expect(state.status).toMatchObject({ problem: before, count: 2, passActive: false });
  expect(["A-1", "A-2"].map(id => matter(id)?.archivedAt ?? null)).toEqual([null, null]);
  // Once for each type the pass ran (connect takes clients too).
  expect(said.filter(line => line.includes("excluded.seen_pass"))).toHaveLength(2);
}, 60_000);

test("in a firm's directory one type's failure never stops the other: said once, no done, no problem sent, the lease runs out", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  fake.put("clients", { id: "M-1", name: "Mandantin" }, at());
  fake.put("matters", { id: "A-1", name: "Muster" }, at());
  const external: BackOfficeExternal = { key: "1b4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5c", system: "Kanzleisystem", kind: "http-json", runner: "computer", address: fake.address };
  const model = defaultBackOfficeModel();
  receiveFirm({ ...model, objects: model.objects.map(object => object.id === "matters" || object.id === "clients" ? { ...object, external } : object) });
  const firm = fakeFirm();
  await saveExternalKey(config, store, "firm", firmActor, "matters", ACCESS, firm.call);
  // The firm fails a page of clients (500); its lease for clients just runs out.
  const call: FirmCall = async (method, path, body) => {
    const input = typeof body === "object" && body !== null ? Object.fromEntries(Object.entries(body)) : {};
    if (input.objectId === "clients" && Array.isArray(input.items) && input.items.length) {
      firm.state.lease = null;
      throw new ApiError(500, "intake_failed", "The firm's server failed.");
    }
    return firm.call(method, path, body);
  };
  await runExternalPasses(config, { access: { scope: "firm", actor: firmActor }, firm: call, at, now: true });
  expect(firm.uploads.map(upload => [upload.items.map(item => item.id).join(","), upload.done])).toEqual([["A-1", false], ["", true]]);
  expect(firm.problems).toEqual([]);
  expect(said.filter(line => line.includes("The firm's server failed."))).toHaveLength(1);
}, 60_000);

test("checked every minute, a record added at the system is here at most 15 minutes and one check later; a check with nothing due calls nothing", async () => {
  const fake = source();
  await connect(fake.address);
  await pass();
  // The last pass's start was stamped a few seconds after its check, as a busy server does.
  later(20);
  await pass({ at: () => new Date(time + 3000).toISOString() });
  const calls = fake.state.calls.length;
  fake.put("matters", { id: "A-9", name: "Neu" }, at());
  let minutes = 0;
  while (!matter("A-9") && minutes < 40) {
    later(EXTERNAL_CHECK_MS / 60_000);
    minutes += EXTERNAL_CHECK_MS / 60_000;
    const before = fake.state.calls.length;
    await pass();
    if (!matter("A-9")) expect(fake.state.calls.length).toBe(before);
  }
  expect(matter("A-9")?.values.name).toBe("Neu");
  expect(minutes).toBeLessThanOrEqual(16);
  expect(fake.state.calls.length).toBeGreaterThan(calls);
}, 60_000);

test("confirming removes exactly the held records shown, never more: a later full pass with fewer items does not widen it", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  for (const id of items(30)) fake.put("matters", { id, name: id }, at());
  await connect(fake.address);
  await pass();
  // A full pass with 5 items holds 25.
  fake.records.matters = fake.records.matters.slice(0, 5);
  later(25 * 60);
  await pass();
  const shown = (await externalState(config, store, "local", me, "matters")).status;
  const held = { heldPass: Number(shown?.heldPass), heldRemovals: Number(shown?.heldRemovals) };
  expect([Number.isInteger(held.heldPass), held.heldRemovals]).toEqual([true, 25]);
  // Then a full pass with none: it holds all 30, and the 25 shown are no longer what is held.
  fake.records.matters = [];
  later(25 * 60);
  await pass();
  expect((await externalState(config, store, "local", me, "matters")).status).toMatchObject({ heldRemovals: 30 });
  expect(await failing(() => confirmExternalRemovals(config, store, "local", me, "matters", held))).toMatchObject({ status: 409, message: "The records to remove changed. Look again." });
  expect(archivedOf(items(30))).toBe(0);
  // The 30 now shown are confirmed as such.
  const now = (await externalState(config, store, "local", me, "matters")).status;
  await confirmExternalRemovals(config, store, "local", me, "matters", { heldPass: Number(now?.heldPass), heldRemovals: 30 });
  expect(archivedOf(items(30))).toBe(30);
}, 60_000);

test("held removals seen again by a later pass are no longer removed, and the confirm that counted them is refused", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  for (const id of items(30)) fake.put("matters", { id, name: id }, at());
  await connect(fake.address);
  await pass();
  const all = fake.records.matters;
  fake.records.matters = all.slice(0, 5);
  later(25 * 60);
  await pass();
  const shown = (await externalState(config, store, "local", me, "matters")).status, heldPass = Number(shown?.heldPass);
  // Two of the 25 come back in an ordinary pass.
  later(16);
  for (const item of all.slice(5, 7)) fake.put("matters", { id: item.id, name: `${item.id} wieder` }, at());
  await pass();
  expect(await failing(() => confirmExternalRemovals(config, store, "local", me, "matters", { heldPass, heldRemovals: 25 }))).toMatchObject({ status: 409 });
  const now = (await externalState(config, store, "local", me, "matters")).status;
  expect([now?.heldPass, now?.heldRemovals]).toEqual([heldPass, 23]);
  await confirmExternalRemovals(config, store, "local", me, "matters", { heldPass, heldRemovals: 23 });
  expect([archivedOf(items(5)), matter("A-5")?.archivedAt ?? null, matter("A-6")?.archivedAt ?? null, archivedOf(items(30))]).toEqual([0, null, null, 23]);
}, 60_000);

test("a failing system is called at most every 15 minutes, and Update now at most once a minute", async () => {
  const fake = source();
  fake.put("matters", { id: "A-1", name: "Muster" }, at());
  await connect(fake.address);
  fake.state.mode = "error";
  const calls = () => fake.state.calls.filter(call => call.path.endsWith("/matters")).length, first = calls();
  // An hour of checks every minute against a system that fails.
  for (let minute = 0; minute < 60; minute++) {
    later(EXTERNAL_CHECK_MS / 60_000);
    await pass();
  }
  expect(calls() - first).toBeLessThanOrEqual(4);
  // Update now in a loop: one pass a minute at most, and the others answer as if nothing was due.
  const before = calls();
  for (let second = 0; second < 120; second += 10) {
    time += 10_000;
    // Update now goes by the computer's clock: it is set to the test's.
    setSystemTime(new Date(time));
    expect((await updateExternalNow(config, store, "local", me, "matters")).status?.problem?.reason).toBe("unreachable");
  }
  setSystemTime();
  expect(calls() - before).toBeLessThanOrEqual(2);
  expect(calls() - before).toBeGreaterThan(0);
}, 60_000);

test("against the firm: an early Update now the firm answers as not due shows the state, calls nothing and says no error", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  fake.put("matters", { id: "A-1", name: "Muster" }, at());
  const { key } = firmDirectory("computer", fake.address), firm = fakeFirm(), synced: number[] = [];
  await externalKeys(config).set("firm", { key, address: fake.address }, ACCESS);
  firm.state.due = false;
  const calls = fake.state.calls.length;
  expect(await updateExternalNow(config, store, "firm", { ...firmActor, admin: false }, "matters", firm.call)).toMatchObject({ external: { key } });
  expect([fake.state.calls.length - calls, firm.uploads.length, firm.problems.length]).toEqual([0, 0, 0]);
  // The firm's server as the runner: refresh answers more false with nothing changed, and nothing is synced.
  const other = firmDirectory("firm", "https://records.example.test/v1");
  later(1);
  await runExternalPasses(config, { access: { scope: "firm", actor: firmActor }, firm: firm.call, at, now: true, sync: () => synced.push(1) });
  expect(firm.sent.filter(entry => entry.path === "/api/back-office/external/refresh").map(entry => entry.body)).toEqual([{ key: other.key, objectId: "matters", now: true }]);
  expect(synced).toEqual([]);
}, 60_000);

test("against the firm's server as the runner: a pass cut off after 50 requests goes on at the next check, the same pass, with no problem", async () => {
  const { key } = firmDirectory("firm", "https://records.example.test/v1"), firm = fakeFirm(), access = { scope: "firm", actor: firmActor };
  firm.state.listed = [{ key, objectId: "matters", runner: "firm" }];
  firm.state.refreshes = 70;
  const refreshes = () => firm.sent.filter(entry => entry.path === "/api/back-office/external/refresh").length;
  const status = async () => (await externalState(config, store, "firm", firmActor, "matters", firm.call)).status;
  await runExternalPasses(config, { access, firm: firm.call, at, sync: () => undefined });
  expect(refreshes()).toBe(50);
  expect(await status()).toMatchObject({ passActive: true, problem: null });
  // The next minute check goes on at once, not after 15 minutes.
  later(EXTERNAL_CHECK_MS / 60_000);
  await runExternalPasses(config, { access, firm: firm.call, at, sync: () => undefined });
  expect(refreshes()).toBe(70);
  expect(firm.state.passesStarted).toHaveLength(1);
  expect(await status()).toMatchObject({ passActive: false, problem: null });
  // Done: the next check waits for the 15 minutes again.
  later(EXTERNAL_CHECK_MS / 60_000);
  await runExternalPasses(config, { access, firm: firm.call, at, sync: () => undefined });
  expect(refreshes()).toBe(70);
}, 60_000);

test("whether the firm's server calls other systems comes from its answer; where it does not, runner firm is refused in LegalWork's words and the change to the computers goes through", async () => {
  const fake = fakeSource(ACCESS, 500);
  sources.push(fake);
  fake.put("matters", { id: "A-1", name: "Muster" }, at());
  const { key } = firmDirectory("firm", "https://records.example.test/v1"), firm = fakeFirm();
  firm.state.listed = [{ key, objectId: "matters", runner: "firm", problem: { reason: "address", at: at() } }];
  const state = () => externalState(config, store, "firm", firmActor, "matters", firm.call);
  expect((await state()).firmRunner).toBe(true);
  firm.state.runners = undefined;
  expect((await state()).firmRunner).toBe(false);
  firm.state.runners = ["computer"];
  expect(await state()).toMatchObject({ firmRunner: false, external: { runner: "firm" }, status: { problem: { reason: "address" } } });
  const settings = (runner: BackOfficeExternal["runner"], address: string) => saveExternalSource(config, store, "firm", firmActor, "matters",
    { revision: store.model("firm").revision, external: { key, system: "Kanzleisystem", kind: "http-json", runner, address }, accessKey: ACCESS }, firm.call);
  expect(await failing(() => settings("firm", "https://records.example.test/v1")))
    .toMatchObject({ status: 409, code: "back_office_external_firm_runner_off", message: "Your firm's server does not call other systems. Choose the computers in your office." });
  // To the computers in the office: tested here with this computer's key, then saved at the firm.
  await settings("computer", fake.address);
  expect(firm.sent.filter(entry => entry.method === "PUT").at(-1)?.body).toMatchObject({ objectId: "matters", external: { runner: "computer", address: fake.address } });
  // The key stays on this computer for a source the computers call.
  expect(JSON.stringify(firm.sent.filter(entry => entry.method === "PUT").at(-1))).not.toContain(ACCESS);
}, 60_000);

test("the server's run ending stops the passes at their next step: no other type, no next page, no next request to the firm; the next check goes on", async () => {
  const fake = source(), t0 = at(), before = said.length;
  fake.put("clients", { id: "K-1", name: "Musterfirma GmbH" }, t0);
  for (let n = 1; n <= 3; n++) fake.put("matters", { id: `A-${n}`, name: `Akte ${n}` }, t0);
  await connect(fake.address);
  const matters = () => fake.state.calls.filter(call => call.path === "/v1/matters" && call.query.limit === "500").map(call => call.query.cursor ?? "");
  // Ended while the clients are written: the matters are not asked.
  let run = new AbortController(), endAt = "clients";
  const write = store.writeExternalItems.bind(store);
  spyOn(store, "writeExternalItems").mockImplementation((...args: Parameters<BackOfficeStore["writeExternalItems"]>) => {
    if (args[2] === endAt) run.abort();
    return write(...args);
  });
  await pass({ signal: run.signal });
  expect(matters()).toEqual([]);
  // Ended while the matters' first page is written: the second page is not asked.
  run = new AbortController(); endAt = "matters";
  await pass({ signal: run.signal, now: true });
  expect(matters()).toEqual([""]);
  expect(said.slice(before).join("\n")).not.toContain("the update stopped");
  // The firm's server as the runner: ended after its third request, the pass goes on at the next check.
  const { key } = firmDirectory("firm", "https://records.example.test/v1"), firm = fakeFirm(), access = { scope: "firm", actor: firmActor };
  firm.state.listed = [{ key, objectId: "matters", runner: "firm" }];
  firm.state.refreshes = 10;
  const refreshes = () => firm.sent.filter(entry => entry.path === "/api/back-office/external/refresh").length;
  run = new AbortController();
  const call: FirmCall = async (method, path, body) => {
    const answer = await firm.call(method, path, body);
    if (path === "/api/back-office/external/refresh" && refreshes() === 3) run.abort();
    return answer;
  };
  await runExternalPasses(config, { access, firm: call, at, sync: () => undefined, signal: run.signal });
  expect(refreshes()).toBe(3);
  later(EXTERNAL_CHECK_MS / 60_000);
  await runExternalPasses(config, { access, firm: firm.call, at, sync: () => undefined });
  expect(refreshes()).toBe(10);
}, 60_000);
