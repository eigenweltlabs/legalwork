import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { timesheetInWindow as cut, timesheetWindowQuery, type TimeDraft, type TimesheetCommand, type TimesheetWindow, type TimeEntry } from "@legalwork/types/timesheet";
import { openSqlite, type SqlValue } from "../runtime-db.js";
import { BackOfficeStore } from "./store.js";
import { commandTimesheet } from "./timesheet.js";
import { prepareInvoice } from "./timesheet-invoice.test-support.js";
import { readTimesheet, timesheetWindow, writeTimeDocument } from "./timesheet-data.js";
import type { BackOfficeActor } from "./schema.js";

const owner = { userId: "alice", edit: true, finance: true, model: true },
  ben = { ...owner, userId: "ben", finance: false },
  eva = { ...owner, userId: "eva" };
const people = [owner, ben, eva].map((a) => ({ id: a.userId, name: a.userId, canRecordTimeFor: true }));
const stores: BackOfficeStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()?.close();
});
const sel = (e: { id: string; revision: number }) => [{ id: e.id, revision: e.revision }];

async function fixture(reviewerId?: string) {
  const store = new BackOfficeStore(await openSqlite(":memory:"));
  stores.push(store);
  const create = (objectId: string, values: Record<string, string | number | string[]>) =>
    store.saveRecord("local", owner, { objectId, values, revision: 0 });
  const client = create("clients", { name: "Client", billingAddress: "Testgasse 5, 1010 Wien" }),
    client2 = create("clients", { name: "Second client", billingAddress: "Testgasse 6, 1010 Wien" }),
    matter = create("matters", { name: "Matter", clients: [client.id] }),
    matter2 = create("matters", { name: "Second matter", clients: [client2.id] });
  const run = (actor: BackOfficeActor, command: TimesheetCommand) => commandTimesheet(store, "local", actor, people, command);
  run(owner, { type: "policy", policy: { scope: "firm", targetId: "firm", effectiveFrom: "2025-01-01", revision: 0,
    reviewerId, hourlyRate: 300, currency: "EUR" } });
  const draft = (date: string, extra: Partial<TimeDraft> = {}): TimeDraft => ({ date, clientId: client.id, matterId: matter.id,
    activity: "RES", narrative: "Research " + date, workedMinutes: 17, billable: true, billableMinutes: 20, ...extra });
  const record = (actor: BackOfficeActor, date: string, extra: Partial<TimeDraft> = {}, workerIds?: string[]) =>
    run(actor, { type: "create", requestId: randomUUID(), entry: draft(date, extra), workerIds })
      .entries.filter(entry => entry.date === date).at(-1)!;
  return { store, create, run, record, client, client2, matter, matter2 };
}

