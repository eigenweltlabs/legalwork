import { afterEach, expect, test } from "bun:test";
import { openSqlite } from "../runtime-db.js";
import { memoryBackOfficeAuditStorage } from "./audit-storage.js";
import { BackOfficeStore } from "./store.js";
import { queryBackOfficeRecords, readableRecordsById, readableRecordsOf } from "./record-query.js";
import { allPages, generateDirectory, randomQuery, referenceQuery, seeded, QUERY_USERS, everyRecord } from "./record-query.test-support.js";
import { backOfficeQueryError, BackOfficeRecordQuerySchema, defaultBackOfficeModel, type BackOfficeActor, type BackOfficeModel, type BackOfficeRecord, type BackOfficeRecordQueryInput, type BackOfficeSharing } from "./schema.js";

const actors: Record<string, BackOfficeActor> = {
  owner: { userId: "owner", model: true, edit: true, finance: true },
  ada: { userId: "ada", model: true, edit: true, finance: true },
  tim: { userId: "tim", model: false, edit: true, finance: false },
};
const stores: BackOfficeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
/** A computer of `actor` holding what the firm serves them. */
async function firm(records: BackOfficeRecord[], model: BackOfficeModel, actor = actors.owner) {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive("firm", { protocol: 1, model, records, views: [], cursor: 1, accepted: [], conflicts: [] }, actor);
  return store;
}
/** A store holding every record, also those its readers may not read (the local directory is never trimmed to one reader). */
async function everything(records: BackOfficeRecord[], model: BackOfficeModel) {
  const store = new BackOfficeStore(await openSqlite(":memory:"), memoryBackOfficeAuditStorage());
  stores.push(store);
  store.receive("local", { protocol: 1, model, records, views: [], cursor: 1, accepted: [], conflicts: [] }, actors.owner);
  return store;
}
const ask = (store: BackOfficeStore, actor: BackOfficeActor, scope = "firm") => async (input: BackOfficeRecordQueryInput) => queryBackOfficeRecords(store, scope, actor, input);
/** What the reader may read today, trimmed: every type, active and archived. */
const readable = (store: BackOfficeStore, actor: BackOfficeActor, scope = "firm") => {
  const model = store.model(scope);
  return [...everyRecord(store, scope, actor), ...model.objects.filter(object => !object.archived).flatMap(object => store.records(scope, actor, object.id, true))];
};

test("pages put together are every readable record of the type, filtered, searched and sorted as the table does", async () => {
  let compared = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const random = seeded(seed);
    const { model, records } = generateDirectory(random, defaultBackOfficeModel());
    const shared = await everything(records, model);
    expect(shared.db.get("SELECT count(*) AS count FROM bo_records")?.count).toBe(records.length);
    // Each reader on their own computer (what the firm serves them), and all of them on one that holds everything.
    for (const [user, scope] of QUERY_USERS.flatMap(user => [[user, "firm"], [user, "local"]] as const)) {
      const actor = actors[user], store = scope === "local" ? shared : await firm(records, model, actor), stored = store.model(scope), all = readable(store, actor, scope);
      for (let index = 0; index < 8; index++) {
        const input = randomQuery(random, stored, records, actor.finance);
        const object = stored.objects.find(item => item.id === input.objectId)!;
        if (backOfficeQueryError(object, BackOfficeRecordQuerySchema.parse(input), actor.finance)) {
          expect(() => queryBackOfficeRecords(store, scope, actor, input)).toThrow();
          continue;
        }
        const expected = referenceQuery(object, all, input);
        const pages = await allPages(input, ask(store, actor, scope));
        expect({ seed, user, scope, input, ids: pages.ids, total: pages.total, groups: pages.groups })
          .toEqual({ seed, user, scope, input, ids: expected.ids, total: expected.ids.length, groups: expected.groups });
        compared++;
      }
      if (store !== shared) store.close();
    }
    shared.close();
    stores.splice(0);
  }
  expect(compared).toBeGreaterThan(1000);
}, 120_000);

