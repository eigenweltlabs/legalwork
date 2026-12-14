// Run by data-service's integration test ("records from another system, end to end", data-service.test.ts):
// LegalWork's computers (this server's routes, store, sync and passes, unchanged) against the firm's own data
// service on a disposable Postgres, over HTTP, with a made-up source system (external.test-support.ts) on a
// loopback port. The firm's server reaches the same source through the firm's test seam (the integration
// test relays https://records.example.test to it, `/__fixture/source`). Part "computers": the computers run
// the passes; "firm": the firm's server does; "switch": from one to the other and back, and disconnect;
// "assistant": the assistant's tools and what it may not do. Every refusal is checked as the screens show it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BackOfficeModelSchema, BackOfficeRecordSchema, BackOfficeSnapshotSchema } from "./schema.js";
import { backOfficeStore, type BackOfficeStore } from "./store.js";
import { cancelScheduledBackOfficeSync, syncBackOffice } from "./sync.js";
import { backOfficeAccess } from "./access.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { fakeSource } from "./external.test-support.js";
import { EXTERNAL_FIRM_ADDRESS_TEXT, EXTERNAL_LIMITS } from "./external.js";
import { externalRecordId } from "./external-ids.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../org-policy.js";
import { startServer } from "../server.js";
import { nativePluginTools } from "../opencode-plugins/native-plugin-test-support.js";
import ProjectPlugin from "../opencode-plugins/legalwork-project-tools.js";
import type { ServerConfig } from "../types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), orgId: z.string(), admin: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()),
  part: z.enum(["computers", "firm", "switch", "assistant"]) }).parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const scope = settings.orgId;
const root = await mkdtemp(join(tmpdir(), "legalwork-external-records-"));
// The servers' own data stays out of the user's home.
process.env.LEGALWORK_DATA_DIR = join(root, "data");

// Made-up keys only.
const ACCESS = "made-up-access-key-5d1e7c", WRONG = "made-up-wrong-key-8a2f";
const SYSTEM = "Kanzleisystem", FIRM_ADDRESS = "https://records.example.test/v1";

// Every request of the computers to the firm's routes for other systems, counted; the firm's request limits reset before each.
const network = globalThis.fetch;
const firmCalls: { path: string; body: unknown }[] = [];
globalThis.fetch = Object.assign(async (target: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url;
  if (url.startsWith(`${settings.url}/api/back-office`)) {
    await network(`${settings.url}/__fixture/limits`, { method: "POST" });
    if (url.includes("/api/back-office/external")) firmCalls.push({ path: new URL(url).pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
  }
  return network(target, init);
}, { preconnect: network.preconnect });

/** The integration test's own steps: the relay to the source, a minute or a day later at the firm. */
async function step(name: "source" | "minute" | "day", body: unknown = {}) {
  const response = await network(`${settings.url}/__fixture/${name}`, { method: "POST", body: JSON.stringify(body) });
  assert.equal(response.status, 200, `/__fixture/${name}`);
}
/** The firm's routes as a user calls them (only to set up what the computers do not: a record's sharing). */
async function firm(user: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const served = async (user: string) => BackOfficeSnapshotSchema.parse(await firm(user, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] }));
/** A record shared only with one user, as their desktop changes it. */
async function onlyFor(user: string, id: string) {
  const fresh = await served(settings.admin), model = BackOfficeModelSchema.parse(fresh.model);
  const record = fresh.records.map(item => BackOfficeRecordSchema.parse(item)).find(item => item.id === id);
  assert.ok(record, `the admin reads ${id}`);
  const answer = BackOfficeSnapshotSchema.parse(await firm(settings.admin, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [{
    id: randomUUID(), kind: "record", baseRevision: record.revision, schemaRevision: model.revision, changedFields: [], changedMetadata: ["sharing"],
    data: { ...record, values: {}, access: "org", members: [], sourceId: undefined, sharing: { entries: [{ kind: "user", id: user, role: "manage" }], follows: false } } }] }));
  assert.deepEqual(answer.conflicts, []);
}

