import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BackOfficeStore } from "./store.js";
import { commandTimesheet } from "./timesheet.js";
import { readTimesheet, writeTimeDocument } from "./timesheet-data.js";

const owner = { userId: "alice", edit: true, finance: true, model: true };
const people = [{ id: "alice", name: "alice", canRecordTimeFor: true }];
const indexes = ["bo_timesheets_delegated", "bo_timesheets_digest", "bo_timesheets_group", "bo_timesheets_invoice_number", "bo_timesheets_kind_date", "bo_timesheets_suggestion"];
const roots: string[] = [], stores: BackOfficeStore[] = [];
afterEach(async () => {
  while (stores.length) stores.pop()?.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

/** A file database with a client, a matter and timesheet rows written in an order other than their ids'. */
async function older(change: string) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-timesheet-indexes-"));
  roots.push(root);
  const path = join(root, "back-office.sqlite"), storage = memoryBackOfficeAuditStorage();
  const open = async (exec?: (sql: string) => void) => {
    const db = await openSqlite(path), run = db.exec;
    if (exec) db.exec = sql => { exec(sql); run(sql); };
    const store = new BackOfficeStore(db, storage);
    stores.push(store);
    return store;
  };
  const store = await open();
  const client = store.saveRecord("local", owner, { objectId: "clients", revision: 0, values: { name: "Client", billingAddress: "Testgasse 5, 1010 Wien" } });
  const matter = store.saveRecord("local", owner, { objectId: "matters", revision: 0, values: { name: "Matter", clients: [client.id] } });
  const run = (target: BackOfficeStore) => commandTimesheet(target, "local", owner, people, { type: "create", requestId: randomUUID(), entry: {
    date: "2026-03-02", clientId: client.id, matterId: matter.id, activity: "RES", narrative: "Research", workedMinutes: 17, billable: true, billableMinutes: 20 } });
  const [template] = run(store).entries;
  store.transaction(() => {
    for (const id of ["entry-c", "entry-a", "entry-b"])
      writeTimeDocument(store, "local", { kind: "entry", id, value: { ...template, id, groupId: undefined } });
  }, { actor: owner, action: "test.entries" });
  const evidence = store.journal.evidence("local");
  store.close();
  stores.pop();
  // As before the timesheet indexes existed, plus the given change.
  const db = await openSqlite(path);
  for (const name of indexes) db.exec(`DROP INDEX ${name}`);
  db.exec(change);
  db.close();
  return { open, run, evidence, path };
}
const indexesOf = (store: BackOfficeStore) =>
  store.db.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='bo_timesheets' AND sql IS NOT NULL ORDER BY name").map(row => row.name);

test("a timesheet row that is not JSON is refused by the signed history as before the indexes, not by an index", async () => {
  // Such a row was never readable: the history check refuses the database before and after the indexes.
  const { open } = await older("INSERT INTO bo_journal_context VALUES(1,'test','test'); INSERT INTO bo_timesheets VALUES('local','broken','not json'); DELETE FROM bo_journal_context");
  const refusal = await open().then(() => "", (error: Error) => error.message);
  expect(refusal).toContain("JSON Parse error");
  expect(refusal).not.toContain("malformed JSON");
});

test("a store made before the timesheet indexes gets them, uses them, and keeps its signed history and the next write", async () => {
  const { open, run, evidence } = await older("SELECT 1");
  const store = await open();
  expect(indexesOf(store)).toEqual(indexes);
  const plan = store.db.all("EXPLAIN QUERY PLAN SELECT data FROM bo_timesheets WHERE scope=? AND json_extract(data,'$.kind')='entry' AND json_extract(data,'$.value.date') BETWEEN ? AND ?",
    ["local", "2026-03-01", "2026-03-31"]).map(row => String(row.detail)).join("\n");
  expect(plan).toContain("bo_timesheets_kind_date");
  expect(() => store.checkIntegrity()).not.toThrow();
  expect(store.journal.evidence("local")).toEqual(evidence);
  expect(readTimesheet(store, "local", owner, people).entries.map(entry => entry.id).filter(id => id.startsWith("entry-"))).toEqual(["entry-a", "entry-b", "entry-c"]);
  expect(run(store).entries).toHaveLength(5);
  expect(() => store.checkIntegrity()).not.toThrow();
  store.close();
  stores.pop();
  const reopened = await open();
  expect(() => reopened.checkIntegrity()).not.toThrow();
});

test("a timesheet index that differs from the wanted one is made again; a store whose indexes are right is left alone", async () => {
  // The earlier group index was partial, and the digest index did not exist yet.
  const { open, path } = await older("SELECT 1");
  (await open()).close();
  stores.pop();
  const db = await openSqlite(path);
  db.exec("DROP INDEX bo_timesheets_group; DROP INDEX bo_timesheets_digest");
  db.exec("CREATE INDEX bo_timesheets_group ON bo_timesheets(scope,json_extract(data,'$.value.groupId')) WHERE json_extract(data,'$.kind')='entry'");
  db.close();
  const first = await open();
  expect(indexesOf(first)).toEqual(indexes);
  expect(String(first.db.get("SELECT sql FROM sqlite_master WHERE name='bo_timesheets_group'")?.sql)).not.toContain("WHERE");
  const plan = first.db.all(`EXPLAIN QUERY PLAN SELECT data FROM bo_timesheets WHERE scope=? AND +json_extract(data,'$.kind')='entry'
    AND json_extract(data,'$.value.groupId') IN (?,?)`, ["local", "a", "b"]).map(row => String(row.detail)).join(" | ");
  expect(plan).toContain("bo_timesheets_group (scope=? AND <expr>=?)");
  first.close();
  stores.pop();
  const statements: string[] = [];
  await open(sql => statements.push(sql));
  expect(statements.filter(sql => /\b(CREATE|DROP) INDEX\b(?! IF NOT EXISTS)/.test(sql) && sql.includes("bo_timesheets_"))).toEqual([]);
});