const at = new Date(0).toISOString();
const firmWide: BackOfficeSharing = { entries: [{ kind: "firm", role: "edit" }], follows: false };
const record = (objectId: string, values: BackOfficeRecord["values"], sharing: BackOfficeSharing = firmWide, ownerId = "owner"): BackOfficeRecord => ({
  id: crypto.randomUUID(), objectId, values, sourceId: null, revision: 1, schemaRevision: 1, ownerId, createdAt: at, updatedAt: at, archivedAt: null,
  sharing, access: sharing.entries.some(entry => entry.kind === "firm") ? "org" : "members", members: sharing.entries.flatMap(entry => entry.kind === "user" ? [entry.id] : []) });

test("a page continues after its last row: a record added, changed or removed in between moves nothing else", async () => {
  const names = ["B", "D", "F", "H", "J", "L"];
  const matters = names.map(name => record("matters", { name }));
  const store = await firm(matters, defaultBackOfficeModel());
  const first = queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", limit: 3 });
  expect(first.records.map(row => row.values.name)).toEqual(["B", "D", "F"]);
  expect(first.total).toBe(6);
  // Before the next page: one added before the cursor and one after, one renamed past it, one archived.
  store.saveRecord("firm", actors.owner, { objectId: "matters", revision: 0, values: { name: "A" } });
  store.saveRecord("firm", actors.owner, { objectId: "matters", revision: 0, values: { name: "G" } });
  const h = matters[3], j = matters[4];
  store.saveRecord("firm", actors.owner, { id: h.id, objectId: "matters", revision: h.revision, values: { name: "C" } });
  store.saveRecord("firm", actors.owner, { id: j.id, objectId: "matters", revision: j.revision, values: {}, archived: true });
  const second = queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", limit: 3, cursor: first.nextCursor });
  // F was last: G comes, C (was H) moved before it and is not repeated, J is gone, L stays.
  expect(second.records.map(row => row.values.name)).toEqual(["G", "L"]);
  expect(second.nextCursor).toBeNull();
  // Ties continue by id.
  const twins = await firm(Array.from({ length: 5 }, () => record("matters", { name: "Same" })), defaultBackOfficeModel());
  const ids = (await allPages({ objectId: "matters", limit: 2, sortDirection: "desc" }, ask(twins, actors.ada))).ids;
  expect(ids).toEqual([...ids].sort());
});

