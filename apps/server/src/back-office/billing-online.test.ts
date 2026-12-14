// Billing read online on the desktop's store: what goes when the held billing copies are dropped (store.takeBillingOnline).
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { openSqlite } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { isUnreachable } from "./billing-online.js";
import { ownTimeEntry, timeMemberContactId } from "./time-member-identity.js";
import { ApiError } from "../errors.js";
import { intakeRequest } from "../eigenwelt-intake.js";
import { BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord, type BackOfficeSnapshot } from "./schema.js";

const actor: BackOfficeActor = { userId: "me", model: true, edit: true, finance: true };
const model = defaultBackOfficeModel(), scope = "firm", at = new Date(0).toISOString();
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const record = (objectId: string, ownerId = "colleague"): BackOfficeRecord => BackOfficeRecordSchema.parse({
  id: randomUUID(), objectId, values: { name: objectId }, revision: 1, schemaRevision: model.revision, ownerId, access: "org", members: [], archivedAt: null, createdAt: at, updatedAt: at });
const snapshot = (records: BackOfficeRecord[]): BackOfficeSnapshot => ({ protocol: 1, model, records, views: [], cursor: 1, accepted: [], conflicts: [] });

test("a dropped billing copy takes its text conflicts and its place in a rebase along; what stays keeps them", async () => {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  const invoice = record("invoices"), matter = record("matters"), mine = record("timeEntries", "me");
  store.receive(scope, snapshot([invoice, matter, mine]), actor);
  store.transaction(() => {
    store.db.run("INSERT OR REPLACE INTO bo_replicas VALUES(?,?)", [scope, JSON.stringify({ id: "replica", principalKey: "firm-member", replicaId: randomUUID() })]);
    for (const id of [invoice.id, matter.id]) store.db.run("INSERT INTO bo_text_conflicts VALUES(?,?,'name','{}')", [scope, id]);
    store.db.run("INSERT INTO bo_rebase VALUES(?,?)", [scope, JSON.stringify({ held: { [invoice.id]: null, [matter.id]: null }, tries: { [invoice.id]: 1 }, links: { [invoice.id]: [matter.id] } })]);
  }, { action: "fixture.billing-online" });
  expect(store.switchBilling(scope, actor, "on")).toBe(true);
  expect(store.raw(scope, invoice.id)).toBeNull();
  expect(store.raw(scope, mine.id)).not.toBeNull();
  expect(store.db.all("SELECT record_id FROM bo_text_conflicts WHERE scope=?", [scope]).map(row => row.record_id)).toEqual([matter.id]);
  expect(JSON.parse(String(store.db.get("SELECT data FROM bo_rebase WHERE scope=?", [scope])?.data))).toEqual({ held: { [matter.id]: null }, tries: {}, links: {} });
});

test("no answer from the firm (a refused connection) is offline, as a gateway's 502, 503 and 504 are; other refusals are not", async () => {
  const unreachable = await intakeRequest({ platformURL: "http://127.0.0.1:1", platformToken: "token" }, "POST", "/api/back-office/query", {}).catch((error: unknown) => error);
  expect(unreachable).toBeInstanceOf(ApiError);
  expect(isUnreachable(unreachable)).toBe(true);
  for (const status of [502, 503, 504]) expect(isUnreachable(new ApiError(502, "back_office_sync_failed", "Gateway", status))).toBe(true);
  for (const status of [500, 501]) expect(isUnreachable(new ApiError(502, "back_office_sync_failed", "Firm", status))).toBe(false);
  expect(isUnreachable(new ApiError(429, "intake_rate_limited", "Busy"))).toBe(false);
  expect(isUnreachable(new ApiError(403, "intake_forbidden", "No"))).toBe(false);
});

test("own time entries are the firm's: owned by the member and, where it names its worker, worked by them", () => {
  const entry = (ownerId: string, values: BackOfficeRecord["values"] = {}) => ({ ...record("timeEntries", ownerId), values: { name: "Time", ...values } });
  expect(ownTimeEntry("me", entry("me"))).toBe(true);
  expect(ownTimeEntry("me", entry("me", { workerId: "me" }))).toBe(true);
  expect(ownTimeEntry("me", entry("me", { workerId: "colleague" }))).toBe(false);
  // Recorded by a colleague for the member: the colleague's, as the firm decides it.
  expect(ownTimeEntry("me", entry("colleague", { timekeeper: timeMemberContactId(scope, "me") }))).toBe(false);
  expect(ownTimeEntry("me", entry("colleague"))).toBe(false);
});