test("a windowed read answers what the whole read answers for its entries, edges, time zones and archived records included", async () => {
  const { store, create, run, record, matter, matter2, client2 } = await fixture(eva.userId);
  const approve = (entry: TimeEntry) => {
    const [submitted] = run(owner, { type: "submit", entries: sel(entry) }).entries.filter(e => e.id === entry.id);
    return run(eva, { type: "approve", entries: sel(submitted) }).entries.find(e => e.id === entry.id)!;
  };
  const correct = (entry: TimeEntry) => run(owner, { type: "adjust", id: entry.id, revision: entry.revision, requestId: randomUUID(),
    reason: "Write down", billableMinutes: 10, narrative: "Shorter " + entry.date });
  // Invoiced time before the window.
  const billed = approve(record(owner, "2026-01-15"));
  run(eva, { type: "createInvoice", requestId: randomUUID(), invoice: prepareInvoice([billed]).draft });
  correct(approve(record(owner, "2026-02-27")));
  const edgeFrom = record(owner, "2026-02-28", { startAt: "2026-02-28T23:00:00+14:00", endAt: "2026-02-28T23:17:00+14:00" });
  correct(approve(record(owner, "2026-03-15", { matterId: matter2.id, clientId: client2.id })));
  const edgeTo = record(owner, "2026-03-31", { startAt: "2026-03-31T23:40:00-10:00", endAt: "2026-03-31T23:57:00-10:00" });
  const after = approve(record(owner, "2026-04-01"));
  const withdrawn = record(owner, "2026-03-10");
  run(owner, { type: "withdraw", id: withdrawn.id, revision: withdrawn.revision });
  record(owner, "2026-03-20", {}, [ben.userId]);
  record(owner, "2026-04-02", {}, [ben.userId]);
  // An open invoice draft whose line lies after the window.
  expect(run(eva, prepareInvoice([after])).invoiceDraft).toBeDefined();
  // Records from before Timesheets: a service day named by a start in another time zone, and an archived one.
  const legacy = (startedAt: string) => create("timeEntries", { name: "Legacy " + startedAt, matter: matter.id, startedAt, recordedMinutes: 17, billableMinutes: 20 });
  legacy("2026-03-31T23:30:00-08:00");
  legacy("2026-04-01T00:30:00+02:00");
  const archived = legacy("2026-03-12T10:00:00+01:00");
  store.saveRecord("local", owner, { ...archived, values: {}, archived: true });

  const windows: TimesheetWindow[] = [
    { from: "2026-02-28", to: "2026-03-31" },
    { from: "2026-02-28", to: "2026-03-31", workerIds: [ben.userId] },
    { matterIds: [matter2.id] },
    { to: "2026-02-28" },
    { from: "2026-04-01" },
    { from: "2026-05-01", to: "2026-05-31" },
  ];
  for (const actor of [owner, ben, eva]) for (const window of windows) {
    const whole = readTimesheet(store, "local", actor, people);
    expect(readTimesheet(store, "local", actor, people, [], false, undefined, window)).toEqual(cut(whole, window));
  }
  const month = readTimesheet(store, "local", owner, people, [], false, undefined, windows[0]);
  expect(month.entries.map(entry => entry.date)).toEqual(expect.arrayContaining(["2026-02-28", "2026-03-15", "2026-03-31"]));
  expect(month.entries.some(entry => entry.id === edgeFrom.id) && month.entries.some(entry => entry.id === edgeTo.id)).toBe(true);
  expect(month.entries.filter(entry => entry.legacy).map(entry => entry.date)).toEqual(["2026-03-31"]);
  expect(month.entries.every(entry => entry.date >= "2026-02-28" && entry.date <= "2026-03-31")).toBe(true);
  expect(month.delegatedEntries?.map(entry => entry.date)).toEqual(["2026-03-20"]);
  expect(month.adjustments?.map(adjustment => adjustment.matterId)).toEqual([matter2.id]);
  expect(month.invoices).toHaveLength(1);
  expect(readTimesheet(store, "local", eva, people, [], false, undefined, windows[0]).invoiceDraft?.lines[0].entry.id).toBe(after.id);
});

test("a timesheet without entries reads the same with and without a window", async () => {
  const { store } = await fixture();
  for (const actor of [owner, ben]) {
    const whole = readTimesheet(store, "local", actor, people);
    expect(whole.entries).toEqual([]);
    const window = { from: "2026-03-01", to: "2026-03-31" };
    expect(readTimesheet(store, "local", actor, people, [], false, undefined, window)).toEqual({ ...whole, window });
  }
});

test("a windowed read parses only its own entries and searches indexes", async () => {
  const { store, record } = await fixture();
  const template = record(owner, "2026-03-02");
  store.transaction(() => {
    for (let day = 1; day <= 300; day++) {
      const id = randomUUID();
      writeTimeDocument(store, "local", { kind: "entry", id, value: { ...template, id, date: new Date(Date.UTC(2025, 0, day)).toISOString().slice(0, 10) } });
    }
  }, { actor: owner, action: "test.entries" });
  record(owner, "2026-03-03");
  const reads: { sql: string; params: SqlValue[]; rows: number }[] = [];
  const all = store.db.all;
  store.db.all = (sql, params = []) => {
    const rows = all(sql, params);
    if (sql.includes("bo_timesheets")) reads.push({ sql, params, rows: rows.length });
    return rows;
  };
  const read = (window?: TimesheetWindow) => {
    reads.length = 0;
    const state = readTimesheet(store, "local", owner, people, [], false, undefined, window);
    return { state, rows: reads.reduce((sum, item) => sum + item.rows, 0), statements: [...reads] };
  };
  const whole = read(), week = read({ from: "2026-03-02", to: "2026-03-08" });
  store.db.all = all;
  expect(whole.rows).toBeGreaterThan(300);
  expect(week.state.entries).toHaveLength(2);
  // The two entries of the week and the firm policy: nothing of the other 300 days.
  expect(week.rows).toBe(3);
  for (const { sql, params } of week.statements) {
    const plan = store.db.all("EXPLAIN QUERY PLAN " + sql, params).map(row => String(row.detail));
    expect(plan.some(detail => /^SCAN (bo_timesheets|t)\b/.test(detail)), plan.join(" | ")).toBe(false);
    if (sql.includes("groupId') IN")) expect(plan.join(" | ")).toContain("bo_timesheets_group (scope=? AND <expr>=?)");
    if (sql.includes("proposalDigest') IN")) expect(plan.join(" | ")).toContain("bo_timesheets_digest (scope=? AND <expr>=?)");
  }
});