// The screens' words (apps/app/src/i18n/locales/en.ts), and how the Settings and the record panel turn an answer
// into them (apps/app/src/react-app/domains/back-office/external-settings.tsx, externalFailure and externalProblemText).
const catalog = await readFile(new URL("../../../app/src/i18n/locales/en.ts", import.meta.url), "utf8");
function screen(base: string, values: Record<string, string | number> = {}) {
  // A count picks the plural form (`_one`, `_other`).
  const key = typeof values.count === "number" ? `${base}_${values.count === 1 ? "one" : "other"}` : base;
  const found = new RegExp(`"${key.replace(/\./g, "\\.")}": "((?:[^"\\\\]|\\\\.)*)"`).exec(catalog);
  assert.ok(found, `the screens have ${key}`);
  return z.string().parse(JSON.parse(`"${found[1]}"`)).replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
}
const PROBLEMS = ["unreachable", "refused", "invalid_answer", "too_large", "address", "timeout", "removals_held"];
const problemText = (reason: string, runner: string) =>
  screen(runner === "firm" && (reason === "address" || reason === "unreachable") ? `back_office.external.problem_firm.${reason}` : `back_office.external.problem.${reason}`);
const ErrorSchema = z.object({ code: z.string(), message: z.string(), details: z.object({ reason: z.string().optional() }).passthrough().nullish() });
/** What the Settings show for a refused request. */
function shown(answer: Answer, runner = "computer") {
  const error = ErrorSchema.parse(answer.body), reason = error.details?.reason;
  return reason && PROBLEMS.includes(reason) ? problemText(reason, runner) : error.message;
}

const StateSchema = z.object({
  objectId: z.string(), revision: z.number(), canChange: z.boolean(), available: z.boolean(), here: z.enum(["not_needed", "connected", "not_connected"]),
  external: z.object({ key: z.string(), system: z.string(), runner: z.enum(["computer", "firm"]), address: z.string() }).nullable(),
  status: z.object({ count: z.number(), keySaved: z.boolean(), runner: z.string(), lastUpdatedAt: z.string().nullable(), heldRemovals: z.number().nullable(),
    heldPass: z.number().nullable(), passActive: z.boolean(), problem: z.object({ reason: z.string() }).nullable() }).nullable(),
  archived: z.number().optional(),
});
const DetailsSchema = z.object({ system: z.string(), fetchedAt: z.string().nullable(), cached: z.boolean(), details: z.array(z.object({ label: z.string(), value: z.string() })),
  url: z.string().nullable(), problem: z.string().nullable() });
type Answer = { status: number; body: unknown };

