// Billing read online (step 10c), the computer's sync against a fake firm: the copies go once nothing of billing waits, and come back when the firm stops.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { z } from "zod";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { backOfficeAccess, refreshBackOfficeActor } from "./back-office/access.js";
import { BILLING_SWITCH_MS, backOfficeStore, closeBackOfficeStoreForTests } from "./back-office/store.js";
import { BackOfficeContainerSyncSchema, BackOfficeFileSchema, BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeRecord } from "./back-office/schema.js";
import { previewBackOfficePublish, signOutBackOffice, syncBackOffice } from "./back-office/sync.js";
import { firmRecordPage, forgetFirmReads } from "./back-office/firm-reads.js";
import { projectBackOfficeReferencesOnline, projectReferenceDirectory, projectReferenceOptions, validateProjectReferences } from "./back-office/project-references.js";
import { projectFieldSchema } from "./project-schema.js";
import { ApiError } from "./errors.js";
import { startServer } from "./server.js";
import { BackOfficeRecordQuerySchema, type BackOfficeRecordPage } from "@legalwork/types/back-office-query";
import { TimesheetStateSchema } from "@legalwork/types/timesheet";
import type { CaptureProposal } from "@legalwork/types/time-capture";
import { changeChatEntry, chatEntries } from "./time-capture/chat-entries.js";
import { timeMemberContactId } from "./back-office/time-member-identity.js";
import { validateReconcileTarget } from "./time-capture/reconcile.js";
import { changeStopwatch, emptyStopwatch } from "./time-capture/stopwatch.js";
import { writeEigenweltConnection, closeEigenweltConnectionForTests } from "./eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "./org-policy.js";

const model = defaultBackOfficeModel(), at = new Date(0).toISOString();
const record = (objectId: string, ownerId: string, name: string): BackOfficeRecord => BackOfficeRecordSchema.parse({
  id: crypto.randomUUID(), objectId, values: { name }, revision: 1, schemaRevision: model.revision, ownerId, access: "org", members: [],
  archivedAt: null, createdAt: at, updatedAt: at });