test("a window keeps the whole read's order by id, also for characters beyond the Basic Multilingual Plane", async () => {
  const { store, record } = await fixture();
  const template = record(owner, "2026-03-02");
  store.transaction(() => {
    for (const id of ["\u{1F600}", "\uFFFD", "z", "\u00E9"])
      writeTimeDocument(store, "local", { kind: "entry", id, value: { ...template, id, groupId: undefined } });
  }, { actor: owner, action: "test.entries" });
  const window = { from: "2026-03-01", to: "2026-03-31" }, whole = readTimesheet(store, "local", owner, people);
  expect(whole.entries.map(entry => entry.id).slice(-4)).toEqual(["z", "\u00E9", "\uFFFD", "\u{1F600}"]);
  expect(readTimesheet(store, "local", owner, people, [], false, undefined, window)).toEqual(cut(whole, window));
});

test("a read of bookings answers their entries on any date, from the group and digest indexes", async () => {
  const { store, run, record, client, matter } = await fixture();
  const entry = (date: string): TimeDraft => ({ date, clientId: client.id, matterId: matter.id, activity: "RES",
    narrative: "Booked " + date, workedMinutes: 17, billable: true, billableMinutes: 20 });
  // A suggestion of 10 March booked on 5 March, a booking for two people, and 200 entries that are not asked for.
  const proposal = randomUUID(), digest = "a".repeat(64), group = randomUUID();
  run(owner, { type: "create", requestId: proposal, source: "suggestion", proposalDigest: digest, entry: entry("2026-03-05") });
  run(owner, { type: "create", requestId: group, entry: entry("2026-04-01"), workerIds: [owner.userId, ben.userId] });
  for (let day = 1; day <= 200; day++) record(owner, new Date(Date.UTC(2025, 0, day)).toISOString().slice(0, 10));
  // An issued invoice: a read of bookings neither reads nor answers it.
  run(owner, { type: "createInvoice", requestId: randomUUID(), invoice: prepareInvoice([record(owner, "2025-08-01")]).draft });
  expect(readTimesheet(store, "local", owner, people).invoices).toHaveLength(1);
  const windows: TimesheetWindow[] = [
    { groupIds: [proposal, group, randomUUID()] },
    { proposalDigests: [digest, "b".repeat(64)] },
    { groupIds: [group], proposalDigests: [digest] },
    { groupIds: [group], workerIds: [ben.userId] },
  ];
  for (const actor of [owner, ben]) for (const window of windows)
    expect(readTimesheet(store, "local", actor, people, [], false, undefined, window)).toEqual(cut(readTimesheet(store, "local", actor, people), window));
  const reads: { sql: string; params: SqlValue[]; rows: number }[] = [];
  const all = store.db.all;
  store.db.all = (sql, params = []) => {
    const rows = all(sql, params);
    if (sql.includes("bo_timesheets")) reads.push({ sql, params, rows: rows.length });
    return rows;
  };
  const booked = readTimesheet(store, "local", owner, people, [], false, undefined, windows[2]);
  store.db.all = all;
  expect(booked.entries.map(item => [item.date, item.groupId])).toEqual(expect.arrayContaining([["2026-03-05", proposal], ["2026-04-01", group]]));
  expect(booked.entries).toHaveLength(2);
  expect(booked.invoices).toEqual([]);
  expect(reads.some(item => item.sql.includes("'invoice'"))).toBe(false);
  expect(booked.delegatedEntries?.map(item => item.workerId)).toEqual([ben.userId]);
  // The three booked entries (the one for another person again, as booked for others) and the firm policy.
  expect(reads.reduce((sum, item) => sum + item.rows, 0)).toBe(5);
  for (const { sql, params } of reads) {
    const plan = store.db.all("EXPLAIN QUERY PLAN " + sql, params).map(row => String(row.detail));
    expect(plan.some(detail => /^SCAN (bo_timesheets|t)\b/.test(detail)), plan.join(" | ")).toBe(false);
    if (sql.includes("groupId') IN")) expect(plan.join(" | ")).toContain("bo_timesheets_group (scope=? AND <expr>=?)");
    if (sql.includes("proposalDigest') IN")) expect(plan.join(" | ")).toContain("bo_timesheets_digest (scope=? AND <expr>=?)");
  }
});