type Desk = { user: string; config: ServerConfig; store: BackOfficeStore; port: number; stop: () => void | Promise<void> };
const desks: Desk[] = [];
/** A member's computer, signed in to the firm with record sync on, its server running as the app runs it. */
async function desk(user: string, label: string): Promise<Desk> {
  const directory = join(root, label);
  await mkdir(directory, { recursive: true });
  const config = backOfficeTestConfig(directory, { token: `fixture-${label}`, hostToken: `host-${label}`, authorizedRoots: [directory], projectsDirectory: join(directory, "projects") });
  await writeEigenweltConnection(config, {
    account: { userId: user, orgId: scope, orgName: "Integration firm", userName: null, userEmail: null, orgRole: user === settings.admin ? "org:admin" : "org:member" },
    platformURL: settings.url, platformToken: settings.tokens[user], accessTokenExpiresAt: Date.now() + 30 * 86_400_000,
  });
  await scheduleOrgPolicySync(config, { force: true });
  await backOfficeAccess(config, true);
  const server = await startServer(config);
  const made = { user, config, store: await backOfficeStore(config), port: server.port, stop: () => server.stop() };
  desks.push(made);
  await sync(made);
  return made;
}
/** A route of the computer's, as the screens call it (team records); `agent`: as the assistant calls it. */
async function local(at: Desk, method: string, path: string, body?: unknown, agent = false): Promise<Answer> {
  const response = await network(`http://127.0.0.1:${at.port}/back-office${path}${path.includes("?") ? "&" : "?"}scope=team`, { method,
    headers: { authorization: `Bearer ${at.config.token}`, "x-legalwork-host-token": String(at.config.hostToken), "content-type": "application/json", ...(agent ? { "x-legalwork-agent": "back-office" } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
function ok(answer: Answer, what: string) {
  assert.equal(answer.status, 200, `${what}: ${JSON.stringify(answer.body).slice(0, 1500)}`);
  return answer.body;
}
const state = async (at: Desk, objectId = "matters") => StateSchema.parse(ok(await local(at, "GET", `/objects/${objectId}/external`), `${at.user}'s Settings of ${objectId}`));
/** "Update now", a minute after the last pass (the firm's 60-second rule). */
async function update(at: Desk, objectId = "matters") {
  await step("minute");
  return StateSchema.parse(ok(await local(at, "POST", `/objects/${objectId}/external/update`, {}), `${at.user}'s Update now of ${objectId}`));
}
const details = async (at: Desk, id: string) => DetailsSchema.parse(ok(await local(at, "GET", `/records/${encodeURIComponent(id)}/external`), `${at.user}'s details of ${id}`));
async function sync(at: Desk) {
  cancelScheduledBackOfficeSync(at.config);
  await syncBackOffice(at.config);
}
const holds = (at: Desk) => at.store.db.all("SELECT data FROM bo_records WHERE scope=? ORDER BY id", [scope]).map(row => BackOfficeRecordSchema.parse(JSON.parse(String(row.data))));
const held = (at: Desk, id: string) => holds(at).find(record => record.id === id);
const named = (count: number) => count === 1 ? "matter" : "matters";

const source = fakeSource(ACCESS, 2);
const t0 = new Date().toISOString();
const later = () => new Date().toISOString();
for (const id of ["K-1", "K-2"]) source.put("clients", { id, name: `Mandant ${id}`, clientNumber: id.slice(2) }, t0);
for (let n = 1; n <= 25; n++) source.put("matters", { id: `A-${n}`, name: `Akte A-${n}`, fileNumber: `${n}/26`, ...(n === 1 ? { clientIds: ["K-1"] } : {}) }, t0);
source.details.set("A-1", { details: [{ label: "Gericht", value: "LG Berlin" }], url: "https://records.example.test/akten/A-1" });
const computerSource = { system: SYSTEM, kind: "http-json", runner: "computer", address: source.address };
const firmSource = { system: SYSTEM, kind: "http-json", runner: "firm", address: FIRM_ADDRESS };
const matterId = (key: string, id: string) => externalRecordId(key, "matters", id);
/** The source's calls since `from`: by whom (`firm`: the firm's server) and whether full (no changedSince). */
const listed = (from: number, type = "matters") => source.state.calls.slice(from).filter(call => call.path === `/v1/${type}` && call.query.limit === "500");

/** Connect as the admin's Settings do, after the refusals of each kind; the state. */
async function connect(ada: Desk, external: typeof computerSource, accessKey = ACCESS) {
  const { revision } = await state(ada);
  return StateSchema.parse(ok(await local(ada, "PUT", "/objects/matters/external", { revision, external, accessKey, alsoClients: true }), "connect"));
}

async function computers() {
  const [ada, max, tim] = [await desk(settings.admin, "ada"), await desk(settings.member, "max"), await desk(settings.third, "tim")];
  const before = await state(ada);
  assert.deepEqual([before.external, before.here, before.canChange, before.available], [null, "not_needed", true, true]);
  assert.equal((await state(max)).canChange, false);

  // Refused at connect, each as the Settings show it; nothing is saved.
  const refused = async (external: typeof computerSource, accessKey: string, reason: string) => {
    const answer = await local(ada, "PUT", "/objects/matters/external", { revision: before.revision, external, accessKey, alsoClients: true });
    assert.deepEqual([answer.status, ErrorSchema.parse(answer.body).code, ErrorSchema.parse(answer.body).details?.reason], [422, "external_unreachable", reason], JSON.stringify(answer.body));
    assert.equal(shown(answer), problemText(reason, "computer"));
  };
  await refused(computerSource, WRONG, "refused");
  await refused({ ...computerSource, address: "http://127.0.0.1:9/v1" }, ACCESS, "unreachable");
  await refused({ ...computerSource, address: "http://8.8.8.8/v1" }, ACCESS, "address");
  for (const [mode, reason] of [["invalid", "invalid_answer"], ["large", "too_large"]] as const) {
    source.state.mode = mode;
    await refused(computerSource, ACCESS, reason);
  }
  source.state.mode = "slow";
  EXTERNAL_LIMITS.ms = 100;
  await refused(computerSource, ACCESS, "timeout");
  EXTERNAL_LIMITS.ms = 10_000;
  source.state.mode = "normal";
  const noKey = await local(ada, "PUT", "/objects/matters/external", { revision: before.revision, external: computerSource, alsoClients: true });
  assert.deepEqual([noKey.status, shown(noKey)], [400, "Enter the access key."]);
  const agent = await local(ada, "PUT", "/objects/matters/external", { revision: before.revision, external: computerSource, accessKey: ACCESS }, true);
  assert.deepEqual([agent.status, ErrorSchema.parse(agent.body).code], [403, "back_office_external_agent"]);
  const member = await local(max, "PUT", "/objects/matters/external", { revision: before.revision, external: computerSource, accessKey: ACCESS });
  assert.deepEqual([member.status, shown(member)], [403, "Only firm administrators can connect or disconnect another system."]);
  assert.equal((await state(ada)).external, null);

  // Connected, clients too; the first full pass writes the index at the firm.
  const connected = await connect(ada, computerSource);
  assert.deepEqual([connected.here, connected.external?.runner], ["connected", "computer"]);
  const key = String(connected.external?.key);
  await update(ada, "clients");
  const first = await update(ada);
  // keySaved is the firm's own key: none for the computers' runner.
  assert.deepEqual([first.status?.count, first.status?.problem, first.status?.keySaved, first.here], [25, null, false, "connected"]);
  const a = (n: number) => matterId(key, `A-${n}`);
  assert.equal((await served(settings.member)).records.filter(record => record.objectId === "matters" && record.sourceId?.startsWith(`external:${key}:`)).length, 25);

  // The member's computer receives them by sync, and has no key for the system.
  await sync(max);
  assert.equal(held(max, a(1))?.values.name, "Akte A-1");
  assert.deepEqual(held(max, a(1))?.values.clients, [externalRecordId(key, "clients", "K-1")]);
  assert.equal((await state(max)).here, "not_connected");
  assert.deepEqual((await details(max, a(1))), { system: SYSTEM, fetchedAt: null, cached: true, details: [], url: null, problem: "not_connected" });
  // Refused key, then its own connection: details from the system.
  const wrongKey = await local(max, "PUT", "/objects/matters/external/key", { accessKey: WRONG });
  assert.deepEqual([wrongKey.status, shown(wrongKey)], [422, problemText("refused", "computer")]);
  assert.equal(StateSchema.parse(ok(await local(max, "PUT", "/objects/matters/external/key", { accessKey: ACCESS }), "the member's key")).here, "connected");
  const fromSystem = await details(max, a(1));
  assert.deepEqual(fromSystem, { system: SYSTEM, fetchedAt: fromSystem.fetchedAt, cached: false,
    details: [{ label: "Gericht", value: "LG Berlin" }], url: "https://records.example.test/akten/A-1", problem: null });
  // Down: the copy this computer read last, with the problem.
  source.state.mode = "error";
  assert.deepEqual(await details(max, a(1)).then(found => [found.cached, found.problem, found.details.length]), [true, "unreachable", 1]);
  source.state.mode = "normal";

  // An incremental pass: a change, a new one, the rest unchanged.
  source.put("matters", { id: "A-2", name: "Alpha ./. Beta", fileNumber: "2/26" }, later());
  source.put("matters", { id: "A-26", name: "Akte A-26", fileNumber: "26/26" }, later());
  let from = source.state.calls.length;
  assert.equal((await update(ada)).status?.count, 26);
  assert.ok(listed(from).every(call => call.query.changedSince), "an incremental pass");
  // The 60-second rule as the computer sees it: no error, no call to the system.
  from = source.state.calls.length;
  ok(await local(ada, "POST", "/objects/matters/external/update", {}), "Update now again at once");
  assert.equal(listed(from).length, 0);
  await sync(max);
  assert.deepEqual([held(max, a(2))?.values.name, held(max, a(26))?.values.name, held(max, a(3))?.values.name], ["Alpha ./. Beta", "Akte A-26", "Akte A-3"]);

  // A-3 only for the admin, A-4 only for the member.
  await onlyFor(settings.admin, a(3));
  await onlyFor(settings.member, a(4));
  await sync(max);
  assert.equal(held(max, a(3)), undefined);
  // The member's computer running the passes never changes A-3, nor makes a full pass for it.
  source.put("matters", { id: "A-3", name: "Geheim ./. Neu", fileNumber: "3/26" }, later());
  from = source.state.calls.length;
  await update(max);
  await update(max);
  assert.ok(listed(from).length >= 2 && listed(from).every(call => call.query.changedSince), JSON.stringify(listed(from)));
  assert.equal((await served(settings.admin)).records.find(record => record.id === a(3))?.values.name, "Akte A-3");
  // The admin's next pass is full and writes it.
  from = source.state.calls.length;
  await update(ada);
  assert.ok(listed(from).length > 1 && listed(from).every(call => !call.query.changedSince), "the admin's pass is full");
  await sync(ada);
  assert.equal(held(ada, a(3))?.values.name, "Geheim ./. Neu");

  // A full pass with fewer records holds the removals: 24 of 26.
  source.records.matters = source.records.matters.filter(item => item.id === "A-1" || item.id === "A-2");
  await step("day");
  const after = await update(ada);
  assert.equal(after.status?.problem?.reason, "removals_held");
  await sync(tim);
  // Per reader: the admin reads 23 of them (not A-4), the member 23 (not A-3), the third 22.
  const [adaHeld, maxHeld, timHeld] = [after.status, (await state(max)).status, (await state(tim)).status];
  assert.deepEqual([adaHeld?.heldRemovals, maxHeld?.heldRemovals, timHeld?.heldRemovals], [23, 23, 22]);
  assert.ok(adaHeld?.heldPass && adaHeld.heldPass === maxHeld?.heldPass);
  // The Settings' line: "<count> <matters> are no longer in <system>…".
  assert.equal(screen("back_office.external.held", { count: 23, name: named(23), system: SYSTEM }), "23 matters are no longer in Kanzleisystem. Nothing was removed.");
  // A count that changed: refused, in the dialog's words.
  const stale = await local(ada, "POST", "/objects/matters/external/removals", { heldPass: adaHeld.heldPass, heldRemovals: 24 });
  assert.deepEqual([stale.status, ErrorSchema.parse(stale.body).message], [409, screen("back_office.external.remove_changed")]);
  const byMember = await local(max, "POST", "/objects/matters/external/removals", { heldPass: adaHeld.heldPass, heldRemovals: 23 });
  assert.deepEqual([byMember.status, shown(byMember)], [403, "Only firm administrators can remove records that are no longer in the other system."]);
  const byAgent = await local(ada, "POST", "/objects/matters/external/removals", { heldPass: adaHeld.heldPass, heldRemovals: 23 }, true);
  assert.equal(byAgent.status, 403);
  const removed = StateSchema.parse(ok(await local(ada, "POST", "/objects/matters/external/removals", { heldPass: adaHeld.heldPass, heldRemovals: 23 }), "confirm"));
  assert.equal(removed.archived, 23);
  assert.equal(screen("back_office.external.removed", { count: removed.archived ?? 0, name: named(removed.archived ?? 0) }), "23 matters were archived.");
  // What the admin cannot read stays held: 0 for them (heldPass null), 1 for the member.
  assert.deepEqual([removed.status?.heldRemovals, removed.status?.heldPass, removed.status?.problem], [null, null, null]);
  assert.deepEqual([(await state(max)).status?.heldRemovals, (await state(max)).status?.heldPass, (await state(tim)).status?.heldPass], [1, adaHeld.heldPass, null]);
  await sync(max);
  assert.ok(held(max, a(5))?.archivedAt && !held(max, a(4))?.archivedAt && !held(max, a(1))?.archivedAt);

  // Shown again: restored.
  source.put("matters", { id: "A-5", name: "Akte A-5", fileNumber: "5/26" }, later());
  await update(ada);
  await sync(max);
  assert.equal(held(max, a(5))?.archivedAt, null);
  console.log("EXTERNAL_RECORDS_COMPUTERS_OK");
}

async function firmRun() {
  const [ada, max] = [await desk(settings.admin, "ada"), await desk(settings.member, "max")];
  await step("source", { address: source.address, ms: 10_000, slice: 0 });
  const { revision } = await state(ada);
  const put = (external: typeof firmSource, accessKey?: string) => local(ada, "PUT", "/objects/matters/external", { revision, external, ...(accessKey ? { accessKey } : {}), alsoClients: true });
  // Refused before sending: another port, a short key; then as the firm answers after its own test.
  const port = await put({ ...firmSource, address: "https://records.example.test:8443/v1" }, ACCESS);
  assert.deepEqual([port.status, ErrorSchema.parse(port.body).message, shown(port, "firm")], [422, EXTERNAL_FIRM_ADDRESS_TEXT, screen("back_office.external.problem_firm.address")]);
  const short = await put(firmSource, "7-chars");
  assert.deepEqual([short.status, shown(short, "firm")], [400, screen("back_office.external.key_short")]);
  const calls = source.state.calls.length;
  const refused = async (external: typeof firmSource, accessKey: string, reason: string) => {
    const answer = await put(external, accessKey);
    assert.deepEqual([answer.status, ErrorSchema.parse(answer.body).code, ErrorSchema.parse(answer.body).details?.reason], [422, "external_unreachable", reason], JSON.stringify(answer.body));
    assert.equal(shown(answer, "firm"), problemText(reason, "firm"));
  };
  await refused(firmSource, WRONG, "refused");
  await refused({ ...firmSource, address: "https://localhost/v1" }, ACCESS, "unreachable");
  for (const [mode, reason] of [["invalid", "invalid_answer"], ["large", "too_large"], ["error", "unreachable"]] as const) {
    source.state.mode = mode;
    await refused(firmSource, ACCESS, reason);
  }
  source.state.mode = "slow";
  await step("source", { address: source.address, ms: 100, slice: 0 });
  await refused(firmSource, ACCESS, "timeout");
  await step("source", { address: source.address, ms: 10_000, slice: 0 });
  source.state.mode = "normal";
  assert.ok(source.state.calls.slice(calls).every(call => call.firm), "only the firm called the system");

  const connected = StateSchema.parse(ok(await put(firmSource, ACCESS), "connect for the firm's server"));
  assert.deepEqual([connected.here, connected.external?.runner, connected.status?.keySaved, connected.status?.runner], ["not_needed", "firm", true, "firm"]);
  const key = String(connected.external?.key), a = (n: number) => matterId(key, `A-${n}`);
  // "Update now": the computer drives the firm's slices (one page each here) until `more` is false.
  await update(ada, "clients");
  const from = firmCalls.length;
  assert.equal((await update(ada)).status?.count, 25);
  const refreshes = firmCalls.slice(from).filter(call => call.path === "/api/back-office/external/refresh");
  assert.ok(refreshes.length > 1, `${refreshes.length} refresh requests`);
  assert.ok(source.state.calls.every(call => call.firm), "the computers never called the system");
  // At once again: no error, no call.
  const quiet = source.state.calls.length;
  ok(await local(ada, "POST", "/objects/matters/external/update", {}), "Update now again at once");
  assert.equal(source.state.calls.length, quiet);
  // A second computer receives all of it; its details through the firm.
  await sync(max);
  assert.equal(held(max, a(1))?.values.name, "Akte A-1");
  assert.equal((await state(max)).here, "not_needed");
  const read = await details(max, a(1));
  assert.deepEqual([read.cached, read.problem, read.details, read.url], [false, null, [{ label: "Gericht", value: "LG Berlin" }], "https://records.example.test/akten/A-1"]);
  source.state.mode = "error";
  assert.deepEqual(await details(max, a(1)).then(found => [found.cached, found.problem, found.details.length, found.fetchedAt]), [true, "unreachable", 1, read.fetchedAt]);
  source.state.mode = "normal";
  source.records.matters = source.records.matters.filter(item => item.id !== "A-2");
  assert.equal((await details(max, a(2))).problem, "gone");
  // The member cannot read A-3: neither its record nor its details.
  await onlyFor(settings.admin, a(3));
  await sync(max);
  const hidden = await local(max, "GET", `/records/${a(3)}/external`);
  assert.deepEqual([hidden.status, shown(hidden)], [404, "The record is unavailable."]);
  // The firm's own key rules from the computer: a key here is refused.
  const keyHere = await local(max, "PUT", "/objects/matters/external/key", { accessKey: ACCESS });
  assert.deepEqual([keyHere.status, shown(keyHere)], [409, "Your firm's server reaches this system. A firm administrator changes its access key in the type's Settings."]);

  // Removals held and confirmed.
  source.records.matters = source.records.matters.filter(item => item.id === "A-1");
  await step("day");
  const after = await update(ada);
  assert.deepEqual([after.status?.problem?.reason, after.status?.heldRemovals], ["removals_held", 24]);
  assert.equal((await state(max)).status?.heldRemovals, 23);
  const removed = StateSchema.parse(ok(await local(ada, "POST", "/objects/matters/external/removals", { heldPass: after.status?.heldPass, heldRemovals: 24 }), "confirm"));
  assert.deepEqual([removed.archived, removed.status?.heldPass, (await state(max)).status?.heldPass], [24, null, null]);
  await sync(max);
  assert.ok(held(max, a(4))?.archivedAt && !held(max, a(1))?.archivedAt);
  console.log("EXTERNAL_RECORDS_FIRM_OK");
}

async function switching() {
  const [ada, max] = [await desk(settings.admin, "ada"), await desk(settings.member, "max")];
  await step("source", { address: source.address, ms: 10_000, slice: 6_000 });
  const key = String((await connect(ada, computerSource)).external?.key), a = (n: number) => matterId(key, `A-${n}`);
  await update(ada, "clients");
  await update(ada);
  await sync(max);
  ok(await local(max, "PUT", "/objects/matters/external/key", { accessKey: ACCESS }), "the member's key");
  assert.equal(holds(max).filter(record => record.objectId === "matters" && record.sourceId?.startsWith("external:")).length, 25);

  // To the firm's server: the computers show it, and their passes go through the firm.
  const { revision } = await state(ada);
  const moved = StateSchema.parse(ok(await local(ada, "PUT", "/objects/matters/external", { revision, external: { ...firmSource, key }, accessKey: ACCESS, alsoClients: true }), "to the firm"));
  assert.deepEqual([moved.external?.key, moved.status?.runner, moved.status?.keySaved, moved.status?.count], [key, "firm", true, 25]);
  await sync(max);
  const there = await state(max);
  assert.deepEqual([there.here, there.external?.runner, there.status?.count], ["not_needed", "firm", 25]);
  let from = source.state.calls.length;
  await update(max);
  assert.ok(listed(from).length > 0 && source.state.calls.slice(from).every(call => call.firm), "after the switch only the firm calls the system");
  // A computer's pass at the firm is refused while the firm runs it.
  const computerPass = await firm(settings.member, "POST", "/api/back-office/external/pass", { key, objectId: "matters", start: true, now: true }).then(() => "accepted", (error: unknown) => String(error));
  assert.match(computerPass, /: 409 /);

  // Back to the computers: the key is gone at the firm, the index kept, no refresh at the firm.
  const back = StateSchema.parse(ok(await local(ada, "PUT", "/objects/matters/external", { revision: (await state(ada)).revision, external: { ...computerSource, key }, accessKey: ACCESS, alsoClients: true }), "back to the computers"));
  assert.deepEqual([back.status?.runner, back.status?.keySaved, back.status?.count, back.here], ["computer", false, 25, "connected"]);
  await sync(max);
  const refreshed = await firm(settings.member, "POST", "/api/back-office/external/refresh", { key, objectId: "matters", now: true }).then(() => "accepted", (error: unknown) => String(error));
  assert.match(refreshed, /: 409 /);
  // The member's computer kept its key for this address: it is connected again.
  assert.equal((await state(max)).here, "connected");
  from = source.state.calls.length;
  await update(max);
  assert.ok(source.state.calls.slice(from).every(call => !call.firm), "after the switch back only the computers call the system");

  // Disconnected: the computers show no system; the records stay, no longer from it.
  const off = StateSchema.parse(ok(await local(ada, "PUT", "/objects/matters/external", { revision: (await state(ada)).revision, external: null }), "disconnect"));
  assert.deepEqual([off.external, off.here], [null, "not_needed"]);
  await sync(max);
  assert.deepEqual([(await state(max)).external, (await state(max, "clients")).external], [null, null]);
  assert.equal(held(max, a(1))?.values.name, "Akte A-1");
  from = source.state.calls.length;
  ok(await local(max, "POST", "/objects/matters/external/update", {}), "Update now without a system");
  assert.equal(source.state.calls.length, from);
  console.log("EXTERNAL_RECORDS_SWITCH_OK");
}

async function assistant() {
  const [ada, max] = [await desk(settings.admin, "ada"), await desk(settings.member, "max")];
  await step("source", { address: source.address, ms: 10_000, slice: 6_000 });
  const key = String((await connect(ada, computerSource)).external?.key), a1 = matterId(key, "A-1");
  await update(ada, "clients");
  await update(ada);
  await sync(max);
  ok(await local(max, "PUT", "/objects/matters/external/key", { accessKey: ACCESS }), "the member's key");
  const previous = { url: process.env.LEGALWORK_SERVER_URL, token: process.env.LEGALWORK_SERVER_TOKEN };
  process.env.LEGALWORK_SERVER_URL = `http://127.0.0.1:${max.port}`;
  process.env.LEGALWORK_SERVER_TOKEN = max.config.token;
  const crm = await nativePluginTools(ProjectPlugin, { directory: root });
  try {
    const run = async (name: string, args: unknown) => {
      const tool = crm.tool[name];
      assert.ok(tool, name);
      return tool.execute(args);
    };
    const read = async () => DetailsSchema.parse(JSON.parse(await run("legalwork_back_office_record_details", { id: a1 })));
    assert.deepEqual(await read().then(found => [found.problem, found.cached, found.details]), [null, false, [{ label: "Gericht", value: "LG Berlin" }]]);
    // The system's fields are refused; the firm's own are saved.
    const record = held(max, a1);
    assert.ok(record);
    await assert.rejects(run("legalwork_back_office_save", { id: a1, objectId: "matters", revision: record.revision, values: { name: "Anders" } }), /Name comes from Kanzleisystem\. Change it there\./);
    // No tool connects, changes a key or confirms removals; their routes refuse the assistant.
    assert.deepEqual(Object.keys(crm.tool).filter(name => name.includes("external")), []);
    for (const [method, path, body] of [["PUT", "/objects/matters/external", { revision: (await state(ada)).revision, external: null }], ["PUT", "/objects/matters/external/key", { accessKey: ACCESS }],
      ["DELETE", "/objects/matters/external/key", undefined], ["POST", "/objects/matters/external/removals", { heldPass: 1, heldRemovals: 1 }]] as const) {
      const answer = await local(ada, method, path, body, true);
      assert.deepEqual([answer.status, ErrorSchema.parse(answer.body).code], [403, "back_office_external_agent"], `${method} ${path}`);
    }
    // The firm's server: the same tool reads through the firm.
    const { revision } = await state(ada);
    ok(await local(ada, "PUT", "/objects/matters/external", { revision, external: { ...firmSource, key }, accessKey: ACCESS, alsoClients: true }), "to the firm");
    await sync(max);
    source.details.set("A-1", { details: [{ label: "Gericht", value: "AG Hamburg" }] });
    assert.deepEqual(await read().then(found => [found.problem, found.details]), [null, [{ label: "Gericht", value: "AG Hamburg" }]]);
    const fresh = held(max, a1);
    assert.ok(fresh);
    await assert.rejects(run("legalwork_back_office_save", { id: a1, objectId: "matters", revision: fresh.revision, values: { fileNumber: "9/26" } }), /File number comes from Kanzleisystem\. Change it there\./);
  } finally {
    await crm.close();
    if (previous.url === undefined) delete process.env.LEGALWORK_SERVER_URL; else process.env.LEGALWORK_SERVER_URL = previous.url;
    if (previous.token === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = previous.token;
  }
  console.log("EXTERNAL_RECORDS_ASSISTANT_OK");
}

try {
  await { computers, firm: firmRun, switch: switching, assistant }[settings.part]();
  // The key is in nothing the computers keep in the clear, nor in what they said.
  for (const at of desks) {
    const rows = at.store.db.all("SELECT name FROM sqlite_master WHERE type='table'").flatMap(table => at.store.db.all(`SELECT * FROM "${String(table.name)}"`)).map(row => JSON.stringify(row));
    assert.ok(rows.every(row => !row.includes(ACCESS) && !row.includes(WRONG)), `${at.user}'s store holds no key`);
  }
} finally {
  source.stop();
  for (const at of desks) {
    await at.stop();
    cancelScheduledBackOfficeSync(at.config);
    await resetOrgPolicyRuntimeForTests(at.config);
    await closeEigenweltConnectionForTests(at.config);
    at.store.close();
  }
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