test("a cursor of another query, reader or model is refused", async () => {
  const store = await firm(["A", "B", "C"].map(name => record("matters", { name })), defaultBackOfficeModel());
  const { nextCursor: cursor } = queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", limit: 1 });
  expect(cursor).toBeString();
  expect(queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", limit: 2, cursor }).records).toHaveLength(2);
  for (const [actor, input] of [
    [actors.ada, { objectId: "matters", sortDirection: "desc" }], [actors.ada, { objectId: "matters", query: "a" }], [actors.ada, { objectId: "clients" }],
    [actors.tim, { objectId: "matters" }], [actors.ada, { objectId: "matters", archived: true }],
  ] as const) expect(() => queryBackOfficeRecords(store, "firm", actor, { ...input, cursor })).toThrow(/another query/);
  expect(() => queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", cursor: "not-a-cursor" })).toThrow(/another query/);
  const model = store.model("firm");
  store.saveModel("firm", actors.owner, { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, label: "Akte" } : object) }, model.revision);
  expect(() => queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", cursor })).toThrow(/another query/);
});

test("totals, group counts and link titles count and name only what the reader may read", async () => {
  const onlyAda: BackOfficeSharing = { entries: [{ kind: "user", id: "ada", role: "view" }], follows: false };
  const hidden = record("clients", { name: "Geheim" }, onlyAda, "ada"), open = record("clients", { name: "Offen" });
  const secretMatter = record("matters", { name: "Verdeckt", status: "Open" }, onlyAda, "ada");
  const matters = [
    record("matters", { name: "Eins", status: "Open", clients: [hidden.id, open.id] }),
    record("matters", { name: "Zwei", status: "Closed", clients: [open.id] }),
    secretMatter,
  ];
  const entries = [record("timeEntries", { name: "Tim's", matter: matters[0].id }, firmWide, "tim"), record("timeEntries", { name: "Ada's", matter: secretMatter.id }, firmWide, "ada")];
  const directory = [hidden, open, ...matters, ...entries];
  const store = await firm(directory, defaultBackOfficeModel(), actors.tim);
  const tim = queryBackOfficeRecords(store, "firm", actors.tim, { objectId: "matters", groupField: "status" });
  expect(tim.total).toBe(2);
  expect(tim.groups).toEqual([{ value: "Closed", count: 1 }, { value: "Open", count: 1 }]);
  expect(tim.links).toEqual([{ id: open.id, objectId: "clients", title: "Offen" }]);
  expect(tim.restricted).toEqual([hidden.id]);
  // A search finds by readable names only.
  expect(queryBackOfficeRecords(store, "firm", actors.tim, { objectId: "matters", query: "geheim" }).total).toBe(0);
  const adas = await firm(directory, defaultBackOfficeModel(), actors.ada), owners = await firm(directory, defaultBackOfficeModel());
  expect(queryBackOfficeRecords(adas, "firm", actors.ada, { objectId: "matters", query: "geheim" }).total).toBe(1);
  const ada = queryBackOfficeRecords(adas, "firm", actors.ada, { objectId: "matters", groupField: "status" });
  expect([ada.total, ada.groups]).toEqual([3, [{ value: "Closed", count: 1 }, { value: "Open", count: 2 }]]);
  // A time entry without billing is its keeper's; one of a matter the reader cannot see is not theirs either.
  expect(queryBackOfficeRecords(store, "firm", actors.tim, { objectId: "timeEntries" }).records.map(row => row.values.name)).toEqual(["Tim's"]);
  expect(queryBackOfficeRecords(owners, "firm", actors.owner, { objectId: "timeEntries" }).total).toBe(1);
  // Records are trimmed for the reader.
  const fee = record("matters", { name: "Mit Wert", claimValue: { amountMinor: 100, currency: "EUR" } });
  const valued = await firm([fee], defaultBackOfficeModel());
  expect(queryBackOfficeRecords(valued, "firm", actors.tim, { objectId: "matters" }).records[0].values).toEqual({ name: "Mit Wert" });
});

test("a filter, sort or group on a field the reader may not see is refused, as is a type they may not read", async () => {
  const store = await firm([record("matters", { name: "A" })], defaultBackOfficeModel());
  const refused = (actor: BackOfficeActor, input: BackOfficeRecordQueryInput) => expect(() => queryBackOfficeRecords(store, "firm", actor, input)).toThrow();
  refused(actors.tim, { objectId: "matters", sortField: "claimValue" });
  refused(actors.tim, { objectId: "matters", filterCriteria: { mode: "all", conditions: [{ fieldId: "claimValue", operator: "not_empty", values: [] }] } });
  refused(actors.ada, { objectId: "timeEntries", sortField: "privateNote" });
  refused(actors.ada, { objectId: "matters", sortField: "nothing" });
  refused(actors.ada, { objectId: "matters", groupField: "name" });
  refused(actors.tim, { objectId: "invoices" });
  refused(actors.ada, { objectId: "projectLinks" });
  expect(queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", sortField: "claimValue" }).total).toBe(1);
});

test("a paged walk of a type gives what store.records gives, in its order, and by link what links there", async () => {
  // Five directories at scale 8 walk past a 500-record page; more only slows CI.
  for (let seed = 1; seed <= 5; seed++) {
    const { model, records } = generateDirectory(seeded(seed), defaultBackOfficeModel(), { scale: 8 });
    const named = records.filter((_, index) => index % 3 === 0).map(record => record.id).concat("missing");
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    const shared = await everything(records, model);
    for (const user of QUERY_USERS) {
      const actor = actors[user], store = await firm(records, model, actor);
      for (const [held, scope] of [[store, "firm"], [shared, "local"]] as const) {
        const every = everyRecord(held, scope, actor);
        const targets = held.records(scope, actor, "matters").slice(0, 3).map(record => record.id).concat("missing");
        for (const archived of [false, true]) {
          // By id: what the directory holds of them.
          const directory = [...every, ...archived ? held.model(scope).objects.flatMap(object => held.records(scope, actor, object.id, true)) : []];
          expect(readableRecordsById(held, scope, actor, named, { archived }).map(record => record.id).sort())
            .toEqual(directory.filter(record => named.includes(record.id)).map(record => record.id).sort());
          if (!archived) expect(readableRecordsById(held, scope, actor, named).sort(byId)).toEqual(every.filter(record => named.includes(record.id)).sort(byId));
          for (const objectId of ["matters", "probes", "timeEntries", "invoices", "projectLinks", "nothing"]) {
            const all = held.records(scope, actor, objectId, archived);
            expect([...readableRecordsOf(held, scope, actor, objectId, { archived })]).toEqual(all);
            expect([...readableRecordsOf(held, scope, actor, objectId, { archived, links: { fieldId: "matter", targets } })])
              .toEqual(all.filter(record => [record.values.matter].flat().some(id => typeof id === "string" && targets.includes(id))));
          }
        }
      }
      store.close();
    }
    shared.close();
    stores.splice(0);
  }
}, 120_000);

test("`and` holds besides filters of either mode, the record's dates come from the index, and totals count every matching record", async () => {
  const times = ["2023-12-31T23:59:59.000Z", "2024-01-05T09:00:00.000Z", "2024-01-06T00:00:00.000Z", "2024-02-01T12:00:00.000Z"];
  const ands: BackOfficeRecordQueryInput["and"][] = [
    [{ fieldId: "createdAt", operator: "gte", values: ["2024-01-05T00:00:00.000Z"] }, { fieldId: "createdAt", operator: "lt", values: ["2024-01-06T00:00:00.000+00:00"] }],
    [{ fieldId: "updatedAt", operator: "gt", values: ["2024-01-01T00:00:00Z"] }],
    [{ fieldId: "stage", operator: "is", values: ["Neu"] }], [{ fieldId: "stage", operator: "empty", values: [] }],
    [{ fieldId: "day", operator: "gte", values: ["2024-01-05"] }, { fieldId: "day", operator: "lte", values: ["2024-01-10"] }],
    [{ fieldId: "at", operator: "lt", values: ["2024-01-05T09:30:00.000Z"] }], [{ fieldId: "matter", operator: "empty", values: [] }],
  ];
  let compared = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const random = seeded(seed);
    const { model, records } = generateDirectory(random, defaultBackOfficeModel());
    for (const record of records) { record.createdAt = times[Math.floor(random() * times.length)]; record.updatedAt = times[Math.floor(random() * times.length)]; }
    for (const user of QUERY_USERS) {
      const actor = actors[user], store = await firm(records, model, actor), all = readable(store, actor);
      for (let index = 0; index < 10; index++) {
        const base = randomQuery(random, store.model("firm"), records, actor.finance, ["probes"]);
        const input = { ...base, and: ands[Math.floor(random() * ands.length)], sumFields: actor.finance ? ["fee"] : [] };
        const object = store.model("firm").objects.find(item => item.id === "probes")!;
        if (backOfficeQueryError(object, BackOfficeRecordQuerySchema.parse(input), actor.finance)) continue;
        const expected = referenceQuery(object, all, input);
        const pages = await allPages(input, ask(store, actor));
        expect({ seed, user, input, ids: pages.ids, groups: pages.groups, sums: pages.sums ?? [] }).toEqual({ seed, user, input, ids: expected.ids, groups: expected.groups, sums: expected.sums });
        compared++;
      }
      store.close();
      stores.splice(0);
    }
  }
  expect(compared).toBeGreaterThan(200);
  const store = await firm([record("matters", { name: "A", claimValue: { amountMinor: 150, currency: "EUR" } }), record("matters", { name: "B", claimValue: { amountMinor: 1, currency: "EUR", exactAmount: { amountMinor: 5, minorUnitScale: 1000 } } })], defaultBackOfficeModel());
  expect(queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", sumFields: ["claimValue"], limit: 1 }).sums).toEqual([{ fieldId: "claimValue", currency: "EUR", amount: 1.505 }]);
  // Totals and `and` are held to what the reader may see, and record dates to their comparisons.
  expect(() => queryBackOfficeRecords(store, "firm", actors.tim, { objectId: "matters", sumFields: ["claimValue"] })).toThrow();
  expect(() => queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", sumFields: ["name"] })).toThrow();
  expect(() => queryBackOfficeRecords(store, "firm", actors.tim, { objectId: "matters", and: [{ fieldId: "claimValue", operator: "empty", values: [] }] })).toThrow();
  expect(() => queryBackOfficeRecords(store, "firm", actors.ada, { objectId: "matters", and: [{ fieldId: "createdAt", operator: "is", values: ["2024-01-01T00:00:00Z"] }] })).toThrow();
}, 120_000);