test("a read of suggestion bookings answers those another person booked for the reader, as the whole read does", async () => {
  const { store, run, client, matter } = await fixture();
  const entry = (date: string): TimeDraft => ({ date, clientId: client.id, matterId: matter.id, activity: "RES",
    narrative: "Booked " + date, workedMinutes: 17, billable: true, billableMinutes: 20 });
  // A colleague books one suggestion for both of them, and a delegate books another for the reader, outside the period.
  const shared = "c".repeat(64), delegated = "d".repeat(64);
  run(ben, { type: "create", requestId: randomUUID(), source: "suggestion", proposalDigest: shared, entry: entry("2025-06-02"), workerIds: [owner.userId, ben.userId] });
  run(eva, { type: "create", requestId: randomUUID(), source: "suggestion", proposalDigest: delegated, entry: entry("2025-07-01"), workerIds: [owner.userId] });
  const window = { proposalDigests: [shared, delegated] }, whole = readTimesheet(store, "local", owner, people);
  const booked = readTimesheet(store, "local", owner, people, [], false, undefined, window);
  expect(booked).toEqual(cut(whole, window));
  expect(booked.entries.filter(item => item.workerId === owner.userId).map(item => item.proposalDigest).sort()).toEqual([shared, delegated]);
  for (const actor of [ben, eva])
    expect(readTimesheet(store, "local", actor, people, [], false, undefined, window)).toEqual(cut(readTimesheet(store, "local", actor, people), window));
});

test("local invoice numbers stay unique and follow the highest issued or recorded number", async () => {
  const { store, create, run, record } = await fixture();
  const invoice = (date: string) => {
    const entry = record(owner, date);
    return run(owner, { type: "createInvoice", requestId: randomUUID(), invoice: prepareInvoice([entry]).draft })
      .invoices.find(item => item.entries.some(line => line.id === entry.id))!.number;
  };
  expect([invoice("2026-03-01"), invoice("2026-03-02"), invoice("2026-03-03")]).toEqual([1, 2, 3]);
  // A recorded number from before Timesheets leaves its gap, as it always did.
  create("invoices", { name: "Prior", invoiceNumber: "50", status: "Issued" });
  create("invoices", { name: "Draft", status: "Draft" });
  expect(invoice("2026-03-04")).toBe(51);
  expect(invoice("2026-03-05")).toBe(52);
  const numbers = readTimesheet(store, "local", owner, people).invoices.map(item => item.number);
  expect(new Set(numbers).size).toBe(numbers.length);
  // Missing, repeated or already issued recorded numbers stop issuing until they are reconciled.
  const raw = (invoiceNumber: string) => {
    const id = randomUUID(), now = new Date().toISOString();
    store.transaction(() => store.db.run("INSERT INTO bo_records(scope,id,object_id,data) VALUES(?,?,?,?)", ["local", id, "invoices", JSON.stringify({
      id, objectId: "invoices", ownerId: owner.userId, revision: 1, schemaRevision: store.model("local").revision, createdAt: now, updatedAt: now,
      archivedAt: null, access: "members", members: [], values: { name: "Synced " + invoiceNumber, invoiceNumber, status: "Issued" } })]),
    { actor: owner, action: "test.invoice" });
    return () => store.transaction(() => store.db.run("DELETE FROM bo_records WHERE scope=? AND id=?", ["local", id]), { actor: owner, action: "test.invoice" });
  };
  for (const number of ["52", "abc", "0"]) {
    const remove = raw(number);
    expect(() => invoice("2026-03-06")).toThrow(/Reconcile/);
    remove();
  }
  const first = raw("60"), second = raw("60");
  expect(() => invoice("2026-03-06")).toThrow(/Reconcile/);
  second();
  first();
  expect(invoice("2026-03-07")).toBe(53);
  const next = "SELECT json_extract(data,'$.value.number') AS number FROM bo_timesheets WHERE scope=? AND json_extract(data,'$.kind')='invoice' ORDER BY json_extract(data,'$.value.number') DESC LIMIT 1";
  expect(store.db.all("EXPLAIN QUERY PLAN " + next, ["local"]).map(row => String(row.detail))).toEqual([
    "SEARCH bo_timesheets USING INDEX bo_timesheets_invoice_number (scope=?)"]);
});

test("window parameters are written and read as the firm takes them", () => {
  const window = { from: "2026-03-01", to: "2026-03-31", workerIds: ["alice", "ben"], matterIds: ["m1"], groupIds: ["g1", "g2"], proposalDigests: ["c".repeat(64)] };
  const query = timesheetWindowQuery(window);
  expect(query.get("workerIds")).toBe("alice,ben");
  expect(timesheetWindow(query)).toEqual(window);
  expect(timesheetWindow(new URLSearchParams("expectedUserId=alice"))).toBeUndefined();
  expect(() => timesheetWindow(new URLSearchParams("from=March"))).toThrow();
  expect(() => timesheetWindow(new URLSearchParams("from=2026-03-31&to=2026-03-01"))).toThrow("ends before it starts");
  expect(timesheetWindow(new URLSearchParams("from=2026-03-01&to=2026-03-01"))).toEqual({ from: "2026-03-01", to: "2026-03-01" });
});
