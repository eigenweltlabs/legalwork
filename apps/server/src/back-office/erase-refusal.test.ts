import { afterEach, expect, test } from "bun:test";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BACK_OFFICE_ERASED, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeRecord } from "./schema.js";
import { BackOfficeStore } from "./store.js";

// The firm's answer "This item was erased." to a queued change (docs/back-office.md, "Erase").
const owner: BackOfficeActor = { userId: "owner", model: true, edit: true, finance: true };
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
async function firmStore() {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive("firm", { protocol: 1, model: defaultBackOfficeModel(), records: [], views: [], cursor: 1, accepted: [], conflicts: [] }, owner);
  return store;
}
const queued = (store: BackOfficeStore, id: string) => store.pending("firm", 100).filter(change => JSON.stringify(change).includes(id));
/** An incremental round that refuses `changeIds` as erased; `records`: what the firm sends with it. */
const refuse = (store: BackOfficeStore, changeIds: string[], cursor: number, records: BackOfficeRecord[] = []) =>
  store.receive("firm", { protocol: 1, model: store.model("firm"), records, views: [], cursor, accepted: [], conflicts: changeIds.map(id => ({ id, message: BACK_OFFICE_ERASED })) }, owner, undefined, true);
const changeIds = (store: BackOfficeStore, id: string) => store.db.all("SELECT id FROM bo_outbox WHERE scope='firm' AND json_extract(data,'$.data.id')=?", [id]).map(row => String(row.id));

test("a matter, a time entry or an invoice answered as erased is an ordinary conflict: nothing is deleted or marked erased", async () => {
  const store = await firmStore();
  let cursor = 1;
  for (const [objectId, values] of [["matters", { name: "Synthetic matter" }], ["timeEntries", { name: "Synthetic entry" }], ["invoices", { name: "Synthetic invoice" }]] as const) {
    // At the firm, then edited here.
    const made = store.saveRecord("firm", owner, { objectId, revision: 0, values });
    store.receive("firm", { protocol: 1, model: store.model("firm"), records: [made], views: [], cursor: ++cursor, accepted: changeIds(store, made.id), conflicts: [] }, owner, undefined, true);
    const record = store.saveRecord("firm", owner, { id: made.id, objectId, revision: made.revision, values: { name: `${values.name} edited` } });
    const ids = changeIds(store, record.id);
    expect(ids.length).toBe(1);
    // The firm sends its copy with the refusal, as the real one does for a record the member reads.
    refuse(store, ids, ++cursor, [made]);
    expect(store.raw("firm", record.id)?.values.name).toBe(values.name);
    expect(store.isErased("firm", record.id) || store.erasedAnywhere(record.id)).toBe(false);
    // The change stays queued with the firm's answer, as any refused change.
    expect(store.db.all("SELECT id, error FROM bo_outbox WHERE scope='firm' AND json_extract(data,'$.data.id')=?", [record.id])).toEqual([{ id: ids[0], error: BACK_OFFICE_ERASED }]);
    expect(() => store.saveRecord("firm", owner, { id: record.id, objectId, revision: store.raw("firm", record.id)?.revision ?? 0, values: { name: `${values.name} again` } })).not.toThrow();
  }
});

test("a task answered as erased goes as an erase goes: every queued change and its text conflicts go, and it is marked erased", async () => {
  const store = await firmStore();
  const task = store.saveRecord("firm", owner, { objectId: "tasks", revision: 0, values: { name: "Quokka task" } });
  store.saveRecord("firm", owner, { id: task.id, objectId: "tasks", revision: task.revision, values: { name: "Quokka task two" } });
  const ids = changeIds(store, task.id);
  store.db.run("INSERT INTO bo_text_conflicts VALUES('firm',?,'name',?)", [task.id, JSON.stringify({ mine: "Quokka", theirs: "Quokka", base: "Quokka" })]);
  refuse(store, ids.slice(0, 1), 2);
  expect(store.isErased("firm", task.id) && store.erasedAnywhere(task.id)).toBe(true);
  expect(queued(store, task.id)).toEqual([]);
  expect(JSON.stringify(store.db.all("SELECT * FROM bo_records UNION ALL SELECT scope,record_id,field_id,data FROM bo_text_conflicts"))).not.toContain("Quokka");
  expect(() => store.saveRecord("firm", owner, { id: task.id, objectId: "tasks", revision: 9, values: { name: "Quokka again" } })).toThrow();
});