test("billing read online: the held copies go but those with a change waiting, and a firm that stops sends them again", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-billing-online-"));
  const config = backOfficeTestConfig(root);
  const matter = record("matters", "colleague", "Matter"), invoice = record("invoices", "colleague", "Invoice 7"),
    fee = record("feeAgreements", "colleague", "Fee"), item = record("billingItems", "colleague", "Expense"),
    theirs = record("timeEntries", "colleague", "Their time"), mine = record("timeEntries", "worker", "My time");
  const records = new Map([matter, invoice, fee, item, theirs, mine].map(each => [each.id, each]));
  // The firm: honours billing online when `echo` is on; refuses the changes of the records in `refuse`.
  // Records changed since the last answer; a core not held is read from the start.
  let echo = false, cursor = 1;
  const refuse = new Set<string>(), changed = new Set<string>(), fetched: string[] = [];
  const requests: z.infer<typeof BackOfficeContainerSyncSchema>[] = [];
  const platform = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/back-office/query") {
      const query = BackOfficeRecordQuerySchema.parse(await request.json());
      fetched.push(...query.ids ?? []);
      const rows = [...records.values()].filter(each => each.objectId === query.objectId && query.ids?.includes(each.id) && !!each.archivedAt === query.archived);
      return Response.json({ records: rows, total: rows.length, links: [], restricted: [], nextCursor: null });
    }
    if (path === "/api/intake/members") return Response.json([{ userId: "worker", name: "Worker", email: null, role: "org:member" }]);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: ["worker"], billingMembers: ["worker"] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    if (path !== "/api/back-office") return new Response(null, { status: 404 });
    const body = BackOfficeContainerSyncSchema.parse(await request.json());
    requests.push(body);
    const refused = body.changes.filter(change => refuse.has(BackOfficeRecordSchema.parse(change.data).id));
    const accepted = body.changes.filter(change => !refused.includes(change)).map(change => change.id);
    for (const change of body.changes.filter(change => !refused.includes(change))) {
      const next = BackOfficeRecordSchema.parse(change.data);
      records.set(next.id, next);
      changed.add(next.id);
    }
    if (accepted.length) cursor++;
    const online = echo && body.billingOnline === true;
    const sent = (each: BackOfficeRecord) => !online || (each.objectId === "timeEntries" ? each.ownerId === "worker" : !["invoices", "feeAgreements", "billingItems"].includes(each.objectId));
    const reset = !body.held.some(group => group.containers.includes("core"));
    const asked = [...records.values()].filter(each => reset || changed.has(each.id));
    changed.clear();
    return Response.json({ protocol: 2, ...(echo ? { billingOnline: online } : {}), model, views: [], held: [{ position: "p" + cursor, containers: ["core"] }],
      updates: [{ container: "core", reset, records: asked.filter(sent), removed: reset ? [] : asked.filter(each => !sent(each)).map(each => each.id) }], more: false, cursor, behind: false,
      accepted, conflicts: refused.map(change => ({ id: change.id, message: "Synthetic refusal." })) });
  } });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "worker", orgId: "firm", orgName: "Test firm", orgRole: "org:member", userName: "Worker", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  try {
    const access = await backOfficeAccess(config, true), store = await backOfficeStore(config);
    const held = () => store.db.all("SELECT id FROM bo_records WHERE scope='firm' ORDER BY id").map(row => String(row.id));
    const all = [...records.keys()].sort(), kept = [matter.id, mine.id].sort();
    // A firm that does not know billing online: the whole copy, as today.
    await syncBackOffice(config);
    expect(requests.at(-1)?.billingOnline).toBe(true);
    expect(held()).toEqual(all);
    expect(store.billingOnline("firm")).toBe(false);
    // The invoice has a file: it goes with the invoice, its key too.
    const file = BackOfficeFileSchema.parse({ id: crypto.randomUUID(), recordId: invoice.id, fieldId: "document", name: "invoice.pdf", size: 4,
      sha256: createHash("sha256").update("file").digest("hex"), contentType: "application/pdf" });
    const key = store.prepareFileManifest("firm", access.actor, file).keyId;
    // The firm honours it while a change of the fee agreement waits (refused): the switch does not wait for it.
    // The copies go in one audited step, the colleague's time entry too, but the fee agreement (its change waits) and the
    // member's own time; the core is read again.
    store.saveRecord("firm", access.actor, { id: fee.id, objectId: "feeAgreements", revision: 1, values: { name: "Fee, signed" } });
    echo = true;
    refuse.add(fee.id);
    let clock = 0;
    store.now = () => clock;
    await syncBackOffice(config);
    expect(store.pending("firm", 0).length).toBe(1);
    expect(store.billingOnline("firm")).toBe(true);
    expect(held()).toEqual([...kept, fee.id].sort());
    await syncBackOffice(config);
    expect(held()).toEqual([...kept, fee.id].sort());
    expect(store.journal.storage.fileKeyIds()).not.toContain(key);
    expect(requests.some(each => !each.held.some(group => group.containers.includes("core")))).toBe(true);
    // As after a revocation, the local history starts again from what is held: the dropped copies leave it too.
    expect(store.journal.evidence("firm").entries.filter(entry => entry.payload.action === "baseline.record")).toHaveLength(kept.length + 1);
    expect(() => store.checkIntegrity()).not.toThrow();
    // The firm did not send the fee agreement: its current version was fetched for the refused change.
    expect(fetched).toEqual([fee.id]);
    // Refused, the change waits for the member and is not sent again; it stays held.
    await syncBackOffice(config);
    expect(held()).toEqual([...kept, fee.id].sort());
    // Sent again and taken by the firm: the copy goes.
    refuse.clear();
    store.db.exec("BEGIN");
    store.db.run("UPDATE bo_outbox SET error=NULL WHERE scope='firm'");
    store.db.exec("COMMIT");
    await syncBackOffice(config);
    expect(store.pending("firm", 0)).toEqual([]);
    expect(records.get(fee.id)?.values.name).toBe("Fee, signed");
    expect(held()).toEqual(kept);
    expect(() => store.checkIntegrity()).not.toThrow();
    // A time entry that stops being the caller's own leaves at the next read.
    records.set(mine.id, { ...mine, ownerId: "colleague", revision: 2 });
    changed.add(mine.id);
    await syncBackOffice(config);
    expect(held()).toEqual([matter.id]);
    // The firm is rolled back (no echo). Within ten minutes of the switch nothing changes, and what it sends of billing is not kept.
    records.set(mine.id, mine);
    records.set(invoice.id, { ...invoice, revision: 2 });
    changed.add(invoice.id);
    echo = false;
    clock = BILLING_SWITCH_MS - 1;
    await syncBackOffice(config);
    expect(store.billingOnline("firm")).toBe(true);
    expect(held()).toEqual([matter.id]);
    // Ten minutes on: billing online ends, the core is read from the start, the copy is whole again.
    clock = BILLING_SWITCH_MS;
    changed.add(invoice.id);
    await syncBackOffice(config);
    expect(store.billingOnline("firm")).toBe(false);
    // The round after the switch, whoever starts it (the follow-up the switch schedules may come first), asks from the start.
    const afterSwitch = requests.length;
    await syncBackOffice(config);
    expect(requests.length).toBeGreaterThan(afterSwitch);
    expect(requests[afterSwitch]?.held.some(group => group.containers.includes("core"))).toBe(false);
    expect(held()).toEqual(all);
    expect(() => store.checkIntegrity()).not.toThrow();
    // Within the 30 s a page read at the firm is reused, but never for another member signed in meanwhile.
    const query = BackOfficeRecordQuerySchema.parse({ objectId: "invoices", ids: [invoice.id] });
    await firmRecordPage(config, query);
    await firmRecordPage(config, query);
    const once = fetched.length;
    await firmRecordPage(config, query);
    expect(fetched.length).toBe(once);
    await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform-2", accessTokenExpiresAt: Date.now() + 3600000,
      account: { userId: "colleague", orgId: "firm", orgName: "Test firm", orgRole: "org:member", userName: "Colleague", userEmail: null } });
    await firmRecordPage(config, query);
    expect(fetched.length).toBe(once + 1);
    // Stopped and opened again: no key of the dropped file is left, and the store is whole.
    await closeBackOfficeStoreForTests(config);
    const reopened = await backOfficeStore(config);
    expect(reopened.journal.storage.fileKeyIds()).not.toContain(key);
    expect(() => reopened.checkIntegrity()).not.toThrow();
  } finally {
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await resetOrgPolicyRuntimeForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

test("billing read online: the readers ask the firm, say so when it cannot be reached, and read here before", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-billing-readers-"));
  const config = backOfficeTestConfig(root);
  // Matters may name their fee agreement: a name the computer looks up at the firm.
  const firmModel = { ...model, objects: model.objects.map(object => object.id !== "matters" ? object : { ...object, fields: [...object.fields,
    { id: "feeAgreement", label: "Fee agreement", type: "relation" as const, protected: false, required: false, target: "feeAgreements", multiple: false, options: [], visibility: "normal" as const }] }) };
  const fee = record("feeAgreements", "colleague", "Fee"), invoice = record("invoices", "colleague", "Invoice 7"),
    lease = record("matters", "colleague", "Lease"), day = "2026-11-17",
    mine = { ...record("timeEntries", "worker", "My time"), values: { name: "My time", serviceDate: day, startedAt: day, matter: lease.id, recordedMinutes: 20 } }, matter = { ...record("matters", "colleague", "Matter"), values: { name: "Matter", feeAgreement: fee.id } },
    theirs = { ...record("timeEntries", "colleague", "Their time"), values: { name: "Their time", matter: matter.id } };
  const records = new Map<string, BackOfficeRecord>([matter, lease, fee, invoice, theirs, mine].map(each => [each.id, each]));
  // The firm: `echo` honours billing online; `down` answers as a gateway without the firm; `finance` off: no billing but own time;
  // `big`: the total the firm gives a type (null: its own count). `stale`: so many cursors are refused, as after a finance change.
  // `busy`: so many record queries answered 429.
  let echo = false, down: false | 502 | 503 | 504 = false, finance = true, big: number | null = null, stale = 0, busy = 0;
  // `gone`: the firm answers its record query so, as one rolled back to before it.
  let gone: false | 404 | 405 | 501 = false;
  let policy: { revision: number; members: string[] | null } = { revision: 3, members: null };
  const queries: z.infer<typeof BackOfficeRecordQuerySchema>[] = [];
  const platform = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/intake/members") return Response.json([{ userId: "worker", name: "Worker", email: null, role: "org:member" }]);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: ["worker"], billingMembers: ["worker"] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    if (down && path.startsWith("/api/back-office")) return new Response("Gateway", { status: down });
    if (path === "/api/back-office/billing-members") {
      if (request.method === "PUT") {
        const body = z.object({ revision: z.number(), members: z.array(z.string()).nullable() }).parse(await request.json());
        if (body.revision !== policy.revision) return Response.json({ code: "conflict", message: "The firm's policy changed. Load it again." }, { status: 409 });
        policy = { revision: policy.revision + 1, members: body.members };
      }
      return Response.json(policy);
    }
    if (path === "/api/back-office/query") {
      if (gone) return new Response("Not here", { status: gone });
      const query = BackOfficeRecordQuerySchema.parse(await request.json());
      queries.push(query);
      if (busy) {
        busy--;
        return Response.json({ code: "rate_limited", message: "Too many requests." }, { status: 429, headers: { "Retry-After": "1" } });
      }
      if (query.cursor && stale) {
        stale--;
        return Response.json({ code: "invalid_request", message: "This page belongs to another query, reader or model version. Start again without a cursor." }, { status: 400 });
      }
      if (!finance && query.objectId !== "timeEntries") return Response.json({ code: "forbidden", message: "This record type is unavailable." }, { status: 403 });
      const found = [...records.values()].filter(each => each.objectId === query.objectId && (!query.ids || query.ids.includes(each.id))
        && Boolean(each.archivedAt) === query.archived && (finance || each.ownerId === "worker"));
      // A report's walk (pages of 200) is answered a record a page.
      const start = query.cursor ? Number(query.cursor) : 0, size = query.limit === 200 ? 1 : query.limit;
      const page: BackOfficeRecordPage = { records: found.slice(start, start + size), restricted: [], links: [], total: big ?? found.length,
        nextCursor: start + size < found.length ? String(start + size) : null };
      return Response.json(page);
    }
    if (path !== "/api/back-office") return new Response(null, { status: 404 });
    const body = BackOfficeContainerSyncSchema.parse(await request.json());
    const online = echo && body.billingOnline === true;
    const sent = (each: BackOfficeRecord) => !online || (each.objectId === "timeEntries" ? each.ownerId === "worker" : !["invoices", "feeAgreements", "billingItems"].includes(each.objectId));
    const reset = !body.held.some(group => group.containers.includes("core"));
    // A change carries the fields it changes: the firm keeps the rest.
    const sentNow = body.changes.map(change => BackOfficeRecordSchema.parse(change.data));
    for (const each of sentNow) records.set(each.id, { ...each, sourceId: each.sourceId ?? records.get(each.id)?.sourceId, values: { ...records.get(each.id)?.values, ...each.values } });
    return Response.json({ protocol: 2, ...(echo ? { billingOnline: online } : {}), model: firmModel, views: [], held: [{ position: "p1", containers: ["core"] }],
      updates: [{ container: "core", reset, records: [...records.values()].filter(each => (reset || sentNow.some(now => now.id === each.id)) && sent(each)), removed: [] }],
      more: false, cursor: 1, behind: false, accepted: body.changes.map(change => change.id), conflicts: [] });
  } });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "worker", orgId: "firm", orgName: "Test firm", orgRole: "org:member", userName: "Worker", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  const server = await startServer(config), base = `http://127.0.0.1:${server.port}`;
  const call = (path: string, body?: unknown) => fetch(`${base}/back-office${path}${path.includes("?") ? "&" : "?"}scope=team`, { method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const page = async (objectId: string, extra: object = {}) => {
    const response = await call("/query", { objectId, ...extra });
    return { status: response.status, body: z.object({ records: z.array(z.object({ id: z.string() })).optional(), restricted: z.array(z.string()).optional(), unavailable: z.array(z.string()).optional(),
      links: z.array(z.object({ id: z.string(), title: z.string() })).optional(), billingOffline: z.boolean().optional(), billingUnavailable: z.boolean().optional(), code: z.string().optional(), message: z.string().optional() })
      .passthrough().parse(await response.json()) };
  };
  const ReportSchema = z.object({ rows: z.array(z.record(z.string(), z.unknown())).optional(), billingOffline: z.string().optional(), billingUnavailable: z.boolean().optional(), code: z.string().optional(), message: z.string().optional() });
  let directory: string | undefined;
  const report = async (objectId: string, fields: string[], extra: object = {}) => {
    // Read once: the directory's page syncs, which a report must not lean on.
    const directoryId = directory ??= z.object({ directoryId: z.string() }).parse(await (await call("?schema=1")).json()).directoryId;
    const response = await call("/dashboard-query", { source: "backOffice", directoryId, objectId, fields, ...extra });
    return { status: response.status, body: ReportSchema.parse(await response.json()) };
  };
  const ids = (result: Awaited<ReturnType<typeof page>>) => (result.body.records ?? []).map(each => each.id).sort();
  const named = async (id: string) => z.object({ rows: z.array(z.object({ record: z.object({ id: z.string() }) })) }).parse(await (await call(`/record-page?ids=${id}`)).json()).rows.map(row => row.record.id);
  try {
    const store = await backOfficeStore(config);
    // An old firm: everything read here, the firm's query never asked.
    await syncBackOffice(config);
    expect(ids(await page("invoices"))).toEqual([invoice.id]);
    expect(ids(await page("timeEntries"))).toEqual([mine.id, theirs.id].sort());
    expect(await named(fee.id)).toEqual([fee.id]);
    expect(queries).toEqual([]);
    // Billing online: the four types at the firm, the query forwarded as asked; the others here.
    echo = true;
    await syncBackOffice(config);
    await syncBackOffice(config);
    expect(store.billingOnline("firm")).toBe(true);
    expect(ids(await page("invoices", { sortField: "name", sortDirection: "desc", limit: 20 }))).toEqual([invoice.id]);
    expect(queries.at(-1)).toMatchObject({ objectId: "invoices", sortDirection: "desc", limit: 20, cursor: null });
    expect(ids(await page("timeEntries"))).toEqual([mine.id, theirs.id].sort());
    expect(ids(await page("feeAgreements"))).toEqual([fee.id]);
    // The same read again within 30 s is not asked again; two at once are asked once.
    let asked = queries.length;
    expect(ids(await page("feeAgreements"))).toEqual([fee.id]);
    await Promise.all([page("invoices", { query: "Invoice" }), page("invoices", { query: "Invoice" })]);
    expect(queries.length - asked).toBe(1);
    // A write here asks again within the 30 s (store.writes).
    asked = queries.length;
    const writer = await backOfficeAccess(config, true);
    store.saveRecord("firm", writer.actor, { id: lease.id, objectId: "matters", revision: store.raw("firm", lease.id)?.revision ?? 0, values: { name: "Lease" } });
    expect(ids(await page("feeAgreements"))).toEqual([fee.id]);
    expect(queries.length - asked).toBe(1);
    // Opened by id: one request with the type, at most four without.
    asked = queries.length;
    expect(z.object({ rows: z.array(z.object({ record: z.object({ id: z.string() }) })) }).parse(await (await call(`/record-page?ids=${theirs.id}&objectId=timeEntries`)).json()).rows.map(row => row.record.id)).toEqual([theirs.id]);
    expect(queries.length - asked).toBe(1);
    asked = queries.length;
    expect(await named(crypto.randomUUID())).toEqual([]);
    expect(queries.length - asked).toBeLessThanOrEqual(4);
    // With a type that is not billing nothing is asked of the firm: not found is not found.
    asked = queries.length;
    expect(await (await call(`/record-page?ids=${fee.id}&objectId=matters`)).json()).toMatchObject({ rows: [] });
    expect(queries.length).toBe(asked);
    forgetFirmReads();
    const before = queries.length;
    const matters = await page("matters");
    expect(ids(matters)).toEqual([matter.id, lease.id].sort());
    // The matter's fee agreement is named from the firm, by id.
    expect(matters.body.links).toContainEqual(expect.objectContaining({ id: fee.id, title: "Fee" }));
    expect(matters.body.restricted).toEqual([]);
    expect(queries.slice(before).every(query => query.ids?.includes(fee.id))).toBe(true);
    expect(await named(fee.id)).toEqual([fee.id]);
    // Reports: calculated here as before, over the rows the firm sends; linked billing names from the firm.
    const entries = await report("timeEntries", ["name"], { sort: [{ field: "name", direction: "asc" }] });
    expect(entries.body.rows?.map(row => row.name)).toEqual(["My time", "Their time"]);
    expect((await report("matters", ["name", "feeAgreement"], { filters: [{ field: "name", op: "eq", value: "Matter" }] })).body.rows?.[0]).toMatchObject({ name: "Matter", feeAgreement: "Fee" });
    // A cursor refused midway (finance changed): the walk starts again once, the report is whole.
    stale = 1;
    forgetFirmReads();
    expect((await report("timeEntries", ["name"])).body.rows?.map(row => row.name).sort()).toEqual(["My time", "Their time"]);
    expect(stale).toBe(0);
    // A filter by matter goes along to the firm, and is applied here again.
    const byMatter = await report("timeEntries", ["name"], { filters: [{ field: "matter", op: "eq", value: matter.id }] });
    expect(byMatter.body.rows?.map(row => row.name)).toEqual(["Their time"]);
    expect(queries.at(-1)?.filterCriteria).toEqual({ mode: "all", conditions: [{ fieldId: "matter", operator: "is", values: [matter.id] }] });
    // By the matter's name: resolved to its id here, then passed. A name and a text filter go along; `ne` does not.
    const byName = await report("timeEntries", ["name"], { filters: [{ field: "matter", op: "eq", value: "Matter" }, { field: "name", op: "in", value: ["Their time", "My time"] },
      { field: "name", op: "ne", value: "Other" }] });
    expect(byName.body.rows?.map(row => row.name)).toEqual(["Their time"]);
    expect(queries.at(-1)?.filterCriteria).toEqual({ mode: "all", conditions: [{ fieldId: "matter", operator: "is", values: [matter.id] },
      { fieldId: "name", operator: "is", values: ["Their time", "My time"] }] });
    // A name no record has keeps nothing, and the firm is asked for none of them.
    expect((await report("timeEntries", ["name"], { filters: [{ field: "matter", op: "eq", value: "No such matter" }] })).body.rows).toEqual([]);
    // More than 5,000 entries: nothing is read, the report is refused.
    big = 5000;
    forgetFirmReads();
    expect((await report("invoices", ["name"])).status).toBe(200);
    big = 5001;
    forgetFirmReads();
    const counted = queries.length;
    const large = await report("invoices", ["name"]);
    expect(large.status).toBe(422);
    expect(large.body.message).toBe("This report covers too many entries. Narrow it to one matter or one person.");
    expect(queries.slice(counted).every(query => query.limit === 1)).toBe(true);
    big = null;
    forgetFirmReads();
    // A cursor refused twice: the walk starts again once, then the refusal is the answer.
    stale = 2;
    forgetFirmReads();
    expect((await report("timeEntries", ["name"])).body.code).toBe("back_office_query_cursor");
    stale = 0;
    forgetFirmReads();
    // The firm is busy: asked once more after its Retry-After; busy twice: said so.
    busy = 1;
    forgetFirmReads();
    expect(ids(await page("invoices"))).toEqual([invoice.id]);
    busy = 2;
    forgetFirmReads();
    const tooBusy = await page("invoices");
    expect(tooBusy.status).toBe(429);
    expect(tooBusy.body).toMatchObject({ code: "back_office_firm_busy", message: "Your firm's server is busy. Try again in a moment." });
    busy = 0;
    forgetFirmReads();
    // Read online, a billing record is worked on as any record: fetched from the firm and held for the write, then gone
    // once the firm has it. Edit, archive, restore, sharing, a link from another record; the erase answers as before.
    const send = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${base}/back-office${path}?scope=team`, { method, headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host",
        "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: z.object({ code: z.string().optional(), record: z.object({ id: z.string(), revision: z.number() }).optional() }).passthrough().parse(await response.json()) };
    };
    const heldHere = (id: string) => store.raw("firm", id) !== null;
    expect(heldHere(invoice.id)).toBe(false);
    expect((await send("POST", "/records", { id: invoice.id, objectId: "invoices", revision: 1, values: { name: "Invoice 7, paid" } })).status).toBe(200);
    expect(heldHere(invoice.id)).toBe(true);
    await syncBackOffice(config);
    expect(records.get(invoice.id)?.values.name).toBe("Invoice 7, paid");
    expect(heldHere(invoice.id)).toBe(false);
    expect((await send("POST", "/records", { id: invoice.id, objectId: "invoices", revision: 2, values: {}, archived: true })).status).toBe(200);
    await syncBackOffice(config);
    expect(records.get(invoice.id)?.archivedAt).not.toBeNull();
    expect((await send("POST", "/records", { id: invoice.id, objectId: "invoices", revision: 3, values: {}, archived: false })).status).toBe(200);
    await syncBackOffice(config);
    expect(records.get(invoice.id)?.archivedAt).toBeNull();
    // Made here: worked on before and after the firm has it.
    const created = (await send("POST", "/records", { create: true, revision: 0, objectId: "invoices", values: { name: "Invoice 8" } })).body.record;
    expect(created).toBeDefined();
    expect((await send("POST", "/records", { id: created?.id, objectId: "invoices", revision: created?.revision, values: { name: "Invoice 8a" } })).status).toBe(200);
    await syncBackOffice(config);
    expect(heldHere(created?.id ?? "")).toBe(false);
    const sent = records.get(created?.id ?? "");
    expect(sent?.values.name).toBe("Invoice 8a");
    expect((await send("POST", "/records", { id: created?.id, objectId: "invoices", revision: sent?.revision, values: { name: "Invoice 8b" } })).status).toBe(200);
    await syncBackOffice(config);
    expect(records.get(created?.id ?? "")?.values.name).toBe("Invoice 8b");
    // Sharing is read and changed at the firm's version; the erase says what it says here: billing is not erased.
    expect(heldHere(invoice.id)).toBe(false);
    expect((await send("GET", `/audit/${invoice.id}`)).status).toBe(200);
    await syncBackOffice(config);
    const sharing = await send("GET", `/records/${invoice.id}/sharing`);
    expect(sharing.status).toBe(200);
    expect((await send("GET", `/records/${invoice.id}/erase`)).body).toEqual({ erasable: false });
    // Another record links to a fee agreement not held here: it is fetched for the save.
    const other = record("feeAgreements", "colleague", "Other fee");
    records.set(other.id, other);
    expect((await send("POST", "/records", { id: lease.id, objectId: "matters", revision: store.raw("firm", lease.id)?.revision, values: { feeAgreement: other.id } })).status).toBe(200);
    await syncBackOffice(config);
    expect(records.get(lease.id)?.values.feeAgreement).toBe(other.id);
    expect(heldHere(other.id)).toBe(false);
    // A batch of new records linking to billing records: fetched and held for the batch too (holdLinkedBilling), all of
    // one type in one request.
    const batchId = crypto.randomUUID(), batchId2 = crypto.randomUUID(), third = record("feeAgreements", "colleague", "Third fee");
    records.set(third.id, third);
    const batchDirectory = z.object({ directoryId: z.string() }).parse(await (await call("?schema=1")).json()).directoryId;
    forgetFirmReads();
    let holds = queries.length;
    expect((await send("POST", "/records/batch", { directoryId: batchDirectory, records: [{ id: batchId, objectId: "matters", values: { name: "Batch matter", feeAgreement: other.id } },
      { id: batchId2, objectId: "matters", values: { name: "Batch matter 2", feeAgreement: third.id } }] })).status).toBe(200);
    expect(queries.length - holds).toBe(1);
    // A selection changed one by one: its records are held together first, up to 100 ids a request.
    await syncBackOffice(config);
    holds = queries.length;
    expect((await send("POST", "/billing-holds", { objectId: "feeAgreements", ids: [other.id, third.id] })).status).toBe(200);
    expect([queries.length - holds, heldHere(other.id), heldHere(third.id)]).toEqual([1, true, true]);
    const many = Array.from({ length: 150 }, () => crypto.randomUUID());
    holds = queries.length;
    expect((await send("POST", "/billing-holds", { objectId: "invoices", ids: many })).status).toBe(200);
    expect(queries.slice(holds).map(query => query.ids?.length)).toEqual([100, 50, 100, 50]);
    await syncBackOffice(config);
    expect(records.get(batchId)?.values.feeAgreement).toBe(other.id);
    for (const id of [batchId, batchId2]) expect((await send("POST", "/records", { id, objectId: "matters", revision: store.raw("firm", id)?.revision, values: {}, archived: true })).status).toBe(200);
    await syncBackOffice(config);
    // A copy is held only while billing is read online: the store refuses one otherwise.
    store.holdBilling("local", { userId: "worker", model: true, edit: true, finance: true }, [{ ...other, id: crypto.randomUUID() }]);
    expect(store.db.get("SELECT count(*) AS n FROM bo_records WHERE scope='local' AND object_id='feeAgreements'")?.n).toBe(0);
    // Offline: each of these says billing is read online; none is a 404 or a change queued blind.
    down = 503;
    forgetFirmReads();
    const waitingBefore = store.pending("firm", 0).length;
    for (const [method, path, body] of [["POST", "/records", { id: invoice.id, objectId: "invoices", revision: 4, values: { name: "Offline" } }],
      ["GET", `/records/${invoice.id}/sharing`], ["GET", `/records/${invoice.id}/erase`], ["GET", `/records/${invoice.id}/files/document/${crypto.randomUUID()}`],
      ["GET", `/history/record/${invoice.id}`], ["GET", `/audit/${invoice.id}`],
      ["POST", "/records", { id: matter.id, objectId: "matters", revision: matter.revision, values: { feeAgreement: other.id } }]] as const)
      expect([method, path, (await send(method, path, body)).body.code]).toEqual([method, path, "back_office_billing_offline"]);
    expect(store.pending("firm", 0).length).toBe(waitingBefore);
    // An unchanged link to a billing record does not need the firm; the member's own time entries work offline.
    expect((await send("POST", "/records", { id: lease.id, objectId: "matters", revision: records.get(lease.id)?.revision, values: { name: "Lease, renamed", feeAgreement: other.id } })).status).toBe(200);
    expect((await send("POST", "/records", { id: mine.id, objectId: "timeEntries", revision: mine.revision, values: { name: "My time, offline" } })).status).toBe(200);
    down = false;
    forgetFirmReads();
    await syncBackOffice(config);
    // A time entry made here reaches the firm before its list and its reports are read.
    const access = await backOfficeAccess(config);
    const made = store.saveRecord("firm", access.actor, { revision: 0, objectId: "timeEntries", values: { name: "Made now", serviceDate: day, startedAt: day, recordedMinutes: 5 } });
    expect(ids(await page("timeEntries"))).toContain(made.id);
    const later = store.saveRecord("firm", access.actor, { revision: 0, objectId: "timeEntries", values: { name: "Made later", serviceDate: day, startedAt: day, recordedMinutes: 5 } });
    expect((await report("timeEntries", ["name"])).body.rows?.map(row => row.name)).toContain("Made later");
    expect(store.pending("firm", 0).some(entry => entry.change.id && JSON.stringify(entry.change).includes(later.id))).toBe(false);
    // A project's invoice field: its choices and its check read the firm; offline they say so.
    const directoryId = z.object({ directoryId: z.string() }).parse(await (await call("?schema=1")).json()).directoryId;
    const parsedField = projectFieldSchema.parse({ id: "invoice", labelSource: "custom", label: "Invoice", type: "backoffice", objectId: "invoices", multiple: true, quickAction: false,
      value: { directoryId, recordIds: [invoice.id] } });
    if (parsedField.type !== "backoffice") throw new Error("A Back Office field.");
    const invoiceField = parsedField;
    expect((await projectReferenceOptions(config, invoiceField, "Invoice")).records.map(each => each.id)).toContain(invoice.id);
    await validateProjectReferences(config, [], [invoiceField]);
    expect((await projectBackOfficeReferencesOnline(config, await projectReferenceDirectory(config), [invoiceField])).fields[0]?.records.map(each => each.id)).toEqual([invoice.id]);
    down = 503;
    forgetFirmReads();
    for (const attempt of [() => projectReferenceOptions(config, invoiceField, "Invoice"), () => validateProjectReferences(config, [], [invoiceField])])
      expect(await attempt().then(() => null, (error: unknown) => error instanceof ApiError ? error.code : String(error))).toBe("back_office_billing_offline");
    expect(await projectBackOfficeReferencesOnline(config, await projectReferenceDirectory(config), [invoiceField])).toMatchObject({ billingOffline: true });
    down = false;
    forgetFirmReads();
    // Publishing local records: a local fee agreement named as one at the firm is a duplicate, read online.
    const localActor = { userId: "worker", model: true, edit: true, finance: true };
    const localFee = store.saveRecord("local", localActor, { create: true, revision: 0, objectId: "feeAgreements", values: { name: "Fee" } });
    // Not yet staged for the first sync (as on a computer that had a local directory before).
    store.transaction(() => store.db.run("DELETE FROM bo_first_sync WHERE id=?", [localFee.id]), { action: "fixture.unstaged" });
    const preview = await previewBackOfficePublish(config);
    expect(preview.records.filter(each => each.objectId === "feeAgreements").map(each => each.duplicate)).toEqual([true]);
    // A billing item made here before the first sync links to the firm's invoice (its copy here): a choice, read at the firm.
    const firmInvoice = record("invoices", "worker", "Invoice 8");
    records.set(firmInvoice.id, firmInvoice);
    store.saveRecord("local", localActor, { id: firmInvoice.id, create: true, revision: 0, objectId: "invoices", values: { name: "Invoice 8" } });
    const localItem = store.saveRecord("local", localActor, { create: true, revision: 0, objectId: "billingItems", values: { name: "Local item", invoice: firmInvoice.id } });
    // The invoice's copy here went to the firm at the first sync (staged); the item did not.
    store.transaction(() => {
      store.db.run("DELETE FROM bo_first_sync WHERE id IN (?,?)", [localItem.id, firmInvoice.id]);
      store.db.run("INSERT INTO bo_first_sync(id,principal,staged,confirmed) VALUES(?,?,1,1)", [firmInvoice.id, "sent"]);
    }, { action: "fixture.unstaged" });
    expect(heldHere(firmInvoice.id)).toBe(false);
    forgetFirmReads();
    const pending = z.object({ localChoices: z.array(z.object({ id: z.string() })).optional(), localRows: z.array(z.object({ values: z.record(z.string(), z.unknown()) })).optional() })
      .parse(await (await call("?pendingLocalObject=billingItems")).json());
    expect(pending.localChoices?.map(each => each.id)).toContain(firmInvoice.id);
    expect(pending.localRows?.find(row => row.values.name === "Local item")?.values.invoice).toBe(firmInvoice.id);
    // An import of a billing type is checked against the firm: a row with the source ID of a record there updates it, a
    // name the firm has is a duplicate, and a link by source ID names the firm's record. Offline it is refused, nothing written.
    const imported = { ...record("feeAgreements", "worker", "Old fee"), sourceId: "ext-1" };
    records.set(imported.id, imported);
    const ImportPlanSchema = z.object({ planId: z.string(), valid: z.boolean(), rows: z.array(z.object({ existingId: z.string().optional(), warning: z.string().optional(),
      values: z.record(z.string(), z.unknown()) })) });
    const importPreview = async (objectId: string, csv: string, mapping: Record<string, string>) => send("POST", "/import/preview", { objectId, csv, mapping });
    forgetFirmReads();
    expect(heldHere(imported.id)).toBe(false);
    const feeName = String(records.get(fee.id)?.values.name);
    const feePlan = ImportPlanSchema.parse((await importPreview("feeAgreements", `source,name\next-1,Imported fee\next-2,${feeName}`, { $sourceId: "source", name: "name" })).body);
    expect(feePlan.rows.map(row => [row.existingId, row.warning])).toEqual([[imported.id, "Update the record with this source ID."],
      [undefined, "A record has the same name. It will stay separate unless you link its source ID first."]]);
    // A sync between preview and import lets the held copies go; the import reads the firm again.
    await syncBackOffice(config);
    const applied = await send("POST", "/import/apply", { planId: feePlan.planId });
    expect(applied.status).toBe(200);
    await syncBackOffice(config);
    expect(records.get(imported.id)?.values.name).toBe("Imported fee");
    expect([...records.values()].filter(each => each.sourceId === "ext-1").map(each => each.id)).toEqual([imported.id]);
    forgetFirmReads();
    const linkPlan = ImportPlanSchema.parse((await importPreview("matters", "name,fee\nImported matter,source:ext-1", { name: "name", feeAgreement: "fee" })).body);
    expect([linkPlan.valid, linkPlan.rows[0]?.values.feeAgreement]).toEqual([true, imported.id]);
    down = 503;
    forgetFirmReads();
    await syncBackOffice(config);
    const writes = store.writes;
    for (const [objectId, csv, mapping] of [["feeAgreements", "name\nOffline fee", { name: "name" }], ["matters", "name,fee\nOffline matter,source:ext-1", { name: "name", feeAgreement: "fee" }]] as const) {
      const refusedImport = await importPreview(objectId, csv, mapping);
      expect([refusedImport.status, refusedImport.body.code]).toEqual([503, "back_office_billing_offline"]);
    }
    expect(store.writes).toBe(writes);
    down = false;
    forgetFirmReads();
    // The firm's records the import held go at the next read that agrees.
    await syncBackOffice(config);
    expect(heldHere(imported.id)).toBe(false);
    // This computer's copy started anew without them (the sweep retires the replica): the actor follows.
    await refreshBackOfficeActor(config, "firm", access.actor);
    // `local` is read here, never at the firm.
    asked = queries.length;
    expect((await fetch(`${base}/back-office/query?scope=local`, { method: "POST", headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host", "content-type": "application/json" },
      body: JSON.stringify({ objectId: "invoices" }) })).status).toBe(200);
    expect(queries.length).toBe(asked);
    expect(store.billingOnline("local")).toBe(false);
    expect(store.billingOnline("another-firm")).toBe(false);
    // The firm cannot be reached: billing says so, time entries are the member's own, held here; the fee agreement's name is not held.
    // A gateway's 502, 503 and 504 all mean offline.
    for (const status of [502, 504, 503] as const) {
      down = status;
      forgetFirmReads();
      const offline = await page("invoices");
      expect(offline.status).toBe(503);
      expect(offline.body).toMatchObject({ code: "back_office_billing_offline", message: "Billing is read online. Connect to see invoices, rates and colleagues' time." });
    }
    expect((await page("feeAgreements")).body.code).toBe("back_office_billing_offline");
    expect((await page("billingItems")).body.code).toBe("back_office_billing_offline");
    const time = await page("timeEntries");
    expect(time.status).toBe(200);
    expect(ids(time)).toContain(mine.id);
    expect(ids(time)).not.toContain(theirs.id);
    expect(time.body.billingOffline).toBe(true);
    // A link to a billing record is not Restricted offline: not available offline, and the page says why.
    const shown = await page("matters");
    expect(ids(shown)).toEqual([matter.id, lease.id].sort());
    expect(shown.body.restricted).toEqual([]);
    expect(shown.body.unavailable?.sort()).toEqual([fee.id, other.id].sort());
    expect(shown.body.billingOffline).toBe(true);
    // A batch of linked records never fails as a whole: the rows held here, and the ids not looked up at the firm.
    const BatchSchema = z.object({ rows: z.array(z.object({ record: z.object({ id: z.string() }) })), unavailable: z.array(z.string()).optional(), billingOffline: z.boolean().optional() });
    const batch = BatchSchema.parse(await (await call(`/record-page?ids=${lease.id},${fee.id}`)).json());
    expect([batch.rows.map(row => row.record.id), batch.unavailable, batch.billingOffline]).toEqual([[lease.id], [fee.id], true]);
    expect((await report("matters", ["name", "feeAgreement"], { filters: [{ field: "name", op: "eq", value: "Matter" }] })).body)
      .toMatchObject({ rows: [{ name: "Matter", feeAgreement: "Not available offline" }], billingOffline: "Billing is read online. Connect to see invoices, rates and colleagues' time." });
    const offlineReport = await report("invoices", ["name"]);
    expect(offlineReport.status).toBe(503);
    expect(offlineReport.body.message).toBe("Billing is read online. Connect to see invoices, rates and colleagues' time.");
    const ownReport = await report("timeEntries", ["name"]);
    expect(ownReport.body.rows?.map(row => row.name).sort()).toEqual(["Made later", "Made now", "My time, offline"]);
    expect(ownReport.body.billingOffline).toBe("Billing is read online. Connect to see invoices, rates and colleagues' time.");
    // A firm rolled back to before its record query (404, 405 or 501 there): billing cannot be shown right now, as without the
    // firm, never in the firm's words. Time entries are those held here under that notice; holds and writes answer the same.
    down = false;
    const unavailable = "Your firm's server cannot show billing right now. Try again in a few minutes.";
    for (const status of [404, 405, 501] as const) {
      gone = status;
      forgetFirmReads();
      expect((await page("invoices")).body).toMatchObject({ code: "back_office_billing_unavailable", message: unavailable });
    }
    const heldTime = await page("timeEntries");
    expect([heldTime.status, heldTime.body.billingOffline, heldTime.body.billingUnavailable, ids(heldTime).includes(mine.id)]).toEqual([200, true, true, true]);
    expect((await send("POST", "/records", { id: invoice.id, objectId: "invoices", revision: 4, values: { name: "Rolled back" } })).body.code).toBe("back_office_billing_unavailable");
    expect((await send("GET", `/records/${invoice.id}/sharing`)).body.code).toBe("back_office_billing_unavailable");
    expect((await report("timeEntries", ["name"])).body).toMatchObject({ billingOffline: unavailable, billingUnavailable: true });
    expect((await report("invoices", ["name"])).body).toMatchObject({ code: "back_office_billing_unavailable", message: unavailable });
    gone = false;
    down = 503;
    forgetFirmReads();
    // Without the firm, timer, chat's list of the day's entries (dedupe) and reconcile work on what is held here.
    const saved: Parameters<typeof changeStopwatch>[0] = { days: {}, originals: {}, stopwatch: emptyStopwatch() };
    const timer = crypto.randomUUID();
    changeStopwatch(saved, { type: "start", matterId: lease.id, id: timer }, new Date(day + "T10:00:00Z"), "UTC");
    changeStopwatch(saved, { type: "stop", id: timer }, new Date(day + "T10:20:00Z"), "UTC");
    expect(saved.stopwatch.stoppedIds).toContain(timer);
    const state = TimesheetStateSchema.parse({ service: "records", userId: "worker", scope: "firm", canManage: false, canReview: false,
      entries: [], matters: [], clients: [], people: [], products: [], projects: [], policies: [], invoices: [] });
    expect((await chatEntries(config, state, access, day)).map(entry => entry.id).sort()).toEqual([mine.id, made.id, later.id].sort());
    const proposal: CaptureProposal = { key: crypto.randomUUID(), digest: "d", date: day, source: "stopwatch", projectId: null, matterId: lease.id, activity: "",
      narrative: "Stopwatch", startAt: null, endAt: null, workedMinutes: 20, dismissed: false };
    expect(() => validateReconcileTarget(store, "firm", access.actor, { type: "reconcile", key: proposal.key, digest: proposal.digest, recordId: mine.id, recordRevision: store.raw("firm", mine.id)?.revision ?? 0 },
      proposal, { matter: undefined, values: undefined }, [], "UTC")).not.toThrow();
    // A member without finance: no billing rows through any reader, only their own time.
    down = false;
    forgetFirmReads();
    finance = false;
    forgetFirmReads();
    expect((await page("invoices")).body).toMatchObject({ code: "back_office_type_unavailable", message: "This record type is unavailable." });
    expect((await page("feeAgreements")).status).toBe(403);
    expect(ids(await page("timeEntries"))).toEqual([mine.id, made.id, later.id].sort());
    expect(await named(fee.id)).toEqual([]);
    expect((await page("matters")).body.restricted?.sort()).toEqual([fee.id, other.id].sort());
    expect((await report("invoices", ["name"])).status).toBe(403);
    expect((await report("timeEntries", ["name"])).body.rows?.map(row => row.name).sort()).toEqual(["Made later", "Made now", "My time, offline"]);
    expect((await report("matters", ["name", "feeAgreement"], { filters: [{ field: "name", op: "eq", value: "Matter" }] })).body.rows?.[0]).toMatchObject({ name: "Matter", feeAgreement: "Restricted" });
    expect(store.db.all("SELECT id FROM bo_records WHERE scope='firm' AND object_id IN ('invoices','feeAgreements','billingItems')")).toEqual([]);
    // Who sees billing: a member is not shown the setting and cannot set it; a firm administrator reads and sets it at the firm.
    const members = (body?: unknown, agent = false) => fetch(`${base}/back-office/billing-members?scope=team`, { method: body === undefined ? "GET" : "PUT",
      headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host", "content-type": "application/json", ...(agent ? { "x-legalwork-agent": "1" } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    expect(await (await members()).json()).toEqual({ admin: false });
    const refused = await members({ revision: 3, members: ["worker"] });
    expect(refused.status).toBe(403);
    expect(z.object({ code: z.string() }).parse(await refused.json()).code).toBe("back_office_billing_admin_only");
    expect(policy.members).toBeNull();
    await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
      account: { userId: "worker", orgId: "firm", orgName: "Test firm", orgRole: "org:admin", userName: "Worker", userEmail: null } });
    expect(await (await members()).json()).toEqual({ admin: true, revision: 3, members: null });
    // The assistant never chooses who sees billing, not even for an administrator.
    expect((await members({ revision: 3, members: ["worker"] }, true)).status).toBe(403);
    expect(policy.members).toBeNull();
    expect(await (await members({ revision: 3, members: ["worker"] })).json()).toEqual({ admin: true, revision: 4, members: ["worker"] });
    const conflict = await members({ revision: 3, members: null });
    expect(conflict.status).toBe(409);
    expect(z.object({ message: z.string() }).parse(await conflict.json()).message).toBe("The firm's policy changed. Load it again.");
  } finally {
    await server.stop();
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await resetOrgPolicyRuntimeForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

test("billing read online: the state changes only after a whole read whose pages agree, and at most once in ten minutes", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-billing-switch-"));
  const config = backOfficeTestConfig(root);
  const matter = record("matters", "colleague", "Matter"), invoice = record("invoices", "colleague", "Invoice 7"),
    theirs = record("timeEntries", "colleague", "Their time"), mine = record("timeEntries", "worker", "My time");
  const records = new Map([matter, invoice, theirs, mine].map(each => [each.id, each]));
  // The firm answers a read in as many pages as `plan` has, each echoing billing online or not. A page that echoes leaves
  // billing out and lists it as removed; one that does not sends what changed. A core not held is read from the start.
  let plan = [false], cursor = 1;
  const changed = new Set<string>();
  const requests: z.infer<typeof BackOfficeContainerSyncSchema>[] = [];
  const billing = (each: BackOfficeRecord) => each.objectId === "invoices" || (each.objectId === "timeEntries" && each.ownerId !== "worker");
  const platform = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/intake/members") return Response.json([{ userId: "worker", name: "Worker", email: null, role: "org:member" }]);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: ["worker"], billingMembers: ["worker"] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    if (path !== "/api/back-office") return new Response(null, { status: 404 });
    const body = BackOfficeContainerSyncSchema.parse(await request.json());
    requests.push(body);
    const at = body.held.find(group => group.containers.includes("core"))?.position;
    const page = at?.startsWith("page.") ? Number(at.split(".")[1]) : 0, echo = plan[page] ?? plan.at(-1) === true;
    const full = !at || at.endsWith(".full");
    const asked = [...records.values()].filter(each => full || changed.has(each.id)).filter((_, index, all) => plan.length === 1 || (page === 0 ? index < all.length / 2 : index >= all.length / 2));
    if (page === plan.length - 1) { changed.clear(); cursor++; }
    const last = page >= plan.length - 1;
    return Response.json({ protocol: 2, billingOnline: echo, model, views: [], cursor, behind: false, accepted: [], conflicts: [], more: !last,
      held: [{ position: last ? "done." + cursor : `page.${page + 1}.${full ? "full" : "part"}`, containers: ["core"] }],
      updates: [{ container: "core", reset: !at, records: asked.filter(each => !echo || !billing(each)),
        removed: echo ? asked.filter(billing).map(each => each.id) : [] }] });
  } });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "worker", orgId: "firm", orgName: "Test firm", orgRole: "org:member", userName: "Worker", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  try {
    const store = await backOfficeStore(config);
    let clock = 0;
    store.now = () => clock;
    const held = () => store.db.all("SELECT id FROM bo_records WHERE scope='firm' ORDER BY id").map(row => String(row.id));
    // Each change of state, as the sync makes it.
    const switchBilling = store.switchBilling.bind(store);
    let changes = 0;
    store.switchBilling = (...args) => { const done = switchBilling(...args); if (done) changes++; return done; };
    const switches = () => changes;
    const fullReads = () => requests.filter(each => !each.held.some(group => group.containers.includes("core"))).length;
    const all = [...records.keys()].sort(), kept = [matter.id, mine.id].sort();
    const touch = () => { for (const each of [invoice, theirs]) { records.set(each.id, { ...records.get(each.id)!, revision: records.get(each.id)!.revision + 1 }); changed.add(each.id); } };
    await syncBackOffice(config);
    expect(held()).toEqual(all);
    // Two pages that disagree, either way round, while billing is held here: nothing goes, the state stays.
    for (const pages of [[true, false], [false, true]]) {
      plan = pages;
      touch();
      await syncBackOffice(config);
      expect(store.billingOnline("firm")).toBe(false);
      expect(held()).toEqual(all);
    }
    expect(switches()).toBe(0);
    // The firm is upgraded: one read whose pages all echo it, and the state changes once, with one full read after.
    plan = [true, true];
    touch();
    const before = fullReads();
    await syncBackOffice(config);
    await syncBackOffice(config);
    expect(store.billingOnline("firm")).toBe(true);
    expect(held()).toEqual(kept);
    expect(switches()).toBe(1);
    expect(fullReads()).toBe(before + 1);
    // Read online, pages that disagree either way round store nothing of billing and change nothing.
    for (const pages of [[false, true], [true, false], [false]]) {
      plan = pages;
      touch();
      clock += 60_000;
      await syncBackOffice(config);
      expect(store.billingOnline("firm")).toBe(true);
      expect(held()).toEqual(kept);
    }
    // A firm that alternates, read every minute for ten minutes: at most one change of state and one full read.
    clock = BILLING_SWITCH_MS;
    const switchesBefore = switches(), readsBefore = fullReads();
    for (let minute = 0; minute < 10; minute++, clock += 60_000) {
      plan = [minute % 2 === 1];
      touch();
      await syncBackOffice(config);
    }
    expect(switches() - switchesBefore).toBe(1);
    expect(fullReads() - readsBefore).toBe(1);
    // That change was the firm rolled back (its first answer without the echo): the copy is whole again.
    expect(store.billingOnline("firm")).toBe(false);
    expect(held()).toEqual(all);
    expect(() => store.checkIntegrity()).not.toThrow();
    // The clock set back: a change up to a minute ahead is young, one further ahead counts as old.
    const switchedAt = z.object({ billingSwitchedAt: z.number() }).parse(JSON.parse(String(store.db.get("SELECT data FROM bo_replicas WHERE scope='firm'")?.data))).billingSwitchedAt;
    clock = switchedAt - 60_000;
    expect(store.billingSwitchDue("firm", "on")).toBe(false);
    clock = switchedAt - 60_001;
    expect(store.billingSwitchDue("firm", "on")).toBe(true);
  } finally {
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await resetOrgPolicyRuntimeForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

test("billing read online: on a fresh computer the switch never answers a request with 'The directory is updating'", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-billing-fresh-"));
  const config = backOfficeTestConfig(root);
  const matter = record("matters", "colleague", "Matter"), invoice = record("invoices", "colleague", "Invoice 7"), mine = record("timeEntries", "worker", "My time");
  const records = new Map([matter, invoice, mine].map(each => [each.id, each]));
  // The firm: `echo` honours billing online. `race`: its next answer on who sees billing waits for a sync round of this
  // computer, as a background round that runs while a request waits for the firm.
  let echo = false, race = false;
  const platform = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/intake/members") return Response.json([{ userId: "worker", name: "Worker", email: null, role: "org:admin" }]);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "admin", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: ["worker"], billingMembers: ["worker"] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    if (path === "/api/back-office/billing-members") {
      if (race) { race = false; await syncBackOffice(config); }
      return Response.json({ revision: 1, members: null });
    }
    if (path === "/api/back-office/query") {
      const query = BackOfficeRecordQuerySchema.parse(await request.json());
      // Another member (`test-platform-2`) may read no invoice.
      const reader = request.headers.get("authorization") === "Bearer test-platform" ? "worker" : "other";
      const rows = [...records.values()].filter(each => each.objectId === query.objectId && (!query.ids || query.ids.includes(each.id)) && !!each.archivedAt === query.archived
        && (reader === "worker" || each.objectId !== "invoices"));
      return Response.json({ records: rows, total: rows.length, links: [], restricted: [], nextCursor: null });
    }
    if (path !== "/api/back-office") return new Response(null, { status: 404 });
    const body = BackOfficeContainerSyncSchema.parse(await request.json());
    for (const change of body.changes) { const next = BackOfficeRecordSchema.parse(change.data); records.set(next.id, { ...next, values: { ...records.get(next.id)?.values, ...next.values } }); }
    const online = echo && body.billingOnline === true, reset = !body.held.some(group => group.containers.includes("core"));
    const sent = (each: BackOfficeRecord) => !online || each.objectId === "matters" || each.ownerId === "worker";
    return Response.json({ protocol: 2, ...(echo ? { billingOnline: online } : {}), model, views: [], held: [{ position: "p1", containers: ["core"] }],
      updates: [{ container: "core", reset, records: [...records.values()].filter(each => (reset || body.changes.some(change => BackOfficeRecordSchema.parse(change.data).id === each.id)) && sent(each)), removed: [] }],
      more: false, cursor: 1, behind: false, accepted: body.changes.map(change => change.id), conflicts: [] });
  } });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "worker", orgId: "firm", orgName: "Test firm", orgRole: "org:admin", userName: "Worker", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  const server = await startServer(config), base = `http://127.0.0.1:${server.port}`;
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}/back-office${path}${path.includes("?") ? "&" : "?"}scope=team`, { method, headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host",
      "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: z.object({ code: z.string().optional() }).passthrough().parse(await response.json()) };
  };
  try {
    // Before this computer's first read there is no copy and no replica: a page the firm gave one member within the 30 s
    // is never given to another member signed in meanwhile, though replica and store are unchanged.
    const signIn = (userId: string, platformToken: string) => writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken,
      accessTokenExpiresAt: Date.now() + 3600000, account: { userId, orgId: "firm", orgName: "Test firm", orgRole: "org:admin", userName: userId, userEmail: null } });
    const fresh = await backOfficeStore(config), invoices = BackOfficeRecordQuerySchema.parse({ objectId: "invoices" });
    expect((await firmRecordPage(config, invoices)).records.map(each => each.id)).toEqual([invoice.id]);
    const unbound = [fresh.replicaId("firm"), fresh.writes];
    await signIn("colleague", "test-platform-2");
    expect([fresh.replicaId("firm"), fresh.writes]).toEqual(unbound);
    expect((await firmRecordPage(config, invoices)).records).toEqual([]);
    await signIn("worker", "test-platform");
    forgetFirmReads();
    // The first read of this computer: everything, as the firm does not echo yet.
    expect((await send("GET", "?schema=1")).status).toBe(200);
    const store = await backOfficeStore(config), held = (id: string) => store.raw("firm", id) !== null;
    expect(held(invoice.id)).toBe(true);
    // The firm echoes. A round runs while a request waits for the firm: it switches, the invoice goes, the copy starts anew.
    echo = true;
    race = true;
    const replica = store.replicaId("firm");
    const members = await send("GET", "/billing-members");
    expect([members.status, members.body.code]).toEqual([200, undefined]);
    expect([store.billingOnline("firm"), held(invoice.id), store.replicaId("firm") !== replica]).toEqual([true, false, true]);
    // A copy held for a request goes at the next read that agrees, and this computer's copy starts anew without it.
    expect((await send("GET", `/records/${invoice.id}/sharing`)).status).toBe(200);
    const holding = store.replicaId("firm");
    await syncBackOffice(config);
    expect([held(invoice.id), store.replicaId("firm") !== holding]).toEqual([false, true]);
    // A request that syncs itself (a time entry change waits): the round drops the invoice held for its sharing.
    expect((await send("GET", `/records/${invoice.id}/sharing`)).status).toBe(200);
    expect(held(invoice.id)).toBe(true);
    const { actor } = await backOfficeAccess(config, true);
    store.saveRecord("firm", actor, { id: mine.id, objectId: "timeEntries", revision: 1, values: { name: "My time, longer" } });
    const before = store.replicaId("firm");
    const entries = await send("POST", "/query", { objectId: "timeEntries" });
    expect([entries.status, entries.body.code]).toEqual([200, undefined]);
    expect([held(invoice.id), store.replicaId("firm") !== before, records.get(mine.id)?.values.name]).toEqual([false, true, "My time, longer"]);
  } finally {
    await server.stop();
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await resetOrgPolicyRuntimeForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

test("billing read online: this computer holds the time entries the firm echoes; 'my time' is the member's by timekeeper, from the firm while connected", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-billing-my-time-"));
  const config = backOfficeTestConfig(root);
  const day = "2026-11-18", me = timeMemberContactId("firm", "worker"), colleague = timeMemberContactId("firm", "colleague");
  const entry = (name: string, ownerId: string, timekeeper: string | null) => ({ ...record("timeEntries", ownerId, name), values: { name, serviceDate: day, startedAt: day, recordedMinutes: 10, ...timekeeper ? { timekeeper } : {} } });
  // Recorded for me by a colleague (echoed, and one the firm does not echo), mine for a colleague, mine.
  const forMe = entry("For me", "colleague", me), forMeThere = entry("For me, at the firm", "colleague", me), forColleague = entry("For a colleague", "worker", colleague),
    mine = entry("Mine", "worker", null), matter = record("matters", "colleague", "Matter"),
    old = { ...entry("Old, a colleague's", "colleague", colleague), archivedAt: at };
  const records = new Map([matter, forMe, forMeThere, forColleague, mine, old].map(each => [each.id, each]));
  // Matters may name a time entry they were reviewed in: a change of a matter waiting may refer to a colleague's entry.
  const linkModel = { ...model, objects: model.objects.map(object => object.id !== "matters" ? object : { ...object, fields: [...object.fields,
    { id: "reviewedIn", label: "Reviewed in", type: "relation" as const, protected: false, required: false, target: "timeEntries", multiple: false, options: [], visibility: "normal" as const }] }) };
  const echoed = new Set([matter.id, forMe.id, forColleague.id, mine.id]);
  // `fresh`: what the firm's next read carries besides a full read.
  // `gone`: records the firm's next reads list as removed. `race`: the firm's next record query waits for a sync round.
  // `hidden`: records the firm no longer gives this member. `idsDown`: the firm's query by ids fails (a hold).
  let down = false, race = false, idsDown = false;
  const fresh = new Set<string>(), gone = new Set<string>(), hidden = new Set<string>();
  const platform = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/intake/members") return Response.json([{ userId: "worker", name: "Worker", email: null, role: "org:member" }]);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: ["worker"], billingMembers: ["worker"] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    if (path === "/api/back-office/query") {
      if (down) return new Response("Gateway", { status: 503 });
      if (race) { race = false; await syncBackOffice(config); }
      const query = BackOfficeRecordQuerySchema.parse(await request.json());
      if (idsDown && query.ids) return new Response("Gateway", { status: 503 });
      const is = (each: BackOfficeRecord) => (query.filterCriteria?.conditions ?? []).every(condition => condition.values.includes(String(each.values[condition.fieldId])));
      const rows = [...records.values()].filter(each => each.objectId === query.objectId && (!query.ids || query.ids.includes(each.id)) && is(each) && !!each.archivedAt === query.archived
        && !hidden.has(each.id));
      return Response.json({ records: rows, total: rows.length, links: [], restricted: [], nextCursor: null });
    }
    if (path !== "/api/back-office") return new Response(null, { status: 404 });
    const body = BackOfficeContainerSyncSchema.parse(await request.json());
    const reset = !body.held.some(group => group.containers.includes("core"));
    return Response.json({ protocol: 2, billingOnline: body.billingOnline === true, model: linkModel, views: [], held: [{ position: "p1", containers: ["core"] }],
      updates: [{ container: "core", reset, records: [...records.values()].filter(each => !gone.has(each.id) && (reset ? echoed.has(each.id) : fresh.has(each.id))), removed: [...gone] }],
      more: false, cursor: 1, behind: false, accepted: [], conflicts: [] });
  } });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "worker", orgId: "firm", orgName: "Test firm", orgRole: "org:member", userName: "Worker", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  const server = await startServer(config), base = `http://127.0.0.1:${server.port}`;
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}/back-office${path}?scope=team`, { method, headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host",
      "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: z.object({ code: z.string().optional(), records: z.array(z.object({ id: z.string() })).optional() }).passthrough().parse(await response.json()) };
  };
  try {
    const store = await backOfficeStore(config), held = () => store.db.all("SELECT id FROM bo_records WHERE scope='firm' ORDER BY id").map(row => String(row.id));
    await syncBackOffice(config);
    await syncBackOffice(config);
    expect(store.billingOnline("firm")).toBe(true);
    // An echoed read stores every time entry it carries, the one a colleague recorded for me too; of billing this computer
    // keeps only my own time, so the entry I recorded for a colleague goes at the end of the round.
    expect(held()).toEqual([matter.id, forMe.id, mine.id].sort());
    // Read online already: a colleague records time for me, and time for themselves; the echoed read carries both.
    const forMeLater = entry("For me, later", "colleague", me), theirs = entry("Theirs", "colleague", colleague);
    for (const each of [forMeLater, theirs]) { records.set(each.id, each); fresh.add(each.id); }
    await syncBackOffice(config);
    fresh.clear();
    expect(held()).toEqual([matter.id, forMe.id, forMeLater.id, mine.id].sort());
    records.delete(forMeLater.id);
    records.delete(theirs.id);
    store.transaction(() => store.db.run("DELETE FROM bo_records WHERE scope='firm' AND id=?", [forMeLater.id]), { action: "fixture.forget" });
    // An import preview holds the firm's time entries, a colleague's and archived ones too: they go at the next read that
    // agrees, and offline no list shows them.
    expect((await send("POST", "/import/preview", { objectId: "timeEntries", csv: "name\nNew entry", mapping: { name: "name" } })).status).toBe(200);
    expect(held()).toEqual([...records.keys()].sort());
    await syncBackOffice(config);
    const own = [forMe.id, forMeThere.id, mine.id].sort();
    expect(held()).toEqual([matter.id, ...own].sort());
    await syncBackOffice(config);
    expect(held()).toEqual([matter.id, ...own].sort());
    // Held for a selection (the assistant may ask too): gone at the next round, but one a change waiting here refers to.
    expect((await send("POST", "/billing-holds", { objectId: "timeEntries", ids: [forColleague.id, old.id] })).status).toBe(200);
    expect(held()).toContain(forColleague.id);
    const { actor } = await backOfficeAccess(config, true);
    store.saveRecord("firm", actor, { id: matter.id, objectId: "matters", revision: 1, values: { reviewedIn: forColleague.id } });
    await syncBackOffice(config);
    await syncBackOffice(config);
    expect(held()).toEqual([matter.id, forColleague.id, ...own].sort());
    down = true;
    forgetFirmReads();
    const offline = await send("POST", "/query", { objectId: "timeEntries" });
    expect(offline.body.records?.map(each => each.id).sort()).toEqual(own);
    down = false;
    // My time: the timekeeper is my own contact, or I own it where it names none; the one at the firm comes from there.
    const access = await backOfficeAccess(config, true);
    const state = TimesheetStateSchema.parse({ service: "records", userId: "worker", scope: "firm", canManage: false, canReview: false,
      entries: [], matters: [], clients: [], people: [], products: [], projects: [], policies: [], invoices: [] });
    expect((await chatEntries(config, state, access, day)).map(each => each.id).sort()).toEqual([forMe.id, forMeThere.id, mine.id].sort());
    // Offline: those held here.
    down = true;
    forgetFirmReads();
    expect((await chatEntries(config, state, access, day)).map(each => each.id).sort()).toEqual(own);
    // A read never answers with rows of a copy retired meanwhile for a reduced access: the matters list waits for the
    // firm (a linked time entry's name) while a round takes a matter away; it is read again on the new copy.
    down = false;
    const shown = { ...record("matters", "colleague", "Shown"), values: { name: "Shown", reviewedIn: old.id } };
    records.set(shown.id, shown);
    fresh.add(shown.id);
    await syncBackOffice(config);
    fresh.clear();
    expect(held()).toContain(shown.id);
    gone.add(shown.id);
    race = true;
    forgetFirmReads();
    const listed = await send("POST", "/query", { objectId: "matters" });
    expect([listed.status, race, held().includes(shown.id)]).toEqual([200, false, false]);
    expect(listed.body.records?.map(each => each.id)).toEqual([matter.id]);
    // The Timekeeping chat changes an entry of mine at the firm while the firm cannot be asked for it: refused, and the
    // request keeps no pin on the store.
    await refreshBackOfficeActor(config, "firm", access.actor);
    idsDown = true;
    forgetFirmReads();
    const atFirm = (await chatEntries(config, state, access, day)).find(each => each.id === forMeThere.id);
    expect(atFirm).toBeDefined();
    store.transaction(() => store.db.run("DELETE FROM bo_records WHERE scope='firm' AND id=?", [forMeThere.id]), { action: "fixture.notHeld" });
    await expect(changeChatEntry(config, state, access, { action: "update_entry", date: day, id: forMeThere.id, revision: atFirm?.revision ?? 0,
      changes: { narrative: "Reviewed" } }, [])).rejects.toMatchObject({ code: "back_office_billing_offline" });
    expect(store.replicaHistorySize().pins).toBe(0);
    idsDown = false;
    // The firm takes away entries of mine (reassigned to a colleague) while a read waits for it: the answer never names
    // them from the copy retired, whether the firm sends the entry changed or lists it as removed.
    const linksTo = (name: string, target: string) => ({ ...record("matters", "colleague", name), values: { name, reviewedIn: target } });
    const ofMine = linksTo("Of mine", mine.id), ofForMe = linksTo("Of for me", forMe.id), asking = linksTo("Asking", old.id);
    for (const each of [ofMine, ofForMe, asking]) { records.set(each.id, each); fresh.add(each.id); }
    await syncBackOffice(config);
    fresh.clear();
    const LinksSchema = z.object({ links: z.array(z.object({ id: z.string() })) });
    const linkIds = async () => {
      forgetFirmReads();
      race = true;
      const answer = await send("POST", "/query", { objectId: "matters" });
      expect([answer.status, race]).toEqual([200, false]);
      return LinksSchema.parse(answer.body).links.map(each => each.id);
    };
    expect(await linkIds()).toEqual(expect.arrayContaining([mine.id, forMe.id]));
    records.set(mine.id, { ...mine, revision: 2, values: { ...mine.values, timekeeper: colleague } });
    hidden.add(mine.id);
    fresh.add(mine.id);
    const changedAway = await linkIds();
    fresh.clear();
    expect([changedAway.includes(mine.id), held().includes(mine.id)]).toEqual([false, false]);
    hidden.add(forMe.id);
    gone.add(forMe.id);
    const removedAway = await linkIds();
    expect([removedAway.includes(forMe.id), held().includes(forMe.id)]).toEqual([false, false]);
    // A write of an entry of mine in flight when the firm reassigns it is refused.
    const late = entry("Late", "worker", null), invoice = record("invoices", "colleague", "Invoice");
    for (const each of [late, invoice]) records.set(each.id, each);
    fresh.add(late.id);
    await syncBackOffice(config);
    fresh.clear();
    expect(held()).toContain(late.id);
    records.set(late.id, { ...late, revision: 2, values: { ...late.values, timekeeper: colleague } });
    hidden.add(late.id);
    fresh.add(late.id);
    race = true;
    forgetFirmReads();
    const inFlight = await send("POST", "/records", { id: late.id, objectId: "timeEntries", revision: 1, values: { invoice: invoice.id } });
    fresh.clear();
    expect([race, inFlight.status >= 400, inFlight.status < 500]).toEqual([false, true, true]);
    expect(records.get(late.id)?.values).not.toHaveProperty("invoice");
  } finally {
    await server.stop();
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await resetOrgPolicyRuntimeForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

test("billing read online: a held copy stays for the save that needs it, and what an offline list leaves out it does not count", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-billing-holds-"));
  const config = backOfficeTestConfig(root);
  const day = "2026-11-19", me = timeMemberContactId("firm", "worker"), colleague = timeMemberContactId("firm", "colleague");
  const entry = (name: string, ownerId: string, timekeeper: string | null) => ({ ...record("timeEntries", ownerId, name),
    values: { name, serviceDate: day, startedAt: day, recordedMinutes: 10, hourlyRate: { amountMinor: 10000, currency: "EUR" }, ...timekeeper ? { timekeeper } : {} } });
  const matter = record("matters", "colleague", "Matter"), mine = entry("Mine", "worker", null), forMe = entry("For me", "colleague", me),
    // A member saves no colleague's time entry (the store refuses it): the rows saved one after another are invoices.
    first = record("invoices", "colleague", "Invoice, first"), theirs = Array.from({ length: 20 }, (_, index) => record("invoices", "colleague", `Invoice ${index}`)),
    colleagueTime = entry("Theirs", "colleague", colleague), items = [record("billingItems", "colleague", "Item 1"), record("billingItems", "colleague", "Item 2")],
    linked = [record("invoices", "colleague", "Linked 1"), record("invoices", "colleague", "Linked 2")];
  const records = new Map<string, BackOfficeRecord>([matter, mine, forMe, first, colleagueTime, ...theirs, ...items, ...linked].map(each => [each.id, each]));
  // `between`: run once when the firm is asked for this record, as between a request's hold and its save.
  let between: { id: string; run: () => Promise<void> } | null = null;
  // The firm: echoes billing online, takes every change and sends it back on the next read; `gate` holds its next answer.
  // `behind`: the firm answers as restored from a backup that lacks `lacks`; `accept` off: it takes no change.
  let gate: Promise<void> | null = null, down = false, behind = false, accept = true;
  const lacks = new Set<string>();
  const changed = new Set<string>();
  const platform = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/intake/members") return Response.json([{ userId: "worker", name: "Worker", email: null, role: "org:member" }, { userId: "colleague", name: "Colleague", email: null, role: "org:member", canRecordTimeFor: true }]);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: ["worker"], billingMembers: ["worker"] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    if (down && path.startsWith("/api/back-office")) return new Response("Gateway", { status: 503 });
    if (path === "/api/back-office/query") {
      const query = BackOfficeRecordQuerySchema.parse(await request.json());
      const hook = between;
      if (hook && query.ids?.includes(hook.id)) { between = null; await hook.run(); }
      const rows = [...records.values()].filter(each => each.objectId === query.objectId && (!query.ids || query.ids.includes(each.id)) && !!each.archivedAt === query.archived);
      return Response.json({ records: rows, total: rows.length, links: [], restricted: [], nextCursor: null });
    }
    if (path !== "/api/back-office") return new Response(null, { status: 404 });
    const body = BackOfficeContainerSyncSchema.parse(await request.json());
    await Bun.sleep(5);
    if (gate) await gate;
    for (const change of accept ? body.changes : []) {
      const next = BackOfficeRecordSchema.parse(change.data);
      records.set(next.id, { ...next, values: { ...records.get(next.id)?.values, ...next.values } });
      changed.add(next.id);
    }
    const reset = behind || !body.held.some(group => group.containers.includes("core"));
    const carried = (reset ? [matter.id, mine.id, forMe.id] : [...changed]).filter(id => !behind || !lacks.has(id));
    changed.clear();
    return Response.json({ protocol: 2, billingOnline: body.billingOnline === true, model, views: [], held: [{ position: "p1", containers: ["core"] }],
      updates: [{ container: "core", reset, records: carried.flatMap(id => records.get(id) ?? []), removed: [] }],
      more: false, cursor: 1, behind, accepted: accept ? body.changes.map(change => change.id) : [], conflicts: [] });
  } });
  const oldURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "worker", orgId: "firm", orgName: "Test firm", orgRole: "org:member", userName: "Worker", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  const server = await startServer(config), base = `http://127.0.0.1:${server.port}`;
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}/back-office${path}?scope=team`, { method, headers: { authorization: "Bearer fixture", "x-legalwork-host-token": "host",
      "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: z.object({ code: z.string().optional() }).passthrough().parse(await response.json()) };
  };
  try {
    const store = await backOfficeStore(config), held = () => store.db.all("SELECT id FROM bo_records WHERE scope='firm' ORDER BY id").map(row => String(row.id));
    const own = [matter.id, mine.id, forMe.id].sort();
    await syncBackOffice(config);
    await syncBackOffice(config);
    expect([store.billingOnline("firm"), held()]).toEqual([true, own]);
    const directoryId = z.object({ directoryId: z.string() }).parse((await send("GET", "")).body).directoryId;
    // A round that began before a hold and ends after it keeps that copy: the save goes on.
    let open = () => {};
    gate = new Promise(resolve => { open = resolve; });
    const round = syncBackOffice(config);
    await Bun.sleep(50);
    expect((await send("POST", "/billing-holds", { objectId: "invoices", ids: [first.id] })).status).toBe(200);
    gate = null;
    open();
    await round;
    expect(held()).toContain(first.id);
    const saved = await send("POST", "/records", { id: first.id, objectId: "invoices", revision: 1, values: { name: "Invoice, first, checked" } });
    expect([saved.status, saved.body.code]).toEqual([200, undefined]);
    // A whole round between a request's hold and its save (here: while the firm is asked for the invoice a billing item
    // now links to) lets go of no copy the request holds.
    let keptThrough = false;
    between = { id: linked[0]!.id, run: async () => { await syncBackOffice(config); keptThrough = store.raw("firm", items[0]!.id) !== null; } };
    const linking = await send("POST", "/records", { id: items[0]!.id, objectId: "billingItems", revision: 1, values: { invoice: linked[0]!.id } });
    expect([linking.status, linking.body.code, keptThrough]).toEqual([200, undefined, true]);
    // A copy that went anyway (here: taken away as a full read would) is held once more, and the save goes on.
    between = { id: linked[1]!.id, run: async () => {
      store.transaction(() => store.db.run("DELETE FROM bo_records WHERE scope='firm' AND id=?", [items[1]!.id]), { action: "fixture.gone" });
    } };
    const again = await send("POST", "/records", { id: items[1]!.id, objectId: "billingItems", revision: 1, values: { invoice: linked[1]!.id } });
    expect([again.status, again.body.code, records.get(items[1]!.id)?.values.invoice ?? null]).toEqual([200, undefined, null]);
    await syncBackOffice(config);
    expect(records.get(items[1]!.id)?.values.invoice).toBe(linked[1]!.id);
    // Twenty rows saved one after another, each save starting a round: every save goes on, and once the last round has
    // agreed and nothing waits to be sent, none of the colleague's billing records is held.
    for (const each of theirs) {
      const answer = await send("POST", "/records", { id: each.id, objectId: "invoices", revision: 1, values: { name: `${each.values.name}, checked` } });
      expect([each.values.name, answer.status, answer.body.code]).toEqual([each.values.name, 200, undefined]);
    }
    for (let round = 0; round < 3; round++) await syncBackOffice(config);
    expect(store.pending("firm", 0)).toEqual([]);
    expect(held()).toEqual(own);
    expect(theirs.every(each => records.get(each.id)?.values.name === `${each.values.name}, checked`)).toBe(true);
    // Offline, a colleague's entry is held (a request held it, no round has agreed since): the list, its total, its sums
    // and its groups cover the member's own entries only.
    expect((await send("POST", "/billing-holds", { objectId: "timeEntries", ids: [colleagueTime.id] })).status).toBe(200);
    down = true;
    forgetFirmReads();
    expect(held()).toContain(colleagueTime.id);
    const PageSchema = z.object({ records: z.array(z.object({ id: z.string() })), total: z.number(), billingOffline: z.boolean().optional(),
      sums: z.array(z.object({ fieldId: z.string(), currency: z.string(), amount: z.number() })).optional(),
      groups: z.array(z.object({ value: z.string().nullable(), count: z.number() })).optional() });
    const offline = PageSchema.parse((await send("POST", "/query", { objectId: "timeEntries", sumFields: ["hourlyRate"], groupField: "timekeeper" })).body);
    expect([offline.records.map(each => each.id).sort(), offline.total, offline.billingOffline]).toEqual([[mine.id, forMe.id].sort(), 2, true]);
    expect(offline.sums).toEqual([{ fieldId: "hourlyRate", currency: "EUR", amount: 200 }]);
    expect(offline.groups?.sort((a, b) => String(a.value).localeCompare(String(b.value)))).toEqual([{ value: me, count: 1 }, { value: null, count: 1 }]
      .sort((a, b) => String(a.value).localeCompare(String(b.value))));
    // The offline report counts what it shows: the member's own entries only.
    const ReportRows = z.object({ rows: z.array(z.record(z.string(), z.unknown())), billingOffline: z.string().optional() });
    const report = async (extra: object) => ReportRows.parse((await send("POST", "/dashboard-query", { source: "backOffice", directoryId, objectId: "timeEntries", ...extra })).body);
    const totals = await report({ fields: ["count", "minutes"], metrics: [{ name: "count", op: "count" }, { name: "minutes", op: "sum", field: "recordedMinutes" }] });
    expect([totals.rows, typeof totals.billingOffline]).toEqual([[{ count: 2, minutes: 20 }], "string"]);
    const grouped = await report({ fields: ["timekeeper", "count"], groupBy: "timekeeper", metrics: [{ name: "count", op: "count" }] });
    expect([grouped.rows.length, grouped.rows.reduce((sum, row) => sum + Number(row.count), 0)]).toEqual([2, 2]);
    // The firm restored from a backup that lacks my entry, a colleague's invoice with my change waiting and one merely held
    // here: my time and the unsent change are put back, the held copy is not (this computer is not the firm's billing backup),
    // even when it was held while the round that rebases was already under way (that round spares it).
    down = false;
    accept = false;
    const changedHere = theirs[0]!, heldHere = theirs[1]!;
    expect((await send("POST", "/records", { id: changedHere.id, objectId: "invoices", revision: 2, values: { name: "Invoice 0, sent again" } })).status).toBe(200);
    expect(held()).not.toContain(heldHere.id);
    behind = true;
    gate = new Promise(resolve => { open = resolve; });
    const rebasing = syncBackOffice(config);
    await Bun.sleep(50);
    expect((await send("POST", "/billing-holds", { objectId: "invoices", ids: [heldHere.id] })).status).toBe(200);
    expect(held()).toContain(heldHere.id);
    for (const id of [mine.id, changedHere.id, heldHere.id]) { records.delete(id); lacks.add(id); }
    gate = null;
    open();
    await rebasing;
    behind = false;
    const queued = new Set(store.pending("firm", 0).map(entry => z.object({ id: z.string() }).passthrough().parse(entry.change.data).id));
    expect([queued.has(mine.id), queued.has(changedHere.id), queued.has(heldHere.id), held().includes(mine.id)]).toEqual([true, true, false, true]);
    accept = true;
    await syncBackOffice(config);
    await syncBackOffice(config);
    expect([records.has(mine.id), records.get(changedHere.id)?.values.name, records.has(heldHere.id), held().includes(heldHere.id)]).toEqual([true, "Invoice 0, sent again", false, false]);
    records.set(heldHere.id, heldHere);
    // Many copies started anew to let billing copies go: the store remembers a bounded number of them. A request from
    // a few restarts ago goes on; one from before more restarts than are kept is refused, as one after a revocation.
    down = false;
    const { actor } = await backOfficeAccess(config, true);
    const oldest = { ...actor, replicaId: store.replicaId("firm") ?? undefined };
    let recent = oldest;
    for (let restart = 0; restart < 80; restart++) {
      if (restart === 76) recent = { ...actor, replicaId: store.replicaId("firm") ?? undefined };
      expect((await send("POST", "/billing-holds", { objectId: "invoices", ids: [first.id] })).status).toBe(200);
      await syncBackOffice(config);
    }
    expect(store.replicaId("firm")).not.toBe(recent.replicaId);
    const size = store.replicaHistorySize();
    expect([size.parents <= 64, size.revocations <= 64, size.pins]).toEqual([true, true, 0]);
    expect(() => store.requireAccount("firm", recent)).not.toThrow();
    expect(() => store.requireAccount("firm", oldest)).toThrow("The directory is updating.");
    // Signed out: nothing of the account stays.
    await signOutBackOffice(config, { force: true, apply: true });
    expect(store.replicaHistorySize()).toEqual({ revocations: 0, parents: 0, pins: 0 });
  } finally {
    await server.stop();
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await resetOrgPolicyRuntimeForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
