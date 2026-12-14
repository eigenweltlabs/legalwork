// Billing read online (step 10c), the computer's sync against a fake firm: the copies go once nothing of billing waits, and come back when the firm stops.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import { backOfficeAccess } from "./back-office/access.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "./back-office/store.js";
import { BackOfficeContainerSyncSchema, BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeRecord } from "./back-office/schema.js";
import { syncBackOffice } from "./back-office/sync.js";
import { writeEigenweltConnection, closeEigenweltConnectionForTests } from "./eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "./org-policy.js";

const model = defaultBackOfficeModel(), at = new Date(0).toISOString();
const record = (objectId: string, ownerId: string, name: string): BackOfficeRecord => BackOfficeRecordSchema.parse({
  id: crypto.randomUUID(), objectId, values: { name }, revision: 1, schemaRevision: model.revision, ownerId, access: "org", members: [],
  archivedAt: null, createdAt: at, updatedAt: at });

test("billing read online: the held copies go once no billing change waits, and a firm that stops sends them again", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-billing-online-"));
  const config = backOfficeTestConfig(root);
  const matter = record("matters", "colleague", "Matter"), invoice = record("invoices", "colleague", "Invoice 7"),
    fee = record("feeAgreements", "colleague", "Fee"), item = record("billingItems", "colleague", "Expense"),
    theirs = record("timeEntries", "colleague", "Their time"), mine = record("timeEntries", "worker", "My time");
  const records = new Map([matter, invoice, fee, item, theirs, mine].map(each => [each.id, each]));
  // The firm: honours billing online when `echo` is on; refuses changes while `refuse` is on.
  // Records changed since the last answer; a core not held is read from the start.
  let echo = false, refuse = false, cursor = 1;
  const changed = new Set<string>();
  const requests: z.infer<typeof BackOfficeContainerSyncSchema>[] = [];
  const platform = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/intake/members") return Response.json([{ userId: "worker", name: "Worker", email: null, role: "org:member" }]);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role: "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [], directoryEditors: ["worker"], billingMembers: ["worker"] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    if (path !== "/api/back-office") return new Response(null, { status: 404 });
    const body = BackOfficeContainerSyncSchema.parse(await request.json());
    requests.push(body);
    const accepted = refuse ? [] : body.changes.map(change => change.id);
    for (const change of refuse ? [] : body.changes) {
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
      accepted, conflicts: refuse ? body.changes.map(change => ({ id: change.id, message: "Synthetic refusal." })) : [] });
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
    // The firm honours it, but a change of the fee agreement waits (refused): nothing goes yet, the fee agreement neither.
    store.saveRecord("firm", access.actor, { id: fee.id, objectId: "feeAgreements", revision: 1, values: { name: "Fee, signed" } });
    echo = refuse = true;
    await syncBackOffice(config);
    expect(store.pending("firm", 0).length).toBe(1);
    expect(store.billingOnline("firm")).toBe(false);
    expect(held()).toEqual(all);
    // The member discards the refused change: the copies go in one audited step, the core is read again, own time stays.
    store.discardQueued("firm", store.pending("firm", 0)[0].change.id, access.actor);
    refuse = false;
    await syncBackOffice(config);
    expect(store.pending("firm", 0)).toEqual([]);
    expect(store.billingOnline("firm")).toBe(true);
    expect(held()).toEqual(kept);
    expect(requests.some(each => !each.held.some(group => group.containers.includes("core")))).toBe(true);
    // As after a revocation, the local history starts again from what is held: the dropped copies leave it too.
    expect(store.journal.evidence("firm").entries.filter(entry => entry.payload.action === "baseline.record")).toHaveLength(kept.length);
    expect(() => store.checkIntegrity()).not.toThrow();
    // A time entry that stops being the caller's own leaves at the next read.
    records.set(mine.id, { ...mine, ownerId: "colleague", revision: 2 });
    changed.add(mine.id);
    await syncBackOffice(config);
    expect(held()).toEqual([matter.id]);
    // The firm is rolled back (no echo): billing online ends, the core is read from the start, the copy is whole again.
    records.set(mine.id, mine);
    echo = false;
    await syncBackOffice(config);
    expect(store.billingOnline("firm")).toBe(false);
    await syncBackOffice(config);
    expect(requests.at(-1)?.held.some(group => group.containers.includes("core"))).toBe(false);
    expect(held()).toEqual(all);
    expect(() => store.checkIntegrity()).not.toThrow();
  } finally {
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    await resetOrgPolicyRuntimeForTests(config);
    platform.stop(true);
    if (oldURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL; else process.env.EIGENWELT_PLATFORM_URL = oldURL;
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
